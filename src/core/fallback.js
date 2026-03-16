/**
 * Fallback Chain Manager
 * Tracks model health and manages provider fallback logic.
 *
 * FIX: Model lock cycle from error/log.md
 * Instead of retrying the same locked model, immediately skip to next in chain.
 *
 * MANDATORY FALLBACK COVERAGE:
 * - Trigger fallback on: 404 model_not_found, 429, 500-599, timeout, connection reset, abort
 * - Do NOT fallback on: deterministic 4xx (schema/input invalid)
 */

const logger = require('../logging/logger');

// Model health tracking — in-memory (pure JS, no native deps)
const modelHealth = new Map();

const HEALTH_DOWN_DURATION_MS = 2 * 60 * 1000; // 2 minutes
const HEALTH_CHECK_INTERVAL_MS = 30 * 1000; // 30 seconds

/**
 * Determine if an error should trigger fallback.
 * Retriable errors: model_not_found, rate limits, server errors, timeouts, network issues.
 * Non-retriable errors: deterministic 4xx (bad request, invalid schema, etc.)
 *
 * @param {number} statusCode - HTTP status code (0 for network errors)
 * @param {string} errorBody - Error response body or message
 * @param {string} errorType - Error type (e.g., 'AbortError', 'FetchError')
 * @returns {{ shouldFallback: boolean, reason: string }}
 */
function shouldTriggerFallback(statusCode, errorBody = '', errorType = '') {
  // Network errors (timeout, connection reset, abort)
  if (statusCode === 0 || errorType === 'AbortError' || errorType === 'FetchError') {
    return { shouldFallback: true, reason: 'network_error' };
  }

  // 404 with model_not_found — retriable
  if (statusCode === 404 && errorBody.includes('model_not_found')) {
    return { shouldFallback: true, reason: 'model_not_found' };
  }

  // 429 — rate limited, retriable
  if (statusCode === 429) {
    return { shouldFallback: true, reason: 'rate_limited' };
  }

  // 500-599 — server errors, retriable
  if (statusCode >= 500) {
    return { shouldFallback: true, reason: `server_error_${statusCode}` };
  }

  // 401/403 — auth errors, might be retriable with different credentials
  // For now, treat as non-retriable since we use same credentials
  if (statusCode === 401 || statusCode === 403) {
    return { shouldFallback: false, reason: 'auth_error' };
  }

  // Other 4xx — deterministic errors, do not retry
  if (statusCode >= 400 && statusCode < 500) {
    return { shouldFallback: false, reason: `client_error_${statusCode}` };
  }

  // Unknown — default to no fallback
  return { shouldFallback: false, reason: 'unknown' };
}

/**
 * Mark a model as down (failed).
 * @param {string} model - Model name
 * @param {string} reason - Failure reason
 */
function markDown(model, reason) {
  modelHealth.set(model, {
    status: 'down',
    downSince: Date.now(),
    reason,
    recoversAt: Date.now() + HEALTH_DOWN_DURATION_MS,
  });

  logger.warn({
    event: 'model_marked_down',
    model,
    reason,
    recoversAt: new Date(Date.now() + HEALTH_DOWN_DURATION_MS).toISOString(),
  });
}

/**
 * Check if a model is healthy (not marked down or recovered).
 * @param {string} model - Model name
 * @returns {boolean}
 */
function isHealthy(model) {
  const health = modelHealth.get(model);
  if (!health) return true;
  if (health.status === 'down' && Date.now() >= health.recoversAt) {
    // Auto-recover
    modelHealth.delete(model);
    logger.info({ event: 'model_recovered', model });
    return true;
  }
  return health.status !== 'down';
}

/**
 * Get healthy models from a chain, preserving order.
 * @param {string[]} chain - Model chain
 * @returns {string[]} Healthy models only
 */
function getHealthyChain(chain) {
  return chain.filter(m => isHealthy(m));
}

/**
 * Get first healthy model from chain.
 * @param {string[]} chain - Model chain
 * @returns {string|null}
 */
function getFirstHealthy(chain) {
  const healthy = getHealthyChain(chain);
  return healthy.length > 0 ? healthy[0] : null;
}

/**
 * Get health status summary.
 * @returns {object}
 */
function getHealthStatus() {
  const status = {};
  for (const [model, health] of modelHealth.entries()) {
    if (health.status === 'down' && Date.now() < health.recoversAt) {
      status[model] = {
        status: 'down',
        reason: health.reason,
        recoversIn: Math.ceil((health.recoversAt - Date.now()) / 1000) + 's',
      };
    }
  }
  return status;
}

/**
 * Clear all health records (for testing/reset).
 */
function clearHealth() {
  modelHealth.clear();
}

/**
 * Get the nearest recovery time across all currently-down models in the chain.
 * Returns null if no models are down, or the minimum recoversAt timestamp.
 * @param {string[]} chain
 * @returns {number|null} timestamp in ms, or null
 */
function getNearestRecoveryMs(chain) {
  let nearest = null;
  for (const model of chain) {
    const health = modelHealth.get(model);
    if (health && health.status === 'down' && health.recoversAt) {
      if (nearest === null || health.recoversAt < nearest) {
        nearest = health.recoversAt;
      }
    }
  }
  return nearest;
}

module.exports = {
  markDown,
  isHealthy,
  getHealthyChain,
  getFirstHealthy,
  getHealthStatus,
  clearHealth,
  shouldTriggerFallback,
  getNearestRecoveryMs,
};
