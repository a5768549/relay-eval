// 模型清單與可用性：過濾同家族文字模型後抽樣，避免跨家族或打到圖片/影片模型造成誤殺
import { clamp, detectFamily, isTextChatModel, callByProtocol } from '../core.mjs';

export default {
  id: 'inventory',
  name: '模型清單與可用性',
  weight: 3,
  async run(ctx) {
    const { h, ids, models, family, primaryProto } = ctx;
    const findings = [];
    const details = { listed: ids.length, family };

    if (!ids.length) {
      findings.push({ level: 'info', text: '未取得 /v1/models 清單（部分官方或受限金鑰不提供清單），僅驗證設定模型' });
      const fixed = [...new Set([models.main, models.cheap, models.strong].filter(Boolean))];
      const dead = [];
      for (const id of fixed) {
        const r = await callByProtocol(h, primaryProto, id, [{ role: 'user', content: 'ok' }], { max_tokens: 16 });
        if (!r.ok) dead.push({ id, status: r.status, error: r.error });
      }
      const alive = fixed.length - dead.length;
      details.sampled = fixed.length;
      details.alive = alive;
      details.dead = dead;
      return { score: fixed.length ? clamp((alive / fixed.length) * 100) : 0, findings, details };
    }

    // 只篩選文字對話模型，且優先同家族（避免拿 anthropic 協議去打 gpt/imagen 模型）
    const textIds = ids.filter(isTextChatModel);
    const sameFam = textIds.filter((id) => detectFamily(id) === family);
    const scope = sameFam.length >= 2 ? sameFam : textIds;
    details.textModels = textIds.length;
    details.sameFamilyModels = sameFam.length;

    const fixed = [models.main, models.cheap, models.strong].filter(Boolean);
    const pool = scope.filter((id) => !fixed.includes(id));
    const take = ctx.quick ? 4 : 8;
    const step = Math.max(1, Math.floor(pool.length / take));
    const spread = [];
    for (let i = 0; i < pool.length && spread.length < take; i += step) spread.push(pool[i]);
    const sample = [...new Set([...fixed, ...spread, ...pool.slice(-1)])].slice(0, ctx.quick ? 6 : 11);

    const dead = [];
    for (const id of sample) {
      const r = await callByProtocol(h, primaryProto, id, [{ role: 'user', content: 'ok' }], { max_tokens: 16 });
      if (!r.ok) dead.push({ id, status: r.status, error: r.error });
    }

    const alive = sample.length - dead.length;
    details.sampled = sample.length;
    details.alive = alive;
    details.dead = dead;

    const scopeNote = sameFam.length >= 2 ? `同家族（${family}）文字模型 ${sameFam.length} 個` : `文字模型 ${textIds.length} 個`;
    if (dead.length) {
      const msg = dead.slice(0, 4).map((d) => `${d.id} → HTTP ${d.status}`).join('、');
      findings.push({
        level: dead.length / sample.length > 0.2 ? 'bad' : 'warn',
        text: `清單虛胖：${scopeNote}中取樣 ${sample.length} 個，有 ${dead.length} 個不可用（${msg}）`,
      });
      const leak = dead.find((d) => /account|group|exhaust|quota|渠道|分组/i.test(d.error ?? ''));
      if (leak) findings.push({ level: 'info', text: `錯誤訊息洩漏內部架構：「${String(leak.error).slice(0, 100)}」` });
    } else {
      findings.push({ level: 'good', text: `${scopeNote}中取樣 ${sample.length} 個全部可用` });
    }

    const availability = sample.length ? alive / sample.length : 0;
    return { score: clamp(availability * 100), findings, details };
  },
};
