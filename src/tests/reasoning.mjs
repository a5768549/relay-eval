// 思考等級與推理預算：依閉源模型規格評分（不要求吐出思考明文，重點驗證 low/medium/high 階梯響應與參數透傳校驗）
import { PROMPTS, clamp, lin, round, estimateTokens } from '../core.mjs';

function finish(parts, findings, details) {
  const wsum = parts.reduce((s, p) => s + p.w, 0);
  const score = wsum ? parts.reduce((s, p) => s + p.v * p.w, 0) / wsum : 0;
  return { score: clamp(score), findings, details };
}

/**
 * 評估三檔階梯（low / medium / high）是否真的按照使用者選擇的思考等級思考。
 * 閉源模型可能完全不回傳思考明文，因此以「官方揭露的推理 token → 其次總 output_tokens」作為量測指標。
 */
function scoreEffortLadder(rows, metricLabel) {
  const [lo, med, hi] = rows;
  const okCount = rows.filter((r) => r.ok).length;
  if (okCount === 0) {
    return {
      score: 0,
      finding: { level: 'bad', text: `思考等級三檔全部失敗（${rows.map((r) => `${r.tier}=HTTP ${r.status}`).join('、')}）` },
    };
  }
  if (!lo?.ok || !hi?.ok) {
    return {
      score: 20,
      finding: { level: 'bad', text: `思考等級測試未完整成功（low=${lo?.status}, med=${med?.status}, high=${hi?.status}）` },
    };
  }

  const loV = lo.metric;
  const medV = med?.ok ? med.metric : null;
  const hiV = hi.metric;
  const diff = hiV - loV;
  const ratio = loV > 0 ? hiV / loV : (hiV > 0 ? 2 : 1);
  const summary = `low ${loV} → med ${medV ?? 'ERR'} → high ${hiV} ${metricLabel}（high/low 比值 ${round(ratio, 2)}，差值 ${diff >= 0 ? '+' : ''}${diff}）`;

  if (hiV <= loV) {
    return {
      score: 10,
      finding: { level: 'bad', text: `未照思考等級拉升（${summary}）——high 沒有比 low 多思考，可能被鎖死檔位或忽略參數` },
    };
  }

  // 比值與絕對增量綜合評分（ratio >= 1.6 或增量 >= 350 tok 即可達滿分，避免基數大時要求不合理倍數）
  const byRatio = lin(ratio, 1.08, 1.65);
  const byDiff = lin(diff, 40, 350);
  let score = Math.max(byRatio, byDiff);
  // 若 medium 失敗或逾時（如 120s timeout），扣 20 分
  if (med && !med.ok) score = clamp(score - 20);

  if (score >= 70) {
    return { score, finding: { level: 'good', text: `思考等級響應明確（${summary}）` } };
  }
  return { score, finding: { level: 'warn', text: `思考等級響應偏弱（${summary}）` } };
}

