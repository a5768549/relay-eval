// 計費透明度與一致性：用「免思考直出複誦題」檢驗帳務是否灌水（不再誤殺閉源模型的正常思考），並檢查四協議欄位與跨協議一致性
import { PROMPTS, clamp, lin, round, estimateTokens, stats, callByProtocol } from '../core.mjs';

const REQUIRED_FIELDS = {
  openai: ['prompt_tokens', 'completion_tokens', 'total_tokens'],
  responses: ['input_tokens', 'output_tokens', 'total_tokens'],
  anthropic: ['input_tokens', 'output_tokens'],
  gemini: ['promptTokenCount', 'candidatesTokenCount', 'totalTokenCount'],
};

export default {
  id: 'billing',
  name: '計費透明度與一致性',
  weight: 10,
  async run(ctx) {
    const { h, chat, models, protocols, family } = ctx;
    const findings = [];
    const details = {};
    const model = models.main;
    const parts = [];

    // ---- 1) 直出複誦對帳（避免閉源模型觸發思考而被誤判為黑箱灌水）----
    const runs = [];
    for (let i = 0; i < 3; i++) {
      const r = await chat(model, [{ role: 'user', content: PROMPTS.billingEcho }], { max_tokens: 256 });
      if (!r.ok) continue;
      const billedOut = r.normUsage.output;
      const visible = estimateTokens(r.text);
      const accountedReasoning = Number.isFinite(r.normUsage.reasoning)
        ? r.normUsage.reasoning
        : estimateTokens(r.reasoning || r.thinking || '');
      const unexplainedGap = Math.max(0, billedOut - visible - accountedReasoning);
      runs.push({
        billedOut,
        visible,
        accountedReasoning,
        unexplainedGap,
        text: r.text.trim().slice(0, 40),
      });
    }

    let hiddenScore = 100;
    if (runs.length) {
      const gaps = stats(runs.map((r) => r.unexplainedGap));
      const outs = stats(runs.map((r) => r.billedOut));
      const hiddenRatio = outs.median > 0 ? gaps.median / outs.median : 0;

      details.hiddenOutput = {
        samples: runs.map((r) => `out=${r.billedOut} visible≈${r.visible} reasoned=${r.accountedReasoning} unexplained=${r.unexplainedGap}`),
        medianUnexplained: gaps.median,
        medianOutput: outs.median,
        unexplainedRatio: round(hiddenRatio, 2),
      };

      // 簡短直出複誦（約 15~25 tok）允許小額誤差，僅當 unexplained >= 40 tokens 才視為帳務異常灌水
      if ((gaps.median ?? 0) < 40) {
        hiddenScore = 100;
        findings.push({ level: 'good', text: `直出輸出帳務透明（計費中位數 ${outs.median} tokens，與可見/揭露量吻合）` });
      } else {
        hiddenScore = lin(hiddenRatio, 0.85, 0.20) ?? 100;
        if (hiddenRatio > 0.5) {
          findings.push({
            level: 'bad',
            text: `直出複誦任務卻有約 ${round(hiddenRatio * 100)}% 輸出 token 來源不明（中位數 ${outs.median} 中多出 ${gaps.median} tokens）`,
          });
        } else {
          findings.push({
            level: 'warn',
            text: `輸出 token 略高於可見與已揭露推理量（中位數多出 ${gaps.median} tokens）`,
          });
        }
      }
      parts.push({ w: 0.35, v: hiddenScore });
    }

    // ---- 2) usage 欄位完整度（依實際啟用的協議分別檢核）----
    const fieldChecks = [];
    for (const p of protocols) {
      const r = await callByProtocol(h, p, model, [{ role: 'user', content: 'Say ok.' }], { max_tokens: 16 });
      const u = r.usage ?? {};
      const req = REQUIRED_FIELDS[p] ?? [];
      const present = req.length ? req.filter((f) => f in u).length / req.length : 1;
      const cache = r.normUsage.hasCacheFields;
      const detail = r.normUsage.hasReasoningDetail || (p === 'anthropic');
      const customCacheFields = p === 'openai'
        ? Object.keys(u.prompt_tokens_details ?? {}).filter((k) => k !== 'cached_tokens' && k !== 'audio_tokens')
        : [];
      fieldChecks.push({ protocol: p, present, cache, detail, keys: Object.keys(u), customCacheFields });
    }

    const fieldScore = fieldChecks.length
      ? (fieldChecks.reduce((s, c) => s + c.present * 70 + (c.cache ? 20 : 0) + (c.detail ? 10 : 0), 0) / fieldChecks.length)
      : 50;
    details.usageFields = fieldChecks;

    for (const c of fieldChecks) {
      if (c.present < 1) {
        findings.push({ level: 'bad', text: `${c.protocol} 路徑缺少核心 usage 欄位（僅有：${c.keys.join(', ') || '空'}）` });
      }
      if (!c.cache) {
        const keys = c.keys?.length ? `（${c.keys.join(', ')}）` : '（usage 為空）';
        findings.push({ level: 'warn', text: `${c.protocol} 路徑的 usage 沒有標準緩存欄位${keys}，客戶端無法對帳` });
      }
      if (c.customCacheFields?.length) {
        findings.push({ level: 'warn', text: `非標準欄位：prompt_tokens_details.${c.customCacheFields.join('、')}（官方應為 cached_tokens）` });
      }
    }
    if (fieldChecks.length && fieldChecks.every((c) => c.present === 1 && c.cache)) {
      findings.push({ level: 'good', text: `${fieldChecks.map((c) => c.protocol).join(' + ')} 的 usage 核心與緩存欄位完整` });
    }
    parts.push({ w: 0.30, v: clamp(fieldScore) });

    // ---- 3) 跨協議一致性（當同一站有 2 種以上協議可用時比對）----
    if (protocols.length >= 2) {
      const [pA, pB] = protocols;
      const q = 'Reply with exactly one word: beta';
      const ra = await callByProtocol(h, pA, model, [{ role: 'user', content: q }], { max_tokens: 16 });
      const rb = await callByProtocol(h, pB, model, [{ role: 'user', content: q }], { max_tokens: 16 });
      const aTotal = ra.normUsage.input;
      const bTotal = rb.normUsage.input;
      const ratio = aTotal > 0 && bTotal > 0 ? Math.max(aTotal / bTotal, bTotal / aTotal) : null;
      details.crossProtocol = { protocols: [pA, pB], aInput: aTotal, bInput: bTotal, ratio: round(ratio, 2) };
      const crossScore = ratio == null ? 60 : lin(ratio, 2.0, 1.15);
      if (ratio != null && ratio > 1.35) {
        findings.push({ level: 'bad', text: `同一 prompt 在 ${pA} 與 ${pB} 下輸入 token 數差 ${round(ratio, 2)}×（${aTotal} vs ${bTotal}）` });
      } else if (ratio != null) {
        findings.push({ level: 'good', text: `跨協議（${pA} vs ${pB}）輸入 token 數一致（${aTotal} vs ${bTotal}，比值 ${round(ratio, 2)}）` });
      }
      parts.push({ w: 0.35, v: crossScore });
    }

    const score = parts.length
      ? parts.reduce((s, p) => s + p.v * p.w, 0) / parts.reduce((s, p) => s + p.w, 0)
      : 0;

    return { score: clamp(score), findings, details: { ...details, family } };
  },
};
