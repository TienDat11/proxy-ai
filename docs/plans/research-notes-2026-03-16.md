# Research Notes: AMP Turbo Proxy Stability & Performance

**Date:** 2026-03-16
**Context:** World-Class Proxy Plan implementation

---

## External References

### Google Generative AI API

**Documentation:**
- [generateContent API](https://ai.google.dev/api/generate-content) — Non-streaming generation
- [streamGenerateContent API](https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent) — Streaming with SSE

**Key findings:**
1. `contents` array uses `role: "user"` or `role: "model"` (not "assistant")
2. `parts` array supports: `text`, `functionCall`, `functionResponse`, `inlineData`, `fileData`
3. `generationConfig.responseModalities` controls output modality (TEXT, IMAGE)
4. `toolConfig.functionCallingConfig.mode` can be `ANY`, `AUTO`, `NONE`
5. Streaming uses `data: {"candidates":[...]}` SSE format

**Implications for proxy:**
- Role translation: `model` → `assistant` when converting to Anthropic
- `functionCall`/`functionResponse` need deterministic ID correlation
- `responseModalities: ["IMAGE"]` requires special handling for painter

### SSE Proxy Best Practices

**References:**
- [MDN: Server-sent events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events)
- [Undici documentation](https://undici.nodejs.org/) — Native fetch implementation

**Key findings:**
1. SSE format: `data: <json>\n\n` with double newline terminator
2. Headers required: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`
3. Client disconnect detection: ReadableStream `reader.cancel()` or request abort signal
4. Backpressure: Use `writer.write()` returns, don't buffer indefinitely
5. Heartbeat: Send `data: {"type":"ping"}` every 15-30s to keep connection alive

**Implications for proxy:**
- Must flush each SSE event immediately (no buffering)
- Heartbeat prevents idle timeout from load balancers
- Error recovery: emit `message_stop` on disconnect to prevent AMP CLI error

### Undici/Fetch Connection Pooling

**References:**
- [Node.js undici docs](https://undici.nodejs.org/#/docs/api/Client)
- [Undici Pool documentation](https://undici.nodejs.org/#/docs/api/Pool)

**Key findings:**
1. Native `fetch` uses undici under the hood in Node 18+
2. Connection reuse via `Dispatcher` (Pool, Agent, or ProxyAgent)
3. `connections` option controls pool size per origin
4. `pipelining` option enables HTTP/1.1 pipelining (use with caution)
5. `keepAliveTimeout` controls idle connection lifetime (default 4s)
6. `keepAliveMaxTimeout` caps maximum idle time

**Implications for proxy:**
- Create a shared `Agent` with tuned timeouts for upstream connections
- `keepAliveTimeout: 30000` (30s) for long-lived streaming
- `connections: 100` for high concurrency
- Feature flag to disable if issues arise

---

## Local Evidence Summary

### Confirmed Issues (from logs, prompt.md)

1. **Tool ID mismatch** — `tool_result.tool_use_id` not matching `tool_use.id`
   - Evidence: search mode returning "tool_use not found" errors
   - Fix: Deterministic ID generation (`call_${name}_${index}`)

2. **Route mismatch** — Google modes hitting Anthropic/OpenAI paths
   - Evidence: `mode_route_mapping` logs showing wrong `selectedPipeline`
   - Fix: `GOOGLE_ROLE_SET` and `ANTHROPIC_ROLE_SET` routing guards

3. **Silent fallback failure** — Single model failure causing request failure
   - Evidence: `model_not_found` errors with no retry
   - Fix: `shouldTriggerFallback()` classification + chain selection

4. **Multimodal data loss** — Image parts dropped silently
   - Evidence: `droppedUnsupportedParts` in diagnostics
   - Fix: Explicit image translation + `UNSUPPORTED_CAPABILITY` errors

### Likely Issues (from code review)

1. **Non-streaming fallback gap** — `proxyNonStreaming` lacked fallback chain
   - Evidence: `streamWithResilience` had fallback, `proxyNonStreaming` did not
   - Fix: Added `chain` and `role` parameters with same fallback logic

2. **Timeout cascade** — Single slow upstream causing timeout chain
   - Evidence: Hardcoded timeouts in multiple files
   - Fix: Config-driven timeouts via `config.streaming` object

3. **Connection churn** — New TCP connection per request
   - Evidence: No dispatcher/agent attached to fetch options
   - Fix: Shared `Agent` from `speed-optimizer.js`

### Unverified (needs testing)

1. **Memory leak in SSE buffer** — Large streaming responses accumulating
   - Mitigation: 64KB line buffer limit in stream scanner

2. **Race condition in health tracking** — Concurrent requests marking same model down
   - Mitigation: `Map` operations are atomic in JS single-threaded model

---

## Recommendations Tied to Evidence

| Recommendation | Evidence Source | Confidence |
|----------------|-----------------|------------|
| Deterministic tool ID | Local logs (tool_use_id mismatch) | Confirmed |
| Route by role set | Code review + mode mapping table | Confirmed |
| Fallback classification | Upstream errors (model_not_found, 429) | Confirmed |
| Image translation | Inline data parts in Google API | Confirmed |
| Connection pooling | Undici docs + Node.js best practices | High |
| Config-driven timeouts | Hardcoded values in code | High |
| Non-streaming fallback | Code diff (stream vs non-stream) | High |
| Memory leak mitigation | Theoretical + buffer limit | Medium |

---

## Future Research Topics

1. **HTTP/2 support** — Does AMP CLI support HTTP/2 for streaming?
2. **Compression** — Can we enable gzip for non-streaming responses?
3. **Caching** — Are any responses cacheable (e.g., model discovery)?
4. **Circuit breaker** — Should we implement circuit breaker pattern for upstream?
5. **Observability integration** — Prometheus metrics, OpenTelemetry traces?

---

## Change Log

| Date | Change | Author |
|------|--------|--------|
| 2026-03-16 | Initial research notes | Claude Opus 4.6 |