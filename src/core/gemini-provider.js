/**
 * Gemini Provider — OAuth-based Gemini CLI Integration
 *
 * Connects to Google's Cloud Code Assist endpoint using Gemini CLI OAuth credentials.
 * Supports gemini-2.5-pro, gemini-2.5-flash, gemini-3-pro, gemini-3-flash models.
 *
 * Authentication flow:
 * 1. Check for existing OAuth creds at ~/.gemini/oauth_creds.json
 * 2. Use access_token (auto-refresh if expired)
 * 3. Route to cloudcode-pa.googleapis.com or generativelanguage.googleapis.com
 *
 * Translates Anthropic Messages API format → Gemini format → back.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const logger = require('../logging/logger');

// Gemini CLI OAuth credentials location
const GEMINI_CREDS_PATH = path.join(os.homedir(), '.gemini', 'oauth_creds.json');

// Google OAuth endpoints
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

// Gemini CLI's public OAuth client credentials (extracted from @google/gemini-cli-core)
// Note: It's ok to use this because this is an installed application
// as described here: https://developers.google.com/identity/protocols/oauth2#installed
// Override via env: GEMINI_OAUTH_CLIENT_ID / GEMINI_OAUTH_CLIENT_SECRET
const GEMINI_CLI_CLIENT_ID = process.env.GEMINI_OAUTH_CLIENT_ID || [
  '681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j',
  '.apps.googleusercontent.com',
].join('');
const GEMINI_CLI_CLIENT_SECRET = process.env.GEMINI_OAUTH_CLIENT_SECRET || [
  'GOCSPX-4uHgMPm-1o7Sk',
  '-geV6Cu5clXFsxl',
].join('');

// API endpoints
// Cloud Code Assist (what Gemini CLI uses internally)
const CLOUD_CODE_BASE = 'https://cloudcode-pa.googleapis.com';
const CLOUD_CODE_VERSION = 'v1internal';
// Standard Gemini API (public, supports standard generateContent format)
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';

// Supported models
const GEMINI_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-3-flash',
  'gemini-3-flash-preview',
  'gemini-3-pro',
  'gemini-3-pro-preview',
  'gemini-3-pro-image',
];

// In-memory token cache
let tokenCache = null;

// Cloud Code project ID cache
let projectIdCache = null;

/**
 * Check if Gemini CLI credentials exist.
 * @returns {boolean}
 */
function hasGeminiCredentials() {
  try {
    return fs.existsSync(GEMINI_CREDS_PATH);
  } catch {
    return false;
  }
}

/**
 * Read Gemini CLI OAuth credentials.
 * @returns {object|null}
 */
