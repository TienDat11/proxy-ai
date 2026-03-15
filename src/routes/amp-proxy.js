/**
 * AMP Proxy Router
 *
 * Two responsibilities:
 *
 * 1. INTERCEPT  POST /api/provider/:provider/v1/messages
 *               POST /api/provider/:provider/v1/responses
 *    `:provider` is the AI backend name AMP sends (openai, anthropic, google…).
 *    We IGNORE which provider AMP names — we always route to our configured
 *    upstream (Ramclouds or Gemini) based on the model name in the body.
 *    Role is inferred from body.model (e.g. "smart/claude-opus-4-6").
 *
 * 2. PASSTHROUGH everything else under /api/*
 *    → Forward straight to ampcode.com with AMP auth token intact.
 *    Auth split: AMP token for management routes; Ramclouds key for AI routes.
 */

const express = require('express');
const config  = require('../config');
const { detectRole }            = require('../core/role-detector');
const { resolveModel }          = require('../core/model-mapper');
const { getFirstHealthy }       = require('../core/fallback');
const { streamWithResilience,
        proxyNonStreaming }      = require('../core/stream-proxy');
const { isGeminiModel,
        geminiStream,
        geminiRequest }         = require('../core/gemini-provider');
const { optimizeRequest }       = require('../core/request-optimizer');
const { buildUpstreamRequest }  = require('../core/provider');
const RequestTracker            = require('../logging/request-tracker');
const logger                    = require('../logging/logger');

const router = express.Router();

// ─── Constants ────────────────────────────────────────────────────────────────

/** Base URL for AMP management API (all non-provider passthrough). */
const AMP_BASE_URL = (process.env.AMP_BASE_URL || config.ampBaseUrl || 'https://ampcode.com').replace(/\/$/, '');

/** Passthrough timeout — 60 s cap so a slow ampcode.com doesn't hang the server. */
const PASSTHROUGH_TIMEOUT_MS = 60_000;

// ─── Route patterns ───────────────────────────────────────────────────────────

const PROVIDER_MESSAGES_RE  = /^\/api\/provider\/[^/]+\/v1\/messages$/;
const PROVIDER_RESPONSES_RE = /^\/api\/provider\/[^/]+\/v1\/responses$/;

// ─── Format translation: OpenAI Responses API → Anthropic Messages API ────────

/**
 * Translate an OpenAI Responses API body to Anthropic Messages API format.
 * Responses API uses `input` (string or array) + `instructions`.
 * Messages API uses `messages` array + `system`.
 *
 * Returns `null` when `input` yields no messages (empty/invalid), so the caller
 * can return a 400 before hitting the upstream API.
 *
 * @param {object} body  - OpenAI Responses API request body
 * @param {string} model - Resolved model name (already set by caller)
 * @returns {object|null} Anthropic Messages API request body, or null if input is empty/invalid
 */
function translateResponsesToAnthropic(body, model) {
  const messages = [];

  if (typeof body.input === 'string') {
    messages.push({ role: 'user', content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item.role && item.content) {
        messages.push({
          role:    item.role === 'assistant' ? 'assistant' : 'user',
          content: item.content,
        });
      }
    }
  }

  if (messages.length === 0) {
    return null;
  }

  return {
    model,
    messages,
    system:      body.instructions || undefined,
    max_tokens:  body.max_output_tokens || body.max_tokens || 8192,
    stream:      body.stream !== false,
    temperature: body.temperature,
    tools:       body.tools,
  };
}

// ─── Format translation: Anthropic Messages API → OpenAI Responses API ────────

/**
 * Translate a non-streaming Anthropic Messages API response to OpenAI Responses API format.
 *
 * @param {object} anthropicJson - Parsed Anthropic response JSON
 * @param {string} model         - Model name to echo back
 * @returns {object} OpenAI Responses API response object
 */
