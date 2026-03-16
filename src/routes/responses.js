/**
 * Responses Route — /v1/responses (OpenAI Responses API)
 * Used by some Amp CLI modes.
 */
const express = require('express');
const config = require('../config');
const { detectRole } = require('../core/role-detector');
const { resolveModel } = require('../core/model-mapper');
const { getFirstHealthy } = require('../core/fallback');
const { streamWithResilience, proxyNonStreaming } = require('../core/stream-proxy');
const RequestTracker = require('../logging/request-tracker');
const logger = require('../logging/logger');

const router = express.Router();

router.post('/v1/responses', async (req, res) => {
  try {
    const body = req.body;
    const modelStr = body.model || '';
    const stream = body.stream !== false;

    const detected = detectRole(modelStr);
    const { primaryModel, chain } = resolveModel(detected);
    const model = getFirstHealthy(chain) || primaryModel;

    const provider = config.getPrimaryProvider();
    if (!provider) {
      return res.status(503).json({
        error: { message: 'No provider configured', type: 'configuration_error' },
      });
    }

    const timeoutMs = config.getTimeout(detected.role);

    const tracker = new RequestTracker({
      role: detected.role || 'unknown',
      modelRequested: modelStr,
      modelUsed: model,
      provider: provider.name,
      streaming: stream,
    });

    if (stream) {
      await streamWithResilience({
        res,
        provider: provider.name,
        path: '/v1/responses',
        model,
        chain,
        body: { ...body, model: undefined },
        headers: req.headers,
        role: detected.role,
        timeoutMs,
        tracker,
      });
    } else {
      const response = await proxyNonStreaming({
        provider: provider.name,
        path: '/v1/responses',
        model,
        body: { ...body, model: undefined },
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
  } catch (err) {
    logger.error({
      event: 'responses_route_error',
      error: err.message,
    });

    if (!res.headersSent) {
      res.status(500).json({
        error: { message: err.message, type: 'internal_error' },
      });
    }
  }
});

module.exports = router;
