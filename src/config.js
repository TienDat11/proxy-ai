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
