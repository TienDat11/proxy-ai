/**
 * Amp Settings Manager
 *
 * Reads/writes Amp CLI config files to redirect Amp CLI to our proxy.
 *
 * CORRECT paths (verified from ramclouds-proxy source):
 *   Windows:
 *     settings: %APPDATA%\amp\settings.json   (Roaming)
 *               %USERPROFILE%\.config\amp\settings.json
 *     secrets:  %LOCALAPPDATA%\amp\secrets.json (Local)
 *               %APPDATA%\amp\secrets.json
 *               %USERPROFILE%\.config\amp\secrets.json
 *
 *   macOS/Linux:
 *     settings: ~/.config/amp/settings.json
 *               ~/Library/Application Support/amp/settings.json (macOS)
 *     secrets:  ~/.config/amp/secrets.json
 *               ~/.local/share/amp/secrets.json
 *
 * CORRECT settings.json format:
 *   { "amp.url": "http://localhost:8080" }   ← KEY is "amp.url" not "provider.url"
 *
 * CORRECT secrets.json format:
 *   {
 *     "apiKey@https://ampcode.com/": "<real-amp-token>",
 *     "apiKey@http://localhost:8080/": "<real-amp-token>"  ← copy for proxy
 *   }
 *
 * WHY copy the token:
 *   Amp CLI looks up token by URL. When url="http://localhost:8080",
 *   it looks for key "apiKey@http://localhost:8080/".
 *   We copy from the real ampcode.com token so auth works.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// ── Path resolution ────────────────────────────────────────────────────────

/**
 * Get all possible Amp CLI settings.json paths (in priority order).
 */
function getSettingsPaths() {
  if (process.platform === 'win32') {
    const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const profile = os.homedir();
    return [
      path.join(appdata, 'amp', 'settings.json'),
      path.join(profile, '.config', 'amp', 'settings.json'),
    ];
  }
  const home = os.homedir();
  const paths = [
    path.join(home, '.config', 'amp', 'settings.json'),
  ];
  if (process.platform === 'darwin') {
    paths.push(path.join(home, 'Library', 'Application Support', 'amp', 'settings.json'));
  }
  return paths;
}

/**
 * Get all possible Amp CLI secrets.json paths (in priority order).
 */
function getSecretsPaths() {
  if (process.platform === 'win32') {
    const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const localdata = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const profile = os.homedir();
    return [
      path.join(localdata, 'amp', 'secrets.json'),
      path.join(appdata, 'amp', 'secrets.json'),
      path.join(profile, '.config', 'amp', 'secrets.json'),
    ];
  }
  const home = os.homedir();
  return [
    path.join(home, '.config', 'amp', 'secrets.json'),
    path.join(home, '.local', 'share', 'amp', 'secrets.json'),
  ];
}

/**
 * Get the primary (writable) settings directory.
 */
function getAmpConfigDir() {
  return path.dirname(getSettingsPaths()[0]);
}

// ── Read helpers ────────────────────────────────────────────────────────────

/**
 * Read settings from first found path.
 */
function readAmpSettings() {
  for (const p of getSettingsPaths()) {
    try {
      if (fs.existsSync(p)) {
        return { data: JSON.parse(fs.readFileSync(p, 'utf8')), path: p };
      }
    } catch {}
  }
  return { data: {}, path: getSettingsPaths()[0] };
}

/**
 * Read secrets from first found path.
 */
function readAmpSecrets() {
  for (const p of getSecretsPaths()) {
    try {
      if (fs.existsSync(p)) {
        return { data: JSON.parse(fs.readFileSync(p, 'utf8')), path: p };
      }
    } catch {}
  }
  return { data: {}, path: getSecretsPaths()[0] };
}

/**
 * Get full current Amp CLI config state for display.
 */
