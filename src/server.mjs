#!/usr/bin/env node
// server.mjs — 本機 Web UI（同時當作 CORS 代理，金鑰只存在記憶體）
//
//   node src/server.mjs            # http://127.0.0.1:7331
//   node src/server.mjs --port 8080
//
// 端點：
//   GET  /                        UI
//   GET  /api/health              能力握手（前端用來判斷新功能是否可用）
//   POST /api/run                 單站（向後相容）
//   POST /api/run-batch           多站，SSE 串流，事件帶 relayId
//   GET  /api/report/:stamp       下載 REPORT.md
//   GET  /api/result/:stamp       下載 result.json
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRelay, compareFingerprints, buildPriorityAdvice } from './runner.mjs';
import { toMarkdown } from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PUBLIC = path.join(ROOT, 'public');
const OUT = path.join(ROOT, 'out');

const VERSION = '1.5.0';
const FEATURES = ['single', 'batch', 'insights', 'multi-family', 'stream', 'tools', 'priority-advice'];

const argv = process.argv.slice(2);
const argOf = (flag, dflt) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const PORT = Number(argOf('--port', '7331'));
const HOST = '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

const readBody = (req, limit = 2 * 1024 * 1024) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

const sendJson = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': MIME['.json'], 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
};

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403).end('forbidden'); return; }
  try {
    const buf = await fs.readFile(file);
    const ext = path.extname(file).toLowerCase();
    const noStore = ['.html', '.js', '.css'].includes(ext);
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      ...(noStore ? { 'Cache-Control': 'no-store, must-revalidate' } : {}),
    });
    res.end(buf);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

/** 簡易併發池 */
async function pool(items, limit, worker) {
  const queue = [...items];
  const n = Math.max(1, Math.min(limit, queue.length));
  await Promise.all(Array.from({ length: n }, async () => {
    while (queue.length) {
      const item = queue.shift();
      await worker(item);
    }
  }));
}

