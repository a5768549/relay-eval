// report.mjs — 終端表格、Markdown（含多線路對照、基線差距與 New-API 優先級建議）
import { round } from './core.mjs';

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  cyan: '\x1b[36m', magenta: '\x1b[35m',
};

export function makeColors(enabled) {
  const wrap = (code) => (s) => (enabled ? `${code}${s}${C.reset}` : String(s));
  return {
    dim: wrap(C.dim), bold: wrap(C.bold),
    red: wrap(C.red), green: wrap(C.green), yellow: wrap(C.yellow),
    cyan: wrap(C.cyan), magenta: wrap(C.magenta),
  };
}

export function grade(score) {
  if (score == null) return '—';
  if (score >= 85) return 'A';
  if (score >= 70) return 'B';
  if (score >= 55) return 'C';
  if (score >= 40) return 'D';
  return 'F';
}

const LEVEL_ICON = { good: '✔', warn: '▲', bad: '✖', info: '·' };

export function levelColor(col, level) {
  return level === 'good' ? col.green : level === 'bad' ? col.red : level === 'warn' ? col.yellow : col.dim;
}

function pad(s, n) {
  const str = String(s);
  const w = [...str].reduce((a, ch) => a + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  return str + ' '.repeat(Math.max(0, n - w));
}

export function printRelay(relay, res, col) {
  console.log('');
  console.log(col.bold(`━━ ${relay.name}${relay.baseline ? ' [官方基線]' : ''}  ${col.dim(relay.base)}`));
  console.log(col.dim(`   家族 ${relay.family ?? '—'}｜協議 ${relay.protocols.join('+')}｜模型 ${relay.models.main}｜呼叫 ${relay.calls} 次｜耗時 ${round(relay.elapsedMs / 1000)}s`));
  console.log('');
  console.log(`   ${pad('測試', 22)}${pad('分數', 8)}${pad('權重', 6)}`);
  console.log(col.dim(`   ${'─'.repeat(40)}`));
  for (const t of res.tests) {
    const sc = t.score == null ? '—' : round(t.score, 1);
    const color = t.score == null ? col.dim : t.score >= 70 ? col.green : t.score >= 45 ? col.yellow : col.red;
    console.log(`   ${pad(t.name, 22)}${pad(color(String(sc)), 8)}${pad(t.weight + '%', 6)}`);
  }
  console.log(col.dim(`   ${'─'.repeat(40)}`));
  const total = res.total;
  const tcolor = total == null ? col.dim : total >= 70 ? col.green : total >= 45 ? col.yellow : col.red;
  console.log(`   ${pad(col.bold('總分'), 22)}${pad(tcolor(col.bold(`${round(total, 1)} (${grade(total)})`)), 8)}`);
  console.log('');
  for (const t of res.tests) {
    if (!t.findings?.length) continue;
    console.log(col.dim(`   ▸ ${t.name}`));
    for (const f of t.findings) {
      const icon = LEVEL_ICON[f.level] ?? '·';
      console.log(`     ${levelColor(col, f.level)(icon)} ${f.text}`);
    }
  }
}

export function toMarkdown(runs, meta = {}) {
  const lines = [];
  lines.push('# 中轉站評測報告');
  lines.push('');
  lines.push(`- 產生時間：${new Date(meta.generatedAt ?? Date.now()).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}`);
  lines.push(`- 模式：${meta.quick ? '快速' : '完整'}｜重複次數：${meta.repeats ?? 6}`);
  lines.push('');

  // 總覽表
  lines.push('## 總覽');
  lines.push('');
  lines.push(`| 測試 | 權重 | ${runs.map((r) => r.name + (r.baseline ? ' (基線)' : '')).join(' | ')} |`);
  lines.push(`|---|---|${runs.map(() => '---').join('|')}|`);
  const refRun = runs.find((r) => r.tests?.length) ?? runs[0];
  const testNames = refRun?.tests.map((t) => ({ id: t.id, name: t.name, weight: t.weight })) ?? [];
  for (const t of testNames) {
    const cells = runs.map((r) => {
      const hit = r.tests?.find((x) => x.id === t.id);
      return hit?.score == null ? '—' : round(hit.score, 1);
    });
    lines.push(`| ${t.name} | ${t.weight}% | ${cells.join(' | ')} |`);
  }
  lines.push(`| **總分** | 100% | ${runs.map((r) => `**${r.total == null ? '—' : `${round(r.total, 1)} (${grade(r.total)})`}**`).join(' | ')} |`);
  lines.push(`| TTFT 中位數 | — | ${runs.map((r) => r.metrics?.ttftMedianMs != null ? `${r.metrics.ttftMedianMs}ms` : '—').join(' | ')} |`);
  lines.push(`| HTTP 200 空輸出 | — | ${runs.map((r) => r.metrics?.empty200Count != null ? `${r.metrics.empty200Count} 次` : '—').join(' | ')} |`);
  lines.push(`| 緩存命中率 | — | ${runs.map((r) => r.metrics?.cacheHitPct != null ? `${r.metrics.cacheHitPct}%` : '—').join(' | ')} |`);
  lines.push('');

  // 多線路優先級建議（2 條以上線路時輸出）
  if (Array.isArray(meta.advice) && meta.advice.length && runs.length > 1) {
    lines.push('## 多線路優先級建議');
    lines.push('');
    for (const g of meta.advice) {
      lines.push(`### 家族：${g.family}${g.baselineName ? `（官方基線：\`${g.baselineName}\`）` : ''}`);
      lines.push('');
      lines.push('| 排序 | 線路 | 主模型 | 總分 | 距基線 | TTFT | 緩存命中 | 空輸出 | 建議定位 | 備註 |');
      lines.push('|---|---|---|---|---|---|---|---|---|---|');
      for (const it of g.items) {
        const sc = it.total == null ? '—' : `${it.total} (${grade(it.total)})`;
        const delta = it.deltaFromBaseline == null ? '—' : (it.deltaFromBaseline >= 0 ? `+${it.deltaFromBaseline}` : `${it.deltaFromBaseline}`);
        const ttft = it.ttftMedianMs != null ? `${it.ttftMedianMs}ms` : '—';
        const hit = it.cacheHitPct != null ? `${it.cacheHitPct}%` : '—';
        lines.push(`| #${it.rank} | ${it.name} | \`${it.model}\` | ${sc} | ${delta} | ${ttft} | ${hit} | ${it.empty200Count} | **${it.tier}** | ${it.note} |`);
      }
      lines.push('');
    }
  }

  // 同源偵測
  if (Array.isArray(meta.insights) && meta.insights.length) {
    lines.push('## 同源偵測');
    lines.push('');
    const V = {
      identical: '**極可能同源**（token 數相同、usage 欄位一致、輸出逐字相同）',
      likely: '**可能同源**（token 數與 usage 欄位一致）',
      different: '確認不同後端',
      unclear: '關係不明',
    };
    for (const p of meta.insights) {
      if (!V[p.verdict]) continue;
      lines.push(`- \`${p.a}\` vs \`${p.b}\` — ${V[p.verdict]}；輸入 token ${p.aTokens} vs ${p.bTokens}（${p.ratio}×）`);
    }
    lines.push('');
  }

  // 各站細節
  for (const r of runs) {
    lines.push(`## ${r.name}${r.baseline ? '（官方基線）' : ''}`);
    lines.push('');
    lines.push(`\`${r.base}\`｜家族 ${r.family ?? '—'}｜協議 ${(r.protocols ?? []).join(' + ')}｜主模型 \`${r.models?.main ?? '?'}\`｜${r.calls} 次呼叫｜${round(r.elapsedMs / 1000)}s`);
    lines.push('');
    if (r.error) {
      lines.push(`> 執行失敗：${r.error}`);
      lines.push('');
      continue;
    }
    for (const t of r.tests ?? []) {
      lines.push(`### ${t.name} — ${t.score == null ? '—' : round(t.score, 1)}`);
      lines.push('');
      if (t.error) lines.push(`> 測試錯誤：${t.error}`);
      for (const f of t.findings ?? []) lines.push(`- ${LEVEL_ICON[f.level] ?? '·'} ${f.text}`);
      lines.push('');
    }
  }

  lines.push('---');
  lines.push('');
  lines.push('評分說明：A ≥ 85、B ≥ 70、C ≥ 55、D ≥ 40、F < 40。權重：思考等級 30%、緩存 25%、SSE 串流 15%、計費 10%、Tool Calling 10%、輸出 4%、清單 3%、模型分層 3%（依閉源模型規格，不以看不到思考明文扣分）。');
  lines.push('');
  return lines.join('\n');
}
