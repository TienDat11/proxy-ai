/**
 * AMP Proxy Router
 *
 * Two responsibilities:
 *
 * 1. INTERCEPT  POST /api/provider/:provider/v1/messages
 *               POST /api/provider/:provider/v1/responses
 *    `:provider` is the AI backend name AMP sends (openai, anthropic, google…).
 *    We IGNORE which provider AMP names — we always route to our configured
 *    upstream (Ramclouds or Gemini) based on the model name in the body.
 *    Role is inferred from body.model (e.g. "smart/claude-opus-4-6").
 *
 * 2. PASSTHROUGH everything else under /api/*
 *    → Forward straight to ampcode.com with AMP auth token intact.
 *    Auth split: AMP token for management routes; Ramclouds key for AI routes.
 */

const express = require('express');
const config  = require('../config');
const { detectRole }            = require('../core/role-detector');
const { resolveModel }          = require('../core/model-mapper');
const { getFirstHealthy }       = require('../core/fallback');
const { streamWithResilience,
        proxyNonStreaming }      = require('../core/stream-proxy');
const { isGeminiModel,
        geminiStream,
        geminiRequest }         = require('../core/gemini-provider');
const { optimizeRequest }       = require('../core/request-optimizer');
const RequestTracker            = require('../logging/request-tracker');
const logger                    = require('../logging/logger');

const router = express.Router();

// ─── Constants ────────────────────────────────────────────────────────────────

/** Base URL for AMP management API (all non-provider passthrough). */
function ampBaseUrl() {
  return (process.env.AMP_BASE_URL || config.ampBaseUrl || 'https://ampcode.com')
    .replace(/\/$/, '');
}

/** Passthrough timeout — 60 s cap so a slow ampcode.com doesn't hang the server. */
const PASSTHROUGH_TIMEOUT_MS = 60_000;

// ─── Route patterns ───────────────────────────────────────────────────────────

const PROVIDER_MESSAGES_RE  = /^\/api\/provider\/[^/]+\/v1\/messages$/;
const PROVIDER_RESPONSES_RE = /^\/api\/provider\/[^/]+\/v1\/responses$/;

// ─── Helper: passthrough a raw request to ampcode.com ────────────────────────

async function passthroughToAmp(req, res) {
  // Rebuild query string if present
  const qs = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
  const targetUrl = `${ampBaseUrl()}${req.path}${qs}`;

  logger.info({
    event: 'amp_passthrough',
    method: req.method,
    path:   req.path,
    target: targetUrl,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PASSTHROUGH_TIMEOUT_MS);

  try {
    const fetchOptions = {
      method:  req.method,
      headers: {},
      signal:  controller.signal,
    };

    // ── Auth: forward AMP token as-is (management routes authenticate with ampcode.com)
    if (req.headers['authorization']) {
      fetchOptions.headers['authorization'] = req.headers['authorization'];
    }
    if (req.headers['x-api-key']) {
      fetchOptions.headers['x-api-key'] = req.headers['x-api-key'];
    }

    // ── Body
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.body) {
      const bodyStr = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
      fetchOptions.headers['content-type'] = req.headers['content-type'] || 'application/json';
      fetchOptions.body = bodyStr;
    }

    // ── Forward safe headers (do NOT forward `host` — it must be ampcode.com's host)
    const forwardHeaders = [
      'anthropic-version', 'anthropic-beta',
      'accept', 'accept-encoding', 'user-agent',
      'x-request-id',
    ];
    for (const h of forwardHeaders) {
      if (req.headers[h]) fetchOptions.headers[h] = req.headers[h];
    }

    const upstream    = await fetch(targetUrl, fetchOptions);
    const contentType = upstream.headers.get('content-type') || '';

    if (contentType.includes('text/event-stream')) {
      res.writeHead(upstream.status, {
        'Content-Type':  'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection':    'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': heartbeat\n\n');
      }, 15_000);

      try {
        for await (const chunk of upstream.body) {
          if (!res.writableEnded) {
            res.write(typeof chunk === 'string' ? chunk : chunk.toString());
          }
        }
      } finally {
        clearInterval(heartbeat);
        if (!res.writableEnded) res.end();
      }
    } else {
      const body = await upstream.text();
      res.status(upstream.status);
      if (contentType) res.set('Content-Type', contentType);
      res.send(body);
    }
  } catch (err) {
    const isTimeout = err.name === 'AbortError';
    logger.error({
      event:   'amp_passthrough_error',
      path:    req.path,
      error:   err.message,
      timeout: isTimeout,
    });
    if (!res.headersSent) {
      res.status(isTimeout ? 504 : 502).json({
        error: { type: isTimeout ? 'gateway_timeout' : 'proxy_error', message: err.message },
      });
    }
  } finally {
    clearTimeout(timer);
  }
}

