/**
 * Model Discovery
 *
 * Fetches available models from each provider and merges with local config.
 * Supports:
 * - Ramclouds (/v1/models)
 * - Gemini CLI (Google API)
 * - Any OpenAI-compatible provider
 */

const config = require('../config');
const logger = require('../logging/logger');

// Cache for discovered models
let discoveryCache = {
  models: [],
  providers: {},
  lastUpdated: null,
  ttl: 5 * 60 * 1000, // 5 minutes
};

/**
 * Fetch models from an OpenAI-compatible provider.
 * @param {object} provider - Provider config {name, baseUrl, apiKey}
 * @returns {Promise<object[]>}
 */
async function fetchModelsFromProvider(provider) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    // Normalize base URL
    let baseUrl = provider.baseUrl.replace(/\/+$/, '');
    if (!baseUrl.endsWith('/v1')) {
      baseUrl += '/v1';
    }

    const resp = await fetch(`${baseUrl}/models`, {
      headers: {
        'Authorization': `Bearer ${provider.apiKey}`,
        'x-api-key': provider.apiKey,
      },
      signal: controller.signal,
    });

    if (!resp.ok) {
      logger.warn({
        event: 'model_discovery_http_error',
        provider: provider.name,
        status: resp.status,
      });
      return [];
    }

    const data = await resp.json();

    // OpenAI format: { data: [{id, ...}, ...] }
    // Some providers: { models: [...] }
    const models = data.data || data.models || [];

    return models.map(m => ({
      id: m.id || m.name || '',
      provider: provider.name,
      owned_by: m.owned_by || provider.name,
      created: m.created || null,
      object: 'model',
    })).filter(m => m.id);
  } catch (err) {
    logger.warn({
      event: 'model_discovery_error',
      provider: provider.name,
      error: err.message,
    });
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch models from a custom URL.
 * @param {string} url - Full URL to fetch models from
 * @returns {Promise<object[]>}
 */
async function fetchModelsFromUrl(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) return [];

    const data = await resp.json();
    const models = data.data || data.models || [];

    return models.map(m => ({
      id: m.id || m.name || '',
      provider: 'custom',
      owned_by: m.owned_by || 'custom',
      created: m.created || null,
      object: 'model',
    })).filter(m => m.id);
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Discover all available models from all providers.
 * @param {boolean} [force=false] - Force refresh, bypass cache
 * @returns {Promise<object>}
 */
async function discoverAllModels(force = false) {
  // Check cache
  if (!force && discoveryCache.lastUpdated &&
      Date.now() - discoveryCache.lastUpdated < discoveryCache.ttl) {
    return discoveryCache;
  }

  const providers = config.getAllProviders();
  const allModels = [];
  const providerStatus = {};

  // Fetch from all providers in parallel
  const fetchPromises = providers.map(async (provider) => {
    const startTime = Date.now();
    const models = await fetchModelsFromProvider(provider);
    const latencyMs = Date.now() - startTime;

    providerStatus[provider.name] = {
      available: models.length > 0,
      modelCount: models.length,
      latencyMs,
      priority: provider.priority,
    };

    return models;
  });

  // Try Gemini CLI discovery
  const geminiPromise = (async () => {
    try {
      const { discoverGeminiModels, hasGeminiCredentials } = require('../core/gemini-provider');
      if (hasGeminiCredentials()) {
        const models = await discoverGeminiModels();
        providerStatus['gemini-cli'] = {
          available: true,
          modelCount: models.length,
          latencyMs: 0,
          priority: 2,
        };
        return models.map(id => ({
          id,
          provider: 'gemini-cli',
          owned_by: 'google',
          object: 'model',
        }));
      }
    } catch {
      // Gemini CLI not available
    }
    return [];
  })();

  const results = await Promise.allSettled([...fetchPromises, geminiPromise]);

  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) {
      allModels.push(...result.value);
    }
  }

  // Deduplicate by model ID
  const seen = new Set();
  const uniqueModels = allModels.filter(m => {
    if (seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });

  // Add locally configured models that might not be in discovery
  const configuredModels = new Set();
  for (const chain of Object.values(config.models)) {
    for (const model of chain) {
      configuredModels.add(model);
    }
  }

  for (const modelId of configuredModels) {
    if (!seen.has(modelId)) {
      uniqueModels.push({
        id: modelId,
        provider: 'configured',
        owned_by: 'config',
        object: 'model',
      });
    }
  }

  // Update cache
  discoveryCache = {
    models: uniqueModels,
    providers: providerStatus,
    modeMapping: config.models,
    lastUpdated: Date.now(),
    ttl: discoveryCache.ttl,
  };

  logger.info({
    event: 'model_discovery_complete',
    totalModels: uniqueModels.length,
    providers: Object.keys(providerStatus),
  });

  return discoveryCache;
}

/**
 * Get model discovery cache.
 */
function getDiscoveryCache() {
  return discoveryCache;
}

module.exports = {
  fetchModelsFromProvider,
  fetchModelsFromUrl,
  discoverAllModels,
  getDiscoveryCache,
};
