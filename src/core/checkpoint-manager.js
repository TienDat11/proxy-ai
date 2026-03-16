/**
 * Checkpoint Manager
 * Persists partial state for long-running roles (librarian, oracle, deep).
 *
 * Phase 1: In-memory TTL storage.
 * Phase 2: Can swap in Redis without changing route logic.
 */

const logger = require('../logging/logger');

// In-memory session store with TTL
const sessions = new Map();
const boundaries = new Map();

// Config defaults (can be overridden via config.js)
let config = {
  enabled: true,
  ttlMs: 60 * 60 * 1000, // 1 hour default
  checkpointRoles: ['librarian', 'oracle', 'deep'],
  maxPartialBytes: 256 * 1024, // 256KB max partial text
};

// TTL cleanup interval
let cleanupInterval = null;

/**
 * Initialize checkpoint manager with config.
 * @param {object} opts - Configuration options
 */
function init(opts = {}) {
  config = { ...config, ...opts };

  // Start TTL cleanup
  if (cleanupInterval) clearInterval(cleanupInterval);
  cleanupInterval = setInterval(cleanupExpired, 60 * 1000); // every minute

  logger.info({
    event: 'checkpoint_manager_init',
    enabled: config.enabled,
    ttlMs: config.ttlMs,
    roles: config.checkpointRoles,
  });
}

/**
 * Check if a role should be checkpointed.
 * @param {string} role
 * @returns {boolean}
 */
function isCheckpointRole(role) {
  return config.enabled && config.checkpointRoles.includes(role);
}

/**
 * Create a new checkpoint session.
 * @param {object} meta - Session metadata
 * @returns {object} Session object
 */
function createSession(meta) {
  const { requestId, role, path, chain, model } = meta;

  const session = {
    requestId,
    role,
    path,
    chain: chain || [],
    modelsTried: [],
    currentModel: model || null,
    attempt: 0,
    cycle: 0,
    status: 'active',
    lastCompletedBoundary: null,
    partialText: '',
    lastError: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    expiresAt: Date.now() + config.ttlMs,
  };

  sessions.set(requestId, session);
  boundaries.set(requestId, []);

  logger.info({
    event: 'checkpoint_created',
    requestId,
    role,
    path,
    model,
  });

  return session;
}

/**
 * Update a session with new data.
 * @param {string} requestId
 * @param {object} patch - Fields to update
 */
function updateSession(requestId, patch) {
  const session = sessions.get(requestId);
  if (!session) return;

  Object.assign(session, patch, {
    updatedAt: Date.now(),
    expiresAt: Date.now() + config.ttlMs,
  });

  logger.debug({
    event: 'checkpoint_session_updated',
    requestId,
    patch: Object.keys(patch),
  });
}

/**
 * Append an event to session history.
 * @param {string} requestId
 * @param {object} event - Event object with type, timestamp, data
 */
function appendEvent(requestId, event) {
  const session = sessions.get(requestId);
  if (!session) return;

  const eventList = boundaries.get(requestId) || [];
  eventList.push({
    ...event,
    timestamp: event.timestamp || Date.now(),
  });

  // Keep only last 100 events
  if (eventList.length > 100) {
    eventList.splice(0, eventList.length - 100);
  }

  boundaries.set(requestId, eventList);
}

/**
 * Save a semantic boundary (completed content block, tool result, etc.).
 * @param {string} requestId
 * @param {object} boundary - Boundary object
 */
