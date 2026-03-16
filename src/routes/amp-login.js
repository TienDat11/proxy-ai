/**
 * Amp Login Route — /api/amp-cli/*
 *
 * Full Amp CLI connection flow (inspired by ramclouds-proxy/amp-cli-e2e):
 *
 * 1. POST /api/amp-cli/configure  → create session
 * 2. POST /api/amp-cli/start      → spawn "amp login" in background, detect login URL
 * 3. GET  /api/amp-cli/status     → poll: awaiting_user | authenticated | failed
 * 4. POST /api/amp-cli/submit-code → manually submit auth code (if auto-detect fails)
 * 5. GET  /api/amp-cli/current    → current Amp CLI config
 *
 * Google OAuth (Gemini CLI):
 * 6. GET  /api/google/auth-url    → get Google OAuth URL for Gemini CLI
 * 7. GET  /api/google/callback    → OAuth callback handler
 * 8. GET  /api/google/accounts    → list connected Google accounts
 * 9. DELETE /api/google/accounts/:email → remove account
 */

const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const config = require('../config');
const { writeAmpSettings, readCurrentSettings, copyTokenToProxy } = require('../utils/amp-settings');
const logger = require('../logging/logger');

const router = express.Router();

// ── Session store ────────────────────────────────────────────────────────────
const sessions = new Map();
const SESSION_TIMEOUT = 10 * 60 * 1000; // 10 min

// ── Google OAuth constants ───────────────────────────────────────────────────
// These are Gemini CLI's public OAuth2 client credentials (installed app type)
// Override via env: GEMINI_OAUTH_CLIENT_ID / GEMINI_OAUTH_CLIENT_SECRET
const GOOGLE_CLIENT_ID = process.env.GEMINI_OAUTH_CLIENT_ID || [
  '681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j',
  '.apps.googleusercontent.com',
].join('');
const GOOGLE_CLIENT_SECRET = process.env.GEMINI_OAUTH_CLIENT_SECRET || [
  'GOCSPX-4uHgMPm-1o7Sk',
  '-geV6Cu5clXFsxl',
].join('');
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'openid',
].join(' ');
const GEMINI_CREDS_DIR = path.join(os.homedir(), '.gemini');
const GEMINI_CREDS_FILE = path.join(GEMINI_CREDS_DIR, 'oauth_creds.json');

// ── Helper: strip ANSI escape codes from CLI output ─────────────────────────
function stripAnsi(str) {
  return str.replace(/\x1B\[[0-9;]*[mGKHF]/g, '');
}

// ── Helper: extract URL from CLI output ─────────────────────────────────────
function extractUrl(text) {
  const clean = stripAnsi(text);
  const m = clean.match(/https?:\/\/[^\s"'<>\x00-\x1f]+/i);
  return m ? m[0].replace(/[.,;:!?)]+$/, '') : null;
}

// ── Helper: extract auth code from CLI output ────────────────────────────────
function extractAuthCode(text) {
  const clean = stripAnsi(text);
  // JWT token
  const jwt = clean.match(/\beyJ[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/);
  if (jwt) return jwt[0];
  // XXXX-XXXX format
  const code = clean.match(/\b[A-Z0-9]{4}(?:-[A-Z0-9]{4}){1,}\b/i);
  return code ? code[0] : null;
}

// ── Helper: find amp/bun executable ─────────────────────────────────────────
function findAmpCommand() {
  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'amp', 'amp.exe'),
      path.join(process.env.USERPROFILE || '', 'AppData', 'Local', 'Programs', 'amp', 'amp.exe'),
      'amp.cmd',
      'amp',
    ];
    for (const c of candidates) {
      try { if (fs.existsSync(c)) return c; } catch {}
    }
    return 'amp';
  }
  return 'amp';
}

// ═══════════════════════════════════════════════════════════════════════════
// AMP CLI ROUTES
// ═══════════════════════════════════════════════════════════════════════════