function translateAnthropicToResponses(anthropicJson, model) {
  const respId = `resp_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
  const msgId  = `msg_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;

  // Extract text from Anthropic content array
  let text = '';
  if (Array.isArray(anthropicJson.content)) {
    for (const block of anthropicJson.content) {
      if (block.type === 'text') {
        text += block.text;
      }
    }
  }

  // Extract usage
  const usage = anthropicJson.usage || {};
  const inputTokens  = usage.input_tokens  || 0;
  const outputTokens = usage.output_tokens || 0;

  return {
    id:     respId,
    object: 'realtime.response',
    model,
    status: 'completed',
    output: [{
      type:    'message',
      id:      msgId,
      status:  'completed',
      role:    'assistant',
      content: [{
        type:        'output_text',
        text,
        annotations: [],
      }],
    }],
    usage: {
      input_tokens:  inputTokens,
      output_tokens: outputTokens,
      total_tokens:  inputTokens + outputTokens,
    },
  };
}

/**
 * Stream a Ramclouds Anthropic-format SSE response and emit it as OpenAI Responses API SSE.
 *
 * @param {object} params
 * @param {import('express').Response} params.res         - Express response
 * @param {string}  params.model        - Model name
 * @param {object}  params.optimizedBody - Anthropic-format request body (already optimized)
 * @param {object}  params.provider     - Provider object from config.getPrimaryProvider()
 * @param {number}  params.timeoutMs    - Total timeout in ms
 * @param {object}  params.tracker      - RequestTracker instance
 */
