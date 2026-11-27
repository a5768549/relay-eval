// runner.mjs — 共用的執行引擎、同源偵測與多線路優先級建議（CLI 與 Web UI 共用）
import { bootstrap, round, sha, PROMPTS } from './core.mjs';
import inventory from './tests/inventory.mjs';
import reasoning from './tests/reasoning.mjs';
import cache from './tests/cache.mjs';
import billing from './tests/billing.mjs';
import stream from './tests/stream.mjs';
import tools from './tests/tools.mjs';
import output from './tests/output.mjs';
import models from './tests/models.mjs';

export const TESTS = [inventory, reasoning, cache, billing, stream, tools, output, models];

/** 粗估呼叫次數（僅供 UI 與 dry-run 提示） */
export function estimateCalls(repeats, quick) {
  const n = quick ? 3 : Math.max(4, repeats);
  const streamN = quick ? 3 : 4;
  return 9 + 5 + (n + 1) + 5 + streamN + 3 + 4 + 3;
}

function extractMetrics(results) {
  const st = results.find((t) => t.id === 'stream')?.details ?? {};
  const ca = results.find((t) => t.id === 'cache')?.details?.cache ?? {};
  const to = results.find((t) => t.id === 'tools');
  return {
    ttftMedianMs: st.ttftMedianMs ?? null,
    totalMedianMs: st.totalMedianMs ?? null,
    tpsMedian: st.tpsMedian ?? null,
    empty200Count: st.empty200Count ?? 0,
    cacheHitPct: ca.meanHitRatePct ?? null,
    toolsScore: to?.score == null ? null : round(to.score, 1),
  };
}

/**
 * 執行單一站台的完整評測。
 * @returns run 物件；過程中透過 onEvent 回報進度。
 */
export async function runRelay(relay, defaults, opts = {}) {
  const { quick = false, repeats = 6, onEvent = () => {}, signal } = opts;
  const t0 = Date.now();
  const emit = (e) => { try { onEvent(e); } catch { /* 前端斷線不影響執行 */ } };

  emit({ type: 'relay-start', name: relay.name, base: relay.base });

  let ctx;
  try {
    ctx = await bootstrap(relay, defaults, { dim: (t) => emit({ type: 'log', text: String(t) }) });
  } catch (e) {
    emit({ type: 'relay-error', message: e.message });
    return {
      name: relay.name, base: relay.base, error: e.message,
      baseline: Boolean(relay.baseline), role: relay.role ?? null,
      family: relay.family ?? null,
      tests: [], total: null, calls: 0, elapsedMs: Date.now() - t0,
      protocols: [], models: { main: '?' }, metrics: {},
    };
  }

  emit({ type: 'relay-ready', family: ctx.family, primaryProto: ctx.primaryProto, protocols: ctx.protocols, models: ctx.models });

  let fingerprint = null;
  if (opts.fingerprint !== false) {
    try {
      fingerprint = await probeFingerprint(ctx);
    } catch { /* 不影響主流程 */ }
  }

  const results = [];
  let aborted = false;

  for (const test of TESTS) {
    if (signal?.aborted) { aborted = true; break; }
    emit({ type: 'test-start', id: test.id, name: test.name, weight: test.weight });
    const ts = Date.now();
    let entry;
    try {
      const r = await test.run({ ...ctx, repeats, quick, cacheDelayMs: opts.cacheDelayMs, log: { dim: () => {} } });
      entry = { id: test.id, name: test.name, weight: test.weight, ...r };
    } catch (e) {
      entry = { id: test.id, name: test.name, weight: test.weight, score: null, findings: [], error: e.message };
    }
    results.push(entry);
    emit({ type: 'test-done', test: entry, elapsedMs: Date.now() - ts });
  }

  const weighted = results.filter((r) => r.score != null);
  const wsum = weighted.reduce((s, r) => s + r.weight, 0);
  const total = wsum ? weighted.reduce((s, r) => s + r.score * r.weight, 0) / wsum : null;

  const run = {
    name: relay.name,
    base: relay.base,
    site: relay.site ?? relay.name,
    group: relay.group ?? null,
    baseline: Boolean(relay.baseline),
    role: relay.role ?? (relay.baseline ? 'baseline' : null),
    family: ctx.family,
    primaryProto: ctx.primaryProto,
    protocols: ctx.protocols,
    models: ctx.models,
    calls: ctx.client.state.calls,
    elapsedMs: Date.now() - t0,
    tests: results,
    total: total == null ? null : round(total, 1),
    metrics: extractMetrics(results),
    aborted,
    fingerprint,
  };
  emit({ type: 'relay-done', run });
  return run;
}