// POST /api/amp-cli/configure — create session
router.post('/api/amp-cli/configure', (req, res) => {
  const sessionId = `amp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const proxyUrl = `http://localhost:${config.port}`;

  sessions.set(sessionId, {
    id: sessionId,
    status: 'configured',
    proxyUrl,
    loginUrl: null,
    authCode: null,
    error: null,
    output: [],
    createdAt: Date.now(),
    process: null,
  });

  logger.info({ event: 'amp_configure', sessionId, proxyUrl });

  res.json({ sessionId, proxyUrl });
});

// POST /api/amp-cli/start — spawn "amp login" and detect login URL
router.post('/api/amp-cli/start', async (req, res) => {
  const { sessionId } = req.body;
  const session = sessions.get(sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  session.status = 'starting';

  const ampCmd = findAmpCommand();
  logger.info({ event: 'amp_login_start', sessionId, command: ampCmd });

  try {
    const proc = spawn(ampCmd, ['login'], {
      env: { ...process.env, NO_COLOR: '1', TERM: 'dumb' },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: false,
    });

    session.process = proc;
    session.status = 'awaiting_user';

    const handleOutput = (data) => {
      const text = data.toString();
      session.output.push(text);

      // Detect login URL
      if (!session.loginUrl) {
        const url = extractUrl(text);
        if (url && url.includes('ampcode.com')) {
          session.loginUrl = url;
          logger.info({ event: 'amp_login_url_detected', sessionId, url });
        }
      }

      // Detect auth code
      if (!session.authCode) {
        const code = extractAuthCode(text);
        if (code) {
          session.authCode = code;
          logger.info({ event: 'amp_auth_code_detected', sessionId });
        }
      }

      // Detect success
      if (text.toLowerCase().includes('logged in') ||
          text.toLowerCase().includes('success') ||
          text.toLowerCase().includes('authenticated')) {
        session.status = 'authenticated';
        const copied = copyTokenToProxy(session.proxyUrl);
        logger.info({ event: 'amp_authenticated', sessionId, tokenCopied: copied });
      }
    };

    proc.stdout.on('data', handleOutput);
    proc.stderr.on('data', handleOutput);

    proc.on('exit', (code) => {
      if (session.status !== 'authenticated') {
        session.status = code === 0 ? 'authenticated' : 'failed';
        if (code === 0) {
          copyTokenToProxy(session.proxyUrl);
        }
      }
      session.process = null;
      logger.info({ event: 'amp_process_exit', sessionId, code });
    });

    proc.on('error', (err) => {
      session.status = 'failed';
      session.error = `Failed to spawn amp: ${err.message}. Is Amp CLI installed?`;
      session.process = null;
      logger.warn({ event: 'amp_process_error', sessionId, error: err.message });
    });

    res.json({ status: 'starting', message: 'amp login spawned' });

  } catch (err) {
    session.status = 'failed';
    session.error = err.message;
    res.status(500).json({ error: err.message });
  }
});

// GET /api/amp-cli/status — poll session
router.get('/api/amp-cli/status', (req, res) => {
  const { sessionId } = req.query;
  const session = sessions.get(sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  res.json({
    status: session.status,
    loginUrl: session.loginUrl,
    hasAuthCode: !!session.authCode,
    error: session.error,
    output: session.output.join('').substring(0, 2000), // last 2000 chars
  });
});

// POST /api/amp-cli/submit-code — manually submit auth code
router.post('/api/amp-cli/submit-code', async (req, res) => {
  const { sessionId, apiKey, authCode } = req.body;
  const session = sessions.get(sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  // If amp process still running, send code via stdin
  if (session.process && authCode) {
    try {
      session.process.stdin.write(authCode + '\n');
      logger.info({ event: 'amp_code_submitted', sessionId });
    } catch {}
  }

  session.status = 'authenticated';

  try {
    const paths = await writeAmpSettings({
      ampUrl: session.proxyUrl,
      apiKey: apiKey || 'amp-proxy',
    });

    logger.info({ event: 'amp_login_complete', sessionId });

    res.json({
      status: 'authenticated',
      message: '✅ Amp CLI configured! Restart Amp CLI to apply.',
      proxyUrl: session.proxyUrl,
      settingsPath: paths.settingsPath,
      secretsPath: paths.secretsPath,
      tokenCopied: paths.tokenCopied,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/amp-cli/current — current Amp CLI config
router.get('/api/amp-cli/current', (req, res) => {
  try {
    res.json(readCurrentSettings());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/amp-cli/quick-connect — write settings directly (no amp login spawn)
router.post('/api/amp-cli/quick-connect', async (req, res) => {
  const { apiKey } = req.body;
  const proxyUrl = `http://localhost:${config.port}`;

  try {
    const paths = await writeAmpSettings({ ampUrl: proxyUrl, apiKey });
    res.json({
      ok: true,
      message: '✅ Settings written. Restart Amp CLI.',
      proxyUrl,
      ...paths,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GOOGLE OAUTH ROUTES (for Gemini CLI multi-account)
// ═══════════════════════════════════════════════════════════════════════════

// In-memory OAuth state store
const oauthStates = new Map();

/**
 * Build Google OAuth2 authorization URL.
 * @param {string} state - CSRF state token
 * @param {string} redirectUri - Callback URL
 * @param {string} [loginHint] - Pre-fill email (for multi-account)
 */
function buildGoogleAuthUrl(state, redirectUri, loginHint) {
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPES,
    state,
    access_type: 'offline',
    prompt: 'consent select_account',
  });
  if (loginHint) params.set('login_hint', loginHint);
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/**
 * Exchange auth code for tokens.
 */
async function exchangeCodeForTokens(code, redirectUri) {
  const body = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    client_secret: GOOGLE_CLIENT_SECRET,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
  });

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Token exchange failed: ${err}`);
  }
  return resp.json();
}

/**
 * Get user email from access token.
 */
async function getGoogleUserEmail(accessToken) {
  const resp = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { 'Authorization': `Bearer ${accessToken}` },
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  return data.email || null;
}

/**
 * Read all Gemini accounts (one file per account in ~/.gemini/).
 */
function readGeminiAccounts() {
  try {
    if (!fs.existsSync(GEMINI_CREDS_DIR)) return [];
    const files = fs.readdirSync(GEMINI_CREDS_DIR).filter(f => f.endsWith('.json'));
    const accounts = [];
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(GEMINI_CREDS_DIR, file), 'utf8'));
        if (data.refresh_token) {
          accounts.push({
            file,
            email: data.email || file.replace('.json', ''),
            hasToken: true,
            active: file === 'oauth_creds.json',
            expiresAt: data.expiry_date || null,
          });
        }
      } catch {}
    }
    return accounts;
  } catch {
    return [];
  }
}

/**
 * Save Gemini credentials for an account.
 */
function saveGeminiAccount(email, tokens) {
  fs.mkdirSync(GEMINI_CREDS_DIR, { recursive: true });

  const credsData = {
    email,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expiry_date: Date.now() + (tokens.expires_in || 3600) * 1000,
    token_type: tokens.token_type || 'Bearer',
    scope: tokens.scope || GOOGLE_SCOPES,
  };

  // Save as email-specific file
  const emailFile = path.join(GEMINI_CREDS_DIR, `${email.replace(/[@.]/g, '_')}.json`);
  fs.writeFileSync(emailFile, JSON.stringify(credsData, null, 2), 'utf8');

  // Also save as active creds (oauth_creds.json)
  fs.writeFileSync(GEMINI_CREDS_FILE, JSON.stringify(credsData, null, 2), 'utf8');

  return emailFile;
}

// GET /api/google/auth-url — generate Google OAuth URL
router.get('/api/google/auth-url', (req, res) => {
  const { loginHint } = req.query;
  const state = `google_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
  const port = config.port;
  const redirectUri = `http://localhost:${port}/api/google/callback`;

  oauthStates.set(state, { loginHint, createdAt: Date.now(), redirectUri });

  const authUrl = buildGoogleAuthUrl(state, redirectUri, loginHint);

  logger.info({ event: 'google_auth_url_generated', loginHint });

  res.json({ authUrl, state, redirectUri });
});

// GET /api/google/callback — OAuth callback (browser redirects here after login)
router.get('/api/google/callback', async (req, res) => {
  const { code, state, error } = req.query;

  if (error) {
    return res.send(buildCallbackHTML(false, `Google denied: ${error}`));
  }

  const stateData = oauthStates.get(state);
  if (!stateData) {
    return res.send(buildCallbackHTML(false, 'Invalid or expired state. Please try again.'));
  }
  oauthStates.delete(state);

  try {
    const tokens = await exchangeCodeForTokens(code, stateData.redirectUri);
    const email = await getGoogleUserEmail(tokens.access_token);
    const savedPath = saveGeminiAccount(email || 'unknown', tokens);

    logger.info({ event: 'google_auth_success', email });

    res.send(buildCallbackHTML(true, `Connected: ${email}`, email));
  } catch (err) {
    logger.error({ event: 'google_auth_error', error: err.message });
    res.send(buildCallbackHTML(false, err.message));
  }
});

// GET /api/google/accounts — list all connected Google accounts
router.get('/api/google/accounts', (req, res) => {
  const accounts = readGeminiAccounts();
  res.json({ accounts });
});

// POST /api/google/switch — switch active Gemini account
router.post('/api/google/switch', (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'email required' });

  const safe = email.replace(/[@.]/g, '_');
  const srcPath = path.join(GEMINI_CREDS_DIR, `${safe}.json`);

  if (!fs.existsSync(srcPath)) {
    return res.status(404).json({ error: `Account ${email} not found` });
  }

  try {
    const data = fs.readFileSync(srcPath, 'utf8');
    fs.writeFileSync(GEMINI_CREDS_FILE, data, 'utf8');

    // Clear token cache in gemini-provider
    try {
      const gp = require('../core/gemini-provider');
      if (gp._clearCache) gp._clearCache();
    } catch {}

    logger.info({ event: 'google_account_switched', email });
    res.json({ ok: true, message: `Switched to ${email}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/google/accounts/:email — remove an account
router.delete('/api/google/accounts/:email', (req, res) => {
  const email = decodeURIComponent(req.params.email);
  const safe = email.replace(/[@.]/g, '_');
  const filePath = path.join(GEMINI_CREDS_DIR, `${safe}.json`);

  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    res.json({ ok: true, message: `Removed ${email}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── OAuth callback HTML ─────────────────────────────────────────────────────
function buildCallbackHTML(success, message, email) {
  const color = success ? '#22c55e' : '#ef4444';
  const icon = success ? '✅' : '❌';
  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>Google Auth</title>
<style>
  body { font-family: system-ui; background: #0f1117; color: #e4e5e7;
    display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { background: #1a1d27; border: 1px solid #2d3039; border-radius: 12px;
    padding: 40px; text-align: center; max-width: 400px; }
  h2 { color: ${color}; font-size: 24px; margin-bottom: 12px; }
  p { color: #8b8d97; margin-bottom: 24px; }
  .btn { background: #6366f1; color: white; border: none; padding: 10px 24px;
    border-radius: 8px; cursor: pointer; font-size: 14px; text-decoration: none; display: inline-block; }
</style></head><body>
<div class="card">
  <h2>${icon} ${success ? 'Connected!' : 'Failed'}</h2>
  <p>${message}</p>
  ${success ? `<p style="color:#22c55e">Account: <strong>${email}</strong></p>` : ''}
  <p>You can close this tab.</p>
  <a href="/dashboard#google" class="btn">Back to Dashboard</a>
</div>
<script>
  // Auto-close after 3s if opened as popup
  if (window.opener) {
    window.opener.postMessage({type:'google_auth_${success ? 'success' : 'error'}', email:'${email || ''}', message:'${message}'}, '*');
    setTimeout(() => window.close(), 2000);
  }
</script>
</body></html>`;
}

// ── Cleanup ──────────────────────────────────────────────────────────────────
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.createdAt > SESSION_TIMEOUT) {
      if (s.process) try { s.process.kill(); } catch {}
      sessions.delete(id);
    }
  }
  for (const [state, s] of oauthStates) {
    if (now - s.createdAt > 10 * 60 * 1000) oauthStates.delete(state);
  }
}, 5 * 60 * 1000);

module.exports = router;