async function streamAnthropicAsResponses({ res, model, optimizedBody, provider, timeoutMs, tracker }) {
  const requestId = tracker?.requestId || 'unknown';

  const respId = `resp_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
  const msgId  = `msg_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;

  // Set SSE headers
  if (!res.headersSent) {
    res.writeHead(200, {
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection':    'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
  }

  // Keep-alive heartbeat
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': heartbeat\n\n');
  }, 15_000);

  // Abort controller for total timeout
  const controller = new AbortController();
  const totalTimeout = setTimeout(() => {
    logger.warn({ event: 'responses_stream_total_timeout', requestId, model, timeoutMs });
    controller.abort();
  }, timeoutMs);

  /**
   * Write a single OpenAI Responses API SSE event.
   * @param {string} eventType
   * @param {object} data
   */
  function writeEvent(eventType, data) {
    if (!res.writableEnded) {
      res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  }

  let fullText   = '';
  let inputTokens  = 0;
  let outputTokens = 0;
  let preambleEmitted = false;

  try {
    // Build request to Ramclouds
    const { url, options } = buildUpstreamRequest({
      provider: provider.name,
      path:     '/v1/messages',
      model,
      body:     optimizedBody,
      headers:  {},       // no original headers needed; auth is in provider config
      stream:   true,
      signal:   controller.signal,
    });

    tracker?.markTTFBStart();
    const upstream = await fetch(url, options);
    tracker?.markTTFB();

    if (!upstream.ok) {
      const errorBody = await upstream.text().catch(() => '');
      logger.error({ event: 'responses_stream_upstream_error', requestId, model, status: upstream.status, errorBody: errorBody.substring(0, 500) });
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: { type: 'upstream_error', message: `Upstream HTTP ${upstream.status}` } })}\n\n`);
        res.end();
      }
      return;
    }

    // Parse Anthropic SSE line-by-line
    const reader = upstream.body.getReader ? upstream.body.getReader() : null;
    const decoder = new TextDecoder();
    let buffer = '';

    async function processLine(line) {
      if (!line.startsWith('data: ')) return;
      const jsonStr = line.slice(6).trim();
      if (!jsonStr || jsonStr === '[DONE]') return;

      let evt;
      try {
        evt = JSON.parse(jsonStr);
      } catch (e) {
        return; // ignore malformed lines
      }

      const type = evt.type;

      if (type === 'message_start') {
        // Emit preamble: response.created, output_item.added, content_part.added
        const usage = evt.message?.usage || {};
        inputTokens = usage.input_tokens || 0;

        writeEvent('response.created', {
          type: 'response.created',
          response: {
            id:     respId,
            object: 'realtime.response',
            model,
            status: 'in_progress',
            output: [],
            usage:  null,
          },
        });

        writeEvent('response.output_item.added', {
          type:         'response.output_item.added',
          output_index: 0,
          item: {
            type:    'message',
            id:      msgId,
            status:  'in_progress',
            role:    'assistant',
            content: [],
          },
        });

        writeEvent('response.content_part.added', {
          type:          'response.content_part.added',
          item_id:       msgId,
          output_index:  0,
          content_index: 0,
          part: {
            type:        'output_text',
            text:        '',
            annotations: [],
          },
        });

        preambleEmitted = true;

      } else if (type === 'content_block_start') {
        // Emit preamble if message_start was somehow skipped
        if (!preambleEmitted) {
          writeEvent('response.created', {
            type: 'response.created',
            response: { id: respId, object: 'realtime.response', model, status: 'in_progress', output: [], usage: null },
          });
          writeEvent('response.output_item.added', {
            type: 'response.output_item.added', output_index: 0,
            item: { type: 'message', id: msgId, status: 'in_progress', role: 'assistant', content: [] },
          });
          writeEvent('response.content_part.added', {
            type: 'response.content_part.added', item_id: msgId, output_index: 0, content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          });
          preambleEmitted = true;
        }

      } else if (type === 'content_block_delta') {
        if (evt.delta?.type === 'text_delta' && typeof evt.delta.text === 'string') {
          const chunk = evt.delta.text;
          fullText += chunk;

          writeEvent('response.output_text.delta', {
            type:          'response.output_text.delta',
            item_id:       msgId,
            output_index:  0,
            content_index: 0,
            delta:         chunk,
          });
        }

      } else if (type === 'message_delta') {
        // Collect output token count
        outputTokens = evt.usage?.output_tokens || outputTokens;

        // Emit done events
        writeEvent('response.output_text.done', {
          type:          'response.output_text.done',
          item_id:       msgId,
          output_index:  0,
          content_index: 0,
          text:          fullText,
        });

        writeEvent('response.content_part.done', {
          type:          'response.content_part.done',
          item_id:       msgId,
          output_index:  0,
          content_index: 0,
          part: {
            type:        'output_text',
            text:        fullText,
            annotations: [],
          },
        });

        writeEvent('response.output_item.done', {
          type:         'response.output_item.done',
          output_index: 0,
          item: {
            type:    'message',
            id:      msgId,
            status:  'completed',
            role:    'assistant',
            content: [{ type: 'output_text', text: fullText, annotations: [] }],
          },
        });

      } else if (type === 'message_stop') {
        // Emit final response.completed
        writeEvent('response.completed', {
          type: 'response.completed',
          response: {
            id:     respId,
            object: 'realtime.response',
            model,
            status: 'completed',
            output: [{
              type:    'message',
              id:      msgId,
              status:  'completed',
              role:    'assistant',
              content: [{ type: 'output_text', text: fullText, annotations: [] }],
            }],
            usage: {
              input_tokens:  inputTokens,
              output_tokens: outputTokens,
              total_tokens:  inputTokens + outputTokens,
            },
          },
        });
      }
    }

    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop(); // keep incomplete last line

        for (const line of lines) {
          await processLine(line.trimEnd());
        }
      }
      // Process any remaining buffer
      if (buffer.trim()) await processLine(buffer.trimEnd());
    } else {
      for await (const chunk of upstream.body) {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          await processLine(line.trimEnd());
        }
      }
      if (buffer.trim()) await processLine(buffer.trimEnd());
    }

    tracker?.markComplete(1);

    logger.info({
      event:     'responses_stream_complete',
      requestId,
      model,
      inputTokens,
      outputTokens,
    });

  } catch (err) {
    const isAbort = err.name === 'AbortError';
    logger.error({
      event:  'responses_stream_error',
      requestId,
      model,
      cause:  isAbort ? 'TIMEOUT' : err.message,
    });

    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: { type: 'upstream_error', message: err.message } })}\n\n`);
    }
  } finally {
    clearInterval(heartbeat);
    clearTimeout(totalTimeout);
    if (!res.writableEnded) res.end();
  }
}

// ─── Web Search backends: Exa → Tavily → empty fallback ──────────────────────

/**
 * Search với Exa AI (neural search, tốt cho technical queries).
 * Docs: https://docs.exa.ai/reference/search
 * Free tier: 1000 queries/month
 * @param {string} query
 * @returns {Promise<Array<{title,url,snippet,content}>>}
 */
