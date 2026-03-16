#!/usr/bin/env node
/**
 * analyze-proxy-log.js
 *
 * Parse amp-turbo-proxy JSONL log files and emit performance metrics
 * grouped by role/model. Supports before/after comparison.
 *
 * Usage:
 *   node scripts/perf/analyze-proxy-log.js --input logs/before.log --out logs/before-metrics.json
 *   node scripts/perf/analyze-proxy-log.js --input logs/after.log  --out logs/after-metrics.json
 *
 * Reads request_complete events and computes:
 *   - sampleCount
 *   - ttft  p50 / p95 / avg  (ms, null when not sampled for non-streaming)
 *   - total p50 / p95 / avg  (ms)
 *   - fallback rate          (%)
 *   - cache hit rate         (%)
 *
 * Pass/fail thresholds (applied when comparing before vs after):
 *   - total p50 must drop >= 15% for rush and smart roles
 *   - ttft  p95 must drop >= 20% for smart role
 */

'use strict';

const fs      = require('fs');
const path    = require('path');
const readline = require('readline');

// ── CLI args ──────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
function flag(name) {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : null;
}

const inputFile  = flag('--input');
const outputFile = flag('--out');
const beforeFile = flag('--before');
const afterFile  = flag('--after');

if (!inputFile && !(beforeFile && afterFile)) {
  console.error(
    'Usage:\n' +
    '  node analyze-proxy-log.js --input <logfile> [--out <metrics.json>]\n' +
    '  node analyze-proxy-log.js --before <before.log> --after <after.log>'
  );
  process.exit(1);
}

// ── Percentile helper ─────────────────────────────────────────────────────────
function percentile(sortedArr, p) {
  if (sortedArr.length === 0) return null;
  const idx = Math.ceil((p / 100) * sortedArr.length) - 1;
  return sortedArr[Math.max(0, idx)];
}

function avg(arr) {
  if (arr.length === 0) return null;
  return Math.round(arr.reduce((s, v) => s + v, 0) / arr.length);
}