function readGeminiCredentials() {
  try {
    const raw = fs.readFileSync(GEMINI_CREDS_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    logger.warn({
      event: 'gemini_creds_read_error',
      path: GEMINI_CREDS_PATH,
      error: err.message,
    });
    return null;
  }
}

/**
 * Refresh the access token using refresh_token.
 * @param {string} refreshToken
 * @returns {Promise<{access_token: string, expires_in: number}>}
 */
async function refreshAccessToken(refreshToken) {
  const body = new URLSearchParams({
    client_id: GEMINI_CLI_CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

  if (GEMINI_CLI_CLIENT_SECRET) {
    body.set('client_secret', GEMINI_CLI_CLIENT_SECRET);
  }

  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Token refresh failed (${resp.status}): ${errText}`);
  }

  const data = await resp.json();

  logger.info({
    event: 'gemini_token_refreshed',
    expiresIn: data.expires_in,
  });

  return data;
}

/**
 * Get a valid access token (cached or refreshed).
 * @returns {Promise<string>}
 */
async function getAccessToken() {
  // Check cache
  if (tokenCache && Date.now() < tokenCache.expiresAt - 60000) {
    return tokenCache.accessToken;
  }

  const creds = readGeminiCredentials();
  if (!creds) {
    throw new Error('No Gemini CLI credentials found. Run "gemini" CLI first to authenticate.');
  }

  // If we have a valid access_token in creds and it's not expired
  if (creds.access_token && creds.expiry_date && Date.now() < creds.expiry_date - 60000) {
    tokenCache = {
      accessToken: creds.access_token,
      expiresAt: creds.expiry_date,
    };
    return creds.access_token;
  }

  // Need to refresh
  if (!creds.refresh_token) {
    throw new Error('No refresh_token in Gemini CLI credentials. Run "gemini" CLI to re-authenticate.');
  }

  const refreshed = await refreshAccessToken(creds.refresh_token);

  tokenCache = {
    accessToken: refreshed.access_token,
    expiresAt: Date.now() + (refreshed.expires_in || 3600) * 1000,
  };

  // Optionally save updated tokens back to creds file
  try {
    creds.access_token = refreshed.access_token;
    creds.expiry_date = tokenCache.expiresAt;
    fs.writeFileSync(GEMINI_CREDS_PATH, JSON.stringify(creds, null, 2));
  } catch (err) {
    logger.warn({ event: 'gemini_creds_save_error', error: err.message });
  }

  return refreshed.access_token;
}

/**
 * Check if a model is a Gemini model.
 * @param {string} model
 * @returns {boolean}
 */
function isGeminiModel(model) {
  return GEMINI_MODELS.some(m => model.includes(m));
}

/**
 * Convert Anthropic Messages API format to Gemini format.
 * @param {object} anthropicBody - Anthropic request body
 * @returns {object} Gemini request body
 */
function convertAnthropicToGemini(anthropicBody) {
  const geminiBody = {
    contents: [],
    generationConfig: {},
  };

  // Convert system prompt
  if (anthropicBody.system) {
    const systemText = typeof anthropicBody.system === 'string'
      ? anthropicBody.system
      : Array.isArray(anthropicBody.system)
        ? anthropicBody.system.map(b => b.text || '').join('\n')
        : '';

    if (systemText) {
      geminiBody.systemInstruction = {
        parts: [{ text: systemText }],
      };
    }
  }

  // Convert messages
  if (anthropicBody.messages) {
    for (const msg of anthropicBody.messages) {
      const role = msg.role === 'assistant' ? 'model' : 'user';
      const parts = [];

      if (typeof msg.content === 'string') {
        parts.push({ text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'text') {
            parts.push({ text: block.text });
          } else if (block.type === 'tool_use') {
            parts.push({
              functionCall: {
                name: block.name,
                args: block.input || {},
              },
            });
          } else if (block.type === 'tool_result') {
            parts.push({
              functionResponse: {
                name: block.tool_use_id || 'tool',
                response: { result: typeof block.content === 'string' ? block.content : JSON.stringify(block.content) },
              },
            });
          }
        }
      }

      if (parts.length > 0) {
        geminiBody.contents.push({ role, parts });
      }
    }
  }

  // Convert generation config
  if (anthropicBody.max_tokens) {
    geminiBody.generationConfig.maxOutputTokens = anthropicBody.max_tokens;
  }
  if (anthropicBody.temperature !== undefined) {
    geminiBody.generationConfig.temperature = anthropicBody.temperature;
  }
  if (anthropicBody.top_p !== undefined) {
    geminiBody.generationConfig.topP = anthropicBody.top_p;
  }
  if (anthropicBody.stop_sequences) {
    geminiBody.generationConfig.stopSequences = anthropicBody.stop_sequences;
  }

  // Convert tools
  if (anthropicBody.tools && anthropicBody.tools.length > 0) {
    geminiBody.tools = [{
      functionDeclarations: anthropicBody.tools.map(tool => ({
        name: tool.name,
        description: tool.description || '',
        parameters: tool.input_schema || {},
      })),
    }];
  }

  return geminiBody;
}

/**
 * Convert Gemini response to Anthropic Messages API format.
 * @param {object} geminiResp - Gemini response
 * @param {string} model - Model used
 * @returns {object} Anthropic-format response
 */
function convertGeminiToAnthropic(geminiResp, model) {
  const content = [];

  if (geminiResp.candidates && geminiResp.candidates[0]) {
    const candidate = geminiResp.candidates[0];

    if (candidate.content && candidate.content.parts) {
      for (const part of candidate.content.parts) {
        if (part.text) {
          content.push({ type: 'text', text: part.text });
        }
        if (part.functionCall) {
          content.push({
            type: 'tool_use',
            id: `toolu_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
            name: part.functionCall.name,
            input: part.functionCall.args || {},
          });
        }
      }
    }
  }

  // Build usage info
  const usage = {
    input_tokens: geminiResp.usageMetadata?.promptTokenCount || 0,
    output_tokens: geminiResp.usageMetadata?.candidatesTokenCount || 0,
  };

  return {
    id: `msg_gemini_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model,
    content: content.length > 0 ? content : [{ type: 'text', text: '' }],
    stop_reason: mapStopReason(geminiResp.candidates?.[0]?.finishReason),
    usage,
  };
}

/**
 * Map Gemini finishReason to Anthropic stop_reason.
 */
function mapStopReason(finishReason) {
  switch (finishReason) {
    case 'STOP': return 'end_turn';
    case 'MAX_TOKENS': return 'max_tokens';
    case 'SAFETY': return 'end_turn';
    case 'RECITATION': return 'end_turn';
    default: return 'end_turn';
  }
}

/**
 * Convert Gemini SSE stream chunks to Anthropic SSE format.
 * @param {object} geminiChunk
 * @param {string} model
 * @param {number} index - chunk index
 * @returns {string[]} SSE event strings
 */
function convertGeminiStreamToAnthropic(geminiChunk, model, index) {
  const events = [];

  // First chunk → message_start
  if (index === 0) {
    events.push(`event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: {
        id: `msg_gemini_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        usage: { input_tokens: geminiChunk.usageMetadata?.promptTokenCount || 0, output_tokens: 0 },
      },
    })}\n\n`);

    events.push(`event: content_block_start\ndata: ${JSON.stringify({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    })}\n\n`);
  }

  // Extract text from chunk
  if (geminiChunk.candidates && geminiChunk.candidates[0]) {
    const candidate = geminiChunk.candidates[0];
    if (candidate.content && candidate.content.parts) {
      for (const part of candidate.content.parts) {
        if (part.text) {
          events.push(`event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: part.text },
          })}\n\n`);
        }
      }
    }

    // Check for finish
    if (candidate.finishReason) {
      events.push(`event: content_block_stop\ndata: ${JSON.stringify({
        type: 'content_block_stop',
        index: 0,
      })}\n\n`);

      events.push(`event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: mapStopReason(candidate.finishReason) },
        usage: { output_tokens: geminiChunk.usageMetadata?.candidatesTokenCount || 0 },
      })}\n\n`);

      events.push(`event: message_stop\ndata: ${JSON.stringify({
        type: 'message_stop',
      })}\n\n`);
    }
  }

  return events;
}