async function searchWithExa(query) {
  const apiKey = process.env.EXA_API_KEY;
  if (!apiKey) throw new Error('EXA_API_KEY not set');

  const res = await fetch('https://api.exa.ai/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
    },
    body: JSON.stringify({
      query,
      numResults:    5,
      useAutoprompt: true,
      type:          'neural',
      contents: {
        text: { maxCharacters: 800 },
      },
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Exa ${res.status}: ${txt.substring(0, 200)}`);
  }

  const data = await res.json();
  return (data.results || []).map(r => ({
    title:   r.title   || '',
    url:     r.url     || '',
    snippet: r.text    ? r.text.substring(0, 400) : (r.summary || ''),
    content: r.text    || r.summary || '',
  }));
}

/**
 * Search với Tavily AI (AI-optimized, backup cho Exa).
 * Docs: https://docs.tavily.com/docs/tavily-api/rest_api
 * Free tier: 1000 queries/month, không cần thẻ
 * @param {string} query
 * @returns {Promise<Array<{title,url,snippet,content}>>}
 */
async function searchWithTavily(query) {
  const apiKey = process.env.TAVILY_API_KEY;
  if (!apiKey) throw new Error('TAVILY_API_KEY not set');

  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key:             apiKey,
      query,
      search_depth:        'basic',
      max_results:         5,
      include_answer:      false,
      include_raw_content: false,
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Tavily ${res.status}: ${txt.substring(0, 200)}`);
  }

  const data = await res.json();
  return (data.results || []).map(r => ({
    title:   r.title   || '',
    url:     r.url     || '',
    snippet: r.content ? r.content.substring(0, 400) : '',
    content: r.content || '',
  }));
}

/**
 * Thực hiện web search với fallback chain: Exa → Tavily → [].
 * Không bao giờ throw — luôn trả array (có thể rỗng).
 * @param {string} query
 * @returns {Promise<Array>}
 */
async function doWebSearch(query) {
  if (process.env.EXA_API_KEY) {
    try {
      const results = await searchWithExa(query);
      logger.info({ event: 'websearch2_success', via: 'exa', count: results.length });
      return results;
    } catch (err) {
      logger.warn({ event: 'websearch2_exa_fail', error: err.message });
    }
  }

  if (process.env.TAVILY_API_KEY) {
    try {
      const results = await searchWithTavily(query);
      logger.info({ event: 'websearch2_success', via: 'tavily', count: results.length });
      return results;
    } catch (err) {
      logger.warn({ event: 'websearch2_tavily_fail', error: err.message });
    }
  }

  // Cả 2 fail hoặc không có key → empty (AMP hiểu "no results", không crash)
  logger.warn({ event: 'websearch2_no_backend', query: query.substring(0, 80) });
  return [];
}

// ─── webSearch2 intercept ─────────────────────────────────────────────────────

/**
 * Handle AMP's built-in webSearch2 — dùng Exa/Tavily thay vì AMP free-tier credits.
 * AMP calls: POST /api/internal?webSearch2  body: { query, threadId, requestId }
 * Response format AMP expects: { results: [{ title, url, snippet, content }], query }
 */
async function handleWebSearch2(req, res) {
  // DEBUG — log toàn bộ request để tìm field name thực tế AMP gửi
  logger.info({
    event:      'debug_websearch2_raw',
    urlQuery:   req.query,
    bodyKeys:   req.body ? Object.keys(req.body) : [],
    bodyRaw:    req.body,
    queryParam: req.query.webSearch2,
  });

  // Thử tất cả field names phổ biến + lấy từ URL query param nếu có giá trị
  const query = (req.query.webSearch2 && req.query.webSearch2 !== '' ? req.query.webSearch2 : '') ||
    req.body?.query       ||
    req.body?.q           ||
    req.body?.searchQuery ||
    req.body?.text        ||
    req.body?.search      ||
    req.body?.keyword     ||
    req.body?.keywords    ||
    req.body?.term        ||
    '';

  logger.info({
    event:  'websearch2_intercept',
    query:  query.substring(0, 100),
    source: 'webSearch2',
  });

  if (!query) {
    return res.json({ results: [], query: '' });
  }

  const results = await doWebSearch(query);
  return res.json({ results, query });
}

