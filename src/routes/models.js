/**
 * Models Route — /v1/models
 *
 * Lists available models:
 * 1. Fetches LIVE from Ramclouds provider URL (https://ramclouds.me/v1/models)
 * 2. Merges with Gemini CLI discovered models (free Google quota)
 * 3. Falls back to locally configured models from amp-modes.json
 *
 * FIX: Was only reading local config. Now fetches from real provider URLs with API key.
 */
const express = require('express');
const config = require('../config');
const logger = require('../logging/logger');

const router = express.Router();

// Simple in-memory cache (5 minutes)
let modelsCache = null;
let cacheTime = 0;
const CACHE_TTL = 5 * 60 * 1000;

/**
 * Fetch models from a provider URL with API key.
 * @param {string} baseUrl - e.g. "https://ramclouds.me/v1"
 * @param {string} apiKey
 * @param {string} providerName
 * @returns {Promise<object[]>}
 */
async function fetchLiveModels(baseUrl, apiKey, providerName) {
  if (!baseUrl) return [];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    // Normalize URL — ensure /v1 present
    let base = baseUrl.replace(/\/+$/, '');
    if (!base.endsWith('/v1')) base += '/v1';

    const url = `${base}/models`;

    logger.info({ event: 'models_fetch_live', provider: providerName, url });

    const headers = { 'Accept': 'application/json' };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
      headers['x-api-key'] = apiKey;
    }

    const resp = await fetch(url, { headers, signal: controller.signal });

    if (!resp.ok) {
      logger.warn({ event: 'models_fetch_http_error', provider: providerName, url, status: resp.status });
      return [];
    }

    const data = await resp.json();

    // OpenAI format: { data: [...] }  OR  { models: [...] }  OR  direct array
    const raw = Array.isArray(data) ? data : (data.data || data.models || []);

    return raw.map(m => ({
      id: m.id || m.name || '',
      object: 'model',
      created: m.created || Math.floor(Date.now() / 1000),
      owned_by: m.owned_by || providerName,
      provider: providerName,
    })).filter(m => m.id);

  } catch (err) {
    if (err.name !== 'AbortError') {
      logger.warn({ event: 'models_fetch_exception', provider: providerName, error: err.message });
    }
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Build model list from local amp-modes.json config (always available as fallback).
 */
function buildLocalModels() {
  const allModels = new Set();
  for (const chain of Object.values(config.models)) {
    for (const model of chain) allModels.add(model);
  }

  const models = [];

  // Real model names from fallback chains
  for (const id of allModels) {
    models.push({
      id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'amp-turbo-proxy',
      provider: 'configured',
    });
  }

  // Role-prefixed model names (e.g., "smart/claude-opus-4-6") — Amp CLI uses these
  for (const key of Object.keys(config.models)) {
    models.push({
      id: key,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'amp-turbo-proxy',
      provider: 'configured',
    });
  }

  return models;
}

/**
 * Get full model list: live (Ramclouds + Gemini) + local fallback.
 * @param {boolean} force - bypass cache
 */
async function getAllModels(force = false) {
  if (!force && modelsCache && Date.now() - cacheTime < CACHE_TTL) {
    return modelsCache;
  }

  // Fetch from all configured providers in parallel
  const providers = config.getAllProviders().filter(p => p.baseUrl);
  const fetchPromises = providers.map(p => fetchLiveModels(p.baseUrl, p.apiKey, p.name));

  // Also try Gemini CLI OAuth
  const geminiPromise = (async () => {
    try {
      const { discoverGeminiModels, hasGeminiCredentials } = require('../core/gemini-provider');
      if (hasGeminiCredentials()) {
        const ids = await discoverGeminiModels();
        return ids.map(id => ({
          id,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'google',
          provider: 'gemini-cli',
        }));
      }
    } catch {
      // Gemini CLI not available — skip silently
    }
    return [];
  })();

  const results = await Promise.allSettled([...fetchPromises, geminiPromise]);

  const liveModels = [];
  for (const r of results) {
    if (r.status === 'fulfilled') liveModels.push(...r.value);
  }

  // Deduplicate by id (live takes priority over local)
  const seen = new Set();
  const deduped = [];
  for (const m of liveModels) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      deduped.push(m);
    }
  }

  // Add any local config models not found live
  for (const m of buildLocalModels()) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      deduped.push(m);
    }
  }

  modelsCache = deduped;
  cacheTime = Date.now();

  logger.info({ event: 'models_built', total: deduped.length, fromLive: liveModels.length });

  return deduped;
}

// ── Routes ──────────────────────────────────────────────────────────────────

// GET /v1/models — OpenAI-compatible model list (fetches live from providers)
router.get('/v1/models', async (req, res) => {
  try {
    const models = await getAllModels();
    res.json({ object: 'list', data: models });
  } catch (err) {
    logger.error({ event: 'models_route_error', error: err.message });
    // Hard fallback — local config only
    res.json({ object: 'list', data: buildLocalModels() });
  }
});

// GET /v1/models/:id — single model lookup
router.get('/v1/models/:id', async (req, res) => {
  try {
    const models = await getAllModels();
    const model = models.find(m => m.id === req.params.id);
    if (!model) {
      return res.status(404).json({
        error: { message: `Model '${req.params.id}' not found`, type: 'not_found_error' },
      });
    }
    res.json(model);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /v1/models/refresh — force refresh cache
router.post('/v1/models/refresh', async (req, res) => {
  try {
    const models = await getAllModels(true);
    res.json({ ok: true, count: models.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