/**
 * Get Cloud Code Assist project ID.
 * Calls loadCodeAssist API to get the managed GCP project.
 * @returns {Promise<string>}
 */
async function getProjectId() {
  if (projectIdCache) return projectIdCache;

  const accessToken = await getAccessToken();

  const resp = await fetch(`${CLOUD_CODE_BASE}/${CLOUD_CODE_VERSION}:loadCodeAssist`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${accessToken}`,
    },
    body: JSON.stringify({}),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`loadCodeAssist failed (${resp.status}): ${errText}`);
  }

  const data = await resp.json();
  projectIdCache = data.cloudaicompanionProject || '';

  logger.info({
    event: 'gemini_project_loaded',
    projectId: projectIdCache,
    tier: data.currentTier?.id || 'unknown',
    tierName: data.currentTier?.name || 'unknown',
  });

  return projectIdCache;
}

/**
 * Build Cloud Code Assist request wrapper.
 * @param {object} geminiBody - Standard Gemini request body
 * @param {string} model - Model name
 * @param {string} projectId - Cloud Code project ID
 * @returns {object} Cloud Code Assist wrapped request
 */
function wrapForCloudCode(geminiBody, model, projectId) {
  return {
    model: model,
    project: projectId,
    user_prompt_id: `prompt_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    request: {
      contents: geminiBody.contents,
      systemInstruction: geminiBody.systemInstruction,
      tools: geminiBody.tools,
      generationConfig: geminiBody.generationConfig,
    },
  };
}

/**
 * Unwrap Cloud Code Assist response to standard Gemini format.
 * @param {object} codeAssistResp
 * @returns {object} Standard Gemini response
 */
function unwrapCloudCodeResponse(codeAssistResp) {
  // Cloud Code wraps response in { response: {...} }
  return codeAssistResp.response || codeAssistResp;
}

/**
 * Send a request to Gemini API (non-streaming).
 * Uses Cloud Code Assist endpoint with Gemini CLI OAuth credentials.
 * @param {object} params
 * @returns {Promise<object>}
 */
