/**
 * Stream Proxy — SSE Streaming with Resilience
 *
 * FIXES from error/log.md:
 * 1. Cloudflare 524 timeout → Keep-alive heartbeat every 15s
 * 2. Stream cut mid-way → Idle timeout detection + auto-retry
 * 3. Model lock cycle → Immediate fallback to next model in chain
 *
 * Key features:
 * - SSE heartbeat comments (`: heartbeat\n\n`) to keep TCP alive
 * - Per-role timeout limits
 * - Idle timeout: no data from upstream → trigger fallback
 * - Retry with next model in fallback chain (NOT same model)
 *
 * MANDATORY FALLBACK COVERAGE:
 * - Trigger fallback on: 404 model_not_found, 429, 500-599, timeout, connection reset, abort
 * - Do NOT fallback on: deterministic 4xx (schema/input invalid)
 * - Retry-until-disconnect: keeps retrying transient failures while client is connected
 * - Safety: bounded backoff with jitter, optional wall-clock cap, respects model health TTL
 */

const { buildUpstreamRequest } = require('./provider');
const { getNextFallback } = require('./model-mapper');
const { shouldTriggerFallback, markDown, getNearestRecoveryMs, getFirstHealthy } = require('./fallback');
const checkpointManager = require('./checkpoint-manager');
const config = require('../config');
const logger = require('../logging/logger');

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Check if client is still connected.
 * @param {import('express').Response} res
 * @returns {boolean}
 */
function isClientConnected(res) {
  return !res.writableEnded && !res.destroyed;
}

/**
 * Write a proxy control SSE event.
 * @param {import('express').Response} res
 * @param {string} event - Event name (e.g. 'proxy.status')
 * @param {object} payload
 */
function writeControlEvent(res, event, payload) {
  if (!isClientConnected(res)) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch (_) {
    // ignore write errors (client may have disconnected mid-write)
  }
}

/**
 * Sleep for ms, resolving early if the client disconnects.
 * @param {number} ms
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
function sleepWithClientCheck(ms, res) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    const checkInterval = setInterval(() => {
      if (!isClientConnected(res)) {
        clearTimeout(timer);
        clearInterval(checkInterval);
        resolve();
      }
    }, 500);
    // Clean up check interval when timer fires
    setTimeout(() => clearInterval(checkInterval), ms + 100);
  });
}

/**
 * Compute next backoff with jitter.
 * @param {number} current - Current backoff ms
 * @param {number} max - Max backoff ms
 * @param {number} multiplier - Exponential multiplier
 * @param {number} jitterRatio - Jitter ratio (0.2 = ±20%)
 * @returns {number}
 */
function nextBackoff(current, max, multiplier, jitterRatio) {
  const next = Math.min(current * multiplier, max);
  const jitter = next * jitterRatio * (Math.random() * 2 - 1);
  return Math.max(100, Math.round(next + jitter));
}

/**
 * Proxy a streaming SSE request to upstream with retry-until-disconnect semantics.
 * Keeps retrying transient failures (rotating through healthy models) while
 * the client remains connected. Deterministic 4xx errors stop immediately.
 */
