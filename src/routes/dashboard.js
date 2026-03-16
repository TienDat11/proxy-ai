/**
 * Dashboard Route — /dashboard
 *
 * Web UI for amp-turbo-proxy management:
 * - Model overview with health status
 * - Provider status
 * - Mode-to-model mapping visualization
 * - Request statistics
 * - Model discovery from URLs
 *
 * Inspired by 9router's dashboard but tailored for amp-turbo-proxy.
 */

const express = require('express');
const config = require('../config');
const { getHealthStatus } = require('../core/fallback');
const { discoverAllModels, fetchModelsFromUrl } = require('../core/model-discovery');
const { getGeminiStatus } = require('../core/gemini-provider');
const { getOptimizationConfig, ROLE_OPTIMIZATION } = require('../core/request-optimizer');
const { getStats } = require('../logging/request-tracker');
const { readCurrentSettings } = require('../utils/amp-settings');
const logger = require('../logging/logger');

const router = express.Router();

// Serve dashboard HTML
router.get('/dashboard', (req, res) => {
  res.send(getDashboardHTML());
});

// API: Get all dashboard data
router.get('/api/dashboard', async (req, res) => {
  try {
    const [discovery, geminiStatus] = await Promise.all([
      discoverAllModels(),
      getGeminiStatus().catch(() => ({ available: false })),
    ]);

    const modelHealth = getHealthStatus();
    const providers = config.getAllProviders();
    const stats = getStats();
    const ampStatus = readCurrentSettings(); // Amp CLI connection status

    res.json({
      version: require('../../package.json').version,
      uptime: process.uptime(),
      providers: providers.map(p => ({
        name: p.name,
        priority: p.priority,
        configured: !!(p.baseUrl && p.apiKey),
        baseUrl: p.baseUrl || '',
      })),
      gemini: geminiStatus,
      ampCli: ampStatus || { configured: false, configDir: '' },  // never undefined
      models: discovery.models || [],
      modeMapping: config.models,
      modelHealth: Object.keys(modelHealth).length > 0 ? modelHealth : {},
      optimizationConfig: ROLE_OPTIMIZATION,
      stats,
      timeouts: config.timeouts,
      streaming: config.streaming,
    });
  } catch (err) {
    logger.error({ event: 'dashboard_api_error', error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// API: Refresh model discovery
router.post('/api/dashboard/refresh-models', async (req, res) => {
  try {
    const discovery = await discoverAllModels(true); // force refresh
    res.json({ ok: true, models: discovery.models, providers: discovery.providers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: Discover models from a custom URL (with optional API key)
router.post('/api/dashboard/discover-url', async (req, res) => {
  const { url, apiKey } = req.body;
  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }

  try {
    // If apiKey provided, use authenticated fetch; otherwise anonymous
    let models;
    if (apiKey) {
      const { fetchModelsFromProvider } = require('../core/model-discovery');
      models = await fetchModelsFromProvider({ name: 'custom', baseUrl: url, apiKey });
    } else {
      models = await fetchModelsFromUrl(url);
    }
    res.json({ ok: true, url, models, count: models.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Generate the full dashboard HTML.
 */
function getDashboardHTML() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>amp-turbo-proxy — Dashboard</title>
  <style>
    :root {
      --bg: #0f1117;
      --surface: #1a1d27;
      --surface2: #252830;
      --border: #2d3039;
      --text: #e4e5e7;
      --text-dim: #8b8d97;
      --primary: #6366f1;
      --primary-dim: #4f46e5;
      --green: #22c55e;
      --yellow: #eab308;
      --red: #ef4444;
      --orange: #f97316;
      --blue: #3b82f6;
      --cyan: #06b6d4;
      --purple: #a855f7;
      --radius: 8px;
    }

    * { margin: 0; padding: 0; box-sizing: border-box; }

    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }

    .header {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 16px 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .header h1 {
      font-size: 18px;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .header .badge {
      background: var(--primary-dim);
      color: white;
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 12px;
      font-weight: 500;
    }

    .header .actions {
      display: flex;
      gap: 8px;
    }

    .btn {
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      padding: 6px 14px;
      border-radius: var(--radius);
      cursor: pointer;
      font-size: 13px;
      transition: all 0.2s;
    }

    .btn:hover { background: var(--border); }
    .btn-primary { background: var(--primary); border-color: var(--primary); }
    .btn-primary:hover { background: var(--primary-dim); }

    .container {
      max-width: 1400px;
      margin: 0 auto;
      padding: 20px 24px;
    }

    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 16px;
      margin-bottom: 24px;
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
    }

    .card-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--text-dim);
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .stat-value {
      font-size: 28px;
      font-weight: 700;
      color: var(--text);
    }

    .stat-label {
      font-size: 12px;
      color: var(--text-dim);
      margin-top: 2px;
    }

    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      display: inline-block;
      margin-right: 6px;
    }

    .status-dot.green { background: var(--green); box-shadow: 0 0 6px var(--green); }
    .status-dot.yellow { background: var(--yellow); }
    .status-dot.red { background: var(--red); box-shadow: 0 0 6px var(--red); }

    .provider-list { list-style: none; }

    .provider-item {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .provider-item:last-child { border-bottom: none; }

    .provider-name {
      font-weight: 500;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .tag {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
    }

    .tag-green { background: rgba(34,197,94,.15); color: var(--green); }
    .tag-yellow { background: rgba(234,179,8,.15); color: var(--yellow); }
    .tag-red { background: rgba(239,68,68,.15); color: var(--red); }
    .tag-blue { background: rgba(59,130,246,.15); color: var(--blue); }
    .tag-purple { background: rgba(168,85,247,.15); color: var(--purple); }
    .tag-cyan { background: rgba(6,182,212,.15); color: var(--cyan); }

    .mode-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }

    .mode-table th {
      text-align: left;
      padding: 8px 12px;
      border-bottom: 2px solid var(--border);
      color: var(--text-dim);
      font-weight: 500;
      font-size: 11px;
      text-transform: uppercase;
    }

    .mode-table td {
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }

    .mode-table tr:hover { background: var(--surface2); }

    .model-chain {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
    }

    .model-chip {
      background: var(--surface2);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 2px 8px;
      font-size: 11px;
      font-family: monospace;
    }

    .model-chip.primary {
      border-color: var(--primary);
      background: rgba(99,102,241,.15);
    }

    .model-chip.gemini {
      border-color: var(--cyan);
      background: rgba(6,182,212,.1);
    }

    .model-chip.down {
      border-color: var(--red);
      background: rgba(239,68,68,.1);
      text-decoration: line-through;
    }

    .discover-form {
      display: flex;
      gap: 8px;
      margin-top: 12px;
    }

    .discover-form input {
      flex: 1;
      background: var(--surface2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 8px 12px;
      color: var(--text);
      font-size: 13px;
    }

    .discover-form input:focus {
      outline: none;
      border-color: var(--primary);
    }

    .model-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
      gap: 8px;
      margin-top: 12px;
    }

    .model-card {
      background: var(--surface2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 10px;
      cursor: pointer;
      transition: all 0.2s;
    }

    .model-card:hover {
      border-color: var(--primary);
      transform: translateY(-1px);
    }

    .model-card .model-id {
      font-size: 13px;
      font-weight: 500;
      font-family: monospace;
    }

    .model-card .model-provider {
      font-size: 11px;
      color: var(--text-dim);
      margin-top: 4px;
    }

    .loading {
      text-align: center;
      padding: 40px;
      color: var(--text-dim);
    }

    .spinner {
      border: 3px solid var(--border);
      border-top: 3px solid var(--primary);
      border-radius: 50%;
      width: 24px;
      height: 24px;
      animation: spin 1s linear infinite;
      margin: 0 auto 12px;
    }

    @keyframes spin { to { transform: rotate(360deg); } }

    .section-title {
      font-size: 16px;
      font-weight: 600;
      margin-bottom: 16px;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .optimization-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
      gap: 8px;
    }

    .opt-card {
      background: var(--surface2);
      border-radius: 6px;
      padding: 10px;
      text-align: center;
    }

    .opt-card .opt-role {
      font-size: 12px;
      font-weight: 600;
      color: var(--primary);
      text-transform: uppercase;
    }

    .opt-card .opt-value {
      font-size: 11px;
      color: var(--text-dim);
      margin-top: 4px;
    }

    @media (max-width: 768px) {
      .grid { grid-template-columns: 1fr; }
      .model-grid { grid-template-columns: 1fr 1fr; }
      .header { flex-direction: column; gap: 12px; }
    }
  </style>
</head>
<body>
  <div class="header">
    <h1>
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>
      amp-turbo-proxy
      <span class="badge" id="version">v1.0.0</span>
    </h1>
    <div class="actions">
      <button class="btn" onclick="refreshModels()">Refresh Models</button>
      <button class="btn btn-primary" onclick="loadDashboard()">Reload</button>
    </div>
  </div>

  <div class="container">
    <!-- Stats -->
    <div class="grid" id="stats-grid">
      <div class="card">
        <div class="card-title">Total Models</div>
        <div class="stat-value" id="total-models">-</div>
        <div class="stat-label">Across all providers</div>
      </div>
      <div class="card">
        <div class="card-title">Active Providers</div>
        <div class="stat-value" id="active-providers">-</div>
        <div class="stat-label">Connected and responding</div>
      </div>
      <div class="card">
        <div class="card-title">Uptime</div>
        <div class="stat-value" id="uptime">-</div>
        <div class="stat-label">Server uptime</div>
      </div>
      <div class="card">
        <div class="card-title">Mode Mappings</div>
        <div class="stat-value" id="mode-count">-</div>
        <div class="stat-label">Configured in amp-modes.json</div>
      </div>
    </div>

    <!-- Providers -->
    <div class="section-title">Providers</div>
    <div class="card" style="margin-bottom: 24px;">
      <ul class="provider-list" id="provider-list">
        <li class="loading"><div class="spinner"></div>Loading...</li>
      </ul>
    </div>

    <!-- Mode Mapping Table -->
    <div class="section-title">Mode → Model Mapping</div>
    <div class="card" style="margin-bottom: 24px; overflow-x: auto;">
      <table class="mode-table" id="mode-table">
        <thead>
          <tr>
            <th>Mode</th>
            <th>Role</th>
            <th>Model Chain (Primary → Fallbacks)</th>
            <th>Timeout</th>
            <th>Thinking Budget</th>
          </tr>
        </thead>
        <tbody id="mode-tbody">
          <tr><td colspan="5" class="loading"><div class="spinner"></div>Loading...</td></tr>
        </tbody>
      </table>
    </div>

    <!-- Model Discovery -->
    <div class="section-title">Available Models</div>
    <div class="card" style="margin-bottom: 24px;">
      <div class="card-title">
        Discovered Models
        <span class="tag tag-blue" id="model-count-badge">0</span>
      </div>
      <div class="discover-form">
        <input type="text" id="discover-url" placeholder="Provider URL — e.g. https://ramclouds.me/v1/models">
        <input type="password" id="discover-apikey" placeholder="API Key (optional)" style="flex:0.4">
        <button class="btn btn-primary" onclick="discoverFromUrl()">Discover</button>
      </div>
      <div class="model-grid" id="model-grid">
        <div class="loading"><div class="spinner"></div>Loading...</div>
      </div>
    </div>

    <!-- Request Optimization -->
    <div class="section-title">Request Optimization Config</div>
    <div class="card" style="margin-bottom: 24px;">
      <div class="card-title">Per-Role Token Limits & Thinking Budget</div>
      <div class="optimization-grid" id="opt-grid"></div>
    </div>
  </div>

  <script>
    let dashboardData = null;

    async function loadDashboard() {
      try {
        const resp = await fetch('/api/dashboard');
        dashboardData = await resp.json();
        renderDashboard(dashboardData);
      } catch (err) {
        console.error('Failed to load dashboard:', err);
      }
    }

    function renderDashboard(data) {
      // Version
      document.getElementById('version').textContent = 'v' + data.version;

      // Stats
      document.getElementById('total-models').textContent = data.models.length;
      document.getElementById('active-providers').textContent = data.providers.filter(p => p.configured).length + (data.gemini.available ? 1 : 0);
      document.getElementById('uptime').textContent = formatUptime(data.uptime);
      document.getElementById('mode-count').textContent = Object.keys(data.modeMapping).length;

      // Providers
      renderProviders(data);

      // Mode mapping
      renderModeTable(data);

      // Models
      renderModels(data);

      // Optimization
      renderOptimization(data);
    }

    function renderProviders(data) {
      const list = document.getElementById('provider-list');
      let html = '';

      for (const p of data.providers) {
        const isUp = p.configured;
        html += '<li class="provider-item">' +
          '<span class="provider-name">' +
            '<span class="status-dot ' + (isUp ? 'green' : 'red') + '"></span>' +
            p.name +
          '</span>' +
          '<span>' +
            '<span class="tag ' + (isUp ? 'tag-green' : 'tag-red') + '">' +
              (isUp ? 'Connected' : 'Not configured') +
            '</span>' +
            ' <span class="tag tag-blue">Priority ' + p.priority + '</span>' +
          '</span>' +
        '</li>';
      }

      // Gemini CLI
      if (data.gemini) {
        const isUp = data.gemini.available;
        html += '<li class="provider-item">' +
          '<span class="provider-name">' +
            '<span class="status-dot ' + (isUp ? 'green' : 'yellow') + '"></span>' +
            'gemini-cli (OAuth)' +
          '</span>' +
          '<span>' +
            '<span class="tag ' + (isUp ? 'tag-green' : 'tag-yellow') + '">' +
              (isUp ? 'Connected (' + (data.gemini.models?.length || 0) + ' models)' : (data.gemini.reason || 'Not available')) +
            '</span>' +
            ' <span class="tag tag-cyan">Google Pro</span>' +
          '</span>' +
        '</li>';
      }

      // Amp CLI connection status
      if (data.ampCli) {
        const isConnected = data.ampCli.configured;
        const proxyUrl = 'http://localhost:' + (location.port || 8080);
        html += '<li class="provider-item">' +
          '<span class="provider-name">' +
            '<span class="status-dot ' + (isConnected ? 'green' : 'yellow') + '"></span>' +
            'Amp CLI' +
          '</span>' +
          '<span>' +
            '<span class="tag ' + (isConnected ? 'tag-green' : 'tag-yellow') + '">' +
              (isConnected ? ('→ ' + (data.ampCli.currentUrl || proxyUrl)) : 'Not pointing to this proxy') +
            '</span>' +
            ' <span class="tag tag-blue">Config: ' + (data.ampCli.configDir || '~/.config/ampcode') + '</span>' +
          '</span>' +
        '</li>';
      }

      list.innerHTML = html;
    }

    function renderModeTable(data) {
      const tbody = document.getElementById('mode-tbody');
      let html = '';

      const health = data.modelHealth || {};
      const opts = data.optimizationConfig || {};

      for (const [key, chain] of Object.entries(data.modeMapping)) {
        const [role, model] = key.split('/');
        const timeout = data.timeouts[role] || data.timeouts._default || 120000;
        const opt = opts[role] || {};
        const thinkingBudget = opt.thinkingBudget || '-';

        html += '<tr>' +
          '<td><code>' + key + '</code></td>' +
          '<td><span class="tag tag-purple">' + role + '</span></td>' +
          '<td><div class="model-chain">';

        chain.forEach((m, i) => {
          const isDown = health[m];
          const isGemini = m.includes('gemini');
          let cls = 'model-chip';
          if (i === 0) cls += ' primary';
          if (isGemini) cls += ' gemini';
          if (isDown) cls += ' down';
          html += '<span class="' + cls + '">' + m + (isDown ? ' ⬇' : '') + '</span>';
          if (i < chain.length - 1) html += '<span style="color:var(--text-dim)">→</span>';
        });

        html += '</div></td>' +
          '<td>' + (timeout / 1000) + 's</td>' +
          '<td>' + (typeof thinkingBudget === 'number' ? thinkingBudget.toLocaleString() : thinkingBudget) + '</td>' +
        '</tr>';
      }

      tbody.innerHTML = html;
    }

    function renderModels(data) {
      const grid = document.getElementById('model-grid');
      const badge = document.getElementById('model-count-badge');

      badge.textContent = data.models.length;

      if (data.models.length === 0) {
        grid.innerHTML = '<div class="loading">No models discovered yet. Click "Refresh Models".</div>';
        return;
      }

      let html = '';
      for (const m of data.models) {
        const isGemini = m.id.includes('gemini');
        const isClaude = m.id.includes('claude');
        const isGpt = m.id.includes('gpt');

        let tagClass = 'tag-blue';
        if (isGemini) tagClass = 'tag-cyan';
        else if (isClaude) tagClass = 'tag-purple';
        else if (isGpt) tagClass = 'tag-green';

        html += '<div class="model-card">' +
          '<div class="model-id">' + m.id + '</div>' +
          '<div class="model-provider">' +
            '<span class="tag ' + tagClass + '">' + m.provider + '</span>' +
          '</div>' +
        '</div>';
      }

      grid.innerHTML = html;
    }

    function renderOptimization(data) {
      const grid = document.getElementById('opt-grid');
      const opts = data.optimizationConfig || {};

      let html = '';
      for (const [role, cfg] of Object.entries(opts)) {
        html += '<div class="opt-card">' +
          '<div class="opt-role">' + role + '</div>' +
          '<div class="opt-value">Max: ' + (cfg.maxTokens?.toLocaleString() || '-') + '</div>' +
          '<div class="opt-value">Think: ' + (cfg.thinkingBudget?.toLocaleString() || '-') + '</div>' +
          '<div class="opt-value">' +
            (cfg.enablePromptCache ? '<span class="tag tag-green">Cache</span>' : '') +
            ' ' +
            (cfg.trimContext ? '<span class="tag tag-yellow">Trim</span>' : '') +
          '</div>' +
        '</div>';
      }

      grid.innerHTML = html;
    }

    async function refreshModels() {
      try {
        const resp = await fetch('/api/dashboard/refresh-models', { method: 'POST' });
        const data = await resp.json();
        if (data.ok) {
          loadDashboard(); // Reload everything
        }
      } catch (err) {
        console.error('Refresh failed:', err);
      }
    }

    async function discoverFromUrl() {
      const input = document.getElementById('discover-url');
      const apikeyInput = document.getElementById('discover-apikey');
      const url = input.value.trim();
      const apiKey = apikeyInput ? apikeyInput.value.trim() : '';
      if (!url) return;

      try {
        const body = { url };
        if (apiKey) body.apiKey = apiKey;

        const resp = await fetch('/api/dashboard/discover-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await resp.json();
        if (data.models && data.models.length > 0) {
          // Add to existing models grid
          const grid = document.getElementById('model-grid');
          let html = grid.innerHTML;
          for (const m of data.models) {
            html += '<div class="model-card">' +
              '<div class="model-id">' + m.id + '</div>' +
              '<div class="model-provider"><span class="tag tag-orange">' + url.split('/')[2] + '</span></div>' +
            '</div>';
          }
          grid.innerHTML = html;
          document.getElementById('model-count-badge').textContent =
            parseInt(document.getElementById('model-count-badge').textContent) + data.models.length;
        } else {
          alert('No models found at ' + url + (data.error ? '\\nError: ' + data.error : ''));
        }
      } catch (err) {
        alert('Error: ' + err.message);
      }
    }

    function formatUptime(seconds) {
      if (seconds < 60) return Math.floor(seconds) + 's';
      if (seconds < 3600) return Math.floor(seconds / 60) + 'm';
      if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ' + Math.floor((seconds % 3600) / 60) + 'm';
      return Math.floor(seconds / 86400) + 'd ' + Math.floor((seconds % 86400) / 3600) + 'h';
    }

    // Auto-load on page load
    loadDashboard();

    // Auto-refresh every 30 seconds
    setInterval(loadDashboard, 30000);
  </script>
</body>
</html>`;
}

module.exports = router;
