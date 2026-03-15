# AMP Turbo Proxy — Manual Test Matrix

**Purpose:** Comprehensive QA checklist for verifying proxy functionality across all modes.

---

## Per-Mode Test Checklist

### smart/claude-opus-4-6

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/anthropic/v1/messages` | |
| Sample prompt | "Explain the architecture of this codebase" | |
| Success markers | `event: stream_complete`, `eventsReceived > 0` | |
| Failure signatures | `fallback_triggered`, `stream_error` | |
| Fallback chain | claude-opus-4.6 → gpt-5.4 → claude-sonnet-4-5-20250929 | |

### rush/claude-haiku-4-5

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/anthropic/v1/messages` | |
| Sample prompt | "Quick: what is 2+2?" | |
| Success markers | Fast response, `ttfbMs < 2000` | |
| Failure signatures | Timeout, slow TTFB | |
| Fallback chain | gpt-5.4 → claude-opus-4.6 → glm-5 | |

### deep/gpt-5.3-codex

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/openai/v1/responses` | |
| Sample prompt | "Deep analysis of the authentication flow" | |
| Success markers | Extended thinking, thorough response | |
| Failure signatures | `model_not_found`, fallback to next | |
| Fallback chain | gpt-5.4 → claude-opus-4.6 → claude-sonnet-4-6 | |

### oracle/gpt-5.4

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/openai/v1/responses` | |
| Sample prompt | "What is the best approach for this problem?" | |
| Success markers | Wise/considered response, tool support | |
| Failure signatures | Schema errors, rate limiting | |
| Fallback chain | gpt-5.4 → claude-opus-4.6 → claude-sonnet-4-6 | |

### librarian/claude-sonnet-4-6

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/anthropic/v1/messages` | |
| Sample prompt | "Search for all uses of async/await" | |
| Success markers | Large context handling, `thinkingBudget: 0` | |
| Failure signatures | Context truncation, timeout | |
| Fallback chain | claude-opus-4.6 → claude-sonnet-4-6 → gpt-5.4 | |
| Non-stream support | Should work with `stream: false` | |

### search/gemini-3-flash

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/google/v1beta1/.../models/gemini-3-flash:streamGenerateContent` | |
| Sample prompt | "Search for recent papers on transformers" | |
| Success markers | `mode_route_mapping: google_native` | |
| Failure signatures | Tool ID mismatch, `tool_interop_error` | |
| Fallback chain | gpt-5.4 → claude-opus-4.6 → glm-5 | |

### review/gemini-3-pro

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/google/v1beta1/.../models/gemini-3-pro:streamGenerateContent` | |
| Sample prompt | "Review this code for security issues" | |
| Success markers | Tool loop completion, thorough analysis | |
| Failure signatures | Tool response mismatch | |
| Fallback chain | gpt-5.4 → claude-opus-4.6 → claude-sonnet-4-6 | |

### lookat/gemini-3-flash-preview

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/google/v1beta1/...` | |
| Sample prompt (text) | "Analyze the structure of this document" | |
| Sample prompt (image) | [Requires image input - may return `UNSUPPORTED_CAPABILITY`] | |
| Success markers | `partsHistogram.text > 0` | |
| Failure signatures | `unsupported_modality` for non-image media | |
| Fallback chain | gpt-5.4 → claude-opus-4.6 → glm-5 | |

### painter/gemini-3-pro-image

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/google/v1beta1/...` | |
| Sample prompt | "Generate an image of a sunset" | |
| Success markers | **Expected: 400 UNSUPPORTED_CAPABILITY** | |
| Failure signatures | Silent degradation (should NOT happen) | |
| Note | Image generation not supported through Anthropic API path | |

### titling/claude-haiku-4-5

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/anthropic/v1/messages` | |
| Sample prompt | "Title for a story about space exploration" | |
| Success markers | Short response (`max_tokens: 256`), `selectedPipeline: anthropic_messages` | |
| Failure signatures | Long response (should be trimmed) | |
| Fallback chain | gpt-5.4 → claude-opus-4.6 → glm-5 | |

### handoff/gemini-3-flash

| Check | Expected | Status |
|-------|----------|--------|
| Route | `/api/provider/google/v1beta1/...` | |
| Sample prompt | "Hand off to the next agent" | |
| Success markers | Clean completion | |
| Failure signatures | Connection issues | |
| Fallback chain | claude-opus-4.6 → glm-5 | |

---

## Regression Checks

### SSE Heartbeat Continuity

| Check | Expected | Status |
|-------|----------|--------|
| Heartbeat interval | Every 15s (`: heartbeat\n\n`) | |
| No Cloudflare 524 | Stream completes before timeout | |
| Test command | Long-running request (2+ minutes) | |

### Fallback Semantics After First Token

| Check | Expected | Status |
|-------|----------|--------|
| No fallback after first token | Once streaming starts, no retry | |
| Error handling | Send error event to client | |

### Non-Stream Fallback Behavior

| Check | Expected | Status |
|-------|----------|--------|
| Model not found (404) | Fallback to next in chain | |
| Rate limit (429) | Fallback to next in chain | |
| Server error (500-599) | Fallback to next in chain | |
| Client error (4xx) | Return error to client, no fallback | |

### Passthrough `/api/internal` Integrity

| Check | Expected | Status |
|-------|----------|--------|
| `/api/auth/*` | Forwarded to ampcode.com | |
| `/api/user/*` | Forwarded to ampcode.com | |
| `/api/threads/*` | Forwarded to ampcode.com | |
| `/api/internal/*` | Forwarded to ampcode.com | |

---

## Evidence Template

Fill this table after running tests:

| Mode | Request ID | Success/Fail | TTFB (ms) | Total Latency (ms) | Error Class | Notes |
|------|------------|--------------|-----------|-------------------|-------------|-------|
| smart | | | | | | |
| rush | | | | | | |
| deep | | | | | | |
| oracle | | | | | | |
| librarian | | | | | | |
| search | | | | | | |
| review | | | | | | |
| lookat | | | | | | |
| painter | | | | | | |
| titling | | | | | | |
| handoff | | | | | | |

---

## Test Commands

### Basic smoke test (all modes)
```bash
# Run through all modes with simple prompts
for mode in smart rush deep oracle librarian search review lookat painter titling handoff; do
  echo "Testing $mode..."
  amp -x "$mode/test: hello" 2>&1 | head -20
done
```

### Fallback test
```bash
# Temporarily break primary model to trigger fallback
# Edit amp-modes.json to use invalid model name
# Verify fallback chain works
```

### Keep-alive test
```bash
# Run burst of 20 requests and measure latency improvement
for i in {1..20}; do
  curl -X POST http://localhost:8080/v1/messages \
    -H "Content-Type: application/json" \
    -d '{"model":"claude-opus-4-6","messages":[{"role":"user","content":"hi"}],"max_tokens":10}' \
    -w "\nTTFB: %{time_starttransfer}s\n" 2>/dev/null
done
```

---

## Rollback Verification

| Check | Command | Expected |
|-------|---------|----------|
| Disable keep-alive | `ENABLE_KEEP_ALIVE=false npm start` | No agent attached to requests |
| Re-enable keep-alive | `npm start` | Agent attached, connection reuse |
| Check logs | `grep 'hasAgent: true' logs/proxy.log` | Should appear when enabled |

---

## Success Criteria

- [ ] All modes either operational or return explicit capability error
- [ ] Fallback chain works for model_not_found/429/5xx errors
- [ ] SSE streams complete without timeout
- [ ] Tool calls correlate correctly (no ID mismatch)
- [ ] No silent degradation (all errors are explicit)