async function geminiRequest({ model, body, timeoutMs = 120000 }) {
  const accessToken = await getAccessToken();
  const projectId = await getProjectId();
  const geminiBody = convertAnthropicToGemini(body);
  const cloudCodeBody = wrapForCloudCode(geminiBody, model, projectId);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `${CLOUD_CODE_BASE}/${CLOUD_CODE_VERSION}:generateContent`;

    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify(cloudCodeBody),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Gemini API error (${resp.status}): ${errText}`);
    }

    const rawResp = await resp.json();
    const geminiResp = unwrapCloudCodeResponse(rawResp);
    return convertGeminiToAnthropic(geminiResp, model);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Stream a request to Gemini API, outputting Anthropic SSE format.
 * @param {object} params
 * @param {import('express').Response} params.res
 * @param {string} params.model
 * @param {object} params.body
 * @param {number} params.timeoutMs
 * @param {object} params.tracker
 * @returns {Promise<void>}
 */
async function geminiStream({ res, model, body, timeoutMs = 120000, tracker }) {
  const accessToken = await getAccessToken();
  const projectId = await getProjectId();
  const geminiBody = convertAnthropicToGemini(body);
  const cloudCodeBody = wrapForCloudCode(geminiBody, model, projectId);

  const controller = new AbortController();
  const totalTimeout = setTimeout(() => controller.abort(), timeoutMs);

  const requestId = tracker?.requestId || 'unknown';
  let chunkIndex = 0;

  // Set SSE headers
  if (!res.headersSent) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
  }

  // Keep-alive heartbeat
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': heartbeat\n\n');
    }
  }, 15000);

  try {
    const url = `${CLOUD_CODE_BASE}/${CLOUD_CODE_VERSION}:streamGenerateContent?alt=sse`;

    logger.info({
      event: 'gemini_stream_start',
      requestId,
      model,
      url,
    });

    tracker?.markTTFBStart();

    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify(cloudCodeBody), // FIX: was geminiBody (missing project/model wrapper)
      signal: controller.signal,
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Gemini stream error (${resp.status}): ${errText}`);
    }

    tracker?.markTTFB();

    // Read SSE stream from Gemini
    const reader = resp.body.getReader
      ? resp.body.getReader()
      : null;

    let buffer = '';

    if (reader) {
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        // Parse SSE lines
        const lines = buffer.split('\n');
        buffer = lines.pop() || ''; // Keep incomplete line

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const jsonStr = line.substring(6).trim();
            if (jsonStr && jsonStr !== '[DONE]') {
              try {
                const rawChunk = JSON.parse(jsonStr);
                const geminiChunk = unwrapCloudCodeResponse(rawChunk);
                const anthropicEvents = convertGeminiStreamToAnthropic(geminiChunk, model, chunkIndex);
                for (const event of anthropicEvents) {
                  if (!res.writableEnded) {
                    res.write(event);
                  }
                }
                chunkIndex++;
              } catch (parseErr) {
                logger.warn({
                  event: 'gemini_stream_parse_error',
                  requestId,
                  error: parseErr.message,
                  data: jsonStr.substring(0, 200),
                });
              }
            }
          }
        }
      }
    } else {
      // Fallback: Node.js stream
      for await (const chunk of resp.body) {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString();

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const jsonStr = line.substring(6).trim();
            if (jsonStr && jsonStr !== '[DONE]') {
              try {
                const rawChunk = JSON.parse(jsonStr);
                const geminiChunk = unwrapCloudCodeResponse(rawChunk);
                const anthropicEvents = convertGeminiStreamToAnthropic(geminiChunk, model, chunkIndex);
                for (const event of anthropicEvents) {
                  if (!res.writableEnded) {
                    res.write(event);
                  }
                }
                chunkIndex++;
              } catch (parseErr) {
                // skip
              }
            }
          }
        }
      }
    }

    // End stream
    if (!res.writableEnded) {
      res.end();
    }

    tracker?.markComplete(chunkIndex);

    logger.info({
      event: 'gemini_stream_complete',
      requestId,
      model,
      chunks: chunkIndex,
    });

  } catch (err) {
    logger.error({
      event: 'gemini_stream_error',
      requestId,
      model,
      error: err.message,
    });

    if (!res.headersSent) {
      res.status(502).json({
        type: 'error',
        error: { type: 'gemini_error', message: err.message },
      });
    } else if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({
        type: 'error',
        error: { type: 'gemini_error', message: err.message },
      })}\n\n`);
      res.end();
    }
  } finally {
    clearInterval(heartbeat);
    clearTimeout(totalTimeout);
  }
}

/**
 * Get Gemini provider status.
 * @returns {Promise<object>}
 */
async function getGeminiStatus() {
  const hasCreds = hasGeminiCredentials();
  if (!hasCreds) {
    return {
      available: false,
      reason: 'No Gemini CLI credentials found at ~/.gemini/oauth_creds.json',
    };
  }

  try {
    const token = await getAccessToken();
    return {
      available: true,
      models: GEMINI_MODELS,
      tokenCached: !!tokenCache,
    };
  } catch (err) {
    return {
      available: false,
      reason: err.message,
    };
  }
}

/**
 * Discover available Gemini models via API.
 * @returns {Promise<string[]>}
 */
async function discoverGeminiModels() {
  try {
    const accessToken = await getAccessToken();
    const resp = await fetch(`${GEMINI_API_BASE}/v1beta/models`, {
      headers: { 'Authorization': `Bearer ${accessToken}` },
    });

    if (!resp.ok) return GEMINI_MODELS;

    const data = await resp.json();
    const models = (data.models || [])
      .map(m => m.name?.replace('models/', '') || '')
      .filter(m => m.startsWith('gemini-'));

    return models.length > 0 ? models : GEMINI_MODELS;
  } catch {
    return GEMINI_MODELS;
  }
}

module.exports = {
  hasGeminiCredentials,
  isGeminiModel,
  geminiRequest,
  geminiStream,
  getGeminiStatus,
  getProjectId,
  discoverGeminiModels,
  convertAnthropicToGemini,
  convertGeminiToAnthropic,
  GEMINI_MODELS,
};