function readCurrentSettings() {
  const settings = readAmpSettings();
  const secrets = readAmpSecrets();

  const currentUrl = settings.data['amp.url'] || null;
  const ampToken = secrets.data['apiKey@https://ampcode.com/'] || null;

  // Check if proxy token is copied
  const proxyTokenKey = currentUrl ? `apiKey@${currentUrl.replace(/\/$/, '')}/` : null;
  const hasProxyToken = proxyTokenKey ? !!secrets.data[proxyTokenKey] : false;

  return {
    configured: !!(currentUrl),
    currentUrl,
    hasAmpToken: !!ampToken,
    hasProxyToken,
    settingsPath: settings.path,
    secretsPath: secrets.path,
    configDir: getAmpConfigDir(),
    allSettingsPaths: getSettingsPaths(),
    allSecretsPaths: getSecretsPaths(),
  };
}

// ── Write helpers ───────────────────────────────────────────────────────────

/**
 * Write Amp CLI settings to point to our proxy.
 *
 * @param {object} params
 * @param {string} params.ampUrl  - Proxy URL e.g. "http://localhost:8080"
 * @param {string} [params.apiKey] - Optional Ramclouds API key (stored separately)
 * @returns {object} Written paths
 */
async function writeAmpSettings({ ampUrl, apiKey }) {
  // Normalize URL
  const proxyUrl = ampUrl.replace(/\/$/, '');

  // ── Write settings.json ──────────────────────────────────────────────────
  const { data: settingsData, path: settingsPath } = readAmpSettings();
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  // CORRECT KEY: "amp.url" (not "provider.url")
  settingsData['amp.url'] = proxyUrl;
  fs.writeFileSync(settingsPath, JSON.stringify(settingsData, null, 2), 'utf8');

  // Also write to secondary path if different
  const allPaths = getSettingsPaths();
  if (allPaths.length > 1 && allPaths[1] !== settingsPath) {
    try {
      fs.mkdirSync(path.dirname(allPaths[1]), { recursive: true });
      const sec = (() => { try { return JSON.parse(fs.readFileSync(allPaths[1], 'utf8')); } catch { return {}; } })();
      sec['amp.url'] = proxyUrl;
      fs.writeFileSync(allPaths[1], JSON.stringify(sec, null, 2), 'utf8');
    } catch { /* secondary path optional */ }
  }

  // ── Write/update secrets.json ────────────────────────────────────────────
  const { data: secretsData, path: secretsPath } = readAmpSecrets();
  fs.mkdirSync(path.dirname(secretsPath), { recursive: true });

  // Copy real Amp token to proxy URL key (so Amp CLI authenticates with proxy)
  const realToken = secretsData['apiKey@https://ampcode.com/'];
  const proxyTokenKey = `apiKey@${proxyUrl}/`;

  if (realToken) {
    // Copy real token so Amp CLI can authenticate via proxy URL
    secretsData[proxyTokenKey] = realToken;
  } else if (apiKey) {
    // Fallback: use provided API key
    secretsData[proxyTokenKey] = apiKey;
  }

  fs.writeFileSync(secretsPath, JSON.stringify(secretsData, null, 2), 'utf8');

  return {
    settingsPath,
    secretsPath,
    proxyUrl,
    tokenCopied: !!realToken,
    proxyTokenKey,
  };
}

/**
 * Copy Amp token to a proxy URL key in secrets.json.
 * Call after user logs in via `amp login`.
 *
 * @param {string} proxyUrl - Proxy URL e.g. "http://localhost:8080"
 * @returns {boolean} success
 */
function copyTokenToProxy(proxyUrl) {
  try {
    const { data: secretsData, path: secretsPath } = readAmpSecrets();
    const realToken = secretsData['apiKey@https://ampcode.com/'];
    if (!realToken) return false;

    const normalUrl = proxyUrl.replace(/\/$/, '');
    secretsData[`apiKey@${normalUrl}/`] = realToken;
    fs.writeFileSync(secretsPath, JSON.stringify(secretsData, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  getAmpConfigDir,
  getSettingsPaths,
  getSecretsPaths,
  readAmpSettings,
  readAmpSecrets,
  readCurrentSettings,
  writeAmpSettings,
  copyTokenToProxy,
};