async function streamWithResilience(params) {
  const {
    res, provider, path, model: initialModel, chain, body, headers,
    role, timeoutMs, tracker,
    failedModels = new Set(),
  } = params;

  const streamingConfig = config.streaming || {};
  const keepAliveMs = streamingConfig.keepAliveIntervalMs || 15000;
  // Per-role idle timeout: smart/oracle/deep get longer idle time (extended thinking)
  const roleIdleTimeouts = streamingConfig.idleTimeouts || {};
  const idleTimeoutMs = roleIdleTimeouts[role] || roleIdleTimeouts._default || streamingConfig.idleTimeoutMs || 60000;
  const requestId = tracker?.requestId || 'unknown';

  // Retry config
  const retryForever = config.streamRetryForeverWhileConnected !== false;
  const backoffInitial = config.streamRetryBackoffInitialMs || 1000;
  const backoffMax = config.streamRetryBackoffMaxMs || 30000;
  const backoffMultiplier = config.streamRetryBackoffMultiplier || 2;
  const jitterRatio = config.streamRetryJitterRatio || 0.2;
  const cycleCooldown = config.streamRetryCycleCooldownMs || 5000;
  const maxTotalMs = config.streamMaxTotalRetryMs || 0; // 0 = unbounded
  const controlEventsEnabled = config.streamControlEventsEnabled !== false;

  const startTime = Date.now();

  // ── Checkpoint setup for long-running roles ─────────────────────────────────
  const useCheckpoint = checkpointManager.isCheckpointRole(role);
  if (useCheckpoint && requestId !== 'unknown') {
    checkpointManager.createSession({
      requestId,
      role,
      path,
      chain,
      model: initialModel,
    });
  }

  // Set SSE headers if not yet sent
  if (!res.headersSent) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
  }

  // Keep-alive heartbeat
  const heartbeat = setInterval(() => {
    if (isClientConnected(res)) {
      res.write(': heartbeat\n\n');
    }
  }, keepAliveMs);

  // Cycle state
  let cycle = 0;
  let attempt = 0;
  let currentBackoff = backoffInitial;
  const allFailedThisSession = new Set(failedModels);

  // Initial model to try (may be pre-selected from caller)
  let currentModel = initialModel;

  try {
    while (true) {
      // ── Safety: check client still connected ─────────────────────────────
      if (!isClientConnected(res)) {
        logger.info({ event: 'client_disconnected', requestId, role, cycle, attempt });
        return;
      }

      // ── Safety: optional wall-clock cap ──────────────────────────────────
      if (maxTotalMs > 0 && Date.now() - startTime > maxTotalMs) {
        logger.error({ event: 'deterministic_stop', requestId, role, reason: 'max_retry_time_exceeded', maxTotalMs });
        if (controlEventsEnabled) {
          writeControlEvent(res, 'proxy.error', { requestId, reason: 'max_retry_time_exceeded', role });
        }
        break;
      }

      attempt++;
      logger.info({
        event: 'stream_start',
        requestId, role, model: currentModel, provider,
        timeoutMs, attempt, cycle,
      });

      if (controlEventsEnabled && attempt === 1 && cycle === 0) {
        writeControlEvent(res, 'proxy.status', { requestId, phase: 'provider_connect', role, model: currentModel, attempt, cycle });
      }

      // ── Try current model ─────────────────────────────────────────────────
      const attemptResult = await tryOneStreamAttempt({
        res, provider, path, model: currentModel, body, headers,
        role, timeoutMs, tracker, requestId, idleTimeoutMs, useCheckpoint,
        bufferMode: true, // Buffer upstream response; flush only on success.
                          // On failure, buffer is discarded and fallback receives
                          // the same original body (full conversation context).
      });

      if (attemptResult.success) {
        // ── Flush buffered response to client ──────────────────────────────
        // Model succeeded. Forward its complete, clean response to the client.
        // This is the ONLY point where the client receives actual model content.
        // (responseBuffer is null/empty only if overflow happened and chunks were
        //  already streamed passthrough inline.)
        if (attemptResult.responseBuffer && attemptResult.responseBuffer.length > 0) {
          const flushStart = Date.now();
          let flushedChunks = 0;
          for (const chunk of attemptResult.responseBuffer) {
            if (!isClientConnected(res)) break;
            try {
              res.write(chunk);
              flushedChunks++;
            } catch (writeErr) {
              logger.warn({ event: 'buffer_flush_write_error', requestId, role, reason: writeErr.message });
              break;
            }
          }
          logger.info({ event: 'buffer_flushed', requestId, role, model: currentModel, chunks: flushedChunks, durationMs: Date.now() - flushStart });
          attemptResult.responseBuffer.length = 0; // free memory immediately after flush
        }

        // Control event + metrics
        if (controlEventsEnabled) {
          writeControlEvent(res, 'proxy.done', { requestId, role, model: currentModel, attempt, cycle });
        }
        tracker?.markComplete(attemptResult.eventsReceived);
        logger.info({
          event: 'stream_complete',
          requestId, role, model: currentModel, provider,
          eventsReceived: attemptResult.eventsReceived,
          ttfbMs: attemptResult.ttfbMs,
          totalMs: Date.now() - startTime,
          cycle, attempt,
        });
        // ── Checkpoint: mark complete ───────────────────────────────────────
        if (useCheckpoint) {
          checkpointManager.saveBoundary(requestId, { type: 'response_complete', summary: `Stream completed after ${attempt} attempts` });
          checkpointManager.completeSession(requestId, { modelsTried: [...allFailedThisSession], finalModel: currentModel });
        }
        return;
      }

      if (!attemptResult.shouldFallback) {
        // Deterministic error — stop immediately
        logger.error({ event: 'deterministic_stop', requestId, role, model: currentModel, reason: attemptResult.reason, statusCode: attemptResult.statusCode });
        // ── Checkpoint: record failure ───────────────────────────────────────
        if (useCheckpoint) {
          checkpointManager.appendEvent(requestId, { type: 'deterministic_error', model: currentModel, reason: attemptResult.reason, statusCode: attemptResult.statusCode });
          checkpointManager.failSession(requestId, { lastError: attemptResult.reason, modelsTried: [...allFailedThisSession] });
          if (controlEventsEnabled) {
            const partialState = checkpointManager.getPartialState(requestId);
            if (partialState?.partialText) {
              writeControlEvent(res, 'proxy.partial', { requestId, role, partialTextLength: partialState.partialText.length, boundariesCount: partialState.boundaries?.length || 0 });
            }
          }
        }
        if (controlEventsEnabled) {
          writeControlEvent(res, 'proxy.error', { requestId, reason: attemptResult.reason, role, model: currentModel });
        }
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ type: 'error', error: { type: 'upstream_error', message: attemptResult.errorBody?.substring(0, 200) || attemptResult.reason } })}\n\n`);
          res.end();
        }
        return;
      }

      // ── Retriable failure — mark model down ───────────────────────────────
      markDown(currentModel, attemptResult.reason);
      allFailedThisSession.add(currentModel);

      // Log buffer discard — fallback receives the original context untouched
      if (attemptResult.responseBuffer && attemptResult.responseBuffer.length > 0) {
        const discardedBytes = attemptResult.responseBuffer.reduce((s, c) => s + c.length, 0);
        logger.info({ event: 'buffer_discarded', requestId, role, model: currentModel, reason: attemptResult.reason, discardedChunks: attemptResult.responseBuffer.length, discardedBytes, note: 'fallback_receives_original_context' });
        attemptResult.responseBuffer.length = 0; // free memory immediately, fallback gets original body
      }
      // In bufferMode (normal path), client never received content → not needed.
      // Only fires when bufferMode=false or overflow caused passthrough, AND
      // message_start was forwarded without message_stop → fix the client FSM.
      if (attemptResult.didWriteToClient && attemptResult.messageStartSent && !attemptResult.messageStopSent && isClientConnected(res)) {
        try {
          // Close any still-open content block
          if (attemptResult.blockOpen && attemptResult.lastBlockIndex >= 0) {
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: attemptResult.lastBlockIndex })}\n\n`);
          }
          // Close the message so the client FSM resets cleanly
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } })}\n\n`);
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
          logger.info({ event: 'mid_stream_synthetic_close', requestId, role, model: currentModel, reason: attemptResult.reason, lastBlockIndex: attemptResult.lastBlockIndex, blockOpen: attemptResult.blockOpen });
        } catch (writeErr) {
          logger.warn({ event: 'mid_stream_synthetic_close_failed', requestId, role, reason: writeErr.message });
        }
      }

      // ── Checkpoint: record failure event ───────────────────────────────────
      if (useCheckpoint) {
        checkpointManager.appendEvent(requestId, { type: 'model_failure', model: currentModel, reason: attemptResult.reason, attempt, cycle });
        checkpointManager.updateSession(requestId, { modelsTried: [...allFailedThisSession], lastError: attemptResult.reason, attempt, cycle });
      }

      // ── Try next model in chain immediately ───────────────────────────────
      const nextModel = getNextFallback(chain, currentModel, allFailedThisSession);

      if (nextModel) {
        logger.warn({
          event: 'fallback_triggered', requestId, role,
          failedModel: currentModel, nextModel,
          reason: attemptResult.reason, attempt, cycle, streaming: true,
        });
        if (controlEventsEnabled) {
          writeControlEvent(res, 'proxy.fallback', { requestId, role, from: currentModel, to: nextModel, reason: attemptResult.reason, attempt, cycle });
        }
        currentModel = nextModel;
        continue; // immediate next model, same cycle
      }

      // ── Cycle exhausted — all models failed ───────────────────────────────
      cycle++;
      logger.error({
        event: 'fallback_exhausted', requestId, role, chain,
        failedModels: [...allFailedThisSession],
        reason: attemptResult.reason, cycle, streaming: true,
      });

      // ── Checkpoint: record cycle exhaustion ───────────────────────────────────
      if (useCheckpoint) {
        checkpointManager.appendEvent(requestId, { type: 'cycle_exhausted', cycle, failedModels: [...allFailedThisSession], reason: attemptResult.reason });
        checkpointManager.updateSession(requestId, { cycle, lastError: attemptResult.reason });
        if (controlEventsEnabled) {
          const partialState = checkpointManager.getPartialState(requestId);
          if (partialState?.partialText) {
            writeControlEvent(res, 'proxy.partial', { requestId, role, cycle, partialTextLength: partialState.partialText.length });
          }
        }
      }

      if (!retryForever) {
        // Legacy behavior: stop on cycle exhaustion
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ type: 'error', error: { type: 'upstream_error', message: `All models failed. Last error: ${attemptResult.reason}`, models_tried: [...allFailedThisSession] } })}\n\n`);
          res.end();
        }
        return;
      }

      // ── Backoff and wait before next cycle ───────────────────────────────
      // Reset failed models for next cycle (allow recovery)
      allFailedThisSession.clear();

      // Compute wait time: prefer nearest model recovery time, else use backoff
      const nearestRecovery = getNearestRecoveryMs(chain);
      let waitMs = currentBackoff;
      if (nearestRecovery && nearestRecovery > Date.now()) {
        const timeToRecovery = nearestRecovery - Date.now();
        waitMs = Math.min(timeToRecovery + 1000, backoffMax); // +1s buffer
      }

      logger.warn({
        event: 'retry_cycle_wait', requestId, role, cycle,
        waitMs, currentBackoff, nearestRecovery,
      });

      if (controlEventsEnabled) {
        writeControlEvent(res, 'proxy.retrying', { requestId, role, cycle, waitMs, reason: attemptResult.reason });
      }

      await sleepWithClientCheck(waitMs, res);

      if (!isClientConnected(res)) {
        logger.info({ event: 'client_disconnected', requestId, role, cycle, phase: 'backoff' });
        return;
      }

      // Resume after backoff
      logger.info({ event: 'retry_cycle_resumed', requestId, role, cycle, waitedMs: waitMs });

      // Advance backoff for next cycle
      currentBackoff = nextBackoff(currentBackoff, backoffMax, backoffMultiplier, jitterRatio);

      // Select first healthy model for new cycle
      currentModel = getFirstHealthy(chain) || chain[0];

      logger.info({ event: 'retry_cycle_started', requestId, role, cycle, model: currentModel });
    }

  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }
}