// ─── Middleware: route /api/* — passthrough vs. intercept ─────────────────────
// NOTE: router.all is registered first, but calls next() for AI provider routes.
// Express continues scanning the same router stack and finds the specific
// router.post handlers registered below. This is correct Express behaviour.

router.all('/api/*', (req, res, next) => {
  const p = req.path;

  // AI completion routes → fall through to dedicated handlers below
  if (PROVIDER_MESSAGES_RE.test(p) || PROVIDER_RESPONSES_RE.test(p)) {
    return next();
  }

  // Everything else → passthrough to ampcode.com
  return passthroughToAmp(req, res);
});

// ─── Intercept: POST /api/provider/:provider/v1/messages ─────────────────────

router.post('/api/provider/:provider/v1/messages', async (req, res) => {
  try {
    const body     = req.body;
    const modelStr = body?.model || '';
    const stream   = body?.stream !== false; // default true

    // 1. Detect role from body.model (e.g. "smart/claude-opus-4-6")
    const detected = detectRole(modelStr);

    // 2. Resolve fallback chain from amp-modes.json
    const { primaryModel, chain } = resolveModel(detected);

    // 3. First healthy model in chain
    const model = getFirstHealthy(chain) || primaryModel;

    // 4. Optimise request (prompt cache, thinking budget, per-role max_tokens)
    const optimizedBody = optimizeRequest({
      body:  { ...body, model: undefined }, // strip model — set explicitly downstream
      role:  detected.role,
      model,
    });

    // 5. Role timeout
    const timeoutMs = config.getTimeout(detected.role);

    // 6. Request tracker
    const tracker = new RequestTracker({
      role:           detected.role || 'unknown',
      modelRequested: modelStr,
      modelUsed:      model,
      provider:       isGeminiModel(model) ? 'gemini-cli' : 'ramclouds',
      streaming:      stream,
    });

    logger.info({
      event:         'amp_provider_intercept',
      requestId:     tracker.requestId,
      ampProvider:   req.params.provider, // informational only — we don't route by this
      role:          detected.role,
      incomingModel: modelStr,
      resolvedModel: model,
      chain,
      timeoutMs,
    });

    // 7. Route to the correct backend
    if (isGeminiModel(model)) {
      // ── Gemini CLI OAuth path
      if (stream) {
        await geminiStream({ res, model, body: optimizedBody, timeoutMs, tracker });
      } else {
        const response = await geminiRequest({ model, body: optimizedBody, timeoutMs });
        tracker.markComplete(1);
        res.json(response);
      }
    } else {
      // ── Ramclouds path — uses Ramclouds API key, NOT the AMP token
      const provider = config.getPrimaryProvider();
      if (!provider) {
        return res.status(503).json({
          type:  'error',
          error: { type: 'configuration_error', message: 'No provider configured' },
        });
      }
      tracker.provider = provider.name;

      if (stream) {
        await streamWithResilience({
          res,
          provider:  provider.name,
          path:      '/v1/messages',
          model,
          chain,
          body:      optimizedBody,
          headers:   req.headers,
          role:      detected.role,
          timeoutMs,
          tracker,
        });
      } else {
        const response = await proxyNonStreaming({
          provider:  provider.name,
          path:      '/v1/messages',
          model,
          body:      optimizedBody,
          headers:   req.headers,
          timeoutMs,
          tracker,
        });
        res.status(response.status);
        if (response.headers['content-type']) {
          res.set('Content-Type', response.headers['content-type']);
        }
        res.send(response.body);
      }
    }
  } catch (err) {
    logger.error({
      event: 'amp_provider_messages_error',
      error: err.message,
      stack: err.stack,
    });
    if (!res.headersSent) {
      res.status(500).json({
        type:  'error',
        error: { type: 'internal_error', message: err.message },
      });
    }
  }
});

