const path = require('path');
const fs = require('fs');

// Load .env if present
try {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
} catch (e) {
  // dotenv is optional in production
}

// Load amp-modes.json
const modesPath = path.join(__dirname, '..', 'amp-modes.json');
let modes = {};
try {
  modes = JSON.parse(fs.readFileSync(modesPath, 'utf8'));
} catch (e) {
  console.error(`[CONFIG] Failed to load amp-modes.json: ${e.message}`);
  process.exit(1);
}

// Resolve env vars in provider config
function resolveEnvVars(obj) {
  if (typeof obj === 'string') {
    return obj.replace(/\$\{(\w+)\}/g, (_, key) => process.env[key] || '');
  }
  if (typeof obj === 'object' && obj !== null) {
    const result = Array.isArray(obj) ? [] : {};
    for (const [k, v] of Object.entries(obj)) {
      result[k] = resolveEnvVars(v);
    }
    return result;
  }
  return obj;
}

const providers = resolveEnvVars(modes.providers || {});

const config = {
  // Server
  port: parseInt(process.env.PORT || '8080', 10),
  host: process.env.HOST || '0.0.0.0',

  // Models & roles
  models: modes.models || {},
  timeouts: modes.timeouts || {},
  streaming: modes.streaming || {
    keepAliveIntervalMs: 15000,
    maxRetries: 1,
    retryDelayMs: 1000,
    idleTimeoutMs: 60000,
  },

  // Providers (resolved with env vars)
  providers,

  // Logging
  logging: modes.logging || {
    level: process.env.LOG_LEVEL || 'INFO',
    file: process.env.LOG_DIR ? path.join(process.env.LOG_DIR, 'proxy.log') : './logs/proxy.log',
    console: true,
  },

  // Amp CLI
  ampBaseUrl: process.env.AMP_BASE_URL || 'https://ampcode.com',
  ampApiKey: process.env.AMP_API_KEY || '',

  // Advanced
  thinkingBudget: parseInt(process.env.THINKING_BUDGET || '4096', 10),
  defaultModel: process.env.DEFAULT_MODEL || 'claude-opus-4-6',

  // Transport optimization feature flags
  enableKeepAlive: process.env.ENABLE_KEEP_ALIVE !== 'false', // default true
  enableDnsCache: process.env.ENABLE_DNS_CACHE !== 'false',   // default true

  // ── Passthrough config ────────────────────────────────────────────────────────
  ampPassthroughTimeoutMs: parseInt(process.env.AMP_PASSTHROUGH_TIMEOUT_MS || '180000', 10),
  ampPassthroughThreadTimeoutMs: parseInt(process.env.AMP_PASSTHROUGH_THREAD_TIMEOUT_MS || '600000', 10),
  ampPassthroughForwardCookies: process.env.AMP_PASSTHROUGH_FORWARD_COOKIES !== 'false', // default true
  ampPassthroughDebugThreads: process.env.AMP_PASSTHROUGH_DEBUG_THREADS !== 'false',     // default true (intentional during rollout; set to 'false' to disable)

  // ── Streaming retry config ─────────────────────────────────────────────────
  streamRetryForeverWhileConnected: process.env.STREAM_RETRY_FOREVER_WHILE_CONNECTED !== 'false', // default true
  streamRetryBackoffInitialMs: parseInt(process.env.STREAM_RETRY_BACKOFF_INITIAL_MS || '1000', 10),
  streamRetryBackoffMaxMs: parseInt(process.env.STREAM_RETRY_BACKOFF_MAX_MS || '30000', 10),
  streamRetryBackoffMultiplier: parseFloat(process.env.STREAM_RETRY_BACKOFF_MULTIPLIER || '2'),
  streamRetryJitterRatio: parseFloat(process.env.STREAM_RETRY_JITTER_RATIO || '0.2'),
  streamRetryCycleCooldownMs: parseInt(process.env.STREAM_RETRY_CYCLE_COOLDOWN_MS || '5000', 10),
  streamMaxTotalRetryMs: parseInt(process.env.STREAM_MAX_TOTAL_RETRY_MS || '0', 10), // 0 = disabled/unbounded
  streamControlEventsEnabled: process.env.STREAM_CONTROL_EVENTS_ENABLED !== 'false', // default true

  // ── Checkpoint config ─────────────────────────────────────────────────────
  enableCheckpoints: process.env.ENABLE_CHECKPOINTS !== 'false', // default true
  checkpointTtlMs: parseInt(process.env.CHECKPOINT_TTL_MS || '3600000', 10), // 1 hour
  checkpointRoles: (process.env.CHECKPOINT_ROLES || 'librarian,oracle,deep').split(',').map(s => s.trim()),
  checkpointMaxPartialBytes: parseInt(process.env.CHECKPOINT_MAX_PARTIAL_BYTES || '262144', 10), // 256KB

  // Get timeout for a role
  getTimeout(role) {
    return this.timeouts[role] || this.timeouts._default || 120000;
  },

  // Get primary provider
  getPrimaryProvider() {
    const entries = Object.entries(this.providers);
    entries.sort((a, b) => (a[1].priority || 99) - (b[1].priority || 99));
    return entries[0] ? { name: entries[0][0], ...entries[0][1] } : null;
  },

  // Get all providers sorted by priority
  getAllProviders() {
    return Object.entries(this.providers)
      .map(([name, cfg]) => ({ name, ...cfg }))
      .filter(p => p.baseUrl)
      .sort((a, b) => (a.priority || 99) - (b.priority || 99));
  },
};

module.exports = config;
