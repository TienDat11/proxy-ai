/**
 * Request Tracker
 * Tracks lifecycle of each request: start → TTFB → complete/error
 * Provides latency metrics for structured logging.
 */

const crypto = require('crypto');
const logger = require('./logger');

class RequestTracker {
  constructor({ role, modelRequested, modelUsed, provider, streaming = true, requestStartTime, parentRequestId }) {
    this.requestId = `req_${crypto.randomBytes(6).toString('hex')}`;
    this.role = role;
    this.modelRequested = modelRequested;
    this.modelUsed = modelUsed;
    this.provider = provider;
    this.streaming = streaming;
    // Parent request correlation: populated when a sub-agent/tool call originates from
    // an outer oracle/librarian request that forwarded x-request-id.
    this.parentRequestId = parentRequestId || null;

    // Allow caller to pass the true ingress start time (before queueing/dispatch),
    // so total latency metrics reflect end-to-end time consistently.
    this.startTime = requestStartTime || Date.now();
    this.ttfbStartTime = null;
    this.ttfbTime = null;
    this.endTime = null;
    this.eventsReceived = 0;
    this.status = 'pending';
    this.retries = 0;
    this.error = null;

    logger.info({
      event: 'request_start',
      requestId: this.requestId,
      ...(this.parentRequestId ? { parentRequestId: this.parentRequestId } : {}),
      role: this.role,
      modelRequested: this.modelRequested,
      modelUsed: this.modelUsed,
      provider: this.provider,
      streaming: this.streaming,
    });
  }

  markTTFBStart() {
    this.ttfbStartTime = Date.now();
  }

  markTTFB() {
    this.ttfbTime = Date.now();
  }

  markRetry() {
    this.retries++;
  }

  updateModel(newModel) {
    this.modelUsed = newModel;
  }

  markComplete(eventsReceived = 0) {
    this.endTime = Date.now();
    this.eventsReceived = eventsReceived;
    this.status = 'success';

    recordStats(this);

    logger.info({
      event: 'request_complete',
      requestId: this.requestId,
      ...(this.parentRequestId ? { parentRequestId: this.parentRequestId } : {}),
      role: this.role,
      modelRequested: this.modelRequested,
      modelUsed: this.modelUsed,
      provider: this.provider,
      latency: {
        ttft: this.ttfbTime && this.ttfbStartTime
          ? this.ttfbTime - this.ttfbStartTime
          : null,
        total: this.endTime - this.startTime,
      },
      streaming: this.streaming,
      retries: this.retries,
      eventsReceived: this.eventsReceived,
      status: this.status,
    });
  }

  markError(error) {
    this.endTime = Date.now();
    this.status = 'error';
    this.error = error;

    recordStats(this);

    logger.error({
      event: 'request_error',
      requestId: this.requestId,
      ...(this.parentRequestId ? { parentRequestId: this.parentRequestId } : {}),
      role: this.role,
      modelRequested: this.modelRequested,
      modelUsed: this.modelUsed,
      provider: this.provider,
      latency: {
        total: this.endTime - this.startTime,
      },
      retries: this.retries,
      error: typeof error === 'string' ? error : error?.message || 'Unknown',
      status: this.status,
    });
  }

  toJSON() {
    return {
      requestId: this.requestId,
      role: this.role,
      modelRequested: this.modelRequested,
      modelUsed: this.modelUsed,
      provider: this.provider,
      status: this.status,
      latency: {
        ttft: this.ttfbTime && this.ttfbStartTime
          ? this.ttfbTime - this.ttfbStartTime
          : null,
        total: this.endTime ? this.endTime - this.startTime : Date.now() - this.startTime,
      },
      retries: this.retries,
      eventsReceived: this.eventsReceived,
    };
  }
}

// Global request stats tracker
const globalStats = {
  totalRequests: 0,
  successfulRequests: 0,
  failedRequests: 0,
  totalLatencyMs: 0,
  byRole: {},
  byProvider: {},
  byModel: {},
  startedAt: Date.now(),
};

/**
 * Record completed request stats.
 * @param {RequestTracker} tracker
 */
function recordStats(tracker) {
  globalStats.totalRequests++;

  if (tracker.status === 'success') {
    globalStats.successfulRequests++;
  } else {
    globalStats.failedRequests++;
  }

  const latency = tracker.endTime ? tracker.endTime - tracker.startTime : 0;
  globalStats.totalLatencyMs += latency;

  // By role
  const role = tracker.role || 'unknown';
  if (!globalStats.byRole[role]) {
    globalStats.byRole[role] = { total: 0, success: 0, failed: 0, avgLatencyMs: 0, totalLatencyMs: 0 };
  }
  globalStats.byRole[role].total++;
  globalStats.byRole[role].totalLatencyMs += latency;
  globalStats.byRole[role].avgLatencyMs = Math.round(globalStats.byRole[role].totalLatencyMs / globalStats.byRole[role].total);
  if (tracker.status === 'success') globalStats.byRole[role].success++;
  else globalStats.byRole[role].failed++;

  // By provider
  const provider = tracker.provider || 'unknown';
  if (!globalStats.byProvider[provider]) {
    globalStats.byProvider[provider] = { total: 0, success: 0, failed: 0 };
  }
  globalStats.byProvider[provider].total++;
  if (tracker.status === 'success') globalStats.byProvider[provider].success++;
  else globalStats.byProvider[provider].failed++;

  // By model
  const model = tracker.modelUsed || 'unknown';
  if (!globalStats.byModel[model]) {
    globalStats.byModel[model] = { total: 0, success: 0, failed: 0 };
  }
  globalStats.byModel[model].total++;
  if (tracker.status === 'success') globalStats.byModel[model].success++;
  else globalStats.byModel[model].failed++;
}

/**
 * Get global request stats.
 * @returns {object}
 */
function getStats() {
  return {
    ...globalStats,
    avgLatencyMs: globalStats.totalRequests > 0
      ? Math.round(globalStats.totalLatencyMs / globalStats.totalRequests)
      : 0,
    uptimeMs: Date.now() - globalStats.startedAt,
  };
}

module.exports = RequestTracker;
module.exports.getStats = getStats;
module.exports.recordStats = recordStats;
