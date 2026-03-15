/**
 * Provider
 * Builds upstream requests to Ramclouds/Gemini with proper URL normalization.
 *
 * FIXES: /v1/v1/messages URL duplication from error/log.md
 * Root cause: baseUrl = "https://ramclouds.me/v1" + path = "/v1/messages" = "/v1/v1/messages"
 * Fix: Strip duplicate /v1 prefix when building URL
 *
 * SPEED: Uses HTTP keep-alive agents for connection reuse
 */

const config = require('../config');
const { getAgent } = require('./speed-optimizer');
const logger = require('../logging/logger');

/**
 * Normalize upstream URL — prevent path duplication.
 * If baseUrl ends with /v1 and path starts with /v1, strip the /v1 from path.
 * @param {string} baseUrl - Provider base URL
 * @param {string} path - API path (e.g., "/v1/messages")
 * @returns {string} Normalized full URL
 */
function buildUrl(baseUrl, path) {
  // Remove trailing slash from base
  const base = baseUrl.replace(/\/+$/, '');
  // Remove leading slash from path for joining
  const cleanPath = path.replace(/^\/+/, '');

  // FIX: Prevent /v1/v1 duplication
  // If base ends with /v1 and path starts with v1/, strip v1/ from path
  if (base.endsWith('/v1') && cleanPath.startsWith('v1/')) {
    return `${base}/${cleanPath.substring(3)}`;
  }
  // If base ends with /v1 and path is exactly "v1"
  if (base.endsWith('/v1') && cleanPath === 'v1') {
    return base;
  }

  return `${base}/${cleanPath}`;
}

/**
 * Build fetch options for upstream request.
 * @param {object} params
 * @param {string} params.provider - Provider name
 * @param {string} params.model - Target model name
 * @param {object} params.body - Request body
 * @param {object} params.headers - Original request headers
 * @param {boolean} params.stream - Whether to stream
 * @param {AbortSignal} [params.signal] - Abort signal
 * @returns {{ url: string, options: object }}
 */
function buildUpstreamRequest({ provider, path, model, body, headers, stream = true, signal }) {
  const providerConfig = config.providers[provider];
  if (!providerConfig) {
    throw new Error(`Unknown provider: ${provider}`);
  }

  const url = buildUrl(providerConfig.baseUrl, path);

  // Build request body with correct model
  const upstreamBody = { ...body, model, stream };

  // Build headers
  const upstreamHeaders = {
    'Content-Type': 'application/json',
    'Accept': stream ? 'text/event-stream' : 'application/json',
  };

  // Set auth header based on provider
  if (providerConfig.apiKey) {
    // Support both OpenAI-style and Anthropic-style auth
    upstreamHeaders['Authorization'] = `Bearer ${providerConfig.apiKey}`;
    upstreamHeaders['x-api-key'] = providerConfig.apiKey;
  }

  // Forward anthropic-specific headers
  if (headers['anthropic-version']) {
    upstreamHeaders['anthropic-version'] = headers['anthropic-version'];
  }
  if (headers['anthropic-beta']) {
    upstreamHeaders['anthropic-beta'] = headers['anthropic-beta'];
  }

  // Get optional agent for connection reuse (feature-flagged)
  const agent = config.enableKeepAlive && getAgent ? getAgent(url) : null;

  // Body size bucket for telemetry
  const bodySize = JSON.stringify(upstreamBody).length;
  const bodySizeBucket = bodySize < 1024 ? '<1KB' : bodySize < 10240 ? '1-10KB' : bodySize < 102400 ? '10-100KB' : '>100KB';

  // Log transport telemetry (debug level)
  logger.debug({
    event: 'upstream_request_built',
    targetHost: new URL(url).host,
    path,
    model,
    stream,
    bodySizeBucket,
    hasAgent: !!agent,
    provider,
  });

  return {
    url,
    options: {
      method: 'POST',
      headers: upstreamHeaders,
      body: JSON.stringify(upstreamBody),
      signal,
      ...(agent ? { agent } : {}),
    },
  };
}

module.exports = { buildUrl, buildUpstreamRequest };
