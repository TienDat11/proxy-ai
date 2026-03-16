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
const { optimizeRequest, getOrCreateCoalescedRequest } = require('../core/request-optimizer');
const { buildUpstreamRequest }  = require('../core/provider');
const RequestTracker            = require('../logging/request-tracker');
const logger                    = require('../logging/logger');

const router = express.Router();

// ─── Constants ────────────────────────────────────────────────────────────────

/** Base URL for AMP management API (all non-provider passthrough). */
const AMP_BASE_URL = (process.env.AMP_BASE_URL || config.ampBaseUrl || 'https://ampcode.com').replace(/\/$/, '');

/** Routes that need extended timeout and extra debug logging. */
const THREAD_ROUTE_RE = /\/threads|\/read_thread|\/api\/internal.*thread/i;

/**
 * Select passthrough timeout based on route type.
 * Thread/read routes need extended timeout; normal routes use standard timeout.
 */
function getPassthroughTimeout(path) {
  return THREAD_ROUTE_RE.test(path)
    ? config.ampPassthroughThreadTimeoutMs || 600_000
    : config.ampPassthroughTimeoutMs || 180_000;
}

// ─── Route patterns ───────────────────────────────────────────────────────────

const PROVIDER_MESSAGES_RE  = /^\/api\/provider\/[^/]+\/v1\/messages$/;
const PROVIDER_RESPONSES_RE = /^\/api\/provider\/[^/]+\/v1\/responses$/;

// Google Generative AI native API — e.g. /api/provider/google/v1beta1/publishers/google/models/gemini-3-flash-preview:generateContent
const GOOGLE_GENERATE_RE = /^\/api\/provider\/google\/(v1beta|v1beta1)\/publishers\/google\/models\/([^:]+):(generateContent|streamGenerateContent)$/;

const GOOGLE_ROLE_SET = new Set(['search', 'review', 'lookat', 'painter']);
const ANTHROPIC_ROLE_SET = new Set(['titling']);

// ─── Format translation: Google Generative AI ↔ Anthropic Messages ────────────

/**
 * Convert Google Generative AI request body → Anthropic Messages API format.
 * Google: { contents:[{role,parts:[{text}|{functionCall}|{functionResponse}]}],
 *           systemInstruction:{parts:[{text}]},
 *           generationConfig:{maxOutputTokens,...},
 *           tools:[{functionDeclarations:[{name,description,parameters}]}],
 *           toolConfig:{functionCallingConfig:{mode:"ANY"|"AUTO"|"NONE"}} }
 *
 * @returns {{ body: object, diagnostics: object }} Translated body + diagnostics
 */
