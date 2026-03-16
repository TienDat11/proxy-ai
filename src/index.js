/**
 * amp-turbo-proxy — Entry Point
 *
 * Lightweight proxy connecting Amp Code CLI to Ramclouds with:
 * - Role detection + model mapping
 * - SSE stream resilience (heartbeat, timeout, retry, fallback)
 * - Structured JSON logging
 * - Amp CLI login integration
 *
 * Fixes from error/log.md:
 * ✅ Cloudflare 524 timeout → SSE keep-alive heartbeat every 15s
 * ✅ /v1/v1/messages URL duplication → URL path normalization
 * ✅ Model lock cycle → Immediate fallback to next model
 * ✅ better-sqlite3 crash → Pure JS, zero native dependencies
 */

const express = require('express');
const config = require('./config');
const logger = require('./logging/logger');
const checkpointManager = require('./core/checkpoint-manager');

// Initialize logger
logger.init(config.logging);

// Initialize checkpoint manager
checkpointManager.init({
  enabled: config.enableCheckpoints,
  ttlMs: config.checkpointTtlMs,
  checkpointRoles: config.checkpointRoles,
  maxPartialBytes: config.checkpointMaxPartialBytes,
});

// Create Express app
const app = express();

// Body parsing
app.use(express.json({ limit: '50mb' }));
app.use(express.text({ type: 'text/*', limit: '50mb' }));

// Request logging middleware
app.use((req, res, next) => {
  const start = Date.now();

  // Log request
  logger.info({
    event: 'http_request',
    method: req.method,
    path: req.path,
    userAgent: req.headers['user-agent']?.substring(0, 100),
  });

  // Log response on finish
  res.on('finish', () => {
    logger.info({
      event: 'http_response',
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - start,
    });
  });

  next();
});

// CORS
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', '*');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// ====== ROUTES ======

// AMP provider proxy — intercepts /api/provider/* AI routes; passes through other /api/* to ampcode.com
app.use(require('./routes/amp-proxy'));

// Health check
app.use(require('./routes/health'));

// API routes — Anthropic Messages API (primary for Amp CLI)
app.use(require('./routes/messages'));

// API routes — OpenAI Chat Completions
app.use(require('./routes/completions'));

// API routes — OpenAI Responses API
app.use(require('./routes/responses'));

// API routes — Models list
app.use(require('./routes/models'));

// Amp CLI login flow
app.use(require('./routes/amp-login'));

// Dashboard UI
app.use(require('./routes/dashboard'));

// ====== CATCH-ALL PROXY ======
// Forward any unmatched /v1/* requests to upstream
app.all('/v1/*', async (req, res) => {
  const provider = config.getPrimaryProvider();
  if (!provider) {
    return res.status(503).json({ error: 'No provider configured' });
  }

  const { buildUrl } = require('./core/provider');
  const targetUrl = buildUrl(provider.baseUrl, req.path);

  logger.info({
    event: 'catch_all_proxy',
    method: req.method,
    path: req.path,
    targetUrl,
  });

  try {
    const fetchOptions = {
      method: req.method,
      headers: {
        'Content-Type': req.headers['content-type'] || 'application/json',
        'Authorization': `Bearer ${provider.apiKey}`,
        'x-api-key': provider.apiKey,
      },
    };

    // Forward anthropic headers
    if (req.headers['anthropic-version']) {
      fetchOptions.headers['anthropic-version'] = req.headers['anthropic-version'];
    }
    if (req.headers['anthropic-beta']) {
      fetchOptions.headers['anthropic-beta'] = req.headers['anthropic-beta'];
    }

    if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.body) {
      fetchOptions.body = typeof req.body === 'string'
        ? req.body
        : JSON.stringify(req.body);
    }

    const upstream = await fetch(targetUrl, fetchOptions);

    // Check if SSE stream
    const contentType = upstream.headers.get('content-type') || '';
    if (contentType.includes('text/event-stream')) {
      res.writeHead(upstream.status, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });

      // Keep-alive heartbeat
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': heartbeat\n\n');
      }, 15000);

      try {
        for await (const chunk of upstream.body) {
          if (!res.writableEnded) {
            res.write(typeof chunk === 'string' ? chunk : chunk.toString());
          }
        }
      } finally {
        clearInterval(heartbeat);
      }
      if (!res.writableEnded) res.end();
    } else {
      // Non-streaming — forward as-is
      const body = await upstream.text();
      res.status(upstream.status);
      res.set('Content-Type', contentType);
      res.send(body);
    }
  } catch (err) {
    logger.error({
      event: 'catch_all_error',
      path: req.path,
      error: err.message,
    });

    if (!res.headersSent) {
      res.status(502).json({
        error: { message: `Proxy error: ${err.message}`, type: 'proxy_error' },
      });
    }
  }
});

// ====== ERROR HANDLING ======
app.use((err, req, res, _next) => {
  logger.error({
    event: 'unhandled_error',
    error: err.message,
    stack: err.stack,
    path: req.path,
  });

  if (!res.headersSent) {
    res.status(500).json({
      error: { message: 'Internal proxy error', type: 'internal_error' },
    });
  }
});

// ====== START SERVER ======
const server = app.listen(config.port, config.host, () => {
  const providerList = config.getAllProviders().map(p => `${p.name} (priority=${p.priority})`).join(', ');

  console.log(`
╔══════════════════════════════════════════════════╗
║          amp-turbo-proxy v1.0.0                  ║
║──────────────────────────────────────────────────║
║  Server:    http://${config.host}:${config.port}              ║
║  Providers: ${providerList.padEnd(36)}║
║  Modes:     ${Object.keys(config.models).length} configured                        ║
║  Logging:   ${(config.logging.level || 'INFO').padEnd(36)}║
╚══════════════════════════════════════════════════╝
  `);

  logger.info({
    event: 'server_start',
    port: config.port,
    host: config.host,
    providers: config.getAllProviders().map(p => p.name),
    modelCount: Object.keys(config.models).length,
  });
});

// Graceful shutdown
process.on('SIGTERM', () => {
  logger.info({ event: 'server_shutdown', reason: 'SIGTERM' });
  server.close(() => process.exit(0));
});

process.on('SIGINT', () => {
  logger.info({ event: 'server_shutdown', reason: 'SIGINT' });
  server.close(() => process.exit(0));
});

module.exports = app;
