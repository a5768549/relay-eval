// SSE 串流穩定度：TTFT 首字延遲、HTTP 200 空輸出偵測、終止事件與串流 usage 完整度
import { clamp, lin, round, stats, estimateTokens } from '../core.mjs';
import { streamByProtocol } from '../protocols-extra.mjs';

const STREAM_PROMPT =
  'List 5 short bullet points explaining why HTTP streaming improves perceived latency in AI chat apps. Keep total length around 80 words.';

export default {
  id: 'stream',
  name: 'SSE 串流與空輸出',
  weight: 15,
  async run(ctx) {
    const { models, primaryProto, quick } = ctx;
    const model = models.main;
    const N = quick ? 3 : 4;
    const findings = [];
    const runs = [];

    for (let i = 1; i <= N; i++) {
      const r = await streamByProtocol(
        ctx,
        primaryProto,
        model,
        [{ role: 'user', content: `${STREAM_PROMPT} (Run #${i})` }],
        { max_tokens: 450 }
      );
      const visTok = estimateTokens(r.text);
      const genMs = r.ttftMs != null && r.ms > r.ttftMs ? r.ms - r.ttftMs : r.ms;
      const tps = visTok > 0 && genMs > 0 ? (visTok / (genMs / 1000)) : null;
      runs.push({
        i,
        ok: r.ok,
        status: r.status,
        empty200: r.empty200,
        sawTerminal: r.sawTerminal,
        finish: r.finish,
        rawFinish: r.rawFinish,
        hasUsage: r.hasUsage,
        ttftMs: r.ttftMs,
        ms: r.ms,
        textChunks: r.textChunks,
        chars: r.text.length,
        tps: round(tps, 1),
        error: r.error,
      });
    }

    const usable = runs.filter((r) => r.ok && !r.empty200);
    const empty200Count = runs.filter((r) => r.empty200).length;
    const failedCount = runs.filter((r) => !r.ok).length;
    const terminalCount = usable.filter((r) => r.sawTerminal).length;
    const usageCount = usable.filter((r) => r.hasUsage).length;

    const ttftStats = stats(usable.map((r) => r.ttftMs));
    const totalStats = stats(usable.map((r) => r.ms));
    const tpsStats = stats(usable.map((r) => r.tps));

    const details = {
      protocol: primaryProto,
      total: N,
      usable: usable.length,
      empty200Count,
      failedCount,
      terminalCount,
      usageCount,
      ttftMedianMs: round(ttftStats.median, 0),
      totalMedianMs: round(totalStats.median, 0),
      tpsMedian: round(tpsStats.median, 1),
      runs,
    };

    // 1) 非空成功率（45%）：任何 HTTP 200 空輸出重罰
    let successScore = clamp((usable.length / N) * 100);
    if (empty200Count > 0) {
      successScore = clamp(successScore - empty200Count * 25);
      findings.push({
        level: 'bad',
        text: `偵測到 ${empty200Count}/${N} 次「HTTP 200 空輸出」（連線看似成功但無任何可見內容）`,
      });
    }
    if (failedCount > 0) {
      findings.push({
        level: 'bad',
        text: `串流請求失敗 ${failedCount}/${N} 次（${runs.filter((r) => !r.ok).map((r) => `HTTP ${r.status} ${r.error ?? ''}`).slice(0, 2).join('；')}）`,
      });
    }
    if (usable.length === N) {
      findings.push({ level: 'good', text: `串流 ${N}/${N} 次成功且無空輸出` });
    }

    if (!usable.length) {
      return { score: 0, findings, details };
    }

    // 2) 終止事件完整度（25%）
    const termScore = clamp((terminalCount / usable.length) * 100);
    if (terminalCount < usable.length) {
      findings.push({ level: 'warn', text: `串流終止事件不完整（僅 ${terminalCount}/${usable.length} 次收到 [DONE]/message_stop/completed），有斷流風險` });
    } else {
      findings.push({ level: 'good', text: `串流終止事件完整（${terminalCount}/${usable.length}）` });
    }

    // 3) 串流 usage 揭露（15%）
    const usageScore = clamp((usageCount / usable.length) * 100);
    if (usageCount === 0) {
      findings.push({ level: 'warn', text: `串流結尾完全沒有回傳 usage（0/${usable.length}），串流計費不透明` });
    } else if (usageCount < usable.length) {
      findings.push({ level: 'warn', text: `僅 ${usageCount}/${usable.length} 次串流回傳終端 usage` });
    }

    // 4) 首字延遲 TTFT（15%）：<= 2500ms 滿分，>= 12000ms 0 分
    const ttftScore = ttftStats.median == null ? 40 : lin(ttftStats.median, 12000, 2500);
    const speedNote = tpsStats.median != null ? `，估算輸出速率約 ${round(tpsStats.median, 1)} tok/s` : '';
    if (ttftStats.median != null) {
      findings.push({
        level: ttftStats.median <= 4000 ? 'good' : ttftStats.median <= 8000 ? 'warn' : 'bad',
        text: `TTFT 中位數 ${round(ttftStats.median, 0)}ms（總耗時中位數 ${round(totalStats.median, 0)}ms${speedNote}）`,
      });
    }

    const score = 0.45 * successScore + 0.25 * termScore + 0.15 * usageScore + 0.15 * ttftScore;
    return { score: clamp(score), findings, details };
  },
};
