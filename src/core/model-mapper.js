/**
 * Model Mapper
 * Maps incoming role/model to actual upstream model with fallback chain.
 * Uses amp-modes.json "models" config.
 */

const config = require('../config');

/**
 * Get the model chain (primary + fallbacks) for a role/model key.
 * @param {string} key - Role/model key (e.g., "oracle/gpt-5.4")
 * @param {string} model - Raw model name without role
 * @returns {string[]} Array of models to try in order
 */
function getModelChain(key, model) {
  // Try exact key match first
  if (key && config.models[key]) {
    return config.models[key];
  }

  // Try partial match — find any key ending with the model
  for (const [k, chain] of Object.entries(config.models)) {
    if (k.endsWith(`/${model}`)) {
      return chain;
    }
  }

  // No mapping found — use the model as-is
  return [model];
}

/**
 * Get the next model in the fallback chain.
 * @param {string[]} chain - Model chain
 * @param {string} failedModel - Model that just failed
 * @param {Set<string>} [excludeModels] - Models to skip (already failed)
 * @returns {string|null} Next model to try, or null if exhausted
 */
function getNextFallback(chain, failedModel, excludeModels = new Set()) {
  const failedIndex = chain.indexOf(failedModel);
  const startIndex = failedIndex >= 0 ? failedIndex + 1 : 0;

  for (let i = startIndex; i < chain.length; i++) {
    if (!excludeModels.has(chain[i])) {
      return chain[i];
    }
  }
  return null;
}

/**
 * Resolve model for a request.
 * @param {{ role: string|null, model: string, key: string|null }} detected
 * @returns {{ primaryModel: string, fallbacks: string[], chain: string[] }}
 */
function resolveModel(detected) {
  const chain = getModelChain(detected.key, detected.model);
  return {
    primaryModel: chain[0],
    fallbacks: chain.slice(1),
    chain,
  };
}

module.exports = { getModelChain, getNextFallback, resolveModel };