// ─── extractWebPageContent intercept ─────────────────────────────────────────

/**
 * Handle AMP's built-in extractWebPageContent — fetch trực tiếp thay vì qua ampcode.com.
 * AMP calls: POST /api/internal?extractWebPageContent  body: { url, pageUrl }
 * Response format AMP expects: { content: "...", url: "..." }
 */
async function handleExtractWebPage(req, res) {
  const url = req.body?.url || req.body?.pageUrl || '';

  logger.info({
    event: 'extractWebPage_intercept',
    url:   url.substring(0, 100),
  });

  if (!url) {
    return res.json({ content: '', url: '' });
  }

  try {
    const pageRes = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; amp-turbo-proxy/1.0)',
        'Accept':     'text/html,application/xhtml+xml,text/plain',
      },
      signal: AbortSignal.timeout(10_000),
    });

    const html = await pageRes.text();

    // Strip HTML tags để lấy plain text
    const content = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .substring(0, 8000);

    logger.info({ event: 'extractWebPage_success', url: url.substring(0, 80) });
    return res.json({ content, url });

  } catch (err) {
    logger.warn({ event: 'extractWebPage_fail', url: url.substring(0, 80), error: err.message });
    return res.json({ content: '', url });
  }
}

// ─── Helper: passthrough a raw request to ampcode.com ────────────────────────

async function passthroughToAmp(req, res) {
  // Rebuild query string if present
  const qs = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
  const targetUrl = `${AMP_BASE_URL}${req.path}${qs}`;

  logger.info({
    event: 'amp_passthrough',
    method: req.method,
    path:   req.path,
    target: targetUrl,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PASSTHROUGH_TIMEOUT_MS);

  try {
    const fetchOptions = {
      method:  req.method,
      headers: {},
      signal:  controller.signal,
    };

    // ── Auth: forward AMP token as-is (management routes authenticate with ampcode.com)
    if (req.headers['authorization']) {
      fetchOptions.headers['authorization'] = req.headers['authorization'];
    }
    if (req.headers['x-api-key']) {
      fetchOptions.headers['x-api-key'] = req.headers['x-api-key'];
    }

    // ── Body
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.body) {
      const bodyStr = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
      fetchOptions.headers['content-type'] = req.headers['content-type'] || 'application/json';
      fetchOptions.body = bodyStr;
    }

    // ── Forward safe headers (do NOT forward `host` — it must be ampcode.com's host)
    const forwardHeaders = [
      'anthropic-version', 'anthropic-beta',
      'accept', 'accept-encoding', 'user-agent',
      'x-request-id',
    ];
    for (const h of forwardHeaders) {
      if (req.headers[h]) fetchOptions.headers[h] = req.headers[h];
    }

    const upstream    = await fetch(targetUrl, fetchOptions);
    const contentType = upstream.headers.get('content-type') || '';

    if (contentType.includes('text/event-stream')) {
      res.writeHead(upstream.status, {
        'Content-Type':  'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection':    'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': heartbeat\n\n');
      }, 15_000);

      try {
        for await (const chunk of upstream.body) {
          if (!res.writableEnded) {
            res.write(typeof chunk === 'string' ? chunk : chunk.toString());
          }
        }
      } finally {
        clearInterval(heartbeat);
        if (!res.writableEnded) res.end();
      }
    } else {
      const body = await upstream.text();
      res.status(upstream.status);
      if (contentType) res.set('Content-Type', contentType);
      res.send(body);
    }
  } catch (err) {
    const isTimeout = err.name === 'AbortError';
    logger.error({
      event:   'amp_passthrough_error',
      path:    req.path,
      error:   err.message,
      timeout: isTimeout,
    });
    if (!res.headersSent) {
      res.status(isTimeout ? 504 : 502).json({
        error: { type: isTimeout ? 'gateway_timeout' : 'proxy_error', message: err.message },
      });
    }
  } finally {
    clearTimeout(timer);
  }
}

// ─── Shared AI routing pipeline (steps 4–7) ───────────────────────────────────