function saveBoundary(requestId, boundary) {
  const session = sessions.get(requestId);
  if (!session) return;

  const boundaryList = boundaries.get(requestId) || [];
  const boundaryEntry = {
    boundaryId: `bnd_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
    type: boundary.type || 'unknown',
    sequence: boundaryList.length,
    summary: boundary.summary || null,
    dataRef: boundary.dataRef || null,
    committedAt: Date.now(),
  };

  boundaryList.push(boundaryEntry);
  session.lastCompletedBoundary = boundaryEntry.boundaryId;
  session.updatedAt = Date.now();

  logger.info({
    event: 'checkpoint_boundary_saved',
    requestId,
    boundaryId: boundaryEntry.boundaryId,
    type: boundaryEntry.type,
    sequence: boundaryEntry.sequence,
  });
}

/**
 * Append partial text to the session.
 * @param {string} requestId
 * @param {string} textChunk
 */
function appendPartialText(requestId, textChunk) {
  const session = sessions.get(requestId);
  if (!session) return;

  // Enforce max size
  const newLength = session.partialText.length + textChunk.length;
  if (newLength > config.maxPartialBytes) {
    // Truncate oldest to make room
    const excess = newLength - config.maxPartialBytes;
    session.partialText = session.partialText.slice(excess) + textChunk;
  } else {
    session.partialText += textChunk;
  }

  session.updatedAt = Date.now();

  logger.debug({
    event: 'checkpoint_partial_updated',
    requestId,
    textLength: session.partialText.length,
    chunkLength: textChunk.length,
  });
}

/**
 * Get partial state for a session.
 * @param {string} requestId
 * @returns {object|null} Partial state or null
 */
function getPartialState(requestId) {
  const session = sessions.get(requestId);
  const boundaryList = boundaries.get(requestId);

  if (!session) return null;

  return {
    requestId: session.requestId,
    role: session.role,
    status: session.status,
    modelsTried: session.modelsTried,
    currentModel: session.currentModel,
    attempt: session.attempt,
    cycle: session.cycle,
    lastCompletedBoundary: session.lastCompletedBoundary,
    partialTextLength: session.partialText.length,
    partialText: session.partialText,
    boundaries: boundaryList || [],
    lastError: session.lastError,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

/**
 * Mark session as complete.
 * @param {string} requestId
 * @param {object} patch - Optional final data
 */
function completeSession(requestId, patch = {}) {
  const session = sessions.get(requestId);
  if (!session) return;

  session.status = 'completed';
  session.updatedAt = Date.now();
  Object.assign(session, patch);

  logger.info({
    event: 'checkpoint_completed',
    requestId,
    role: session.role,
    modelsTried: session.modelsTried,
    boundariesCount: (boundaries.get(requestId) || []).length,
    partialTextLength: session.partialText.length,
  });
}

/**
 * Mark session as failed.
 * @param {string} requestId
 * @param {object} patch - Error info
 */
function failSession(requestId, patch = {}) {
  const session = sessions.get(requestId);
  if (!session) return;

  session.status = 'failed';
  session.updatedAt = Date.now();
  Object.assign(session, patch);

  logger.warn({
    event: 'checkpoint_failed',
    requestId,
    role: session.role,
    error: patch.error || patch.lastError,
    partialTextLength: session.partialText.length,
  });
}

/**
 * Delete a session (cleanup).
 * @param {string} requestId
 */
function deleteSession(requestId) {
  sessions.delete(requestId);
  boundaries.delete(requestId);
}

/**
 * Load a session by requestId.
 * @param {string} requestId
 * @returns {object|null}
 */
function loadSession(requestId) {
  return sessions.get(requestId) || null;
}

/**
 * Cleanup expired sessions.
 */
function cleanupExpired() {
  const now = Date.now();
  let cleaned = 0;

  for (const [requestId, session] of sessions.entries()) {
    if (session.expiresAt && session.expiresAt < now) {
      sessions.delete(requestId);
      boundaries.delete(requestId);
      cleaned++;
    }
  }

  if (cleaned > 0) {
    logger.info({
      event: 'checkpoint_cleanup',
      cleanedCount: cleaned,
      remainingCount: sessions.size,
    });
  }
}

/**
 * Get stats about checkpoint storage.
 * @returns {object}
 */
function getStats() {
  return {
    enabled: config.enabled,
    sessionCount: sessions.size,
    roles: config.checkpointRoles,
  };
}

module.exports = {
  init,
  isCheckpointRole,
  createSession,
  updateSession,
  appendEvent,
  saveBoundary,
  appendPartialText,
  getPartialState,
  completeSession,
  failSession,
  deleteSession,
  loadSession,
  getStats,
};