function googleBodyToAnthropic(googleBody) {
  // Track part types for diagnostics
  const partsHistogram = { text: 0, functionCall: 0, functionResponse: 0, inlineData: 0, fileData: 0, unknown: 0 };
  const droppedUnsupportedParts = [];

  const systemParts = googleBody.systemInstruction?.parts || [];
  const system = systemParts.map(p => p.text || '').join('').trim() || undefined;

  // Tool ID correlation map: functionCall.name → tool_use.id
  // Ensures matching functionResponse uses the same ID
  const toolIdMap = new Map();

  // Generate a deterministic tool ID based on function name and position
  const generateToolId = (name, index) => `call_${name}_${index}`;

  // Convert contents (handling text, functionCall, functionResponse parts)
  let toolCallIndex = 0;
  const messages = (googleBody.contents || []).map(c => {
    const role = c.role === 'model' ? 'assistant' : 'user';
    const parts = c.parts || [];

    // Build Anthropic content blocks
    const content = parts.map(p => {
      if (p.text !== undefined) {
        partsHistogram.text++;
        return { type: 'text', text: p.text };
      }
      if (p.functionCall) {
        partsHistogram.functionCall++;
        // Model generated a tool call → Anthropic tool_use
        // Use deterministic ID based on function name and call index
        const toolId = generateToolId(p.functionCall.name, toolCallIndex++);
        toolIdMap.set(p.functionCall.name, toolId);
        return {
          type:  'tool_use',
          id:    toolId,
          name:  p.functionCall.name,
          input: p.functionCall.args || {},
        };
      }
      if (p.functionResponse) {
        partsHistogram.functionResponse++;
        // Tool result returned by user → Anthropic tool_result
        // Use the same ID that was generated for the matching functionCall
        const toolUseId = toolIdMap.get(p.functionResponse.name) || generateToolId(p.functionResponse.name, 0);
        return {
          type:        'tool_result',
          tool_use_id: toolUseId,
          content:     JSON.stringify(p.functionResponse.response || {}),
        };
      }
      if (p.inlineData) {
        partsHistogram.inlineData++;
        // inlineData contains base64-encoded media (images, audio, video)
        // Anthropic supports images via { type: "image", source: { ... } }
        // For now, we need to translate or reject
        const mimeType = p.inlineData.mimeType || '';
        if (mimeType.startsWith('image/')) {
          // Translate image to Anthropic format
          return {
            type: 'image',
            source: {
              type: 'base64',
              media_type: mimeType,
              data: p.inlineData.data,
            },
          };
        }
        // Non-image inlineData not supported
        droppedUnsupportedParts.push(`inlineData:${mimeType}`);
        return null;
      }
      if (p.fileData) {
        partsHistogram.fileData++;
        // fileData references files by URI - not directly translatable
        droppedUnsupportedParts.push(`fileData:${p.fileData.mimeType || 'unknown'}`);
        return null;
      }
      partsHistogram.unknown++;
      return null;
    }).filter(Boolean);

    if (content.length === 0) return null;

    // Simplify to string if all text blocks
    const allText = content.every(b => b.type === 'text');
    return {
      role,
      content: allText ? content.map(b => b.text).join('') : content,
    };
  }).filter(Boolean);

  // Convert Google functionDeclarations → Anthropic tools
  const tools = [];
  for (const toolGroup of (googleBody.tools || [])) {
    for (const fn of (toolGroup.functionDeclarations || [])) {
      tools.push({
        name:         fn.name,
        description:  fn.description || '',
        input_schema: fn.parameters || { type: 'object', properties: {} },
      });
    }
  }

  // Convert Google toolConfig → Anthropic tool_choice
  let tool_choice;
  const fcMode = googleBody.toolConfig?.functionCallingConfig?.mode;
  if (fcMode === 'ANY')  tool_choice = { type: 'any' };
  if (fcMode === 'NONE') tool_choice = { type: 'none' };
  // AUTO → omit (Anthropic default)

  const genConfig = googleBody.generationConfig || {};
  const body = {
    messages,
    system,
    max_tokens:  genConfig.maxOutputTokens || 4096,
    temperature: genConfig.temperature !== undefined ? genConfig.temperature : undefined,
    ...(tools.length > 0  ? { tools }       : {}),
    ...(tool_choice       ? { tool_choice }  : {}),
  };

  const diagnostics = {
    partsHistogram,
    droppedUnsupportedParts: [...new Set(droppedUnsupportedParts)],
    hasTools: tools.length > 0,
    toolMode: fcMode || 'AUTO',
    messageCount: messages.length,
  };

  return { body, diagnostics };
}

/**
 * Convert Anthropic non-streaming JSON response → Google Generative AI format.
 * Handles both text and tool_use content blocks.
 */
function anthropicToGoogleJson(anthropicJson, model) {
  const parts = [];
  for (const block of (anthropicJson.content || [])) {
    if (block.type === 'text') {
      parts.push({ text: block.text });
    } else if (block.type === 'tool_use') {
      // Anthropic tool_use → Google functionCall
      parts.push({
        functionCall: {
          name: block.name,
          args: block.input || {},
        },
      });
    }
  }
  if (parts.length === 0) parts.push({ text: '' });

  // Map Anthropic stop_reason → Google finishReason
  // Anthropic: end_turn, max_tokens, stop_sequence, tool_use
  // Google: STOP, MAX_TOKENS, SAFETY, RECITATION, OTHER
  let finishReason = 'STOP';
  if (anthropicJson.stop_reason === 'max_tokens') {
    finishReason = 'MAX_TOKENS';
  } else if (anthropicJson.stop_reason === 'tool_use') {
    finishReason = 'STOP'; // Google uses STOP for tool calls, indicates model finished
  } else if (anthropicJson.stop_reason === 'end_turn') {
    finishReason = 'STOP';
  }

  const usage = anthropicJson.usage || {};
  return {
    candidates: [{
      content:      { role: 'model', parts },
      finishReason,
      index:        0,
      safetyRatings: [],
    }],
    usageMetadata: {
      promptTokenCount:     usage.input_tokens  || 0,
      candidatesTokenCount: usage.output_tokens || 0,
      totalTokenCount:      (usage.input_tokens || 0) + (usage.output_tokens || 0),
    },
    modelVersion: model,
  };
}

