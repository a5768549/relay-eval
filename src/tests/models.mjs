// 模型分層：同家族便宜/主/強是否真的不同，是否存在別名或降級
import { clamp, round, sha } from '../core.mjs';

const OPEN_ENDED =
  'In exactly two sentences, explain why cold coffee tastes different from hot coffee. ' +
  'Be specific and use your own words.';

export default {
  id: 'models',
  name: '模型分層與別名偵測',
  weight: 3,
  async run(ctx) {
    const { chat, models } = ctx;
    const findings = [];
    const details = {};
    const picks = [...new Set([models.cheap, models.main, models.strong].filter(Boolean))];

    if (picks.length < 2) {
      findings.push({ level: 'info', text: '只設定了一個同家族模型，無法比較分層' });
      return { score: 80, findings, details };
    }

    const results = [];
    for (const m of picks) {
      const r = await chat(m, [{ role: 'user', content: OPEN_ENDED }], { max_tokens: 300 });
      results.push({
        model: m,
        ok: r.ok,
        status: r.status,
        ms: r.ms,
        comp: r.normUsage.output,
        hash: r.ok ? sha(r.text.trim()) : null,
        out: (r.text ?? '').replace(/\s+/g, ' ').slice(0, 80),
      });
    }
    details.results = results;

    const ok = results.filter((r) => r.ok);
    if (ok.length < 2) {
      findings.push({ level: 'bad', text: `可比較的模型不足（${ok.length}/${results.length} 可用）` });
      return { score: 20, findings, details };
    }

    const uniqHashes = new Set(ok.map((r) => r.hash)).size;
    const identical = uniqHashes < ok.length;

    if (identical) {
      const groups = {};
      for (const r of ok) (groups[r.hash] ??= []).push(r.model);
      const dup = Object.values(groups).filter((g) => g.length > 1);
      findings.push({
        level: 'bad',
        text: `不同價位的模型輸出位元組完全相同（${dup.map((g) => g.join(' = ')).join('、')}）→ 極可能共用同一後端`,
      });
    } else {
      findings.push({ level: 'good', text: `${ok.length} 個模型輸出互不相同，分層看起來真實` });
    }

    const cheap = ok.find((r) => r.model === models.cheap);
    const main = ok.find((r) => r.model === models.main);
    if (cheap && main) {
      details.latency = { cheap: cheap.ms, main: main.ms };
      if (cheap.ms > main.ms * 3) {
        findings.push({
          level: 'warn',
          text: `便宜的模型反而慢 ${round(cheap.ms / main.ms, 1)}×（${cheap.ms}ms vs ${main.ms}ms），可能被降權或排在低優先隊列`,
        });
      }
    }

    return { score: clamp(50 + (identical ? 0 : 50)), findings, details };
  },
};