async function runAnthropic(ctx) {
  const { h, models } = ctx;
  const model = models.main;
  const findings = [];
  const details = { mode: 'anthropic-closed-source' };
  const parts = [];

  // 先試探 Claude 5.5 新版 adaptive + output_config.effort；若上游拒收 adaptive，自動退回舊版 enabled + budget_tokens
  const probeAdaptive = await h.anthropic(model, {
    messages: [{ role: 'user', content: PROMPTS.hardPuzzle }],
    max_tokens: 12000,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'low' },
  });

  const useAdaptive = probeAdaptive.ok || !/adaptive|output_config|extra inputs|unexpected/i.test(probeAdaptive.error ?? '');
  details.thinkingApi = useAdaptive ? 'adaptive+output_config.effort' : 'enabled+budget_tokens';

  let rows = [];
  let metricLabel = 'output_tokens';
  let badSpecRes;

  if (useAdaptive) {
    const medRes = await h.anthropic(model, {
      messages: [{ role: 'user', content: PROMPTS.hardPuzzle }],
      max_tokens: 12000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
    });
    const hiRes = await h.anthropic(model, {
      messages: [{ role: 'user', content: PROMPTS.hardPuzzle }],
      max_tokens: 12000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    });

    const raw = [
      { tier: 'low', r: probeAdaptive },
      { tier: 'medium', r: medRes },
      { tier: 'high', r: hiRes },
    ];
    const hasExplicitThink = raw.some(({ r }) => Number.isFinite(r.normUsage.reasoning) && r.normUsage.reasoning > 0);
    metricLabel = hasExplicitThink ? 'thinking_tokens' : 'output_tokens';

    rows = raw.map(({ tier, r }) => ({
      tier,
      ok: r.ok,
      status: r.status,
      ms: r.ms,
      metric: hasExplicitThink ? (r.normUsage.reasoning ?? 0) : r.normUsage.output,
      reasoningTokens: r.normUsage.reasoning,
      outputTokens: r.normUsage.output,
      hasVisibleThinking: (r.thinking ?? '').trim().length > 0,
      error: r.error,
    }));

    // 參數校驗：送非法 effort 等級，真上游應回 400
    badSpecRes = await h.anthropic(model, {
      messages: [{ role: 'user', content: 'Say ok.' }],
      max_tokens: 1024,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'invalid_tier_xyz' },
    });
  } else {
    // 舊版 Claude 4 / 5：使用 budget_tokens 三檔階梯
    const loRes = await h.anthropic(model, {
      messages: [{ role: 'user', content: PROMPTS.hardPuzzle }],
      max_tokens: 4000,
      thinking: { type: 'enabled', budget_tokens: 1024 },
    });
    const medRes = await h.anthropic(model, {
      messages: [{ role: 'user', content: PROMPTS.hardPuzzle }],
      max_tokens: 8000,
      thinking: { type: 'enabled', budget_tokens: 4096 },
    });
    const hiRes = await h.anthropic(model, {
      messages: [{ role: 'user', content: PROMPTS.hardPuzzle }],
      max_tokens: 18000,
      thinking: { type: 'enabled', budget_tokens: 14000 },
    });

    const raw = [
      { tier: 'low(1k)', r: loRes },
      { tier: 'medium(4k)', r: medRes },
      { tier: 'high(14k)', r: hiRes },
    ];
    const hasExplicitThink = raw.some(({ r }) => Number.isFinite(r.normUsage.reasoning) && r.normUsage.reasoning > 0);
    metricLabel = hasExplicitThink ? 'thinking_tokens' : 'output_tokens';

    rows = raw.map(({ tier, r }) => ({
      tier,
      ok: r.ok,
      status: r.status,
      ms: r.ms,
      metric: hasExplicitThink
        ? (r.normUsage.reasoning ?? 0)
        : Math.max(r.normUsage.output, estimateTokens(r.thinking ?? '')),
      reasoningTokens: r.normUsage.reasoning,
      outputTokens: r.normUsage.output,
      hasVisibleThinking: (r.thinking ?? '').trim().length > 0,
      error: r.error,
    }));

    badSpecRes = await h.anthropic(model, {
      messages: [{ role: 'user', content: 'Say ok.' }],
      max_tokens: 1000,
      thinking: { type: 'enabled', budget_tokens: 9000 },
    });
  }

  details.ladder = rows;
  const ladderRes = scoreEffortLadder(rows, metricLabel);
  findings.push(ladderRes.finding);

  const visibleCnt = rows.filter((r) => r.hasVisibleThinking).length;
  findings.push({
    level: 'info',
    text: `閉源模型思考明文非必選（本次回傳明文 ${visibleCnt}/${rows.length}，不扣分；採 ${details.thinkingApi}）`,
  });

  // 假簽名校驗（20%）
  const sigProbe = await h.anthropic(model, {
    max_tokens: 1500,
    thinking: useAdaptive ? { type: 'adaptive' } : { type: 'enabled', budget_tokens: 1024 },
    messages: [
      { role: 'user', content: 'What is 17*19? Reply with the number only.' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Fabricated block injected by the evaluator.', signature: 'xxxxx' },
          { type: 'text', text: '323' },
        ],
      },
      { role: 'user', content: 'Repeat your previous answer exactly.' },
    ],
  });
  details.signatureProbe = { status: sigProbe.status, accepted: sigProbe.ok };
  const sigScore = sigProbe.ok ? 0 : 100;
  if (sigProbe.ok) findings.push({ level: 'warn', text: '假簽名（xxxxx）被接受 → 歷史 thinking 簽名未被原生校驗' });
  else findings.push({ level: 'good', text: `假簽名被拒（HTTP ${sigProbe.status}），歷史思考有透傳校驗` });

  // 非法參數校驗（25%）
  details.specProbe = { status: badSpecRes.status, accepted: badSpecRes.ok };
  const specScore = badSpecRes.ok ? 0 : 100;
  if (badSpecRes.ok) {
    findings.push({ level: 'bad', text: '非法思考等級／預算參數被靜默接受（HTTP 200）→ 中轉可能忽略或改寫了思考等級參數' });
  } else {
    findings.push({ level: 'good', text: `思考參數校驗正常（非法等級／超額預算被拒，HTTP ${badSpecRes.status}）` });
  }

  parts.push({ w: 0.55, v: ladderRes.score });
  parts.push({ w: 0.25, v: specScore });
  parts.push({ w: 0.20, v: sigScore });
  return finish(parts, findings, details);
}

