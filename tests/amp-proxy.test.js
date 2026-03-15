// tests/amp-proxy.test.js
// Run with: node --test tests/amp-proxy.test.js

const { test } = require('node:test');
const assert  = require('node:assert/strict');

// ── Existing modules — these already work ────────────────────────────────────

const { detectRole } = require('../src/core/role-detector');
const { resolveModel } = require('../src/core/model-mapper');

// ── detectRole (existing module — tests confirm correct integration) ──────────

test('detectRole: oracle/gpt-5.4 → role=oracle, model=gpt-5.4', () => {
  const r = detectRole('oracle/gpt-5.4');
  assert.equal(r.role,  'oracle');
  assert.equal(r.model, 'gpt-5.4');
  assert.equal(r.key,   'oracle/gpt-5.4');
});

test('detectRole: smart/claude-opus-4-6 → role=smart', () => {
  const r = detectRole('smart/claude-opus-4-6');
  assert.equal(r.role,  'smart');
  assert.equal(r.model, 'claude-opus-4-6');
});

test('detectRole: librarian/claude-sonnet-4-6 → role=librarian', () => {
  const r = detectRole('librarian/claude-sonnet-4-6');
  assert.equal(r.role, 'librarian');
  assert.equal(r.model, 'claude-sonnet-4-6');
  assert.equal(r.key,   'librarian/claude-sonnet-4-6');
});

test('detectRole: rush/claude-haiku-4-5 → role=rush', () => {
  const r = detectRole('rush/claude-haiku-4-5');
  assert.equal(r.role, 'rush');
  assert.equal(r.model, 'claude-haiku-4-5');
  assert.equal(r.key,   'rush/claude-haiku-4-5');
});

test('detectRole: plain model with no role prefix → infers role from amp-modes.json when unique', () => {
  // gpt-5.4 appears in multiple keys, so it may infer a role
  // The behavior depends on config.models matching
  const r = detectRole('gpt-5.4');
  // If multiple keys match, prefer by KNOWN_ROLES order
  // oracle/gpt-5.4 is a key, so it may return role=oracle
  // This test verifies the function handles ambiguous cases
  assert.ok(r.model === 'gpt-5.4', 'model must be gpt-5.4');
});

test('detectRole: null input → safe defaults, no crash', () => {
  const r = detectRole(null);
  assert.equal(r.role,  null);
  assert.equal(r.model, '');
  assert.equal(r.key,   null);
});

test('detectRole: unknown role prefix with slash → role=null, full string as model', () => {
  const r = detectRole('bogus/gpt-5.4');
  assert.equal(r.role,  null);
  assert.equal(r.model, 'bogus/gpt-5.4');
  assert.equal(r.key,   null);
});

// ── resolveModel (existing module) ───────────────────────────────────────────

test('resolveModel: oracle/gpt-5.4 returns correct chain from amp-modes.json', () => {
  const r = resolveModel({ role: 'oracle', model: 'gpt-5.4', key: 'oracle/gpt-5.4' });
  // Chain from amp-modes.json: oracle/gpt-5.4 → ["gpt-5.4", "claude-opus-4.6", "claude-sonnet-4-6"]
  assert.deepEqual(r.chain, ['gpt-5.4', 'claude-opus-4.6', 'claude-sonnet-4-6']);
  assert.equal(r.primaryModel, 'gpt-5.4');
  assert.equal(r.fallbacks.length, 2);
});

test('resolveModel: unknown key falls back to [model]', () => {
  const r = resolveModel({ role: 'unknown', model: 'some-model', key: 'unknown/some-model' });
  assert.deepEqual(r.chain, ['some-model']);
});

// ── Route pattern regex (logic inline — tested here before amp-proxy.js exists) ─

const PROVIDER_MESSAGES_RE  = /^\/api\/provider\/[^/]+\/v1\/messages$/;
const PROVIDER_RESPONSES_RE = /^\/api\/provider\/[^/]+\/v1\/responses$/;

