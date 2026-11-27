#!/usr/bin/env node
// cli.mjs — 命令列入口（支援多線路併發評測、官方基線對照、同源偵測與優先級建議）
//
//   node src/cli.mjs --config relays.config.json
//   node src/cli.mjs --quick --concurrency 3 --baseline official-gpt
//   node src/cli.mjs --dry-run
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { round } from './core.mjs';
import { runRelay, estimateCalls, compareFingerprints, buildPriorityAdvice, TESTS } from './runner.mjs';
import { makeColors, printRelay, toMarkdown, grade } from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function parseArgs(argv) {
  const out = {
    quick: false, dry: false, color: true, relay: null, out: null,
    maxCalls: null, concurrency: 2, baseline: null,
    config: path.join(ROOT, 'relays.config.json'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--quick') out.quick = true;
    else if (a === '--dry-run' || a === '--dry') out.dry = true;
    else if (a === '--no-color' || a === '--no-colour') out.color = false;
    else if (a === '--config') out.config = argv[++i];
    else if (a === '--relay') out.relay = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--max-calls') out.maxCalls = Number(argv[++i]);
    else if (a === '--concurrency') out.concurrency = Math.max(1, Number(argv[++i]) || 1);
    else if (a === '--baseline') out.baseline = argv[++i];
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a.startsWith('--')) console.warn(`未知參數：${a}`);
  }
  if (process.env.NO_COLOR) out.color = false;
  return out;
}

const HELP = `
中轉站評測工具 relay-eval (v1.4.0)

  --config <path>      設定檔（預設 relays.config.json）
  --relay <name>       只跑指定站台
  --baseline <name>    標記指定站台為官方基線（用於計算分數差）
  --concurrency <n>    多站併發數（預設 2）
  --quick              減少重複次數（較省錢）
  --max-calls <n>      每站最多呼叫次數
  --dry-run            只列出計畫，不送出請求
  --no-color           關閉顏色
  --out <dir>          輸出目錄（預設 out/<時間>/）

金鑰請放環境變數，不要寫進設定檔。
Web UI：node src/server.mjs
`;

async function runPool(items, limit, worker) {
  const queue = items.map((item, idx) => ({ item, idx }));
  const n = Math.max(1, Math.min(limit, queue.length));
  await Promise.all(Array.from({ length: n }, async () => {
    while (queue.length) {
      const next = queue.shift();
      await worker(next.item, next.idx);
    }
  }));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(HELP); return; }

  let cfg;
  try {
    cfg = JSON.parse(await fs.readFile(args.config, 'utf8'));
  } catch (e) {
    console.error(`讀不到設定檔 ${args.config}：${e.message}`);
    process.exit(1);
  }

  const defaults = { timeoutMs: 180000, maxCalls: 110, repeats: 6, ...(cfg.defaults ?? {}) };
  if (args.maxCalls) defaults.maxCalls = args.maxCalls;
  if (args.quick) defaults.repeats = 3;

  const relays = (cfg.relays ?? [])
    .filter((r) => !args.relay || r.name === args.relay)
    .map((r) => ({ ...r, baseline: Boolean(r.baseline || (args.baseline && r.name === args.baseline)) }));

  if (!relays.length) {
    console.error('設定檔裡沒有符合的站台');
    process.exit(1);
  }

  if (args.dry) {
    console.log('計畫（不會送出任何請求）');
    for (const r of relays) {
      const tag = r.baseline ? ' [基線]' : '';
      console.log(`  ${(r.name + tag).padEnd(20)} ${r.base}  約 ${estimateCalls(defaults.repeats, args.quick)} 次呼叫，上限 ${r.maxCalls ?? defaults.maxCalls}`);
      console.log(`  ${''.padEnd(20)} 金鑰環境變數：${r.keyEnv ? '$env:' + r.keyEnv : '（未設定）'}`);
    }
    console.log('');
    console.log(`  重複次數 ${defaults.repeats}｜併發 ${args.concurrency}｜測試：${TESTS.map((t) => `${t.name}(${t.weight}%)`).join('、')}`);
    return;
  }

  const t0 = Date.now();
  const runs = new Array(relays.length);
  const col = makeColors(args.color);

  await runPool(relays, args.concurrency, async (relay, idx) => {
    const prefix = relays.length > 1 ? `[${relay.name}] ` : '';
    console.log(`\n▶ ${relay.name}${relay.baseline ? ' [基線]' : ''} — ${relay.base}`);
    const run = await runRelay(relay, defaults, {
      quick: args.quick,
      repeats: defaults.repeats,
      fingerprint: relays.length > 1,
      onEvent: (e) => {
        if (e.type === 'log') console.log(`  ${prefix}${e.text}`);
        else if (e.type === 'relay-error') console.log(`  ${prefix}✖ 初始化失敗：${e.message}`);
        else if (e.type === 'test-done') {
          const sc = e.test.score == null ? '—' : round(e.test.score, 1);
          const mark = e.test.score == null ? '✖' : '✔';
          console.log(`  ${prefix}${mark} ${e.test.name}  ${sc}  (${round(e.elapsedMs / 1000)}s)`);
        }
      },
    });
    runs[idx] = run;
  });

  for (const run of runs) {
    printRelay(run, run, col);
  }

  const insights = compareFingerprints(runs);
  const advice = buildPriorityAdvice(runs);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = args.out ? path.resolve(args.out) : path.join(ROOT, 'out', stamp);
  await fs.mkdir(outDir, { recursive: true });

  const payload = {
    generatedAt: new Date().toISOString(),
    quick: args.quick,
    repeats: defaults.repeats,
    totalElapsedMs: Date.now() - t0,
    runs,
    insights,
    advice,
  };
  await fs.writeFile(path.join(outDir, 'result.json'), JSON.stringify(payload, null, 2), 'utf8');
  await fs.writeFile(path.join(outDir, 'REPORT.md'), toMarkdown(runs, payload), 'utf8');

  if (runs.length > 1) {
    console.log('\n━━ 多線路優先級建議 ━━');
    for (const g of advice) {
      console.log(`\n  家族：${g.family}`);
      for (const it of g.items) {
        const sc = it.total == null ? '—' : `${it.total} (${grade(it.total)})`;
        const ttft = it.ttftMedianMs != null ? `TTFT ${it.ttftMedianMs}ms` : 'TTFT —';
        console.log(`    #${it.rank} ${it.name.padEnd(18)} ${sc.padEnd(10)} ${ttft.padEnd(13)} ${it.tier}  (${it.note})`);
      }
    }
  }
  console.log(`\n輸出：${outDir}`);
  console.log('  REPORT.md　result.json');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