// ─── Intercept: POST /api/provider/:provider/v1/responses ────────────────────
// OpenAI Responses API format → translate to Anthropic Messages, then reuse pipeline.

router.post('/api/provider/:provider/v1/responses', async (req, res) => {
  try {
    const body     = req.body;
    const modelStr = body?.model || '';
    const stream   = body?.stream !== false;

    const detected                = detectRole(modelStr);
    const { primaryModel, chain } = resolveModel(detected);
    const model                   = getFirstHealthy(chain) || primaryModel;

    // Translate Responses API format → Anthropic Messages format
    const anthropicBody = translateResponsesToAnthropic(body, model);
    const optimizedBody = optimizeRequest({
      body:  anthropicBody,
      role:  detected.role,
      model,
    });

    const timeoutMs = config.getTimeout(detected.role);
    const tracker   = new RequestTracker({
      role:           detected.role || 'unknown',
      modelRequested: modelStr,
      modelUsed:      model,
      provider:       isGeminiModel(model) ? 'gemini-cli' : 'ramclouds',
      streaming:      stream,
    });

    logger.info({
      event:         'amp_provider_responses_intercept',
      requestId:     tracker.requestId,
      ampProvider:   req.params.provider,
      role:          detected.role,
      incomingModel: modelStr,
      resolvedModel: model,
      chain,
      timeoutMs,
    });

    if (isGeminiModel(model)) {
      if (stream) {
        await geminiStream({ res, model, body: optimizedBody, timeoutMs, tracker });
      } else {
        const response = await geminiRequest({ model, body: optimizedBody, timeoutMs });
        tracker.markComplete(1);
        res.json(response);
      }
    } else {
      const provider = config.getPrimaryProvider();
      if (!provider) {
        return res.status(503).json({
          type:  'error',
          error: { type: 'configuration_error', message: 'No provider configured' },
        });
      }
      tracker.provider = provider.name;

      if (stream) {
        await streamWithResilience({
          res,
          provider:  provider.name,
          path:      '/v1/messages',
          model,
          chain,
          body:      optimizedBody,
          headers:   req.headers,
          role:      detected.role,
          timeoutMs,
          tracker,
        });
      } else {
        const response = await proxyNonStreaming({
          provider:  provider.name,
          path:      '/v1/messages',
          model,
          body:      optimizedBody,
          headers:   req.headers,
          timeoutMs,
          tracker,
        });
        res.status(response.status);
        if (response.headers['content-type']) {
          res.set('Content-Type', response.headers['content-type']);
        }
        res.send(response.body);
      }
    }
  } catch (err) {
    logger.error({
      event: 'amp_provider_responses_error',
      error: err.message,
      stack: err.stack,
    });
    if (!res.headersSent) {
      res.status(500).json({
        type:  'error',
        error: { type: 'internal_error', message: err.message },
      });
    }
  }
});

// ─── Format translation: OpenAI Responses API → Anthropic Messages API ────────

/**
 * Translate an OpenAI Responses API body to Anthropic Messages API format.
 * Responses API uses `input` (string or array) + `instructions`.
 * Messages API uses `messages` array + `system`.
 *
 * @param {object} body  - OpenAI Responses API request body
 * @param {string} model - Resolved model name (already set by caller)
 * @returns {object} Anthropic Messages API request body
 */
function translateResponsesToAnthropic(body, model) {
  const messages = [];

  if (typeof body.input === 'string') {
    messages.push({ role: 'user', content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item.role && item.content) {
        messages.push({
          role:    item.role === 'assistant' ? 'assistant' : 'user',
          content: item.content,
        });
      }
    }
  }

  return {
    model,
    messages,
    system:      body.instructions || undefined,
    max_tokens:  body.max_output_tokens || body.max_tokens || 8192,
    stream:      body.stream !== false,
    temperature: body.temperature,
    tools:       body.tools,
  };
}

module.exports = router;