function inferRoleFromGooglePath(pathname) {
  if (/\/(search|review|lookat|painter)\//i.test(pathname)) {
    return pathname.match(/\/(search|review|lookat|painter)\//i)[1].toLowerCase();
  }
  if (/\/titling\//i.test(pathname)) {
    return 'titling';
  }
  return null;
}

function resolvePipeline({ detectedRole, pathRole, incomingPath, operation, isStreaming }) {
  const role = detectedRole || pathRole || null;
  const googleOperation = operation || null;

  if (role && GOOGLE_ROLE_SET.has(role)) {
    logger.info({
      event: 'mode_route_mapping',
      role,
      incomingPath,
      selectedPipeline: 'google_native',
      googleOperation,
      isStreaming,
    });
    return { role, selectedPipeline: 'google_native' };
  }

  if (role && ANTHROPIC_ROLE_SET.has(role)) {
    logger.info({
      event: 'mode_route_mapping',
      role,
      incomingPath,
      selectedPipeline: 'anthropic_messages',
      googleOperation,
      isStreaming,
    });
    return { role, selectedPipeline: 'anthropic_messages' };
  }

  logger.info({
    event: 'mode_route_mapping',
    role: role || 'unknown',
    incomingPath,
    selectedPipeline: 'default',
    googleOperation,
    isStreaming,
  });
  return { role, selectedPipeline: 'default' };
}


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

function normalizeSearchQuery(query) {
  if (!query || typeof query !== 'string') return '';
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i]);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

function mergeSearchResults(searchResultsByQuery, maxResults) {
  const seen = new Set();
  const merged = [];
  for (const { results } of searchResultsByQuery) {
    for (const r of (results || [])) {
      if (r.url && !seen.has(r.url)) {
        seen.add(r.url);
        merged.push(r);
      }
    }
  }
  return merged.slice(0, maxResults || 10);
}

// ─── webSearch2 intercept ─────────────────────────────────────────────────────

/**
 * Handle AMP's built-in webSearch2 — dùng Exa/Tavily thay vì AMP free-tier credits.
 * AMP calls: POST /api/internal?webSearch2  body: { query, threadId, requestId }
 * Response format AMP expects: { results: [{ title, url, snippet, content }], query }
 */
async function handleWebSearch2(req, res) {
  // AMP gửi body dạng RPC: { method: "webSearch2", params: { objective, searchQueries: string[], maxResults, ... } }
  const params = req.body?.params || {};

  // Dùng objective làm primary query (mô tả mục tiêu nghiên cứu),
  // fallback sang searchQueries[0], rồi join tất cả queries nếu cần.
  const query =
    params.objective ||
    (Array.isArray(params.searchQueries) ? params.searchQueries[0] : params.searchQueries) ||
    req.body?.query || req.body?.q || '';

  // Nếu có nhiều searchQueries, tìm từng query và merge kết quả
  const rawQueries = Array.isArray(params.searchQueries) && params.searchQueries.length > 0
    ? params.searchQueries
    : [query].filter(Boolean);

  const dedupedQueries = [];
  const seenQueries = new Set();
  for (const rawQuery of rawQueries) {
    const normalized = normalizeSearchQuery(rawQuery);
    if (!normalized || seenQueries.has(normalized)) continue;
    seenQueries.add(normalized);
    dedupedQueries.push(rawQuery.trim());
  }

  logger.info({
    event:        'websearch2_intercept',
    objective:    (params.objective || '').substring(0, 100),
    queries:      rawQueries.map(q => q.substring(0, 80)),
    mergedQueries: rawQueries.length,
    maxResults:   params.maxResults,
    source:       'webSearch2',
  });

  if (!query) {
    return res.json({ ok: true, result: { results: [], showParallelAttribution: false } });
  }

  // Parallel search với concurrency limit 3
  const searchRuns = await mapWithConcurrency(dedupedQueries, 3, async (searchQuery) => ({
    query: searchQuery,
    results: await doWebSearch(searchQuery),
  }));

  const finalResults = mergeSearchResults(searchRuns, params.maxResults || 10);
  const avoidedModelTurns = Math.max(dedupedQueries.length - 1, 0);

  logger.info({
    event:             'websearch2_done',
    mergedQueries:    dedupedQueries.length,
    avoidedModelTurns,
    resultsOut:       finalResults.length,
    concurrencyLimit: 3,
  });
  // Amp CLI expects: { ok: true, result: { results: [...], showParallelAttribution: false } }
  // Source: ~/.amp/package/dist/main.js — K.result.results is what Amp reads
  return res.json({
    ok: true,
    result: {
      results: finalResults,
      showParallelAttribution: false,
    },
  });
}

// ─── extractWebPageContent intercept ─────────────────────────────────────────