/**
 * Make one streaming attempt to upstream.
 *
 * bufferMode (default true): chunks accumulated in responseBuffer[] instead of
 * written directly to res. Caller flushes only on success — client never sees
 * partial content from a failed model. Fallback always gets original body/context.
 *
 * Returns { success, eventsReceived, ttfbMs, shouldFallback, reason,
 *           statusCode, errorBody, responseBuffer, didWriteToClient,
 *           bufferOverflow, messageStartSent, lastBlockIndex, blockOpen, messageStopSent }
 */
async function tryOneStreamAttempt({ res, provider, path, model, body, headers, role, timeoutMs, tracker, requestId, idleTimeoutMs, useCheckpoint, bufferMode = true }) {
  const controller = new AbortController();
  const totalTimeout = setTimeout(() => controller.abort(), timeoutMs);
  const streamStartTime = Date.now();

  let totalEvents = 0;
  let lastEventTime = Date.now();
  let ttfbMs = null;
  let idleTimer = null;
  let partialBuffer = ''; // Accumulate for checkpoint

  // ── Response buffer ────────────────────────────────────────────────────────
  // In bufferMode, all upstream chunks are stored here instead of forwarded.
  // On success, caller flushes to res. On failure, buffer is discarded and
  // fallback model receives the same original body (full context preserved).
  const responseBuffer = bufferMode ? [] : null;
  let didWriteToClient = false;                                   // true if chunks went directly to res
  const maxBufferBytes = config.streaming?.maxBufferBytes || 10 * 1024 * 1024; // 10 MB OOM guard
  let bufferedBytes = 0;
  let bufferOverflow = false; // switched to passthrough when buffer exceeded maxBufferBytes
  // Used to emit synthetic close events when mid-stream fallback is needed.
  // Without this, a fallback model sends another message_start before the
  // client has received message_stop → "Unexpected event order" in Amp CLI.
  const streamState = {
    messageStartSent: false, // true once message_start forwarded to client
    lastBlockIndex: -1,      // last content_block_start index seen
    blockOpen: false,         // true if content block opened but not closed
    messageStopSent: false,   // true once message_stop forwarded to client
  };

  function updateStreamState(chunk) {
    if (!streamState.messageStartSent &&
        (chunk.includes('"type":"message_start"') || chunk.includes('"type": "message_start"'))) {
      streamState.messageStartSent = true;
    }
    // Track content_block_start → extract index (may appear multiple times per chunk)
    const blockStartMatch = chunk.match(/"type"\s*:\s*"content_block_start"[^}]{0,200}"index"\s*:\s*(\d+)/);
    if (blockStartMatch) {
      streamState.lastBlockIndex = parseInt(blockStartMatch[1], 10);
      streamState.blockOpen = true;
    }
    if (chunk.includes('"type":"content_block_stop"') || chunk.includes('"type": "content_block_stop"')) {
      streamState.blockOpen = false;
    }
    if (!streamState.messageStopSent &&
        (chunk.includes('"type":"message_stop"') || chunk.includes('"type": "message_stop"'))) {
      streamState.messageStopSent = true;
    }
  }

  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      logger.warn({ event: 'stream_idle_timeout', requestId, role, model, idleTimeoutMs, eventsReceived: totalEvents });
      controller.abort();
    }, idleTimeoutMs);
  }

  /**
   * Route a chunk: buffer it (bufferMode) or write directly to res.
   * Auto-switches to passthrough if buffer exceeds maxBufferBytes (OOM guard).
   */
  function handleChunk(chunk) {
    updateStreamState(chunk);
    if (bufferMode && !bufferOverflow) {
      responseBuffer.push(chunk);
      bufferedBytes += chunk.length;
      if (bufferedBytes > maxBufferBytes) {
        bufferOverflow = true;
        logger.warn({ event: 'buffer_overflow_passthrough', requestId, role, model, bufferedBytes, maxBufferBytes });
        for (const c of responseBuffer) {
          if (isClientConnected(res)) { res.write(c); didWriteToClient = true; }
        }
        responseBuffer.length = 0;
        bufferedBytes = 0;
      }
    } else if (isClientConnected(res)) {
      res.write(chunk);
      didWriteToClient = true;
    }
  }

  /**
   * Detect safe semantic boundaries in SSE chunks.
   * Phase 1: simple detection of content_block_stop events.
   */
  function detectBoundary(chunk) {
    // Look for content_block_stop in the chunk
    if (chunk.includes('content_block_stop') || chunk.includes('"type":"content_block_stop"')) {
      return { type: 'content_block_stop', summary: 'Content block completed' };
    }
    // Look for message_stop
    if (chunk.includes('message_stop') || chunk.includes('"type":"message_stop"')) {
      return { type: 'message_stop', summary: 'Message completed' };
    }
    return null;
  }

  try {
    const { url, options } = buildUpstreamRequest({ provider, path, model, body, headers, stream: true, signal: controller.signal });

    tracker?.markTTFBStart();
    const upstream = await fetch(url, options);

    if (!upstream.ok) {
      const errorBody = await upstream.text().catch(() => '');
      const statusCode = upstream.status;
      const { shouldFallback, reason } = shouldTriggerFallback(statusCode, errorBody);
      logger.error({ event: 'upstream_http_error', requestId, role, model, statusCode, errorBody: errorBody.substring(0, 500), shouldFallback, fallbackReason: reason });
      return { success: false, shouldFallback, reason, statusCode, errorBody, eventsReceived: 0, ttfbMs: null, responseBuffer, didWriteToClient, bufferOverflow, ...streamState };
    }

    if (!upstream.body) throw new Error('No response body from upstream');

    resetIdleTimer();
    tracker?.markTTFB();
    ttfbMs = Date.now() - streamStartTime;

    const reader = upstream.body.getReader ? upstream.body.getReader() : null;

    if (reader) {
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        lastEventTime = Date.now();
        totalEvents++;
        resetIdleTimer();
        handleChunk(chunk); // buffer or passthrough depending on bufferMode

        // ── Checkpoint: accumulate partial text and detect boundaries ─────────
        if (useCheckpoint) {
          partialBuffer += chunk;
          const boundary = detectBoundary(chunk);
          if (boundary) {
            checkpointManager.saveBoundary(requestId, boundary);
            if (partialBuffer.length > 0) {
              checkpointManager.appendPartialText(requestId, partialBuffer);
              partialBuffer = '';
            }
          }
        }
      }
    } else {
      for await (const chunk of upstream.body) {
        lastEventTime = Date.now();
        totalEvents++;
        resetIdleTimer();
        const text = typeof chunk === 'string' ? chunk : chunk.toString();
        handleChunk(text); // buffer or passthrough depending on bufferMode

        // ── Checkpoint: accumulate partial text and detect boundaries ─────────
        if (useCheckpoint) {
          partialBuffer += text;
          const boundary = detectBoundary(text);
          if (boundary) {
            checkpointManager.saveBoundary(requestId, boundary);
            if (partialBuffer.length > 0) {
              checkpointManager.appendPartialText(requestId, partialBuffer);
              partialBuffer = '';
            }
          }
        }
      }
    }

    // Save any remaining partial text on success
    if (useCheckpoint && partialBuffer.length > 0) {
      checkpointManager.appendPartialText(requestId, partialBuffer);
    }

    return { success: true, eventsReceived: totalEvents, ttfbMs, shouldFallback: false, reason: null, responseBuffer, didWriteToClient, bufferOverflow, ...streamState };

  } catch (err) {
    const errorType = err.name || 'UnknownError';
    const { shouldFallback, reason } = shouldTriggerFallback(0, err.message, errorType);
    logger.error({
      event: 'stream_error', requestId, role, model,
      cause: err.name === 'AbortError' ? 'TIMEOUT' : err.code || err.message,
      eventsReceived: totalEvents, ttfbMs,
      totalMs: Date.now() - streamStartTime,
      shouldFallback, fallbackReason: reason,
    });
    // Save partial text on error too
    if (useCheckpoint && partialBuffer.length > 0) {
      checkpointManager.appendPartialText(requestId, partialBuffer);
    }
    return { success: false, shouldFallback, reason, statusCode: 0, errorBody: err.message, eventsReceived: totalEvents, ttfbMs, responseBuffer, didWriteToClient, bufferOverflow, ...streamState };
  } finally {
    clearTimeout(totalTimeout);
    if (idleTimer) clearTimeout(idleTimer);
  }
}

