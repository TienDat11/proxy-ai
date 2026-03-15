# AMP Turbo Proxy Rollout & Rollback Playbook

> **Purpose:** Define staged rollout phases, rollback triggers, and recovery procedures for the world-class proxy stability improvements.

---

## Rollout Phases

### Phase A: Observability Only (Lowest Risk)

**Changes deployed:**
- Structured role diagnostics in Google intercept path
- Stream phase metrics (ttfbMs, totalMs, eventsReceived, abortCause)
- Optimizer decision logging (debug level)
- Provider transport telemetry

**Rollback trigger:**
- Log volume spike > 2x baseline
- p95 latency increase > 100ms (logging overhead)

**Rollback action:**
1. Set `LOG_LEVEL=info` (suppress debug logs)
2. Restart proxy: `pm2 restart amp-proxy` or `systemctl restart amp-proxy`
3. Verify logs reduced

**Verification command:**
```bash
curl -s http://localhost:PORT/health && echo "OK"
# Check logs for event: mode_route_mapping, stream_phase_metrics
tail -f logs/proxy.log | jq 'select(.event)'
```

---

### Phase B: Titling/Search Canary

**Changes deployed:**
- Route mapping standardization (Task 0)
- Fallback coverage for Google routes (Task bắt buộc)
- Tool ID correlation fix (Task 2)

**Rollback triggers:**
- Titling mode failure rate > 1%
- Search mode failure rate > 3%
- `tool_interop_error` count > 5/hour
- Fallback exhaustion count > 3/hour

**Rollback action:**
1. Disable new route mapping: set `USE_LEGACY_ROUTING=true` in `.env`
2. Restart proxy
3. Verify titling/search working with legacy routing

**Verification commands:**
```bash
# Titling test
curl -X POST http://localhost:PORT/api/provider/anthropic/v1/messages \
  -H "Content-Type: application/json" \
  -d @tests/fixtures/anthropic-titling.json

# Search test (requires real AMP CLI token)
amp -x "search for recent news about AI"
```

**SLO gates before proceeding:**
- Titling success rate >= 99%
- Search success rate >= 97%
- p95 latency increase < 20%

---

### Phase C: Review/Lookat/Painter Canary

**Changes deployed:**
- Multimodal capability handling (Task 3)
- Explicit `unsupported_modality` errors
- Image translation in Google→Anthropic path

**Rollback triggers:**
- Review mode failure rate > 3%
- Lookat mode failure rate > 3%
- `unsupported_modality` burst > 10/hour (may indicate upstream change)
- Image data corruption in lookat responses

**Rollback action:**
1. Set `DISABLE_MULTIMODAL_HANDLING=true`
2. Restart proxy
3. Verify modes work with passthrough (no translation)

**Verification commands:**
```bash
# Review with tools
curl -X POST http://localhost:PORT/api/provider/google/v1beta1/publishers/google/models/gemini-3-pro:generateContent \
  -H "Content-Type: application/json" \
  -d @tests/fixtures/google-review.json

# Lookat with image
curl -X POST http://localhost:PORT/api/provider/google/v1beta1/publishers/google/models/gemini-3-flash:generateContent \
  -H "Content-Type: application/json" \
  -d @tests/fixtures/google-lookat-image.json
```

**SLO gates before proceeding:**
- Review success rate >= 97%
- Lookat success rate >= 97%
- No image data loss in multimodal responses

---

### Phase D: Librarian Improvements

**Changes deployed:**
- Non-stream retriable fallback (flag-gated)
- Per-role timeout override support
- Context-preserving defaults confirmed

**Rollback triggers:**
- Librarian mode failure rate > 3%
- Context truncation reports from users
- Timeout errors increase > 2x

**Rollback action:**
1. Set `ENABLE_LIBRARIAN_FALLBACK=false`
2. Set `LIBRARIAN_TIMEOUT_MS=120000` (restore old value)
3. Restart proxy

**Verification commands:**
```bash
# Long-context librarian test
amp -x "analyze this large codebase and summarize its architecture"
# Check proxy.log for: fallback_triggered, context_preserved
```

**SLO gates before proceeding:**
- Librarian success rate >= 97%
- No context trimming regression
- Fallback success ratio >= 95% when primary fails

---

### Phase E: Transport Acceleration (All Roles)

**Changes deployed:**
- Real connection reuse via dispatcher/agent
- Config-driven stream keepalive/idle timeouts
- Feature flag: `ENABLE_KEEP_ALIVE`

**Rollback triggers:**
- Reset/abort errors increase > 50%
- Connection pool exhaustion errors
- Memory leak (RSS growth > 100MB/hour)
- p95 latency regression > 30%

**Rollback action:**
1. Set `ENABLE_KEEP_ALIVE=false`
2. Set `ENABLE_DNS_CACHE=false`
3. Restart proxy immediately
4. Monitor for error reduction

**Verification commands:**
```bash
# Burst test (10 requests)
for i in {1..10}; do
  curl -s http://localhost:PORT/health &
done
wait

# Check transport telemetry
tail -f logs/proxy.log | jq 'select(.event=="upstream_request_built")'
```

**SLO gates before proceeding:**
- Measurable TTFB reduction
- No spike in reset/abort errors
- Memory stable

---

## Rollback Triggers Summary

| Metric | Threshold | Severity |
|--------|-----------|----------|
| Mode failure rate (smart/rush/deep/oracle/titling) | > 1% | Critical |
| Mode failure rate (search/review/lookat/librarian) | > 3% | Warning |
| p95 latency regression | > 30% | Critical |
| tool_interop_error burst | > 5/hour | Warning |
| unsupported_modality burst | > 10/hour | Warning |
| Fallback exhaustion | > 3/hour | Critical |
| Memory leak | > 100MB/hour | Critical |
| Connection errors | > 50% increase | Critical |

---

## Quick Reference: Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `LOG_LEVEL` | `info` | Suppress debug logs |
| `USE_LEGACY_ROUTING` | `false` | Fallback to old route logic |
| `DISABLE_MULTIMODAL_HANDLING` | `false` | Skip image translation |
| `ENABLE_LIBRARIAN_FALLBACK` | `true` | Librarian retry logic |
| `LIBRARIAN_TIMEOUT_MS` | `300000` | Per-role timeout |
| `ENABLE_KEEP_ALIVE` | `true` | Connection reuse |
| `ENABLE_DNS_CACHE` | `true` | DNS caching |

---

## Rollback Drill Procedure

1. **Simulate failure:** Set a trigger condition (e.g., kill upstream connection)
2. **Observe trigger:** Verify monitoring catches the issue
3. **Execute rollback:** Apply env var changes and restart
4. **Verify recovery:** Confirm metrics return to baseline
5. **Document:** Record rollback time and effectiveness

**Expected rollback time:** < 2 minutes (env var + restart)

---

## Post-Rollback Actions

1. **Root cause analysis:** Check logs, upstream status, traffic patterns
2. **Fix forward:** If issue is code bug, patch and re-deploy
3. **Update playbook:** Add new triggers if discovered
4. **Notify stakeholders:** Report incident and resolution

---

## Emergency Contacts

- **Proxy maintainer:** [Configure in deployment]
- **Upstream provider status:**
  - Anthropic: https://status.anthropic.com
  - Google AI: https://status.cloud.google.com
  - OpenAI: https://status.openai.com