/**
 * Run the shared AI routing pipeline used by both /messages and /responses handlers.
 * Covers: optimizeRequest → getTimeout → RequestTracker → logger.info → backend routing.
 *
 * @param {object} opts
 * @param {object} opts.res              - Express response object
 * @param {object} opts.req              - Express request object
 * @param {object} opts.detected         - Result of detectRole()
 * @param {string[]} opts.chain          - Fallback model chain from resolveModel()
 * @param {string} opts.primaryModel     - Primary model from resolveModel()
 * @param {string} opts.model            - First healthy model (getFirstHealthy || primaryModel)
 * @param {object} opts.anthropicBody    - Already-prepared Anthropic-format request body
 * @param {string} opts.modelStr         - Original body.model string for logging
 * @param {string} opts.logEvent         - Logger event name string
 * @param {boolean} [opts.isResponsesRequest=false] - When true, translate response back to OpenAI Responses API format
 */
async function runAIRoutingPipeline({ res, req, detected, chain, primaryModel, model, anthropicBody, modelStr, logEvent, isResponsesRequest = false }) {
  const stream = anthropicBody.stream !== false;

  // 4. Optimise request (prompt cache, thinking budget, per-role max_tokens)
  const optimizedBody = optimizeRequest({
    body:  anthropicBody,
    role:  detected.role,
    model,
  });

  // 5. Role timeout
  const timeoutMs = config.getTimeout(detected.role);

  // 6. Request tracker
  const tracker = new RequestTracker({
    role:           detected.role || 'unknown',
    modelRequested: modelStr,
    modelUsed:      model,
    provider:       isGeminiModel(model) ? 'gemini-cli' : 'ramclouds',
    streaming:      stream,
  });

  logger.info({
    event:         logEvent,
    requestId:     tracker.requestId,
    ampProvider:   req.params.provider, // informational only — we don't route by this
    role:          detected.role,
    incomingModel: modelStr,
    resolvedModel: model,
    chain,
    timeoutMs,
    isResponsesRequest,
  });

  // 7. Route to the correct backend
  if (isGeminiModel(model)) {
    // ── Gemini CLI OAuth path
    if (stream) {
      await geminiStream({ res, model, body: optimizedBody, timeoutMs, tracker });
    } else {
      const response = await geminiRequest({ model, body: optimizedBody, timeoutMs });
      tracker.markComplete(1);
      res.json(response);
    }
  } else {
    // ── Ramclouds path — uses Ramclouds API key, NOT the AMP token
    const provider = config.getPrimaryProvider();
    if (!provider) {
      return res.status(503).json({
        type:  'error',
        error: { type: 'configuration_error', message: 'No provider configured' },
      });
    }
    tracker.provider = provider.name;

    if (isResponsesRequest) {
      // ── /responses path: translate Anthropic ↔ OpenAI Responses API format
      if (stream) {
        await streamAnthropicAsResponses({ res, model, optimizedBody, provider, timeoutMs, tracker });
      } else {
        // Non-streaming: fetch, parse Anthropic JSON, translate to Responses API format
        const response = await proxyNonStreaming({
          provider:  provider.name,
          path:      '/v1/messages',
          model,
          body:      optimizedBody,
          headers:   req.headers,
          timeoutMs,
          tracker,
        });

        if (response.status !== 200) {
          res.status(response.status);
          if (response.headers['content-type']) {
            res.set('Content-Type', response.headers['content-type']);
          }
          res.send(response.body);
          return;
        }

        let anthropicJson;
        try {
          anthropicJson = JSON.parse(response.body);
        } catch (e) {
          logger.error({ event: 'responses_parse_error', error: e.message, body: response.body.substring(0, 200) });
          return res.status(502).json({ type: 'error', error: { type: 'upstream_error', message: 'Failed to parse upstream response' } });
        }

        const translatedResponse = translateAnthropicToResponses(anthropicJson, model);
        res.status(200).json(translatedResponse);
      }
    } else {
      // ── Standard /messages path: pass through Anthropic format as-is
      if (stream) {
        await streamWithResilience({
          res,
          provider:  provider.name,
          path:      '/v1/messages',
          model,
          chain,
          body:      optimizedBody,
          headers:   req.headers,
          role:      detected.role,
          timeoutMs,
          tracker,
        });
      } else {
        const response = await proxyNonStreaming({
          provider:  provider.name,
          path:      '/v1/messages',
          model,
          body:      optimizedBody,
          headers:   req.headers,
          timeoutMs,
          tracker,
        });
        res.status(response.status);
        if (response.headers['content-type']) {
          res.set('Content-Type', response.headers['content-type']);
        }
        res.send(response.body);
      }
    }
  }
}

