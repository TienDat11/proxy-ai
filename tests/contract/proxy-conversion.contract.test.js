// tests/contract/proxy-conversion.contract.test.js
// Run with: node --test tests/contract/proxy-conversion.contract.test.js
//
// Contract tests for API format translation invariants.
// These tests verify that conversion functions preserve critical data across format boundaries.

const { test } = require('node:test');
const assert  = require('node:assert/strict');
const path    = require('path');
const fs      = require('fs');

// ── Modules under test ─────────────────────────────────────────────────────────

const { shouldTriggerFallback,
        getFirstHealthy,
        markDown,
        clearHealth,
        isHealthy } = require('../../src/core/fallback');

// ── Helper: Load fixtures ──────────────────────────────────────────────────────

function loadFixture(name) {
  const fixturePath = path.join(__dirname, '..', 'fixtures', name);
  return JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
}

// ── Copy translation functions from amp-proxy.js for unit testing ───────────────
// These are pure functions copied here to test the translation logic directly.

function googleBodyToAnthropic(googleBody) {
  const partsHistogram = { text: 0, functionCall: 0, functionResponse: 0, inlineData: 0, fileData: 0, unknown: 0 };
  const droppedUnsupportedParts = [];

  const systemParts = googleBody.systemInstruction?.parts || [];
  const system = systemParts.map(p => p.text || '').join('').trim() || undefined;

  const toolIdMap = new Map();
  const generateToolId = (name, index) => `call_${name}_${index}`;

  let toolCallIndex = 0;
  const messages = (googleBody.contents || []).map(c => {
    const role = c.role === 'model' ? 'assistant' : 'user';
    const parts = c.parts || [];

    const content = parts.map(p => {
      if (p.text !== undefined) {
        partsHistogram.text++;
        return { type: 'text', text: p.text };
      }
      if (p.functionCall) {
        partsHistogram.functionCall++;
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
        const toolUseId = toolIdMap.get(p.functionResponse.name) || generateToolId(p.functionResponse.name, 0);
        return {
          type:        'tool_result',
          tool_use_id: toolUseId,
          content:     JSON.stringify(p.functionResponse.response || {}),
        };
      }
      if (p.inlineData) {
        partsHistogram.inlineData++;
        const mimeType = p.inlineData.mimeType || '';
        if (mimeType.startsWith('image/')) {
          return {
            type: 'image',
            source: {
              type: 'base64',
              media_type: mimeType,
              data: p.inlineData.data,
            },
          };
        }
        droppedUnsupportedParts.push(`inlineData:${mimeType}`);
        return null;
      }
      if (p.fileData) {
        partsHistogram.fileData++;
        droppedUnsupportedParts.push(`fileData:${p.fileData.mimeType || 'unknown'}`);
        return null;
      }
      partsHistogram.unknown++;
      return null;
    }).filter(Boolean);

    if (content.length === 0) return null;

    const allText = content.every(b => b.type === 'text');
    return {
      role,
      content: allText ? content.map(b => b.text).join('') : content,
    };
  }).filter(Boolean);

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

  let tool_choice;
  const fcMode = googleBody.toolConfig?.functionCallingConfig?.mode;
  if (fcMode === 'ANY')  tool_choice = { type: 'any' };
  if (fcMode === 'NONE') tool_choice = { type: 'none' };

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

function anthropicToGoogleJson(anthropicJson, model) {
  const parts = [];
  for (const block of (anthropicJson.content || [])) {
    if (block.type === 'text') {
      parts.push({ text: block.text });
    } else if (block.type === 'tool_use') {
      parts.push({
        functionCall: {
          name: block.name,
          args: block.input || {},
        },
      });
    }
  }
  if (parts.length === 0) parts.push({ text: '' });

  let finishReason = 'STOP';
  if (anthropicJson.stop_reason === 'max_tokens') {
    finishReason = 'MAX_TOKENS';
  } else if (anthropicJson.stop_reason === 'tool_use') {
    finishReason = 'STOP';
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

// ═══════════════════════════════════════════════════════════════════════════════
// CONTRACT TESTS: Google → Anthropic conversion invariants
// ═══════════════════════════════════════════════════════════════════════════════

test('contract: google-search fixture converts without losing messages', () => {
  const fixture = loadFixture('google-search.json');
  const { body, diagnostics } = googleBodyToAnthropic(fixture);

  // Must have messages array
  assert.ok(Array.isArray(body.messages), 'messages must be array');
  assert.ok(body.messages.length > 0, 'must have at least one message');

  // All messages must have role and content
  for (const msg of body.messages) {
    assert.ok(msg.role, 'each message must have role');
    assert.ok(msg.content !== undefined, 'each message must have content');
  }

  // Diagnostic confirms no dropped parts
  assert.deepEqual(diagnostics.droppedUnsupportedParts, [], 'no parts should be dropped');
});

test('contract: google-review fixture with tools preserves tool declarations', () => {
  const fixture = loadFixture('google-review.json');
  const { body, diagnostics } = googleBodyToAnthropic(fixture);

  // Tools should be converted
  assert.ok(body.tools, 'tools must be present');
  assert.ok(Array.isArray(body.tools), 'tools must be array');
  assert.ok(body.tools.length > 0, 'at least one tool declaration');

  // Each tool must have name and input_schema
  for (const tool of body.tools) {
    assert.ok(tool.name, 'tool must have name');
    assert.ok(tool.input_schema, 'tool must have input_schema');
  }

  // Diagnostic confirms tools detected
  assert.equal(diagnostics.hasTools, true, 'diagnostics must report tools present');
});

test('contract: google-lookat-text converts text-only content correctly', () => {
  const fixture = loadFixture('google-lookat-text.json');
  const { body, diagnostics } = googleBodyToAnthropic(fixture);

  // Should have exactly one user message
  assert.equal(body.messages.length, 1, 'should have one message');
  assert.equal(body.messages[0].role, 'user', 'should be user role');

  // Content should be string (simplified text)
  assert.equal(typeof body.messages[0].content, 'string', 'text-only content becomes string');

  // No multimodal parts detected
  assert.equal(diagnostics.partsHistogram.inlineData, 0, 'no inline data');
  assert.equal(diagnostics.partsHistogram.text, 1, 'one text part');
});

test('contract: google-lookat-image preserves image data', () => {
  const fixture = loadFixture('google-lookat-image.json');
  const { body, diagnostics } = googleBodyToAnthropic(fixture);

  // Image should be detected
  assert.equal(diagnostics.partsHistogram.inlineData, 1, 'one inline data part detected');

  // Content should be array (multimodal)
  assert.ok(Array.isArray(body.messages[0].content), 'multimodal content is array');

  // Find image block
  const content = body.messages[0].content;
  const imageBlock = content.find(b => b.type === 'image');
  assert.ok(imageBlock, 'must have image block');
  assert.ok(imageBlock.source, 'image must have source');
  assert.equal(imageBlock.source.type, 'base64', 'source must be base64');
  assert.ok(imageBlock.source.data, 'image must have data');
});

test('contract: google-painter with image generation modality', () => {
  const fixture = loadFixture('google-painter.json');
  const { body, diagnostics } = googleBodyToAnthropic(fixture);

  // Should convert basic structure
  assert.ok(body.messages, 'must have messages');

  // Response modalities is not in translation output (handled by upstream)
  // The proxy should detect this and route appropriately
  assert.ok(diagnostics.messageCount >= 1, 'at least one message converted');
});

test('contract: anthropic-titling fixture has correct structure', () => {
  const fixture = loadFixture('anthropic-titling.json');

  // Verify fixture structure (Anthropic format)
  assert.ok(fixture.messages, 'must have messages array');
  assert.ok(fixture.max_tokens, 'must have max_tokens');
  assert.equal(fixture.stream, false, 'titling is non-streaming');

  // Each message must have role and content
  for (const msg of fixture.messages) {
    assert.ok(msg.role, 'message must have role');
    assert.ok(msg.content, 'message must have content');
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// CONTRACT TESTS: Anthropic → Google conversion invariants
// ═══════════════════════════════════════════════════════════════════════════════

test('contract: anthropicToGoogle text response preserves text', () => {
  const anthropicResponse = {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'Hello, world!' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 5 },
  };

  const google = anthropicToGoogleJson(anthropicResponse, 'gemini-3-flash');

  // Must have candidates array
  assert.ok(google.candidates, 'must have candidates');
  assert.equal(google.candidates.length, 1, 'one candidate');

  // Text must be preserved
  const parts = google.candidates[0].content.parts;
  assert.equal(parts.length, 1, 'one part');
  assert.equal(parts[0].text, 'Hello, world!', 'text preserved');

  // Finish reason mapped
  assert.equal(google.candidates[0].finishReason, 'STOP', 'end_turn -> STOP');

  // Usage preserved
  assert.equal(google.usageMetadata.promptTokenCount, 10, 'input tokens');
  assert.equal(google.usageMetadata.candidatesTokenCount, 5, 'output tokens');
});

test('contract: anthropicToGoogle tool_use response maps correctly', () => {
  const anthropicResponse = {
    id: 'msg_tool',
    type: 'message',
    role: 'assistant',
    content: [{
      type: 'tool_use',
      id: 'call_search_0',
      name: 'search_web',
      input: { query: 'test query' },
    }],
    stop_reason: 'tool_use',
    usage: { input_tokens: 20, output_tokens: 15 },
  };

  const google = anthropicToGoogleJson(anthropicResponse, 'gemini-3-flash');

  const parts = google.candidates[0].content.parts;
  assert.equal(parts.length, 1, 'one part');
  assert.ok(parts[0].functionCall, 'must be functionCall');

  // Tool call preserved
  assert.equal(parts[0].functionCall.name, 'search_web', 'name preserved');
  assert.deepEqual(parts[0].functionCall.args, { query: 'test query' }, 'args preserved');

  // stop_reason=tool_use -> finishReason=STOP (model finished to call tool)
  assert.equal(google.candidates[0].finishReason, 'STOP', 'tool_use -> STOP');
});

test('contract: anthropicToGoogle max_tokens stop reason mapped', () => {
  const anthropicResponse = {
    id: 'msg_max',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'Truncated...' }],
    stop_reason: 'max_tokens',
    usage: { input_tokens: 10, output_tokens: 100 },
  };

  const google = anthropicToGoogleJson(anthropicResponse, 'gemini-3-flash');

  // max_tokens -> MAX_TOKENS
  assert.equal(google.candidates[0].finishReason, 'MAX_TOKENS', 'max_tokens -> MAX_TOKENS');
});

// ═══════════════════════════════════════════════════════════════════════════════
// CONTRACT TESTS: Tool ID correlation (deterministic, not random)
// ═══════════════════════════════════════════════════════════════════════════════

test('contract: tool IDs are deterministic across functionCall and functionResponse', () => {
  const googleBody = {
    contents: [
      {
        role: 'model',
        parts: [{
          functionCall: {
            name: 'search_web',
            args: { query: 'test' },
          },
        }],
      },
      {
        role: 'user',
        parts: [{
          functionResponse: {
            name: 'search_web',
            response: { results: ['a', 'b'] },
          },
        }],
      },
    ],
  };

  const { body } = googleBodyToAnthropic(googleBody);

  // Two messages: assistant with tool_use, user with tool_result
  assert.equal(body.messages.length, 2, 'should have two messages');

  const assistantMsg = body.messages[0];
  const userMsg = body.messages[1];

  assert.equal(assistantMsg.role, 'assistant', 'first is assistant');
  assert.equal(userMsg.role, 'user', 'second is user');

  // tool_use and tool_result must have matching IDs
  const toolUse = assistantMsg.content.find(b => b.type === 'tool_use');
  const toolResult = userMsg.content.find(b => b.type === 'tool_result');

  assert.ok(toolUse, 'must have tool_use');
  assert.ok(toolResult, 'must have tool_result');
  assert.equal(toolResult.tool_use_id, toolUse.id, 'tool_result must reference tool_use id');

  // ID must be deterministic format (not random UUID)
  assert.ok(toolUse.id.startsWith('call_'), 'ID must use call_ prefix');
  assert.ok(toolUse.id.includes('search_web'), 'ID must include function name');
});

// ═══════════════════════════════════════════════════════════════════════════════
// CONTRACT TESTS: Fallback trigger classification
// ═══════════════════════════════════════════════════════════════════════════════

test('contract: fallback triggers on 404 model_not_found', () => {
  const result = shouldTriggerFallback(404, '{"error": "model_not_found"}');
  assert.equal(result.shouldFallback, true, '404 with model_not_found must trigger fallback');
  assert.equal(result.reason, 'model_not_found', 'reason must be model_not_found');
});

test('contract: fallback triggers on 429 rate limit', () => {
  const result = shouldTriggerFallback(429, '{}');
  assert.equal(result.shouldFallback, true, '429 must trigger fallback');
  assert.equal(result.reason, 'rate_limited', 'reason must be rate_limited');
});

test('contract: fallback triggers on 5xx server errors', () => {
  for (const code of [500, 502, 503, 504]) {
    const result = shouldTriggerFallback(code, '{}');
    assert.equal(result.shouldFallback, true, `${code} must trigger fallback`);
    assert.ok(result.reason.startsWith('server_error'), `reason must be server_error for ${code}`);
  }
});

test('contract: fallback triggers on network errors (status 0)', () => {
  const result = shouldTriggerFallback(0, '', 'FetchError');
  assert.equal(result.shouldFallback, true, 'network error must trigger fallback');
  assert.equal(result.reason, 'network_error', 'reason must be network_error');
});

test('contract: fallback triggers on AbortError', () => {
  const result = shouldTriggerFallback(0, '', 'AbortError');
  assert.equal(result.shouldFallback, true, 'AbortError must trigger fallback');
});

test('contract: fallback does NOT trigger on 400 bad request', () => {
  const result = shouldTriggerFallback(400, '{"error": "invalid_request"}');
  assert.equal(result.shouldFallback, false, '400 must NOT trigger fallback');
});

test('contract: fallback does NOT trigger on 401 auth error', () => {
  const result = shouldTriggerFallback(401, '{}');
  assert.equal(result.shouldFallback, false, '401 must NOT trigger fallback');
  assert.equal(result.reason, 'auth_error', 'reason must be auth_error');
});

test('contract: fallback does NOT trigger on 403 forbidden', () => {
  const result = shouldTriggerFallback(403, '{}');
  assert.equal(result.shouldFallback, false, '403 must NOT trigger fallback');
});

test('contract: 404 without model_not_found does NOT trigger fallback', () => {
  const result = shouldTriggerFallback(404, '{"error": "not_found"}');
  assert.equal(result.shouldFallback, false, '404 without model_not_found must NOT trigger fallback');
});

// ═══════════════════════════════════════════════════════════════════════════════
// CONTRACT TESTS: Model health and chain selection
// ═══════════════════════════════════════════════════════════════════════════════

test('contract: getFirstHealthy returns first healthy model', () => {
  clearHealth();
  const chain = ['model-a', 'model-b', 'model-c'];
  assert.equal(getFirstHealthy(chain), 'model-a', 'returns first when all healthy');
});

test('contract: getFirstHealthy skips down models', () => {
  clearHealth();
  markDown('model-a', 'test_failure');

  const chain = ['model-a', 'model-b', 'model-c'];
  assert.equal(getFirstHealthy(chain), 'model-b', 'skips down model');
});

test('contract: getFirstHealthy returns null when all down', () => {
  clearHealth();
  markDown('model-a', 'test');
  markDown('model-b', 'test');
  markDown('model-c', 'test');

  const chain = ['model-a', 'model-b', 'model-c'];
  assert.equal(getFirstHealthy(chain), null, 'returns null when all down');
});

test('contract: isHealthy returns true for unknown model', () => {
  clearHealth();
  assert.equal(isHealthy('unknown-model'), true, 'unknown models are healthy');
});

test('contract: markDown marks model as unhealthy', () => {
  clearHealth();
  markDown('test-model', 'test_reason');
  assert.equal(isHealthy('test-model'), false, 'marked model is unhealthy');
});

// ═══════════════════════════════════════════════════════════════════════════════
// CONTRACT TESTS: Round-trip conversion (where applicable)
// ═══════════════════════════════════════════════════════════════════════════════

test('contract: text round-trip Google->Anthropic->Google preserves text', () => {
  const original = {
    contents: [{ role: 'user', parts: [{ text: 'Hello world' }] }],
  };

  const { body: anthropic } = googleBodyToAnthropic(original);

  const anthropicResponse = {
    content: anthropic.messages.map(m => ({
      type: 'text',
      text: typeof m.content === 'string' ? m.content : m.content[0]?.text || '',
    })),
    stop_reason: 'end_turn',
    usage: { input_tokens: 5, output_tokens: 3 },
  };

  const google = anthropicToGoogleJson(anthropicResponse, 'gemini-3-flash');

  // Text should be preserved
  const text = google.candidates[0].content.parts[0].text;
  assert.equal(text, 'Hello world', 'text preserved through round-trip');
});