/**
 * Handle AMP's built-in extractWebPageContent — fetch trực tiếp thay vì qua ampcode.com.
 * AMP calls: POST /api/internal?extractWebPageContent
 * Body RPC format: { method: "extractWebPageContent", params: { url, objective, forceRefetch, isFreeTierRequest, thread } }
 *
 * Response format (from ~/.amp/package/dist/main.js):
 *   if(!K.ok) throw Error(K.error.message||K.error.code);
 *   let z = K.result;
 *   G = z.excerpts?.length > 0 ? z.excerpts.join("\n---\n") : z.fullContent || "(no content)";
 * → Must return: { ok: true, result: { fullContent: "...", excerpts: [] } }
 */
async function handleExtractWebPage(req, res) {
  // AMP gửi body dạng RPC: { method: "extractWebPageContent", params: { url, objective, ... } }
  const params = req.body?.params || {};
  const url = params.url || params.pageUrl || req.body?.url || req.body?.pageUrl || '';

  logger.info({
    event:     'extractWebPage_intercept',
    url:       url.substring(0, 100),
    objective: (params.objective || '').substring(0, 80),
  });

  if (!url) {
    return res.json({ ok: true, result: { fullContent: '', excerpts: [] } });
  }

  // ── SSRF guard ────────────────────────────────────────────────────────────
  // Only allow http/https; block private/internal network destinations.
  {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      logger.warn({ event: 'ssrf_rejected', url: url.substring(0, 100), reason: 'invalid_url' });
      return res.json({ ok: false, error: { message: 'Invalid URL', code: 'SSRF_BLOCKED' } });
    }

    const proto = parsedUrl.protocol;
    if (proto !== 'http:' && proto !== 'https:') {
      logger.warn({ event: 'ssrf_rejected', url: url.substring(0, 100), reason: 'disallowed_scheme', scheme: proto });
      return res.json({ ok: false, error: { message: `URL scheme '${proto}' is not allowed`, code: 'SSRF_BLOCKED' } });
    }

    const hostname = parsedUrl.hostname.toLowerCase();
    // Normalise IPv6 brackets: [::1] → ::1
    const host = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;

    // Helper: check whether a dotted-decimal IPv4 address falls in a CIDR block.
    function inCIDR(ipStr, cidrNet, cidrBits) {
      const ipParts   = ipStr.split('.').map(Number);
      const netParts  = cidrNet.split('.').map(Number);
      if (ipParts.length !== 4 || ipParts.some(isNaN) || netParts.length !== 4) return false;
      const ipNum  = (ipParts[0] << 24 | ipParts[1] << 16 | ipParts[2] << 8 | ipParts[3]) >>> 0;
      const netNum = (netParts[0] << 24 | netParts[1] << 16 | netParts[2] << 8 | netParts[3]) >>> 0;
      const mask   = cidrBits === 0 ? 0 : (~0 << (32 - cidrBits)) >>> 0;
      return (ipNum & mask) === (netNum & mask);
    }

    const privateReason = (
      host === 'localhost'                           ? 'localhost'         :
      host === '::1'                                 ? 'ipv6_loopback'     :
      inCIDR(host, '127.0.0.0', 8)                  ? 'loopback'          :
      inCIDR(host, '10.0.0.0', 8)                   ? 'private_10'        :
      inCIDR(host, '172.16.0.0', 12)                ? 'private_172'       :
      inCIDR(host, '192.168.0.0', 16)               ? 'private_192'       :
      inCIDR(host, '169.254.0.0', 16)               ? 'link_local'        :
      null
    );

    if (privateReason) {
      logger.warn({ event: 'ssrf_rejected', url: url.substring(0, 100), reason: privateReason, host });
      return res.json({ ok: false, error: { message: `Requests to private/internal hosts are not allowed (${privateReason})`, code: 'SSRF_BLOCKED' } });
    }
  }
  // ── end SSRF guard ────────────────────────────────────────────────────────

  try {
    const pageRes = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; amp-turbo-proxy/1.0)',
        'Accept':     'text/html,application/xhtml+xml,text/plain',
      },
      signal: AbortSignal.timeout(15_000),
    });

    const html = await pageRes.text();

    // Strip HTML tags để lấy plain text
    const fullContent = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .substring(0, 50_000); // Amp truncates at 262144 bytes; we cap at 50KB for safety

    logger.info({ event: 'extractWebPage_success', url: url.substring(0, 80), chars: fullContent.length });

    // Amp CLI reads K.result.excerpts first, falls back to K.result.fullContent
    return res.json({
      ok: true,
      result: {
        fullContent,
        excerpts: [],   // no excerpt splitting — Amp will use fullContent
      },
    });

  } catch (err) {
    logger.warn({ event: 'extractWebPage_fail', url: url.substring(0, 80), error: err.message });
    // Return ok:false so Amp shows a proper error instead of crashing
    return res.json({ ok: false, error: { message: err.message, code: 'FETCH_FAILED' } });
  }
}

