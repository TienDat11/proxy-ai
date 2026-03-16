/**
 * Messages Route — /v1/messages (Anthropic Messages API)
 * Primary API format used by Amp CLI.
 *
 * Smart routing:
 * - Gemini models → Gemini CLI provider (OAuth, free quota)
 * - Other models → Ramclouds provider (API key)
 */
const express = require('express');
const config = require('../config');
const { detectRole } = require('../core/role-detector');
const { resolveModel } = require('../core/model-mapper');
const { getFirstHealthy } = require('../core/fallback');
const { streamWithResilience, proxyNonStreaming } = require('../core/stream-proxy');
const { isGeminiModel, geminiRequest, geminiStream } = require('../core/gemini-provider');
const { optimizeRequest } = require('../core/request-optimizer');
const RequestTracker = require('../logging/request-tracker');
const logger = require('../logging/logger');

const router = express.Router();

router.post('/v1/messages', async (req, res) => {
  try {
    const body = req.body;
    const modelStr = body.model || '';
    const stream = body.stream !== false; // default true

    // 1. Detect role from model name
    const detected = detectRole(modelStr);

    // 2. Resolve model chain
    const { primaryModel, chain } = resolveModel(detected);

    // 3. Get first healthy model
    const model = getFirstHealthy(chain) || primaryModel;

    // 4. Apply request optimizations (prompt caching, thinking budget, etc.)
    const optimizedBody = optimizeRequest({
      body: { ...body, model: undefined },
      role: detected.role,
      model,
    });

    // 5. Get timeout for role
    const timeoutMs = config.getTimeout(detected.role);

    // 6. Create request tracker
    // Propagate x-request-id from the client as parentRequestId so sub-agent/tool
    // calls can be correlated back to the originating oracle/librarian request.
    const tracker = new RequestTracker({
      role: detected.role || 'unknown',
      modelRequested: modelStr,
      modelUsed: model,
      provider: isGeminiModel(model) ? 'gemini-cli' : 'ramclouds',
      streaming: stream,
      parentRequestId: req.headers['x-request-id'] || null,
    });

    // 7. Route to correct provider
    if (isGeminiModel(model)) {
      // Route to Gemini CLI provider
      logger.info({
        event: 'route_to_gemini',
        requestId: tracker.requestId,
        role: detected.role,
        model,
      });

      if (stream) {
        await geminiStream({
          res,
          model,
          body: optimizedBody,
          timeoutMs,
          tracker,
        });
      } else {
        const response = await geminiRequest({
          model,
          body: optimizedBody,
          timeoutMs,
        });
        tracker.markComplete(1);
        res.json(response);
      }
    } else {
      // Route to Ramclouds/standard provider
      const provider = config.getPrimaryProvider();
      if (!provider) {
        return res.status(503).json({
          type: 'error',
          error: { type: 'configuration_error', message: 'No provider configured' },
        });
      }

      tracker.provider = provider.name;

      if (stream) {
        await streamWithResilience({
          res,
          provider: provider.name,
          path: '/v1/messages',
          model,
          chain,
          body: optimizedBody,
          headers: req.headers,
          role: detected.role,
          timeoutMs,
          tracker,
        });
      } else {
        const response = await proxyNonStreaming({
          provider: provider.name,
          path: '/v1/messages',
          model,
          body: optimizedBody,
          headers: req.headers,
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
      event: 'messages_route_error',
      error: err.message,
      stack: err.stack,
    });

    if (!res.headersSent) {
      res.status(500).json({
        type: 'error',
        error: { type: 'internal_error', message: err.message },
      });
    }
  }
});

module.exports = router;
