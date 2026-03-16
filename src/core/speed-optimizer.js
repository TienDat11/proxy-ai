/**
 * Speed Optimizer
 *
 * Request speed optimizations:
 * 1. HTTP Agent with keep-alive (connection pooling)
 * 2. DNS caching
 * 3. Request pipelining
 * 4. Parallel provider health checks
 * 5. Smart timeout management
 */

const http = require('http');
const https = require('https');
const dns = require('dns');
const { Agent: UndiciAgent } = require('undici');
const logger = require('../logging/logger');

// ====== HTTP KEEP-ALIVE AGENTS ======
// Reuse TCP connections instead of creating new ones each request
const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 50,         // Max concurrent connections per host
  maxFreeSockets: 10,     // Keep idle connections ready
  timeout: 120000,
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 50,
  maxFreeSockets: 10,
  timeout: 120000,
});

// ====== DNS CACHING ======
// Cache DNS lookups to avoid repeated resolution
const dnsCache = new Map();
const DNS_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Override dns.lookup for caching
const originalLookup = dns.lookup;
dns.lookup = function cachedLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }

  const cacheKey = `${hostname}:${JSON.stringify(options)}`;
  const cached = dnsCache.get(cacheKey);

  if (cached && Date.now() - cached.timestamp < DNS_TTL_MS) {
    return callback(null, cached.address, cached.family);
  }

  originalLookup.call(dns, hostname, options, (err, address, family) => {
    if (!err) {
      dnsCache.set(cacheKey, { address, family, timestamp: Date.now() });
    }
    callback(err, address, family);
  });
};

// ====== PROVIDER RACING ======
// Race multiple providers and use the first response

/**
 * Race requests to multiple providers.
 * Returns the first successful response.
 *
 * @param {Array<{url: string, options: object, name: string}>} requests
 * @param {number} timeoutMs
 * @returns {Promise<{response: Response, provider: string}>}
 */
async function raceProviders(requests, timeoutMs = 30000) {
  if (requests.length === 0) {
    throw new Error('No providers to race');
  }

  if (requests.length === 1) {
    const resp = await fetch(requests[0].url, requests[0].options);
    return { response: resp, provider: requests[0].name };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const result = await Promise.any(
      requests.map(async (req) => {
        try {
          const options = {
            ...req.options,
            signal: controller.signal,
          };
          const resp = await fetch(req.url, options);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          return { response: resp, provider: req.name };
        } catch (err) {
          if (err.name === 'AbortError') throw err;
          throw err;
        }
      })
    );

    // Cancel other requests
    controller.abort();
    return result;
  } catch (err) {
    throw new Error(`All providers failed: ${err.message}`);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Perform parallel health checks on all providers.
 * @param {Array<{name: string, baseUrl: string, apiKey: string}>} providers
 * @returns {Promise<object>}
 */
async function parallelHealthChecks(providers) {
  const results = {};

  const checks = providers.map(async (provider) => {
    const startTime = Date.now();
    try {
      let url = provider.baseUrl.replace(/\/+$/, '');
      if (!url.endsWith('/v1')) url += '/v1';

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);

      try {
        const resp = await fetch(`${url}/models`, {
          headers: {
            'Authorization': `Bearer ${provider.apiKey}`,
            'x-api-key': provider.apiKey,
          },
          signal: controller.signal,
        });

        results[provider.name] = {
          status: resp.ok ? 'healthy' : 'degraded',
          statusCode: resp.status,
          latencyMs: Date.now() - startTime,
        };
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      results[provider.name] = {
        status: 'down',
        error: err.message,
        latencyMs: Date.now() - startTime,
      };
    }
  });

  await Promise.allSettled(checks);
  return results;
}

/**
 * Get the HTTP(S) agent for a URL.
 * @param {string} url
 * @returns {http.Agent|https.Agent}
 */
function getAgent(url) {
  return url.startsWith('https') ? httpsAgent : httpAgent;
}

/**
 * Get speed optimization stats.
 * @returns {object}
 */
function getSpeedStats() {
  return {
    httpKeepAlive: {
      freeSockets: Object.keys(httpAgent.freeSockets || {}).length,
      sockets: Object.keys(httpAgent.sockets || {}).length,
    },
    httpsKeepAlive: {
      freeSockets: Object.keys(httpsAgent.freeSockets || {}).length,
      sockets: Object.keys(httpsAgent.sockets || {}).length,
    },
    dnsCache: {
      entries: dnsCache.size,
    },
  };
}

// Cleanup DNS cache periodically
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of dnsCache) {
    if (now - val.timestamp > DNS_TTL_MS) {
      dnsCache.delete(key);
    }
  }
}, DNS_TTL_MS);

module.exports = {
  httpAgent,
  httpsAgent,
  getAgent,
  raceProviders,
  parallelHealthChecks,
  getSpeedStats,
};