// ─── Google Generative AI API intercept ──────────────────────────────────────

/**
 * Handle Google Generative AI API requests (used by handoff/lookat/search roles).
 * Amp CLI dispatches these via google-genai-sdk to:
 *   POST /api/provider/google/v1beta1/publishers/google/models/:model:(generateContent|streamGenerateContent)
 *
 * We intercept, translate Google format → Anthropic, route to Ramclouds, translate back.
 */
async function handleGoogleGenerate(req, res, googleModel, isStreaming, googleOperation = 'generateContent') {
  // Detect role and resolve model from our amp-modes config
  const detected = detectRole(googleModel);
  const pathRole = inferRoleFromGooglePath(req.path);
  const pipelineDecision = resolvePipeline({
    detectedRole: detected.role,
    pathRole,
    incomingPath: req.path,
    operation: googleOperation,
    isStreaming,
  });
  const { primaryModel, chain } = resolveModel({
    ...detected,
    role: pipelineDecision.role || detected.role,
  });
  const model = getFirstHealthy(chain) || primaryModel;

  logger.info({
    event:         'google_api_intercept',
    googleModel,
    resolvedRole:  detected.role,
    resolvedModel: model,
    isStreaming,
    chain,
    hasTools:      Array.isArray(req.body?.tools) && req.body.tools.length > 0,
    toolMode:      req.body?.toolConfig?.functionCallingConfig?.mode,
  });

  const provider = config.getPrimaryProvider();
  if (!provider) {
    return res.status(503).json({ error: { code: 503, message: 'No provider configured', status: 'UNAVAILABLE' } });
  }

  // Convert Google request → Anthropic format, then optimize
  const { body: anthropicBodyBase, diagnostics: googleDiagnostics } = googleBodyToAnthropic(req.body);
  const anthropicBody = {
    ...anthropicBodyBase,
    // Google generateContent (non-streaming) should map to non-streaming Anthropic call.
    // streamGenerateContent keeps streaming behavior.
    stream: isStreaming,
  };
  const optimizedBody = optimizeRequest({ body: anthropicBody, role: detected.role, model });
  const timeoutMs     = config.getTimeout(detected.role);

  // Log Google request diagnostics
  logger.info({
    event: 'google_request_diagnostics',
    role: detected.role,
    googleModel,
    resolvedModel: model,
    streaming: isStreaming,
    ...googleDiagnostics,
  });

  // Capability check: painter role with image-generation models
  // Google image-generation models may not be fully supported through Anthropic API
  if (detected.role === 'painter' && googleModel.includes('image')) {
    logger.warn({
      event: 'unsupported_capability',
      role: detected.role,
      model: googleModel,
      capability: 'image_generation',
      message: 'Image generation through Anthropic API not fully supported',
    });
    // Return explicit error instead of silent degradation
    return res.status(400).json({
      error: {
        code: 400,
        message: 'Image generation capability not supported through this proxy path',
        status: 'UNSUPPORTED_CAPABILITY',
        capability: 'image_generation',
        suggestion: 'Use native Google API endpoint for image generation',
      },
    });
  }

  // Capability check: dropped unsupported multimodal parts
  if (googleDiagnostics.droppedUnsupportedParts.length > 0 && (detected.role === 'lookat' || detected.role === 'search')) {
    logger.warn({
      event: 'multimodal_parts_dropped',
      role: detected.role,
      droppedParts: googleDiagnostics.droppedUnsupportedParts,
    });
    // For lookat with unsupported multimodal, return explicit error
    if (detected.role === 'lookat' && googleDiagnostics.droppedUnsupportedParts.some(p => !p.includes('image/'))) {
      return res.status(400).json({
        error: {
          code: 400,
          message: `Unsupported multimodal content types: ${googleDiagnostics.droppedUnsupportedParts.join(', ')}`,
          status: 'UNSUPPORTED_CAPABILITY',
          capability: 'multimodal',
        },
      });
    }
  }

  const tracker = new RequestTracker({
    role:           detected.role || 'unknown',
    modelRequested: googleModel,
    modelUsed:      model,
    provider:       provider.name,
    streaming:      isStreaming,
  });

  if (isStreaming) {
    // Streaming: convert Anthropic SSE → Google SSE chunks
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type':  'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection':    'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
    }

    const controller  = new AbortController();
    const totalTimer  = setTimeout(() => controller.abort(), timeoutMs);
    const heartbeat   = setInterval(() => { if (!res.writableEnded) res.write(': heartbeat\n\n'); }, 15_000);

    try {
      const { url, options } = buildUpstreamRequest({
        provider: provider.name,
        path:     '/v1/messages',
        model,
        body:     { ...optimizedBody, stream: true },
        headers:  {},
        stream:   true,
        signal:   controller.signal,
      });

      const upstream = await fetch(url, options);
      if (!upstream.ok) {
        const errText = await upstream.text().catch(() => '');
        logger.error({ event: 'google_stream_upstream_error', status: upstream.status, body: errText.substring(0, 200) });
        if (!res.writableEnded) { res.write(`data: ${JSON.stringify({ error: { message: `Upstream ${upstream.status}` } })}\n\n`); res.end(); }
        return;
      }

      tracker.markTTFBStart();
      const reader  = upstream.body.getReader ? upstream.body.getReader() : null;
      const decoder = new TextDecoder();
      let buffer = '';

      const processLine = (line) => {
        if (!line.startsWith('data: ')) return;
        const jsonStr = line.slice(6).trim();
        if (!jsonStr || jsonStr === '[DONE]') return;
        let evt; try { evt = JSON.parse(jsonStr); } catch {
          logger.warn({ event: 'google_stream_parse_error', line: line.substring(0, 100) });
          return;
        }

        if (evt.type === 'message_start') tracker.markTTFB();

        if (evt.type === 'content_block_delta') {
          if (evt.delta?.type === 'text_delta') {
            const chunk = { candidates: [{ content: { role: 'model', parts: [{ text: evt.delta.text || '' }] }, index: 0 }] };
            if (!res.writableEnded) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          } else if (evt.delta?.type === 'input_json_delta') {
            // Tool input partial JSON - log for debugging but don't send to client
            // Google SSE format doesn't have a direct equivalent for partial JSON
            logger.debug({ event: 'google_stream_tool_delta', index: evt.index, partial_json: evt.delta?.partial_json?.substring(0, 50) });
          }
        } else if (evt.type === 'content_block_start' && evt.content_block?.type === 'tool_use') {
          // Tool use started - log for correlation
          logger.info({ event: 'google_stream_tool_start', name: evt.content_block.name, id: evt.content_block.id });
        } else if (evt.type === 'content_block_stop') {
          // Content block finished - could be tool_use completion
          logger.debug({ event: 'google_stream_block_stop', index: evt.index });
        } else if (evt.type === 'message_stop') {
          const finishReason = evt.message?.stop_reason === 'tool_use' ? 'STOP' :
                               evt.message?.stop_reason === 'max_tokens' ? 'MAX_TOKENS' : 'STOP';
          const finalChunk = { candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason, index: 0 }] };
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
        }
      };

      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n'); buffer = lines.pop();
          for (const line of lines) processLine(line.trimEnd());
        }
        if (buffer.trim()) processLine(buffer.trimEnd());
      }

      tracker.markComplete(1);
      logger.info({ event: 'google_stream_complete', role: detected.role, model });

    } catch (err) {
      logger.error({ event: 'google_stream_error', error: err.message });
    } finally {
      clearTimeout(totalTimer);
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    }

  } else {
    // Non-streaming: fetch Anthropic response → translate to Google JSON
    const response = await proxyNonStreaming({
      provider:  provider.name,
      path:      '/v1/messages',
      model,
      chain,
      body:      optimizedBody,
      headers:   {},
      role:      detected.role,
      timeoutMs,
      tracker,
    });

    if (response.status !== 200) {
      logger.error({ event: 'google_upstream_error', status: response.status, body: response.body.substring(0, 200) });
      return res.status(response.status).send(response.body);
    }

    const anthropicJson  = JSON.parse(response.body);
    const googleResponse = anthropicToGoogleJson(anthropicJson, model);

    tracker.markComplete(1);
    logger.info({ event: 'google_api_success', role: detected.role, model });
    return res.json(googleResponse);
  }
}