/** 一次固定輸入，取得可跨入口比對的指紋 */
async function probeFingerprint(ctx) {
  const model = ctx.models.main;
  const r = await ctx.chat(model, [{ role: 'user', content: PROMPTS.fingerprint }], { max_tokens: 120, temperature: 0 });
  if (!r.ok) return null;

  const u = r.usage ?? {};
  return {
    model,
    family: ctx.family,
    protocol: r.protocol,
    inputTotal: r.normUsage.input,
    usageKeys: Object.keys(u).sort().join('|'),
    idPrefix: String(r.id ?? '').slice(0, 8),
    outHash: sha(String(r.text ?? '').trim()),
    out: String(r.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
    ms: r.ms,
  };
}

/**
 * 跨入口同源偵測。
 */
export function compareFingerprints(runs) {
  const pairs = [];
  for (let i = 0; i < runs.length; i++) {
    for (let j = i + 1; j < runs.length; j++) {
      const a = runs[i], b = runs[j];
      const fa = a?.fingerprint, fb = b?.fingerprint;
      if (!fa || !fb) continue;
      if (fa.family && fb.family && fa.family !== fb.family) continue;

      const lo = Math.min(fa.inputTotal || 0, fb.inputTotal || 0);
      const ratio = lo > 0 ? Math.max(fa.inputTotal, fb.inputTotal) / lo : null;
      const sameCount = ratio != null && ratio <= 1.02;
      const sameKeys = fa.usageKeys === fb.usageKeys;
      const sameOut = fa.outHash === fb.outHash;

      let verdict;
      if (sameCount && sameKeys && sameOut) verdict = 'identical';
      else if (sameCount && sameKeys) verdict = 'likely';
      else if (ratio == null) verdict = 'unknown';
      else if (ratio > 1.5) verdict = 'different';
      else verdict = 'unclear';

      pairs.push({
        a: a.name, b: b.name,
        aSite: a.site ?? a.name, bSite: b.site ?? b.name,
        family: fa.family ?? a.family ?? null,
        ratio: ratio == null ? null : Number(ratio.toFixed(2)),
        sameCount, sameKeys, sameOut,
        aTokens: fa.inputTotal, bTokens: fb.inputTotal,
        verdict,
      });
    }
  }
  return pairs;
}

/**
 * 按模型家族產生 New-API 多線路優先級排序建議，並標記與官方基線差距。
 */
export function buildPriorityAdvice(runs) {
  const byFamily = new Map();
  for (const r of runs) {
    const fam = r.family ?? 'unknown';
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    byFamily.get(fam).push(r);
  }

  const groups = [];
  for (const [family, list] of byFamily.entries()) {
    const baselineRun = list.find((r) => r.baseline && r.total != null) ?? null;
    const sorted = [...list].sort((a, b) => {
      const sa = a.total ?? -1;
      const sb = b.total ?? -1;
      if (sb !== sa) return sb - sa;
      const ea = a.metrics?.empty200Count ?? 99;
      const eb = b.metrics?.empty200Count ?? 99;
      if (ea !== eb) return ea - eb;
      const ta = a.metrics?.ttftMedianMs ?? 999999;
      const tb = b.metrics?.ttftMedianMs ?? 999999;
      return ta - tb;
    });

    const items = sorted.map((r, idx) => {
      const m = r.metrics ?? {};
      const delta = baselineRun && r.total != null && r !== baselineRun
        ? round(r.total - baselineRun.total, 1)
        : null;
      let tier = '不建議上線';
      let note = '';

      if (r.error || r.total == null) {
        tier = '不可用';
        note = r.error || '執行失敗';
      } else if (r.baseline) {
        tier = '官方基線';
        note = '對照基準';
      } else if (r.total >= 85 && (m.empty200Count ?? 0) === 0) {
        tier = idx === 0 || (sorted[0]?.baseline && idx === 1) ? '建議主線路 (P1)' : '建議高優先備援';
        note = '品質達生產標準且無空輸出';
      } else if (r.total >= 70 && (m.empty200Count ?? 0) === 0) {
        tier = '建議備援';
        note = '可用，適合排在主線路之後';
      } else if (r.total >= 55) {
        tier = '謹慎使用（低優先備援）';
        note = (m.empty200Count ?? 0) > 0 ? `出現 ${m.empty200Count} 次 HTTP 200 空輸出` : '核心指標偏弱';
      } else {
        tier = '不建議上線';
        note = (m.empty200Count ?? 0) > 0 ? `空輸出 ${m.empty200Count} 次且總分過低` : '核心指標嚴重失真';
      }

      return {
        rank: idx + 1,
        name: r.name,
        model: r.models?.main ?? '?',
        total: r.total,
        deltaFromBaseline: delta,
        ttftMedianMs: m.ttftMedianMs ?? null,
        cacheHitPct: m.cacheHitPct ?? null,
        empty200Count: m.empty200Count ?? 0,
        toolsScore: m.toolsScore ?? null,
        tier,
        note,
      };
    });

    groups.push({ family, baselineName: baselineRun?.name ?? null, items });
  }
  return groups;
}