/**
 * Try the next model in fallback chain.
 * @param {object} params - Original stream parameters
 * @param {string} failedModel - Model that just failed
 * @param {Set<string>} failedModels - Set of all failed models
 * @param {string} reason - Failure reason
 * @param {number} [statusCode] - HTTP status code (0 for network errors)
 * @param {string} [errorBody] - Error response body
 */
async function tryFallback(params, failedModel, failedModels, reason, statusCode = 0, errorBody = '') {
  const { res, chain, tracker, role, path } = params;
  const requestId = tracker?.requestId || 'unknown';

  failedModels.add(failedModel);
  const nextModel = getNextFallback(chain, failedModel, failedModels);

  if (nextModel) {
    logger.warn({
      event: 'fallback_triggered',
      requestId,
      role,
      failedModel,
      nextModel,
      reason,
      attempt: failedModels.size + 1,
      path,
      streaming: true,
      statusCode,
    });

    return streamWithResilience({
      ...params,
      model: nextModel,
      failedModels,
    });
  }

  // All models exhausted
  logger.error({
    event: 'fallback_exhausted',
    requestId,
    role,
    chain,
    failedModels: [...failedModels],
    reason,
    path,
    streaming: true,
  });

  if (!res.headersSent) {
    res.status(502).json({
      type: 'error',
      error: {
        type: 'upstream_error',
        message: `All models failed. Last error: ${reason}`,
        models_tried: [...failedModels],
      },
    });
  } else if (!res.writableEnded) {
    // Already streaming — send error event then end
    res.write(`data: ${JSON.stringify({
      type: 'error',
      error: { type: 'upstream_error', message: `Stream failed: ${reason}` },
    })}\n\n`);
    res.end();
  }
}

