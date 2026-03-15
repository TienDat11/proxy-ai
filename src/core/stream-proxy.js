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
 * - Max 1 round through chain (no infinite retry)
 */

const { buildUpstreamRequest } = require('./provider');
const { getNextFallback } = require('./model-mapper');
const { shouldTriggerFallback, markDown } = require('./fallback');
const config = require('../config');
const logger = require('../logging/logger');

/**
 * Proxy a streaming SSE request to upstream with resilience.
 *
 * @param {object} params
 * @param {import('express').Response} params.res - Express response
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
 */
async function streamWithResilience(params) {
  const {
    res, provider, path, model, chain, body, headers,
    role, timeoutMs, tracker,
    failedModels = new Set(),
  } = params;

  // Config-driven stream settings
  const streamingConfig = config.streaming || {};
  const keepAliveMs = streamingConfig.keepAliveIntervalMs || 15000;
  const idleTimeoutMs = streamingConfig.idleTimeoutMs || 60000;
  const requestId = tracker?.requestId || 'unknown';

  logger.info({
    event: 'stream_start',
    requestId,
    role,
    model,
    provider,
    timeoutMs,
    attempt: failedModels.size + 1,
  });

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

  // Keep-alive heartbeat — prevents Cloudflare 524 timeout
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': heartbeat\n\n');
    }
  }, keepAliveMs);

  // Abort controller for total timeout
  const controller = new AbortController();
  const totalTimeout = setTimeout(() => {
    logger.warn({
      event: 'stream_total_timeout',
      requestId,
      role,
      model,
      timeoutMs,
    });
    controller.abort();
  }, timeoutMs);

  let totalEvents = 0;
  let lastEventTime = Date.now();
  let idleTimer = null;
  const streamStartTime = Date.now();
  let ttfbMs = null;
  let headersSentBeforeError = false;

  // Idle timeout — no data from upstream for too long
  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      logger.warn({
        event: 'stream_idle_timeout',
        requestId,
        role,
        model,
        idleTimeoutMs,
        eventsReceived: totalEvents,
        lastEventAge: Date.now() - lastEventTime,
      });
      controller.abort();
    }, idleTimeoutMs);
  }

  try {
    // Build upstream request
    const { url, options } = buildUpstreamRequest({
      provider,
      path,
      model,
      body,
      headers,
      stream: true,
      signal: controller.signal,
    });

    logger.debug({
      event: 'upstream_request',
      requestId,
      url,
      model,
    });

    tracker?.markTTFBStart();

    const upstream = await fetch(url, options);

    // Check for HTTP errors
    if (!upstream.ok) {
      const errorBody = await upstream.text().catch(() => '');
      const statusCode = upstream.status;

      // Determine if this error should trigger fallback
      const { shouldFallback, reason } = shouldTriggerFallback(statusCode, errorBody);

      logger.error({
        event: 'upstream_http_error',
        requestId,
        role,
        model,
        provider,
        statusCode,
        errorBody: errorBody.substring(0, 500),
        shouldFallback,
        fallbackReason: reason,
      });

      if (shouldFallback) {
        // Mark model as down for retriable errors
        markDown(model, reason);
        return await tryFallback(params, model, failedModels, reason, statusCode, errorBody);
      }

      // Non-retriable error — return error to client
      if (!res.headersSent) {
        return res.status(statusCode).send(errorBody);
      } else if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({
          type: 'error',
          error: { type: 'upstream_error', message: errorBody.substring(0, 200) },
        })}\n\n`);
        res.end();
      }
      return;
    }

    if (!upstream.body) {
      throw new Error('No response body from upstream');
    }

    // Start idle timer
    resetIdleTimer();
    tracker?.markTTFB();
    ttfbMs = Date.now() - streamStartTime;
    headersSentBeforeError = true; // Headers were sent successfully

    // Stream data through
    const reader = upstream.body.getReader
      ? upstream.body.getReader()
      : null;

    if (reader) {
      // Web Streams API (Node 18+)
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        lastEventTime = Date.now();
        totalEvents++;
        resetIdleTimer();

        if (!res.writableEnded) {
          res.write(chunk);
        }
      }
    } else {
      // Node.js Readable stream fallback
      for await (const chunk of upstream.body) {
        lastEventTime = Date.now();
        totalEvents++;
        resetIdleTimer();

        const text = typeof chunk === 'string' ? chunk : chunk.toString();
        if (!res.writableEnded) {
          res.write(text);
        }
      }
    }

    // Stream completed successfully
    if (!res.writableEnded) {
      res.end();
    }

    tracker?.markComplete(totalEvents);

    logger.info({
      event: 'stream_complete',
      requestId,
      role,
      model,
      provider,
      eventsReceived: totalEvents,
      ttfbMs,
      totalMs: Date.now() - streamStartTime,
      abortCause: null,
      fallbackTriggered: false,
    });

  } catch (err) {
    const isAbort = err.name === 'AbortError';
    const isTimeout = isAbort; // Our timeouts use abort

    // Determine if this error should trigger fallback
    const errorType = err.name || 'UnknownError';
    const { shouldFallback, reason } = shouldTriggerFallback(0, err.message, errorType);

    logger.error({
      event: 'stream_error',
      requestId,
      role,
      model,
      provider,
      cause: isTimeout ? 'TIMEOUT' : err.code || err.message,
      eventsReceived: totalEvents,
      ttfbMs,
      totalMs: Date.now() - streamStartTime,
      lastEventAge: Date.now() - lastEventTime,
      shouldFallback,
      fallbackReason: reason,
      streaming: true,
      headersSentBeforeError,
      abortCause: isTimeout ? 'timeout' : err.code || 'unknown',
    });

    if (shouldFallback) {
      markDown(model, reason);
      await tryFallback(params, model, failedModels, reason, 0, err.message);
    } else {
      // Non-retriable error
      if (!res.headersSent) {
        res.status(500).json({
          type: 'error',
          error: { type: 'internal_error', message: err.message },
        });
      } else if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({
          type: 'error',
          error: { type: 'internal_error', message: err.message },
        })}\n\n`);
        res.end();
      }
    }

  } finally {
    clearInterval(heartbeat);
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

  // Return error response instead of throwing
  return {
    status: 502,
    headers: {},
    body: JSON.stringify({
      type: 'error',
      error: {
        type: 'upstream_error',
        message: `All models failed. Last error: ${reason}`,
        models_tried: [...failedModels],
      },
    }),
  };
}

module.exports = { streamWithResilience, proxyNonStreaming };