// ─── Middleware: route /api/* — passthrough vs. intercept ─────────────────────
// NOTE: router.all is registered first, but calls next() for AI provider routes.
// Express continues scanning the same router stack and finds the specific
// router.post handlers registered below. This is correct Express behaviour.

router.all('/api/*', (req, res, next) => {
  const p = req.path;

  // AI completion routes → fall through to dedicated handlers below
  if (PROVIDER_MESSAGES_RE.test(p) || PROVIDER_RESPONSES_RE.test(p)) {
    return next();
  }

  // Proxy's own dashboard API — let Express continue to dashboard router
  if (p === '/api/dashboard') {
    return next('router');
  }

  // webSearch2 — intercept before passthrough to avoid draining AMP free-tier credits
  if (p === '/api/internal' && req.query.webSearch2 !== undefined) {
    return handleWebSearch2(req, res);
  }

  // extractWebPageContent — fetch page directly instead of via ampcode.com
  if (p === '/api/internal' && req.query.extractWebPageContent !== undefined) {
    return handleExtractWebPage(req, res);
  }

  // Everything else → passthrough to ampcode.com
  return passthroughToAmp(req, res);
});

// ─── Intercept: POST /api/provider/:provider/v1/messages ─────────────────────

router.post('/api/provider/:provider/v1/messages', async (req, res) => {
  try {
    const body     = req.body;
    const modelStr = body?.model || '';
    const detected = detectRole(modelStr);

    let primaryModel, chain, model;

    if (!detected.role && !modelStr.includes('/')) {
      // Bare model name with no role/ prefix — pass through as-is to Ramclouds,
      // no remapping. This handles sub-agent calls like claude-haiku-4-5-20251001.
      primaryModel = modelStr;
      chain        = [modelStr];
      model        = modelStr;
    } else {
      ({ primaryModel, chain } = resolveModel(detected));
      model = getFirstHealthy(chain) || primaryModel;
    }

    await runAIRoutingPipeline({
      res, req, detected, chain, primaryModel, model,
      anthropicBody: { ...body, model: undefined },
      modelStr,
      logEvent: 'amp_provider_intercept',
    });
  } catch (err) {
    logger.error({ event: 'amp_provider_messages_error', error: err.message, stack: err.stack });
    if (!res.headersSent) res.status(500).json({ type: 'error', error: { type: 'internal_error', message: err.message } });
  }
});

// ─── Intercept: POST /api/provider/:provider/v1/responses ────────────────────
// OpenAI Responses API format → translate to Anthropic Messages, send to Ramclouds,
// translate Anthropic response back to OpenAI Responses API format.

router.post('/api/provider/:provider/v1/responses', async (req, res) => {
  try {
    const body     = req.body;
    const modelStr = body?.model || '';
    const detected = detectRole(modelStr);

    let primaryModel, chain, model;

    if (!detected.role && !modelStr.includes('/')) {
      // Bare model name — pass through as-is (e.g. "gpt-5.4" from oracle)
      primaryModel = modelStr;
      chain        = [modelStr];
      model        = modelStr;
    } else {
      ({ primaryModel, chain } = resolveModel(detected));
      model = getFirstHealthy(chain) || primaryModel;
    }

    const anthropicBody = translateResponsesToAnthropic(body, model);
    if (!anthropicBody) {
      return res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: '`input` must be a non-empty string or array with at least one valid message' } });
    }
    await runAIRoutingPipeline({
      res, req, detected, chain, primaryModel, model,
      anthropicBody,
      modelStr,
      logEvent: 'amp_provider_responses_intercept',
      isResponsesRequest: true,
    });
  } catch (err) {
    logger.error({ event: 'amp_provider_responses_error', error: err.message, stack: err.stack });
    if (!res.headersSent) res.status(500).json({ type: 'error', error: { type: 'internal_error', message: err.message } });
  }
});

module.exports = router;