// ─── Helper: passthrough a raw request to ampcode.com ────────────────────────

// ─── Micro-cache for high-frequency internal polling routes ──────────────────
// These three routes are polled repeatedly by Amp CLI and are safe to cache briefly.
// Only POST 200 JSON responses are cached; no side-effect routes are included.
const INTERNAL_CACHE_ROUTES = {
  'getUserInfo':            30_000,  // TTL 30 s
  'getUserFreeTierStatus':  20_000,  // TTL 20 s
  'threadDisplayCostInfo':  15_000,  // TTL 15 s
};

/** @type {Map<string, { body: string, contentType: string, expiresAt: number }>} */
const internalPassthroughCache = new Map();

/**
 * Extract the cacheable route key from a URL query string, or null if not cacheable.
 * Matches GET params like `?getUserInfo`, `?threadDisplayCostInfo=…`.
 */
function getInternalCacheKey(method, urlStr, responseStatus, responseContentType) {
  if (method !== 'POST') return null;
  if (responseStatus !== 200) return null;
  if (typeof responseContentType !== 'string' || !responseContentType.includes('application/json')) return null;
  const qs = urlStr.includes('?') ? urlStr.substring(urlStr.indexOf('?') + 1) : '';
  for (const route of Object.keys(INTERNAL_CACHE_ROUTES)) {
    if (qs === route || qs.startsWith(route + '=') || qs.startsWith(route + '&')) {
      return route;
    }
  }
  return null;
}