// ── Parse a single log file and return per-role metric buckets ────────────────
async function parseLog(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Log file not found: ${filePath}`);
  }

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  // role → { totals[], ttfts[], retries[], cacheHits, cacheMisses }
  const buckets = {};
  // Summarised by role
  const cacheHitEvents   = new Set(['internal_passthrough_cache_hit']);
  const cacheMissEvents  = new Set(['internal_passthrough_cache_miss']);

  function getBucket(role) {
    if (!buckets[role]) {
      buckets[role] = {
        totals:     [],
        ttfts:      [],
        retries:    0,
        requests:   0,
        fallbacks:  0,
        cacheHits:  0,
        cacheMisses: 0,
      };
    }
    return buckets[role];
  }

  let lineNum = 0;
  for await (const line of rl) {
    lineNum++;
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      // Non-JSON line (plain text log preamble, etc.) — skip silently
      continue;
    }

    const event = entry.event;

    if (event === 'request_complete') {
      const role  = entry.role || 'unknown';
      const total = entry.latency?.total;
      const ttft  = entry.latency?.ttft;
      const b = getBucket(role);

      b.requests++;
      if (typeof total === 'number') b.totals.push(total);
      if (typeof ttft  === 'number') b.ttfts.push(ttft);
      if (typeof entry.retries === 'number' && entry.retries > 0) b.retries += entry.retries;
    }

    if (event === 'fallback_triggered') {
      const role = entry.role || 'unknown';
      getBucket(role).fallbacks++;
    }

    if (cacheHitEvents.has(event)) {
      // Cache hits from the passthrough cache are not tied to a specific role;
      // record them under a synthetic '__internal__' bucket.
      getBucket('__internal__').cacheHits++;
    }
    if (cacheMissEvents.has(event)) {
      getBucket('__internal__').cacheMisses++;
    }
  }

  return buckets;
}

// ── Compute metrics from a role bucket ───────────────────────────────────────
function computeMetrics(bucket) {
  const { totals, ttfts, requests, fallbacks, cacheHits, cacheMisses } = bucket;
  const sortedTotal = [...totals].sort((a, b) => a - b);
  const sortedTTFT  = [...ttfts ].sort((a, b) => a - b);

  const totalSamples = totals.length;
  const ttftSamples  = ttfts.length;
  const MIN_SAMPLE   = 5;

  const totalMetrics = totalSamples >= MIN_SAMPLE
    ? { p50: percentile(sortedTotal, 50), p95: percentile(sortedTotal, 95), avg: avg(sortedTotal), n: totalSamples }
    : { p50: null, p95: null, avg: null, n: totalSamples, note: 'insufficient sample' };

  const ttftMetrics  = ttftSamples >= MIN_SAMPLE
    ? { p50: percentile(sortedTTFT, 50), p95: percentile(sortedTTFT, 95), avg: avg(sortedTTFT), n: ttftSamples }
    : { p50: null, p95: null, avg: null, n: ttftSamples, note: ttftSamples === 0 ? 'not measured (non-streaming)' : 'insufficient sample' };

  const fallbackRate = requests > 0 ? ((fallbacks / requests) * 100).toFixed(2) + '%' : 'n/a';
  const cacheHitRate = (cacheHits + cacheMisses) > 0
    ? ((cacheHits / (cacheHits + cacheMisses)) * 100).toFixed(2) + '%'
    : 'n/a';

  return {
    sampleCount:  requests,
    total:        totalMetrics,
    ttft:         ttftMetrics,
    fallbackRate,
    cacheHitRate,
  };
}

// ── Format metric object as a readable table row ─────────────────────────────
function formatTable(metricsMap) {
  const ROLES = ['rush', 'smart', 'oracle', 'librarian'];
  const lines = [];
  lines.push('| Role          | n     | total p50 | total p95 | total avg | ttft p50  | ttft p95  | fallback | cacheHit |');
  lines.push('|---------------|-------|-----------|-----------|-----------|-----------|-----------|----------|----------|');

  const allRoles = [...new Set([...ROLES, ...Object.keys(metricsMap).filter(r => r !== '__internal__')])];
  for (const role of allRoles) {
    const m = metricsMap[role];
    if (!m) {
      lines.push(`| ${role.padEnd(13)} | -     | -         | -         | -         | -         | -         | -        | -        |`);
      continue;
    }
    const fmt = (v) => v === null ? 'n/a' : String(v) + 'ms';
    const note = (obj) => obj.note ? ` (${obj.note})` : '';
    lines.push(
      `| ${role.padEnd(13)} | ${String(m.sampleCount).padEnd(5)} | ${fmt(m.total.p50).padEnd(9)} | ${fmt(m.total.p95).padEnd(9)} | ${fmt(m.total.avg).padEnd(9)} | ${fmt(m.ttft.p50).padEnd(9)} | ${fmt(m.ttft.p95).padEnd(9)} | ${m.fallbackRate.padEnd(8)} | ${m.cacheHitRate.padEnd(8)} |${note(m.total)}${note(m.ttft)}`
    );
  }
  return lines.join('\n');
}

// ── Improvement calculation ───────────────────────────────────────────────────
function improvementPct(before, after) {
  if (before === null || after === null || before === 0) return null;
  return ((before - after) / before * 100).toFixed(1) + '%';
}

// ── Pass/fail evaluation ──────────────────────────────────────────────────────
function evaluate(beforeMetrics, afterMetrics) {
  const results = [];

  for (const role of ['rush', 'smart']) {
    const b = beforeMetrics[role];
    const a = afterMetrics[role];
    if (!b || !a) {
      results.push({ role, metric: 'total p50', status: 'SKIP', reason: 'missing data' });
      continue;
    }
    const bp50 = b.total.p50;
    const ap50 = a.total.p50;
    if (bp50 === null || ap50 === null) {
      results.push({ role, metric: 'total p50', status: 'SKIP', reason: 'insufficient sample' });
      continue;
    }
    const pct = ((bp50 - ap50) / bp50) * 100;
    results.push({
      role,
      metric:    'total p50',
      before:    bp50 + 'ms',
      after:     ap50 + 'ms',
      improvement: pct.toFixed(1) + '%',
      status:    pct >= 15 ? 'PASS' : 'FAIL',
      threshold: '≥15%',
    });
  }

  // smart ttft p95
  const bs = beforeMetrics['smart'];
  const as_ = afterMetrics['smart'];
  if (bs && as_) {
    const bp95 = bs.ttft?.p95;
    const ap95 = as_.ttft?.p95;
    if (bp95 !== null && ap95 !== null && bp95 !== undefined && ap95 !== undefined) {
      const pct = ((bp95 - ap95) / bp95) * 100;
      results.push({
        role:        'smart',
        metric:      'ttft p95',
        before:      bp95 + 'ms',
        after:       ap95 + 'ms',
        improvement: pct.toFixed(1) + '%',
        status:      pct >= 20 ? 'PASS' : 'FAIL',
        threshold:   '≥20%',
      });
    } else {
      results.push({ role: 'smart', metric: 'ttft p95', status: 'SKIP', reason: 'insufficient ttft samples' });
    }
  }

  return results;
}

// ── Main ──────────────────────────────────────────────────────────────────────
(async () => {
  if (inputFile) {
    // Single-file mode: just compute and output metrics
    console.log(`Parsing: ${inputFile}`);
    const buckets = await parseLog(inputFile);
    const metrics  = {};
    for (const [role, b] of Object.entries(buckets)) {
      metrics[role] = computeMetrics(b);
    }

    console.log('\n── Metrics ──────────────────────────────────────────────────────\n');
    console.log(formatTable(metrics));

    if (outputFile) {
      fs.mkdirSync(path.dirname(path.resolve(outputFile)), { recursive: true });
      fs.writeFileSync(outputFile, JSON.stringify(metrics, null, 2), 'utf8');
      console.log(`\nMetrics written to: ${outputFile}`);
    }

  } else {
    // Comparison mode: before vs after
    console.log(`Parsing BEFORE: ${beforeFile}`);
    const beforeBuckets = await parseLog(beforeFile);
    console.log(`Parsing AFTER:  ${afterFile}`);
    const afterBuckets  = await parseLog(afterFile);

    const beforeMetrics = {};
    const afterMetrics  = {};
    const allRoles = new Set([...Object.keys(beforeBuckets), ...Object.keys(afterBuckets)]);
    for (const role of allRoles) {
      if (beforeBuckets[role]) beforeMetrics[role] = computeMetrics(beforeBuckets[role]);
      if (afterBuckets[role])  afterMetrics[role]  = computeMetrics(afterBuckets[role]);
    }

    console.log('\n── BEFORE ───────────────────────────────────────────────────────\n');
    console.log(formatTable(beforeMetrics));
    console.log('\n── AFTER ────────────────────────────────────────────────────────\n');
    console.log(formatTable(afterMetrics));

    // Improvement table
    const SHOW_ROLES = ['rush', 'smart', 'oracle', 'librarian'];
    console.log('\n── Improvement (before → after) ─────────────────────────────────\n');
    console.log('| Role          | total p50 Δ | total p95 Δ | ttft p50 Δ | ttft p95 Δ |');
    console.log('|---------------|-------------|-------------|------------|------------|');
    for (const role of SHOW_ROLES) {
      const b = beforeMetrics[role];
      const a = afterMetrics[role];
      if (!b || !a) { console.log(`| ${role.padEnd(13)} | n/a         | n/a         | n/a        | n/a        |`); continue; }
      console.log(
        `| ${role.padEnd(13)} | ${(improvementPct(b.total.p50, a.total.p50) || 'n/a').padEnd(11)} | ${(improvementPct(b.total.p95, a.total.p95) || 'n/a').padEnd(11)} | ${(improvementPct(b.ttft.p50, a.ttft.p50) || 'n/a').padEnd(10)} | ${(improvementPct(b.ttft.p95, a.ttft.p95) || 'n/a').padEnd(10)} |`
      );
    }

    // Pass/fail
    const evalResults = evaluate(beforeMetrics, afterMetrics);
    console.log('\n── Pass / Fail ───────────────────────────────────────────────────\n');
    for (const r of evalResults) {
      const line = r.status === 'SKIP'
        ? `[SKIP] ${r.role} / ${r.metric}: ${r.reason}`
        : `[${r.status}] ${r.role} / ${r.metric}: ${r.before} → ${r.after} (${r.improvement} improvement, threshold ${r.threshold})`;
      console.log(line);
    }

    if (outputFile) {
      const out = { before: beforeMetrics, after: afterMetrics, evaluation: evalResults };
      fs.mkdirSync(path.dirname(path.resolve(outputFile)), { recursive: true });
      fs.writeFileSync(outputFile, JSON.stringify(out, null, 2), 'utf8');
      console.log(`\nComparison written to: ${outputFile}`);
    }
  }
})().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