/**
 * Proxy a non-streaming request with fallback support.
 * @param {object} params
 * @param {string} params.provider - Provider name
 * @param {string} params.path - API path
 * @param {string} params.model - Target model
 * @param {string[]} params.chain - Full fallback chain
 * @param {object} params.body - Request body
 * @param {object} params.headers - Original headers
 * @param {string} params.role - Detected role
 * @param {number} params.timeoutMs - Total timeout
 * @param {object} params.tracker - Request tracker instance
 * @param {Set<string>} [params.failedModels] - Models already tried
 * @returns {Promise<{ status: number, headers: object, body: string }>}
 */
async function proxyNonStreaming(params) {
  const { provider, path, model, chain, body, headers, role, timeoutMs, tracker, failedModels = new Set() } = params;
  const requestId = tracker?.requestId || 'unknown';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  logger.info({
    event: 'non_stream_start',
    requestId,
    role,
    model,
    provider,
    timeoutMs,
    attempt: failedModels.size + 1,
  });

  try {
    const { url, options } = buildUpstreamRequest({
      provider,
      path,
      model,
      body,
      headers,
      stream: false,
      signal: controller.signal,
    });

    tracker?.markTTFBStart();
    const upstream = await fetch(url, options);
    tracker?.markTTFB();

    const responseBody = await upstream.text();

    // Check for HTTP errors that should trigger fallback
    if (!upstream.ok) {
      const statusCode = upstream.status;
      const { shouldFallback, reason } = shouldTriggerFallback(statusCode, responseBody);

      logger.error({
        event: 'non_stream_http_error',
        requestId,
        role,
        model,
        provider,
        statusCode,
        errorBody: responseBody.substring(0, 500),
        shouldFallback,
        fallbackReason: reason,
        streaming: false,
      });

      if (shouldFallback) {
        markDown(model, reason);
        return await tryNonStreamingFallback(params, model, failedModels, reason, statusCode, responseBody);
      }

      // Non-retriable error — return as-is
      return {
        status: statusCode,
        headers: Object.fromEntries(upstream.headers.entries()),
        body: responseBody,
      };
    }

    tracker?.markComplete(1);

    logger.info({
      event: 'non_stream_complete',
      requestId,
      role,
      model,
      provider,
      status: upstream.status,
      durationMs: Date.now() - (tracker?.startTime || Date.now()),
    });

    return {
      status: upstream.status,
      headers: Object.fromEntries(upstream.headers.entries()),
      body: responseBody,
    };
  } catch (err) {
    const errorType = err.name || 'UnknownError';
    const { shouldFallback, reason } = shouldTriggerFallback(0, err.message, errorType);

    logger.error({
      event: 'non_stream_error',
      requestId,
      role,
      model,
      cause: err.message,
      shouldFallback,
      fallbackReason: reason,
      streaming: false,
    });

    if (shouldFallback) {
      markDown(model, reason);
      return await tryNonStreamingFallback(params, model, failedModels, reason, 0, err.message);
    }

    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Try the next model in fallback chain for non-streaming requests.
 * For checkpoint roles, supports retry-cycle semantics.
 */
async function tryNonStreamingFallback(params, failedModel, failedModels, reason, statusCode = 0, errorBody = '') {
  const { chain, tracker, role, path } = params;
  const requestId = tracker?.requestId || 'unknown';

  failedModels.add(failedModel);
  const nextModel = getNextFallback(chain, failedModel, failedModels);

  if (nextModel) {
    logger.warn({
      event: 'fallback_triggered',
      requestId,
      role,
      failedModel,
      nextModel,
      reason,
      attempt: failedModels.size + 1,
      path,
      streaming: false,
      statusCode,
    });

    return proxyNonStreaming({
      ...params,
      model: nextModel,
      failedModels,
    });
  }

  // ── Cycle exhausted — check if retry-cycle for checkpoint roles ─────────────
  const useCheckpoint = checkpointManager.isCheckpointRole(role);
  const retryForever = config.streamRetryForeverWhileConnected !== false;
  const backoffInitial = config.streamRetryBackoffInitialMs || 1000;
  const backoffMax = config.streamRetryBackoffMaxMs || 30000;

  if (useCheckpoint && retryForever) {
    // For checkpoint roles, attempt retry cycles
    let cycle = 1;
    let currentBackoff = backoffInitial;
    const startTime = Date.now();
    const maxTotalMs = config.streamMaxTotalRetryMs || 0;

    logger.warn({
      event: 'non_stream_retry_cycle_start',
      requestId, role, cycle,
      failedModels: [...failedModels],
    });

    while (true) {
      // Optional wall-clock cap
      if (maxTotalMs > 0 && Date.now() - startTime > maxTotalMs) {
        logger.error({ event: 'deterministic_stop', requestId, role, reason: 'max_retry_time_exceeded', maxTotalMs, streaming: false });
        break;
      }

      // Wait for recovery
      const nearestRecovery = getNearestRecoveryMs(chain);
      let waitMs = currentBackoff;
      if (nearestRecovery && nearestRecovery > Date.now()) {
        waitMs = Math.min(nearestRecovery - Date.now() + 1000, backoffMax);
      }

      logger.info({ event: 'non_stream_retry_wait', requestId, role, cycle, waitMs });

      await new Promise(resolve => setTimeout(resolve, waitMs));

      // Reset and try again
      failedModels.clear();
      const retryModel = getFirstHealthy(chain) || chain[0];

      if (!retryModel) {
        cycle++;
        currentBackoff = Math.min(currentBackoff * 2, backoffMax);
        continue;
      }

      logger.info({ event: 'non_stream_retry_attempt', requestId, role, cycle, model: retryModel });

      const retryResult = await proxyNonStreaming({
        ...params,
        model: retryModel,
        failedModels: new Set(),
      });

      if (retryResult.status < 500 && retryResult.status >= 200) {
        // Success or deterministic error
        return retryResult;
      }

      cycle++;
      currentBackoff = Math.min(currentBackoff * 2, backoffMax);
    }
  }

  // All models exhausted
  logger.error({
    event: 'fallback_exhausted',
    requestId,
    role,
    chain,
    failedModels: [...failedModels],
    reason,
    path,
    streaming: false,
  });

  // Build error response with checkpoint reference if available
  const errorResponse = {
    type: 'error',
    error: {
      type: 'upstream_error',
      message: `All models failed. Last error: ${reason}`,
      models_tried: [...failedModels],
    },
  };

  // Add checkpoint reference for checkpoint roles
  if (useCheckpoint && checkpointManager.loadSession(requestId)) {
    errorResponse.error.checkpoint_request_id = requestId;
    errorResponse.error.checkpoint_available = true;
  }

  // Return error response instead of throwing
  return {
    status: 502,
    headers: {},
    body: JSON.stringify(errorResponse),
  };
}

module.exports = { streamWithResilience, proxyNonStreaming };