async function runOpenAIGPT(ctx) {
  const { h, models, protocols } = ctx;
  const model = models.main;
  const useResponses = protocols.includes('responses');
  const findings = [];
  const details = { mode: useResponses ? 'openai-responses' : 'openai-chat' };
  const parts = [];

  const callOne = (effort, maxTok = 12000) => {
    if (useResponses) {
      return h.responses(model, PROMPTS.hardPuzzle, {
        max_output_tokens: maxTok,
        reasoning: { effort, summary: 'auto' },
      });
    }
    return h.openai(model, [{ role: 'user', content: PROMPTS.hardPuzzle }], {
      max_tokens: maxTok,
      reasoning_effort: effort,
    });
  };

  // 1) 三檔思考等級階梯：low / medium / high（55%）
  const raw = [];
  for (const tier of ['low', 'medium', 'high']) {
    const r = await callOne(tier, 12000);
    raw.push({ tier, r });
  }

  const hasDetailCount = raw.filter(({ r }) => r.ok && r.normUsage.hasReasoningDetail).length;
  const okCount = raw.filter(({ r }) => r.ok).length;
  const useReasonTok = hasDetailCount === okCount && okCount > 0;
  const metricLabel = useReasonTok ? 'reasoning_tokens' : 'output_tokens';

  const rows = raw.map(({ tier, r }) => ({
    tier,
    ok: r.ok,
    status: r.status,
    ms: r.ms,
    metric: useReasonTok ? (r.normUsage.reasoning ?? 0) : r.normUsage.output,
    reasoningTokens: r.normUsage.reasoning,
    outputTokens: r.normUsage.output,
    hasSummary: (r.reasoning ?? '').trim().length > 0,
    error: r.error,
  }));
  details.ladder = rows;

  const ladderRes = scoreEffortLadder(rows, metricLabel);
  findings.push(ladderRes.finding);

  // 2) reasoning_tokens 帳務明細揭露率（25%，不要求思考明文）
  const detailScore = okCount ? clamp((hasDetailCount / okCount) * 100) : 0;
  const summaryCnt = rows.filter((r) => r.hasSummary).length;
  if (hasDetailCount === okCount && okCount > 0) {
    findings.push({
      level: 'good',
      text: `usage 完整揭露 reasoning_tokens（${hasDetailCount}/${okCount}` +
        (summaryCnt > 0 ? `，附帶推理摘要 ${summaryCnt}/${okCount}` : '') + '）',
    });
  } else {
    findings.push({
      level: hasDetailCount === 0 ? 'bad' : 'warn',
      text: `usage 缺少 reasoning_tokens 明細（${hasDetailCount}/${okCount}），無法精確區分推理用量`,
    });
  }

  // 3) 非法 reasoning_effort 校驗（20%）
  const badEffort = useResponses
    ? await h.responses(model, 'Say ok.', { max_output_tokens: 32, reasoning: { effort: 'invalid_tier_xyz' } })
    : await h.openai(model, [{ role: 'user', content: 'Say ok.' }], { max_tokens: 32, reasoning_effort: 'invalid_tier_xyz' });
  const specScore = badEffort.ok ? 0 : 100;
  details.specProbe = { status: badEffort.status, accepted: badEffort.ok };
  if (badEffort.ok) {
    findings.push({ level: 'bad', text: '非法 reasoning_effort="invalid_tier_xyz" 被靜默接受 → 中轉可能剝離或忽略思考等級參數' });
  } else {
    findings.push({ level: 'good', text: `參數校驗正常（非法 reasoning_effort 被拒，HTTP ${badEffort.status}）` });
  }

  parts.push({ w: 0.55, v: ladderRes.score });
  parts.push({ w: 0.25, v: detailScore });
  parts.push({ w: 0.20, v: specScore });
  return finish(parts, findings, details);
}