async function passthroughToAmp(req, res) {
  // Rebuild query string if present
  const qs = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
  const targetUrl = `${AMP_BASE_URL}${req.path}${qs}`;

  // ── Micro-cache: serve repeated internal polling calls without hitting upstream ──
  if (req.method === 'POST') {
    const qs2 = qs.startsWith('?') ? qs.slice(1) : qs;
    const cacheRouteKey = Object.keys(INTERNAL_CACHE_ROUTES).find(k =>
      qs2 === k || qs2.startsWith(k + '=') || qs2.startsWith(k + '&')
    );
    if (cacheRouteKey) {
      const cached = internalPassthroughCache.get(cacheRouteKey);
      if (cached && Date.now() < cached.expiresAt) {
        logger.info({
          event:    'internal_passthrough_cache_hit',
          cacheKey: cacheRouteKey,
          ttlMs:    INTERNAL_CACHE_ROUTES[cacheRouteKey],
        });
        res.status(200).set('Content-Type', cached.contentType).send(cached.body);
        return;
      }
      logger.info({
        event:    'internal_passthrough_cache_miss',
        cacheKey: cacheRouteKey,
        ttlMs:    INTERNAL_CACHE_ROUTES[cacheRouteKey],
      });
    }
  }
  // ── end micro-cache lookup ────────────────────────────────────────────────

  logger.info({
    event: 'amp_passthrough',
    method: req.method,
    path:   req.path,
    target: targetUrl,
  });

  // ── Thread-route diagnostic logging
  const passthroughTimeoutMs = getPassthroughTimeout(req.path);
  const isThreadRoute = THREAD_ROUTE_RE.test(req.path);
  if (config.ampPassthroughDebugThreads && isThreadRoute) {
    logger.info({
      event: 'amp_passthrough_thread_debug',
      method: req.method,
      path: req.path,
      query: req.query,
      timeoutMs: passthroughTimeoutMs,
      contentTypeIn: req.headers['content-type'] || null,
      acceptIn: req.headers['accept'] || null,
      hasCookie: !!req.headers['cookie'],
      hasAuthorization: !!req.headers['authorization'],
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), passthroughTimeoutMs);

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

    // ── Forward safe headers (do NOT forward `host` — must be ampcode.com's host)
    const forwardHeaders = [
      'anthropic-version', 'anthropic-beta',
      'accept', 'user-agent',
      'x-request-id',
      // Session/browser headers needed for thread APIs
      'origin', 'referer', 'accept-language',
      'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest',
      'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform',
    ];
    for (const h of forwardHeaders) {
      if (req.headers[h]) fetchOptions.headers[h] = req.headers[h];
    }

    // ── Forward cookies (required for AMP session auth on thread routes)
    if (config.ampPassthroughForwardCookies && req.headers['cookie']) {
      fetchOptions.headers['cookie'] = req.headers['cookie'];
    }

    // ── Forward x-amp-* prefixed headers (AMP-specific session headers)
    for (const [h, v] of Object.entries(req.headers)) {
      if (h.startsWith('x-amp-') && !fetchOptions.headers[h]) {
        fetchOptions.headers[h] = v;
      }
    }

    const upstream    = await fetch(targetUrl, fetchOptions);
    const contentType = upstream.headers.get('content-type') || '';

    if (config.ampPassthroughDebugThreads && isThreadRoute) {
      logger.info({
        event: 'amp_passthrough_thread_debug_response',
        path: req.path,
        upstreamStatus: upstream.status,
        responseContentType: contentType,
      });
    }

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
      // ── Micro-cache: store cacheable internal polling responses ──────────
      const cacheKey = getInternalCacheKey(req.method, req.url, upstream.status, contentType);
      if (cacheKey) {
        internalPassthroughCache.set(cacheKey, {
          body,
          contentType: contentType || 'application/json',
          expiresAt: Date.now() + INTERNAL_CACHE_ROUTES[cacheKey],
        });
      }
      // ── end cache write ─────────────────────────────────────────────────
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
  // Anthropic Messages API default is NON-streaming when `stream` is omitted.
  // Important for tool helper calls (e.g. handoff create_handoff_context) that use messages.create() without stream:true.
  const stream = anthropicBody.stream === true;
  const ingressStartTime = Date.now();

  // 4. Optimise request (prompt cache, thinking budget, per-role max_tokens)
  const optimizedBody = optimizeRequest({
    body:  anthropicBody,
    role:  detected.role,
    model,
  });

  // Shape log to compare requests across models/roles (useful for latency debugging)
  logger.info({
    event:          'request_shape',
    role:           detected.role,
    incomingModel:  modelStr,
    resolvedModel:  model,
    stream,
    maxTokens:      optimizedBody.max_tokens,
    hasThinking:    !!optimizedBody.thinking,
    thinkingBudget: optimizedBody.thinking?.budget_tokens || 0,
    messageCount:   Array.isArray(optimizedBody.messages) ? optimizedBody.messages.length : 0,
    toolCount:      Array.isArray(optimizedBody.tools) ? optimizedBody.tools.length : 0,
    systemLen:      typeof optimizedBody.system === 'string'
      ? optimizedBody.system.length
      : (Array.isArray(optimizedBody.system) ? JSON.stringify(optimizedBody.system).length : 0),
  });

  // 5. Role timeout
  const timeoutMs = config.getTimeout(detected.role);

  // 6. Request tracker
  const tracker = new RequestTracker({
    role:             detected.role || 'unknown',
    modelRequested:   modelStr,
    modelUsed:        model,
    provider:         isGeminiModel(model) ? 'gemini-cli' : 'ramclouds',
    streaming:        stream,
    requestStartTime: ingressStartTime,
    // Propagate x-request-id from the client as parentRequestId so sub-agent/tool
    // calls can be correlated back to the originating oracle/librarian request.
    parentRequestId:  req.headers['x-request-id'] || null,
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

  // Extra debug logging for handoff/lookat — these roles create new threads and read URLs
  if (detected.role === 'handoff' || detected.role === 'lookat') {
    const msgCount = optimizedBody.messages?.length || 0;
    const lastMsg  = optimizedBody.messages?.[msgCount - 1];
    logger.info({
      event:       `${detected.role}_debug`,
      requestId:   tracker.requestId,
      model,
      msgCount,
      hasThinking: !!optimizedBody.thinking,
      toolChoice:  optimizedBody.tool_choice?.type || 'none',
      lastMsgRole: lastMsg?.role,
      systemLen:   typeof optimizedBody.system === 'string' ? optimizedBody.system.length : JSON.stringify(optimizedBody.system || '').length,
    });
  }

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
        // Use coalescing to deduplicate identical in-flight requests (same as /messages path).
        const response = await getOrCreateCoalescedRequest({
          body: optimizedBody,
          execute: () => proxyNonStreaming({
            provider:  provider.name,
            path:      '/v1/messages',
            model,
            chain,
            body:      optimizedBody,
            headers:   req.headers,
            role:      detected.role,
            timeoutMs,
            tracker,
          }),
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
        const response = await getOrCreateCoalescedRequest({
          body: optimizedBody,
          execute: () => proxyNonStreaming({
            provider:  provider.name,
            path:      '/v1/messages',
            model,
            chain,
            body:      optimizedBody,
            headers:   req.headers,
            role:      detected.role,
            timeoutMs,
            tracker,
          }),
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

  // Google Generative AI native API — intercept and route to Ramclouds
  // Path: /api/provider/google/v1beta1/publishers/google/models/:model:(generateContent|streamGenerateContent)
  const googleMatch = GOOGLE_GENERATE_RE.exec(p);
  if (googleMatch) {
    const googleApiVersion = googleMatch[1];
    const googleModel = googleMatch[2];
    const operation   = googleMatch[3];
    const isStreaming = operation === 'streamGenerateContent' || req.query.alt === 'sse';

    logger.info({
      event: 'google_route_match',
      apiVersion: googleApiVersion,
      incomingPath: p,
      googleOperation: operation,
      isStreaming,
    });

    return handleGoogleGenerate(req, res, googleModel, isStreaming, operation);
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
