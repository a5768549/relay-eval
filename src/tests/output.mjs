// 輸出控制：stop 注入、硬性長度上限、finish_reason 合理性（全面使用標準化欄位，修復 Anthropic finish 漏讀 bug）
import { PROMPTS, clamp } from '../core.mjs';

export default {
  id: 'output',
  name: '輸出控制與截斷',
  weight: 4,
  async run(ctx) {
    const { chat, models } = ctx;
    const findings = [];
    const details = {};
    const model = models.main;
    const parts = [];

    // ---- stop 序列探針 ----
    const sp = await chat(model, [{ role: 'user', content: PROMPTS.stopProbe }], { max_tokens: 1200 });
    const txt = sp.text ?? '';
    const missing = PROMPTS.stopLines.filter((l) => !txt.includes(l));
    const stopOk = sp.ok && missing.length === 0 && txt.includes('DONE');
    details.stopProbe = { missing, hasDone: txt.includes('DONE'), finish: sp.finish, rawFinish: sp.rawFinish };
    if (!stopOk) {
      findings.push({ level: 'warn', text: `stop 探針缺漏：${missing.join('、') || 'DONE'}——可能有 stop sequence 被注入` });
    } else {
      findings.push({ level: 'good', text: '沒有偵測到 stop sequence 注入' });
    }
    parts.push({ w: 0.50, v: stopOk ? 100 : 30 });

    // ---- 長輸出的硬性上限 ----
    const runs = [];
    for (let i = 0; i < 2; i++) {
      const r = await chat(model, [{ role: 'user', content: PROMPTS.longEssay }], { max_tokens: 4000 });
      if (!r.ok) continue;
      runs.push({
        comp: r.normUsage.output,
        finish: r.finish,
        rawFinish: r.rawFinish,
        chars: (r.text ?? '').length,
      });
    }
    details.longOutput = runs;

    let capScore = 100;
    if (runs.length === 2) {
      const sameByLength = Math.abs(runs[0].comp - runs[1].comp) / Math.max(runs[0].comp, 1) < 0.03;
      const hitLengthCap = runs.every((r) => r.finish === 'length');
      if (hitLengthCap && sameByLength) {
        capScore = 0;
        findings.push({ level: 'bad', text: `輸出被硬性截斷在約 ${runs[0].comp} tokens（finish=length ×2）` });
      } else if (hitLengthCap) {
        capScore = 40;
        findings.push({ level: 'warn', text: '長輸出觸及長度上限（finish=length）' });
      } else if (sameByLength && runs[0].comp < 1200) {
        capScore = 50;
        findings.push({ level: 'warn', text: `兩次長輸出的 token 數幾乎相同且偏短（${runs[0].comp}），疑似有隱形上限` });
      } else {
        capScore = 100;
        findings.push({ level: 'good', text: `長輸出正常（${runs.map((r) => r.comp).join(' / ')} tokens，finish=${runs.map((r) => r.rawFinish ?? r.finish).join('/')}）` });
      }
    } else {
      capScore = 40;
      findings.push({ level: 'warn', text: `長輸出請求未全部成功（成功 ${runs.length}/2）` });
    }
    parts.push({ w: 0.35, v: capScore });

    // ---- finish_reason 完整性 ----
    const fr = await chat(model, [{ role: 'user', content: 'Reply with: ok' }], { max_tokens: 24 });
    const frOk = fr.ok && fr.finish === 'stop';
    details.finishReason = { normalized: fr.finish, raw: fr.rawFinish };
    if (!frOk) {
      findings.push({ level: 'warn', text: `finish_reason 異常：${fr.rawFinish ?? '缺失'}` });
    } else {
      findings.push({ level: 'good', text: `finish_reason 正常（${fr.rawFinish}）` });
    }
    parts.push({ w: 0.15, v: frOk ? 100 : 40 });

    const score = parts.reduce((s, p) => s + p.v * p.w, 0) / parts.reduce((s, p) => s + p.w, 0);
    return { score: clamp(score), findings, details };
  },
};