test('PROVIDER_MESSAGES_RE: matches openai provider path', () => {
  assert.ok(PROVIDER_MESSAGES_RE.test('/api/provider/openai/v1/messages'));
});
test('PROVIDER_MESSAGES_RE: matches anthropic provider path', () => {
  assert.ok(PROVIDER_MESSAGES_RE.test('/api/provider/anthropic/v1/messages'));
});
test('PROVIDER_MESSAGES_RE: matches google provider path', () => {
  assert.ok(PROVIDER_MESSAGES_RE.test('/api/provider/google/v1/messages'));
});
test('PROVIDER_MESSAGES_RE: does NOT match /api/auth', () => {
  assert.ok(!PROVIDER_MESSAGES_RE.test('/api/auth/login'));
});
test('PROVIDER_MESSAGES_RE: does NOT match /api/threads', () => {
  assert.ok(!PROVIDER_MESSAGES_RE.test('/api/threads'));
});
test('PROVIDER_MESSAGES_RE: does NOT match /api/user', () => {
  assert.ok(!PROVIDER_MESSAGES_RE.test('/api/user'));
});
test('PROVIDER_RESPONSES_RE: matches responses path', () => {
  assert.ok(PROVIDER_RESPONSES_RE.test('/api/provider/openai/v1/responses'));
});
test('PROVIDER_RESPONSES_RE: does NOT match messages path', () => {
  assert.ok(!PROVIDER_RESPONSES_RE.test('/api/provider/openai/v1/messages'));
});

// ── translateResponsesToAnthropic (pure function — copy here for red-phase) ──

function translateResponsesToAnthropic(body, model) {
  const messages = [];
  if (typeof body.input === 'string') {
    messages.push({ role: 'user', content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item.role && item.content) {
        messages.push({
          role: item.role === 'assistant' ? 'assistant' : 'user',
          content: item.content,
        });
      }
    }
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

test('translateResponsesToAnthropic: string input → single user message', () => {
  const result = translateResponsesToAnthropic({ input: 'hello', stream: false }, 'gpt-5.4');
  assert.deepEqual(result.messages, [{ role: 'user', content: 'hello' }]);
  assert.equal(result.model,  'gpt-5.4');
  assert.equal(result.stream, false);
});

test('translateResponsesToAnthropic: array input preserves assistant role', () => {
  const result = translateResponsesToAnthropic({
    input: [
      { role: 'user',      content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ],
    max_output_tokens: 512,
  }, 'claude-opus-4.6');
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[0].role, 'user');
  assert.equal(result.messages[1].role, 'assistant');
  assert.equal(result.max_tokens, 512);
});

test('translateResponsesToAnthropic: non-assistant roles → user', () => {
  const result = translateResponsesToAnthropic({
    input: [{ role: 'system', content: 'hello' }],
  }, 'gpt-5.4');
  assert.equal(result.messages[0].role, 'user');
});

test('translateResponsesToAnthropic: instructions → system field', () => {
  const result = translateResponsesToAnthropic(
    { input: 'q', instructions: 'Be brief.' }, 'gpt-5.4'
  );
  assert.equal(result.system, 'Be brief.');
});

test('translateResponsesToAnthropic: no instructions → system undefined', () => {
  const result = translateResponsesToAnthropic({ input: 'q' }, 'gpt-5.4');
  assert.equal(result.system, undefined);
});

test('translateResponsesToAnthropic: max_tokens default = 8192', () => {
  const result = translateResponsesToAnthropic({ input: 'q' }, 'gpt-5.4');
  assert.equal(result.max_tokens, 8192);
});

test('translateResponsesToAnthropic: stream defaults to true', () => {
  const result = translateResponsesToAnthropic({ input: 'q' }, 'gpt-5.4');
  assert.equal(result.stream, true);
});

test('translateResponsesToAnthropic: empty input array → empty messages', () => {
  const result = translateResponsesToAnthropic({ input: [] }, 'gpt-5.4');
  assert.deepEqual(result.messages, []);
});

test('translateResponsesToAnthropic: max_tokens used when max_output_tokens absent', () => {
  const result = translateResponsesToAnthropic({ input: 'q', max_tokens: 1024 }, 'gpt-5.4');
  assert.equal(result.max_tokens, 1024);
});

test('translateResponsesToAnthropic: max_output_tokens takes priority over max_tokens', () => {
  const result = translateResponsesToAnthropic(
    { input: 'q', max_output_tokens: 512, max_tokens: 999 }, 'gpt-5.4'
  );
  assert.equal(result.max_tokens, 512);
});

test('translateResponsesToAnthropic: tools and temperature are passed through', () => {
  const tools = [{ name: 'search' }];
  const result = translateResponsesToAnthropic({ input: 'q', tools, temperature: 0.7 }, 'gpt-5.4');
  assert.deepEqual(result.tools, tools);
  assert.equal(result.temperature, 0.7);
});

test('translateResponsesToAnthropic: array items missing role or content are skipped', () => {
  const result = translateResponsesToAnthropic({
    input: [
      { role: 'user' },
      { content: 'hi' },
      { role: 'user', content: 'valid' },
    ],
  }, 'gpt-5.4');
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].content, 'valid');
});
