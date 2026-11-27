// 緩存行為：四協議連打命中率、跨請求輸入穩定性與快取帳務透明度（含唯一暖機前綴與 1.5s 落盤間隔）
import { PROMPTS, clamp, lin, round, stats, sleep } from '../core.mjs';

export default {
  id: 'cache',
  name: '緩存命中與穩定性',
  weight: 25,
  async run(ctx) {
    const { h, models, primaryProto, repeats } = ctx;
    const findings = [];
    const details = { protocol: primaryProto };
    const model = models.main;
    const N = Math.max(4, repeats + 1); // 1 筆冷暖機 + 至少 3 筆命中觀測
    const runTag = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const big = `[CacheSession:${runTag}] ` + PROMPTS.bigSystem;
    const rows = [];

    for (let i = 1; i <= N; i++) {
      let r;
      if (primaryProto === 'anthropic') {
        r = await h.anthropic(model, {
          system: [{ type: 'text', text: big, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: `Q${i}: reply with one word: alpha` }],
          max_tokens: 24,
        });
      } else if (primaryProto === 'responses') {
        r = await h.responses(model, `Q${i}: reply with one word: alpha`, {
          instructions: big,
          max_output_tokens: 24,
          reasoning: { effort: 'low' },
        });
      } else if (primaryProto === 'gemini') {
        r = await h.gemini(model, {
          system: big,
          messages: [{ role: 'user', content: `Q${i}: reply with one word: alpha` }],
          max_tokens: 24,
        });
      } else {
        r = await h.openai(model, [
          { role: 'system', content: big },
          { role: 'user', content: `Q${i}: reply with one word: alpha` },
        ], { max_tokens: 24 });
      }

      const nu = r.normUsage;
      const total = nu.input;
      const hit = total > 0 ? Math.min(1, nu.cacheRead / total) : 0;
      rows.push({
        i,
        ok: r.ok,
        status: r.status,
        read: nu.cacheRead,
        write: nu.cacheWrite,
        fresh: nu.freshInput,
        total,
        hit,
        hasCacheFields: nu.hasCacheFields,
        geo: r.usage?.inference_geo ?? null,
        tier: r.usage?.service_tier ?? null,
      });

      // 每筆間隔 1.5s，給 OpenAI/Gemini 自動前綴快取充足的落盤與同步時間（測試環境可透過 ctx.cacheDelayMs 覆寫）
      const delayMs = ctx.cacheDelayMs ?? (primaryProto === 'anthropic' ? 600 : 1500);
      if (i < N && delayMs > 0) await sleep(delayMs);
    }

    const good = rows.filter((r) => r.ok && r.total > 0);
    if (!good.length) {
      findings.push({ level: 'bad', text: '緩存測試全部失敗，無法取得 usage' });
      return { score: 0, findings, details: { protocol: primaryProto, rows } };
    }

    // 排除暖機的第一筆
    const warm = good.slice(1);
    const hitRates = (warm.length ? warm : good).map((r) => r.hit);
    const meanHit = hitRates.reduce((a, b) => a + b, 0) / hitRates.length;
    const hitRatePct = clamp(meanHit * 100);
    const warmHitCount = (warm.length ? warm : good).filter((r) => r.read > 0).length;
    const warmTotal = (warm.length ? warm : good).length;

    const totals = good.map((r) => r.total);
    const st = stats(totals);
    const stability = st.ratio ?? 1;
    const transparency = good.some((r) => r.hasCacheFields) ? 100 : 0;

    details.cache = {
      calls: good.length,
      warmHits: `${warmHitCount}/${warmTotal}`,
      meanHitRatePct: round(hitRatePct),
      hits: good.filter((r) => r.read > 0).length,
      tokenTotal: { min: st.min, max: st.max, ratio: round(st.ratio, 2) },
      transparency: transparency === 100 ? 'usage 有緩存欄位' : 'usage 沒有緩存欄位',
      rows: rows.map((r) => ({
        i: r.i, read: r.read, write: r.write, fresh: r.fresh, total: r.total,
        hitPct: round(r.hit * 100), geo: r.geo, tier: r.tier,
      })),
    };

    if (hitRatePct < 1) {
      findings.push({ level: 'bad', text: `緩存命中率 0%：暖機後 ${warmTotal} 次相同前綴完全沒有讀到緩存（${primaryProto}）` });
      if (good.some((r) => r.write > 0)) {
        findings.push({ level: 'bad', text: '每次都付「寫緩存」的 1.25× 溢價，從未享受 0.1× 的讀取優惠——比不做緩存更貴' });
      }
    } else if (hitRatePct < 50) {
      findings.push({ level: 'warn', text: `緩存命中率偏低：${round(hitRatePct)}%（暖機後 ${warmHitCount}/${warmTotal} 次命中，可能存在多帳號輪詢）` });
    } else {
      findings.push({ level: 'good', text: `緩存命中率 ${round(hitRatePct)}%（暖機後 ${warmHitCount}/${warmTotal} 次命中）` });
    }

    if (stability > 1.15) {
      findings.push({
        level: stability > 1.5 ? 'bad' : 'warn',
        text: `相同請求的輸入 token 數浮動 ${round(stability, 2)}×（${st.min} → ${st.max}），代表請求被輪詢到不同後端`,
      });
    }

    if (transparency === 0) {
      findings.push({ level: 'bad', text: `usage 缺少 ${primaryProto} 標準緩存欄位，無法對帳` });
    }

    // 緩存命中率佔 70%（最核心）、輸入穩定性 20%、欄位透明 10%
    const score = 0.70 * clamp(hitRatePct) + 0.20 * (lin(stability, 1.6, 1.02) ?? 100) + 0.10 * transparency;
    return { score: clamp(score), findings, details };
  },
};