/** 把前端送來的單站設定正規化 */
function normalizeRelay(raw, index, defaults) {
  if (!raw || typeof raw !== 'object') throw new Error(`第 ${index + 1} 個站台格式錯誤`);
  const base = String(raw.base ?? '').trim();
  if (!/^https?:\/\//i.test(base)) throw new Error(`第 ${index + 1} 個站台的 Base URL 不合法`);

  let host = base;
  try { host = new URL(base).host; } catch { /* 保留原字串 */ }

  const site = String(raw.site || raw.name || host).trim();
  const group = raw.group ? String(raw.group).trim() : '';
  const display = group ? `${site}·${group}` : site;

  return {
    id: String(raw.id ?? index),
    name: display,
    site,
    group: group || null,
    baseline: Boolean(raw.baseline),
    role: raw.role || (raw.baseline ? 'baseline' : null),
    base,
    key: String(raw.key ?? ''),
    family: raw.family && raw.family !== 'auto' ? String(raw.family).trim() : undefined,
    protocols: Array.isArray(raw.protocols) && raw.protocols.length ? raw.protocols : undefined,
    models: {
      main: raw.models?.main || undefined,
      cheap: raw.models?.cheap || undefined,
      strong: raw.models?.strong || undefined,
    },
    maxCalls: Number.isFinite(Number(raw.maxCalls)) ? Number(raw.maxCalls) : defaults.maxCalls,
  };
}

/**
 * 執行一批站台並以 SSE 回報。事件都帶 relayId，前端可分流。
 */
async function handleBatch(req, res, mode) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: '無法解析請求內容' });
  }

  const defaults = {
    timeoutMs: 180000,
    maxCalls: 110,
    repeats: 6,
  };

  // 單站模式（舊格式）轉成陣列
  const rawRelays = mode === 'single'
    ? [{ ...payload, id: payload?.id ?? '0' }]
    : payload?.relays;
  const options = mode === 'single' ? payload : (payload?.options ?? {});

  if (!Array.isArray(rawRelays) || !rawRelays.length) {
    return sendJson(res, 400, { error: '至少要有一個站台' });
  }
  if (rawRelays.length > 12) {
    return sendJson(res, 400, { error: '一次最多 12 條線路' });
  }

  defaults.repeats = Number(options.repeats) || 6;
  defaults.maxCalls = Number(options.maxCalls) || 90;

  let relays;
  try {
    relays = rawRelays.map((r, i) => normalizeRelay(r, i, defaults));
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }

  const missingKey = relays.findIndex((r) => !r.key);
  if (missingKey >= 0) return sendJson(res, 400, { error: `「${relays[missingKey].name}」缺少 API Key` });

  const concurrency = Math.max(1, Math.min(Number(options.concurrency) || 3, relays.length));
  const quick = !!options.quick;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Relay-Eval-Version': VERSION,
  });
  res.flushHeaders?.();

  const send = (evt) => {
    if (res.writableEnded) return;
    try { res.write(`data: ${JSON.stringify(evt)}\n\n`); } catch { /* 已斷線 */ }
  };

  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });

  send({ type: 'batch-start', count: relays.length, concurrency, version: VERSION });

  const runs = new Array(relays.length).fill(null);

  try {
    await pool(relays.map((r, i) => i), concurrency, async (i) => {
      const relay = relays[i];
      if (ac.signal.aborted) return;
      runs[i] = await runRelay(relay, { ...defaults, maxCalls: relay.maxCalls }, {
        quick,
        repeats: defaults.repeats,
        signal: ac.signal,
        fingerprint: relays.length > 1,
        onEvent: (e) => send({ ...e, relayId: relay.id }),
      });
    });
  } catch (e) {
    send({ type: 'relay-error', relayId: null, message: e.message });
  }

  const finished = runs.filter(Boolean);
  const insights = compareFingerprints(finished);
  const advice = buildPriorityAdvice(finished);
  if (insights.length) send({ type: 'insights', pairs: insights });

  // 落檔（不含金鑰）
  let stamp = null;
  if (finished.length) {
    stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dir = path.join(OUT, stamp);
    try {
      await fs.mkdir(dir, { recursive: true });
      const payloadOut = { generatedAt: new Date().toISOString(), quick, repeats: defaults.repeats, runs: finished, insights, advice };
      await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify(payloadOut, null, 2), 'utf8');
      await fs.writeFile(path.join(dir, 'REPORT.md'), toMarkdown(finished, payloadOut), 'utf8');
      send({ type: 'saved', stamp });
    } catch (e) {
      send({ type: 'log', relayId: null, text: `存檔失敗：${e.message}` });
    }
  }

  send({ type: 'batch-done', runs: finished, stamp, insights, advice });
  res.end();
}

async function serveOutput(res, kind, stamp) {
  if (!/^[0-9A-Za-z:.-]+$/.test(stamp) || stamp.includes('..')) {
    res.writeHead(400).end('bad name');
    return;
  }
  const file = path.join(OUT, stamp, kind === 'md' ? 'REPORT.md' : 'result.json');
  try {
    const buf = await fs.readFile(file);
    res.writeHead(200, {
      'Content-Type': kind === 'md' ? MIME['.md'] : MIME['.json'],
      'Content-Disposition': `attachment; filename="relay-${stamp}.${kind === 'md' ? 'md' : 'json'}"`,
    });
    res.end(buf);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('找不到報告');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  if (req.method === 'POST' && p === '/api/run-batch') return handleBatch(req, res, 'batch');
  if (req.method === 'POST' && p === '/api/run') return handleBatch(req, res, 'single');
  if (req.method === 'GET' && p === '/api/health') {
    return sendJson(res, 200, { ok: true, pid: process.pid, version: VERSION, features: FEATURES });
  }

  const m = p.match(/^\/api\/(report|result)\/(.+)$/);
  if (req.method === 'GET' && m) return serveOutput(res, m[1] === 'report' ? 'md' : 'json', decodeURIComponent(m[2]));

  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(res, p);
  res.writeHead(405).end('method not allowed');
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log(`  Relay Eval UI  v${VERSION}`);
  console.log(`  → http://${HOST}:${PORT}`);
  console.log('');
  console.log('  Ctrl+C 結束');
  console.log('');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`  連接埠 ${PORT} 已被占用，換一個：node src/server.mjs --port ${PORT + 1}`);
    process.exit(1);
  }
  throw e;
});