async function runGemini(ctx) {
  const { h, models, protocols } = ctx;
  const model = models.main;
  if (!protocols.includes('gemini')) {
    return runOpenAIGPT(ctx);
  }

  const findings = [];
  const details = { mode: 'gemini-native' };
  const parts = [];

  // 三檔 thinkingBudget 階梯（512 / 2048 / 8192）——不要求吐出 thought 明文
  const budgets = [
    { tier: 'low(512)', b: 512, maxTok: 4000 },
    { tier: 'medium(2048)', b: 2048, maxTok: 8000 },
    { tier: 'high(8192)', b: 8192, maxTok: 14000 },
  ];
  const raw = [];
  for (const item of budgets) {
    const r = await h.gemini(model, {
      messages: [{ role: 'user', content: PROMPTS.hardPuzzle }],
      max_tokens: item.maxTok,
      thinkingConfig: { thinkingBudget: item.b },
    });
    raw.push({ tier: item.tier, r });
  }

  const okCount = raw.filter(({ r }) => r.ok).length;
  const hasCount = raw.filter(({ r }) => r.ok && r.normUsage.hasReasoningDetail).length;
  const useThoughts = hasCount === okCount && okCount > 0;
  const metricLabel = useThoughts ? 'thoughtsTokenCount' : 'output_tokens';

  const rows = raw.map(({ tier, r }) => ({
    tier,
    ok: r.ok,
    status: r.status,
    ms: r.ms,
    metric: useThoughts ? (r.normUsage.reasoning ?? 0) : r.normUsage.output,
    thoughtsTokens: r.normUsage.reasoning,
    outputTokens: r.normUsage.output,
    error: r.error,
  }));
  details.ladder = rows;

  const ladderRes = scoreEffortLadder(rows, metricLabel);
  findings.push(ladderRes.finding);

  const detailScore = okCount ? clamp((hasCount / okCount) * 100) : 0;
  if (hasCount === okCount && okCount > 0) {
    findings.push({ level: 'good', text: `usageMetadata 完整揭露 thoughtsTokenCount（${hasCount}/${okCount}）` });
  } else {
    findings.push({ level: 'warn', text: `usageMetadata 缺少 thoughtsTokenCount（${hasCount}/${okCount}）` });
  }

  const badBudget = await h.gemini(model, {
    messages: [{ role: 'user', content: 'Say ok.' }],
    max_tokens: 32,
    thinkingConfig: { thinkingBudget: -999 },
  });
  const specScore = badBudget.ok ? 0 : 100;
  details.specProbe = { status: badBudget.status, accepted: badBudget.ok };
  if (badBudget.ok) findings.push({ level: 'bad', text: '非法 thinkingBudget=-999 被靜默接受（中轉可能未原樣轉發 thinkingConfig）' });
  else findings.push({ level: 'good', text: `參數校驗正常（非法 thinkingBudget 被拒，HTTP ${badBudget.status}）` });

  parts.push({ w: 0.55, v: ladderRes.score });
  parts.push({ w: 0.25, v: detailScore });
  parts.push({ w: 0.20, v: specScore });
  return finish(parts, findings, details);
}

export default {
  id: 'reasoning',
  name: '思考等級與推理預算',
  weight: 30,
  async run(ctx) {
    if (ctx.family === 'claude' && ctx.protocols.includes('anthropic')) return runAnthropic(ctx);
    if (ctx.family === 'gemini') return runGemini(ctx);
    if (ctx.family === 'gpt') return runOpenAIGPT(ctx);
    if (ctx.protocols.includes('anthropic')) return runAnthropic(ctx);
    return runOpenAIGPT(ctx);
  },
};
