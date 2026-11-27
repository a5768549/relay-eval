// app.js — 前端邏輯（支援單站與多線路並排對照、官方基線、同源偵測與優先級建議）
const $ = (id) => document.getElementById(id);
const HISTORY_KEY = 'relay-eval:history:v4';
const CONFIG_KEY = 'relay-eval:config:v4';
const PROTO_CHECKS = ['anthropic', 'openai', 'responses', 'gemini'];

const state = {
  running: false,
  controller: null,
  relays: [],
  runs: [],
  advice: [],
  insights: [],
  activeIndex: 0,
  stamp: null,
  pushedBatch: false,
  history: loadHistory(),
};

let nextRowUid = 1;

/* ───────── 小工具 ───────── */

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function gradeOf(score) {
  if (score == null) return '—';
  if (score >= 85) return 'A';
  if (score >= 70) return 'B';
  if (score >= 55) return 'C';
  if (score >= 40) return 'D';
  return 'F';
}

function colorOf(score) {
  if (score == null) return 'var(--dimmer)';
  if (score >= 85) return 'var(--good)';
  if (score >= 70) return 'var(--accent)';
  if (score >= 55) return 'var(--warn)';
  return 'var(--bad)';
}

const VERDICT = {
  A: '可以放生產環境。思考、緩存、計費、串流與工具透傳皆達標。',
  B: '可用，有小瑕疵。適合高優先備援或避開已知弱項。',
  C: '只適合低風險雜活或末位備援。',
  D: '不建議用於正式用途。',
  F: '不建議使用。核心指標有嚴重失真或空輸出問題。',
};

const ICON = { good: '✔', warn: '▲', bad: '✖', info: '·' };

function setStatus(text, stateName) {
  const el = $('status');
  el.textContent = text;
  el.dataset.state = stateName;
}

function fmtMs(ms) {
  if (ms == null) return '';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function hostOf(base) {
  try { return new URL(base).host; } catch { return String(base || '').trim(); }
}

function readJSON(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null');
    return v ?? null;
  } catch { return null; }
}

/* ───────── 線路表單列管理（金鑰不存 localStorage） ───────── */

function makeEmptyRelay(preset = {}) {
  return {
    uid: String(nextRowUid++),
    alias: preset.alias ?? '',
    base: preset.base ?? 'https://api.star1age.cn',
    key: '',
    main: preset.main ?? '',
    cheap: preset.cheap ?? '',
    strong: preset.strong ?? '',
    family: preset.family ?? 'auto',
    baseline: Boolean(preset.baseline),
  };
}

function renderRelayList() {
  const box = $('relayList');
  const multi = state.relays.length > 1;
  box.innerHTML = state.relays.map((r, idx) => `
    <div class="relay-item" data-uid="${r.uid}">
      <div class="relay-item-head">
        <span class="relay-item-title">線路 #${idx + 1}</span>
        <div class="relay-item-tools">
          <label class="inline">家族
            <select data-k="family">
              <option value="auto" ${r.family === 'auto' ? 'selected' : ''}>自動偵測</option>
              <option value="claude" ${r.family === 'claude' ? 'selected' : ''}>Claude</option>
              <option value="gpt" ${r.family === 'gpt' ? 'selected' : ''}>GPT</option>
              <option value="gemini" ${r.family === 'gemini' ? 'selected' : ''}>Gemini</option>
              <option value="other" ${r.family === 'other' ? 'selected' : ''}>其他</option>
            </select>
          </label>
          <label class="check"><input type="checkbox" data-k="baseline" ${r.baseline ? 'checked' : ''}> 標記為官方基線</label>
          ${multi ? `<button type="button" class="ghost small" data-remove="${r.uid}">移除</button>` : ''}
        </div>
      </div>

      <div class="grid">
        <label class="field">
          <span>別名</span>
          <input type="text" data-k="alias" value="${esc(r.alias)}" placeholder="例：Wanyra API / 官方直連 / 測試站 A" spellcheck="false">
        </label>
        <label class="field span2">
          <span>Base URL</span>
          <input type="text" data-k="base" value="${esc(r.base)}" placeholder="https://api.example.com" spellcheck="false">
        </label>
        <label class="field span3">
          <span>API Key（僅存記憶體）</span>
          <div class="keyrow">
            <input type="password" data-k="key" value="${esc(r.key)}" placeholder="sk-..." spellcheck="false" autocomplete="off">
            <button type="button" class="ghost small" data-toggle-key>顯示</button>
          </div>
        </label>
        <label class="field">
          <span>主模型</span>
          <input type="text" data-k="main" value="${esc(r.main)}" placeholder="自動偵測" spellcheck="false">
        </label>
        <label class="field">
          <span>便宜模型</span>
          <input type="text" data-k="cheap" value="${esc(r.cheap)}" placeholder="自動偵測" spellcheck="false">
        </label>
        <label class="field">
          <span>強模型</span>
          <input type="text" data-k="strong" value="${esc(r.strong)}" placeholder="自動偵測" spellcheck="false">
        </label>
      </div>
    </div>
  `).join('');

  box.querySelectorAll('.relay-item').forEach((el) => {
    const uid = el.dataset.uid;
    const item = state.relays.find((x) => x.uid === uid);
    if (!item) return;

    el.querySelectorAll('[data-k]').forEach((inp) => {
      const k = inp.dataset.k;
      const sync = () => {
        item[k] = inp.type === 'checkbox' ? inp.checked : inp.value;
        if (k !== 'key') saveConfig();
      };
      inp.addEventListener('input', sync);
      inp.addEventListener('change', sync);
      if (k === 'key' || k === 'alias') {
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') startRun(); });
      }
    });

    const toggleBtn = el.querySelector('[data-toggle-key]');
    const keyInp = el.querySelector('[data-k="key"]');
    toggleBtn?.addEventListener('click', () => {
      const show = keyInp.type === 'password';
      keyInp.type = show ? 'text' : 'password';
      toggleBtn.textContent = show ? '隱藏' : '顯示';
    });

    const rmBtn = el.querySelector('[data-remove]');
    rmBtn?.addEventListener('click', () => {
      state.relays = state.relays.filter((x) => x.uid !== uid);
      renderRelayList();
      saveConfig();
      updateEstimate();
    });
  });

  updateEstimate();
}

function saveConfig() {
  const data = {
    relays: state.relays.map((r) => ({
      alias: r.alias, base: r.base, main: r.main, cheap: r.cheap, strong: r.strong, family: r.family, baseline: r.baseline,
    })),
    quick: $('f-quick').checked,
    repeats: $('f-repeats').value,
    maxcalls: $('f-maxcalls').value,
    concurrency: $('f-concurrency').value,
  };
  for (const p of PROTO_CHECKS) data[p] = $(`f-${p}`)?.checked ?? false;
  localStorage.setItem(CONFIG_KEY, JSON.stringify(data));
}

function loadConfig() {
  const v4 = readJSON(CONFIG_KEY);
  const v3 = !v4 ? readJSON('relay-eval:config:v3') : null;
  const data = v4 ?? v3 ?? {};

  if (Array.isArray(data.relays) && data.relays.length) {
    state.relays = data.relays.map((r) => makeEmptyRelay(r));
  } else {
    state.relays = [makeEmptyRelay({
      alias: data.alias ?? '',
      base: data.base ?? 'https://api.star1age.cn',
      main: data.main ?? '',
      cheap: data.cheap ?? '',
      strong: data.strong ?? '',
      family: data.family ?? 'auto',
    })];
  }

  if (data.repeats != null) $('f-repeats').value = data.repeats;
  if (data.maxcalls != null) $('f-maxcalls').value = data.maxcalls;
  if (data.concurrency != null) $('f-concurrency').value = data.concurrency;
  if (data.quick != null) $('f-quick').checked = data.quick;
  for (const p of PROTO_CHECKS) {
    if (data[p] != null && $(`f-${p}`)) $(`f-${p}`).checked = data[p];
  }
  renderRelayList();
}

function updateEstimate() {
  const quick = $('f-quick').checked;
  const repeats = Math.max(2, Number($('f-repeats').value) || 6);
  const n = quick ? 3 : Math.max(4, repeats);
  const streamN = quick ? 3 : 4;
  const perRelay = 9 + (n + 5) + n + 6 + streamN + 3 + 4 + 3;
  const count = state.relays.length || 1;
  $('estimate').textContent = count > 1
    ? `${count} 條線路 · 每條約 ${perRelay} 次呼叫（共約 ${perRelay * count} 次）`
    : `約 ${perRelay} 次呼叫 · ${quick ? '快速' : `重複 ${repeats} 次`}`;
}

/* ───────── 歷史紀錄 ───────── */

function loadHistory() {
  const v4 = readJSON(HISTORY_KEY);
  if (Array.isArray(v4) && v4.length) return v4;

  const migrated = [];
  const v3 = readJSON('relay-eval:history:v3');
  if (Array.isArray(v3)) {
    for (const e of v3) {
      if (e?.run) migrated.push({ at: e.at, stamp: e.stamp, runs: [e.run], advice: [], insights: [] });
    }
  }
  if (migrated.length) {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(migrated.slice(0, 15))); } catch { /* ignore */ }
  }
  return migrated.slice(0, 15);
}

function saveHistory() {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history.slice(0, 15))); } catch { /* ignore */ }
}

function stripRun(run) {
  return {
    name: run.name, base: run.base, total: run.total,
    baseline: run.baseline, family: run.family, primaryProto: run.primaryProto,
    protocols: run.protocols, models: run.models, metrics: run.metrics,
    calls: run.calls, elapsedMs: run.elapsedMs, aborted: run.aborted, error: run.error,
    tests: (run.tests ?? []).map((t) => ({
      id: t.id, name: t.name, weight: t.weight, score: t.score,
      findings: t.findings ?? [], error: t.error,
    })),
  };
}

function renderHistory() {
  const box = $('historyBody');
  if (!state.history.length) {
    box.innerHTML = '<p class="empty">尚無紀錄</p>';
    return;
  }
  box.innerHTML = state.history.map((h, i) => {
    const runs = h.runs ?? [];
    const title = runs.length > 1
      ? `多線路對照（${runs.length} 條）：${runs.map((r) => r.name).join(' vs ')}`
      : (runs[0]?.name ?? 'relay');
    const sub = runs.length > 1
      ? runs.map((r) => `${r.name} ${r.total == null ? '—' : r.total.toFixed(1)}`).join(' · ')
      : (runs[0]?.base ?? '');
    const best = runs.map((r) => r.total).filter((x) => x != null).sort((a, b) => b - a)[0] ?? null;
    return `
      <div class="hrow" data-i="${i}">
        <div class="hmain">
          <div class="hname">${esc(title)}</div>
          <div class="hbase">${esc(sub)}</div>
        </div>
        <div class="hdate">${esc(new Date(h.at).toLocaleString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))}</div>
        <div class="hgrade">${runs.length > 1 ? `${runs.length}線` : gradeOf(best)}</div>
        <div class="hscore" style="color:${colorOf(best)}">${best == null ? '—' : best.toFixed(1)}</div>
      </div>
    `;
  }).join('');

  box.querySelectorAll('.hrow').forEach((row) => {
    row.addEventListener('click', () => {
      const entry = state.history[Number(row.dataset.i)];
      state.stamp = entry.stamp;
      state.runs = entry.runs ?? [];
      state.advice = entry.advice ?? [];
      state.insights = entry.insights ?? [];
      state.activeIndex = 0;
      renderAllResults(true);
    });
  });
}

/* ───────── 執行批次或單站 ───────── */

async function startRun() {
  const protocols = PROTO_CHECKS.filter((p) => $(`f-${p}`)?.checked);
  const relays = state.relays.map((r, i) => ({
    id: String(i),
    name: r.alias.trim() || hostOf(r.base) || `線路${i + 1}`,
    base: r.base.trim(),
    key: r.key.trim(),
    family: r.family || 'auto',
    baseline: Boolean(r.baseline),
    protocols,
    models: {
      main: r.main.trim() || undefined,
      cheap: r.cheap.trim() || undefined,
      strong: r.strong.trim() || undefined,
    },
  }));

  for (const r of relays) {
    if (!r.base) return alert(`「${r.name}」缺少 Base URL`);
    if (!r.key) return alert(`「${r.name}」缺少 API Key`);
  }

  saveConfig();
  resetRunUI(relays);
  state.running = true;
  state.controller = new AbortController();
  $('run').disabled = true;
  $('abort').disabled = false;
  setStatus('執行中', 'running');

  const t0 = Date.now();
  const timer = setInterval(() => {
    $('runMeta').textContent = `${relays.length} 條線路 · ${((Date.now() - t0) / 1000).toFixed(0)}s`;
  }, 500);

  const options = {
    quick: $('f-quick').checked,
    repeats: Number($('f-repeats').value) || 6,
    maxCalls: Number($('f-maxcalls').value) || 110,
    concurrency: Number($('f-concurrency').value) || 2,
  };

  try {
    const res = await fetch('/api/run-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relays, options }),
      signal: state.controller.signal,
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    await consumeStream(res, relays);
  } catch (e) {
    if (e.name === 'AbortError') {
      addLog('已中止（不會再送出新的請求）');
      setStatus('已中止', 'idle');
    } else {
      addLog(`錯誤：${e.message}`);
      setStatus('失敗', 'error');
    }
  } finally {
    clearInterval(timer);
    state.running = false;
    state.controller = null;
    $('run').disabled = false;
    $('abort').disabled = true;
  }
}

async function consumeStream(res, relays) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });

    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        let evt;
        try { evt = JSON.parse(line.slice(6)); } catch { continue; }
        handleEvent(evt, relays);
      }
    }
  }
}

function handleEvent(evt, relays) {
  const multi = relays.length > 1;
  const rName = evt.relayId != null ? (relays[Number(evt.relayId)]?.name ?? `#${evt.relayId}`) : '';
  const pfx = multi && rName ? `[${rName}] ` : '';

  switch (evt.type) {
    case 'log':
      addLog(`${pfx}${evt.text}`);
      break;

    case 'relay-start':
      if (multi) setStep(`r-${evt.relayId}`, `${rName} · 初始化連線`, 'running');
      else setStep('__init__', '初始化連線', 'running');
      break;

    case 'relay-ready':
      addLog(`${pfx}家族 ${evt.family ?? '—'}｜協議 ${evt.protocols.join(' + ')}｜主模型 ${evt.models.main}`);
      if (!multi) setStep('__init__', `已連線（${evt.family} / ${evt.models.main}）`, 'done');
      break;

    case 'test-start':
      if (multi) setStep(`r-${evt.relayId}`, `${rName} · 執行 ${evt.name}`, 'running');
      else setStep(evt.id, evt.name, 'running', evt.weight);
      break;

    case 'test-done':
      if (multi) {
        const sc = evt.test.score == null ? '—' : evt.test.score.toFixed(1);
        addLog(`${pfx}${evt.test.name}：${sc}（${fmtMs(evt.elapsedMs)}）`);
      } else {
        setStep(evt.test.id, evt.test.name, evt.test.score == null ? 'error' : 'done', evt.test.weight, evt.test.score, evt.elapsedMs);
      }
      break;

    case 'relay-error':
      addLog(`${pfx}✖ ${evt.message}`);
      if (multi && evt.relayId != null) setStep(`r-${evt.relayId}`, `${rName} · ${evt.message}`, 'error');
      else setStatus('失敗', 'error');
      break;

    case 'relay-done':
      if (multi) {
        setStep(`r-${evt.relayId}`, `${rName}（${evt.run.family ?? '—'} / ${evt.run.models?.main ?? '?'}）`, evt.run.error ? 'error' : 'done', null, evt.run.total, evt.run.elapsedMs);
      }
      break;

    case 'saved':
      state.stamp = evt.stamp;
      renderDownloads(evt.stamp);
      break;

    case 'batch-done':
      state.runs = evt.runs ?? [];
      state.insights = evt.insights ?? [];
      state.advice = evt.advice ?? [];
      state.stamp = evt.stamp ?? state.stamp;
      state.activeIndex = 0;
      renderAllResults(false);
      setStatus(state.runs.some((r) => r.aborted) ? '已中止' : '完成', 'done');
      commitHistory();
      break;
  }
}

function commitHistory() {
  if (!state.runs.length || state.pushedBatch) return;
  if (state.runs.every((r) => r.error)) return;
  state.pushedBatch = true;

  state.history.unshift({
    at: new Date().toISOString(),
    stamp: state.stamp,
    runs: state.runs.map(stripRun),
    advice: state.advice,
    insights: state.insights,
  });
  state.history = state.history.slice(0, 15);
  saveHistory();
  renderHistory();
}

/* ───────── 進度 UI ───────── */

function resetRunUI(relays) {
  $('progressCard').hidden = false;
  $('compareCard').hidden = true;
  $('resultCard').hidden = true;
  $('steps').innerHTML = '';
  $('logLines').innerHTML = '';
  $('runMeta').textContent = '';
  $('downloads').innerHTML = '';
  $('compareDownloads').innerHTML = '';
  state.pushedBatch = false;
  state.stamp = null;
  state.runs = [];
  state.advice = [];
  state.insights = [];
  addLog(relays.length > 1 ? `開始多線路評測（${relays.length} 條）` : '開始');
}

function setStep(id, name, stateName, weight, score, ms) {
  let li = $('steps').querySelector(`[data-id="${id}"]`);
  if (!li) {
    li = document.createElement('li');
    li.className = 'step';
    li.dataset.id = id;
    li.innerHTML = `<span class="icon"></span><span class="name"></span><span class="val"></span><span class="ms"></span>`;
    $('steps').append(li);
  }
  li.dataset.state = stateName;
  li.querySelector('.name').textContent = name + (weight ? ` · ${weight}%` : '');
  li.querySelector('.icon').innerHTML = stateName === 'running'
    ? '<span class="spin"></span>'
    : stateName === 'done' ? '✔' : stateName === 'error' ? '✖' : '·';

  const val = li.querySelector('.val');
  if (score != null) {
    val.textContent = score.toFixed(1);
    val.style.color = colorOf(score);
  } else if (stateName === 'error') {
    val.textContent = '—';
    val.style.color = 'var(--bad)';
  } else {
    val.textContent = '';
  }
  li.querySelector('.ms').textContent = ms != null ? fmtMs(ms) : '';
}

function addLog(text) {
  const box = $('logLines');
  const line = document.createElement('div');
  line.textContent = `· ${text}`;
  box.append(line);
  while (box.children.length > 16) box.firstChild.remove();
}

/* ───────── 結果與多線路對照 UI ───────── */

function renderAllResults(fromHistory) {
  if (!state.runs.length) return;
  if (fromHistory) $('progressCard').hidden = true;

  renderDownloads(state.stamp);

  if (state.runs.length > 1) {
    renderCompareCard();
    $('compareCard').hidden = false;
  } else {
    $('compareCard').hidden = true;
  }

  renderTabs();
  renderSingleResult(state.runs[state.activeIndex] ?? state.runs[0]);
}

function tierBadgeClass(tier) {
  if (tier.includes('基線')) return 'base';
  if (tier.includes('主線路') || tier.includes('高優先')) return 'good';
  if (tier.includes('備援') && !tier.includes('謹慎')) return 'good';
  if (tier.includes('謹慎')) return 'warn';
  return 'bad';
}

function renderCompareCard() {
  const groups = state.advice?.length ? state.advice : [{
    family: '全部',
    items: state.runs.map((r, i) => ({
      rank: i + 1, name: r.name, model: r.models?.main ?? '?', total: r.total,
      deltaFromBaseline: null, ttftMedianMs: r.metrics?.ttftMedianMs ?? null,
      cacheHitPct: r.metrics?.cacheHitPct ?? null, empty200Count: r.metrics?.empty200Count ?? 0,
      toolsScore: r.metrics?.toolsScore ?? null, tier: r.baseline ? '官方基線' : '—', note: '',
    })),
  }];

  $('compareBody').innerHTML = groups.map((g) => `
    <div class="fam-head">家族：${esc(g.family)}${g.baselineName ? `（官方基線：${esc(g.baselineName)}）` : ''}</div>
    <div class="table-wrap">
      <table class="cmp-table">
        <thead>
          <tr>
            <th>#</th><th>線路</th><th>主模型</th><th>總分</th><th>距基線</th>
            <th>TTFT</th><th>緩存</th><th>空輸出</th><th>工具</th><th>建議定位</th>
          </tr>
        </thead>
        <tbody>
          ${g.items.map((it) => {
            const d = it.deltaFromBaseline == null ? '—' : (it.deltaFromBaseline >= 0 ? `+${it.deltaFromBaseline}` : `${it.deltaFromBaseline}`);
            return `
              <tr data-rname="${esc(it.name)}">
                <td class="mono">#${it.rank}</td>
                <td><strong>${esc(it.name)}</strong></td>
                <td class="mono">${esc(it.model)}</td>
                <td class="mono" style="color:${colorOf(it.total)};font-weight:700">${it.total == null ? '—' : `${it.total.toFixed(1)} (${gradeOf(it.total)})`}</td>
                <td class="mono">${d}</td>
                <td class="mono">${it.ttftMedianMs != null ? `${it.ttftMedianMs}ms` : '—'}</td>
                <td class="mono">${it.cacheHitPct != null ? `${it.cacheHitPct}%` : '—'}</td>
                <td class="mono" style="color:${it.empty200Count > 0 ? 'var(--bad)' : 'var(--dim)'}">${it.empty200Count}</td>
                <td class="mono">${it.toolsScore != null ? it.toolsScore : '—'}</td>
                <td><span class="badge ${tierBadgeClass(it.tier)}" title="${esc(it.note)}">${esc(it.tier)}</span></td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `).join('');

  $('compareBody').querySelectorAll('tr[data-rname]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const idx = state.runs.findIndex((r) => r.name === tr.dataset.rname);
      if (idx >= 0) {
        state.activeIndex = idx;
        renderTabs();
        renderSingleResult(state.runs[idx]);
      }
    });
  });

  const insBox = $('insightsBody');
  const V = {
    identical: '極可能同源（token 數、usage 欄位、輸出完全一致）',
    likely: '可能同源（token 數與 usage 欄位一致）',
    different: '確認不同後端',
    unclear: '關係不明',
  };
  const valid = (state.insights ?? []).filter((p) => V[p.verdict]);
  if (valid.length) {
    insBox.hidden = false;
    insBox.innerHTML = `
      <h3>跨線路同源偵測</h3>
      <ul>${valid.map((p) => `<li><code>${esc(p.a)}</code> vs <code>${esc(p.b)}</code> — ${V[p.verdict]}（輸入 token ${p.aTokens} vs ${p.bTokens}，${p.ratio}×）</li>`).join('')}</ul>
    `;
  } else {
    insBox.hidden = true;
  }
}

function renderTabs() {
  const box = $('relayTabs');
  if (state.runs.length <= 1) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  box.innerHTML = state.runs.map((r, i) => `
    <button type="button" class="rtab ${i === state.activeIndex ? 'active' : ''}" data-idx="${i}">
      ${esc(r.name)}${r.baseline ? ' [基線]' : ''} · ${r.total == null ? '—' : r.total.toFixed(1)}
    </button>
  `).join('');

  box.querySelectorAll('.rtab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeIndex = Number(btn.dataset.idx);
      renderTabs();
      renderSingleResult(state.runs[state.activeIndex]);
    });
  });
}

function renderSingleResult(run) {
  if (!run) return;
  $('resultCard').hidden = false;

  const total = run.total;
  $('totalScore').textContent = total == null ? '—' : total.toFixed(1);
  $('ring').style.setProperty('--p', total == null ? 0 : Math.round(total));
  $('ring').style.setProperty('--c', colorOf(total));
  $('grade').textContent = gradeOf(total);
  $('grade').style.color = colorOf(total);
  $('verdictText').textContent = run.error ? `執行失敗：${run.error}` : (VERDICT[gradeOf(total)] ?? '');
  $('runStats').textContent = [
    run.name + (run.baseline ? '（官方基線）' : ''),
    run.base,
    run.family ? `家族 ${run.family}` : null,
    run.protocols?.length ? `協議 ${run.protocols.join('+')}` : null,
    run.models?.main ? `主模型 ${run.models.main}` : null,
    run.metrics?.ttftMedianMs != null ? `TTFT ${run.metrics.ttftMedianMs}ms` : null,
    `${run.calls} 次呼叫`,
    fmtMs(run.elapsedMs),
  ].filter(Boolean).join('  ·  ');

  renderTests(run.tests);
}

function renderDownloads(stamp) {
  const html = stamp
    ? `<a class="ghost small" href="/api/report/${encodeURIComponent(stamp)}" download>下載 MD</a>
       <a class="ghost small" href="/api/result/${encodeURIComponent(stamp)}" download>下載 JSON</a>`
    : '';
  $('downloads').innerHTML = html;
  $('compareDownloads').innerHTML = html;
}

function renderTests(tests) {
  const box = $('tests');
  box.innerHTML = (tests ?? []).map((t) => {
    const score = t.score;
    const level = score == null ? 'bad' : score >= 70 ? 'good' : score >= 45 ? 'warn' : 'bad';
    const findings = (t.findings ?? []).map((f) => `
      <li data-level="${f.level}"><span class="fi">${ICON[f.level] ?? '·'}</span><span>${esc(f.text)}</span></li>
    `).join('');

    return `
      <div class="test" data-level="${level}">
        <div class="test-head">
          <h3>${esc(t.name)}</h3>
          <span class="weight">${t.weight}%</span>
          <span class="score" style="color:${colorOf(score)}">${score == null ? '—' : score.toFixed(1)}</span>
        </div>
        <div class="bar"><i style="width:${score == null ? 0 : Math.max(2, score)}%;background:${colorOf(score)}"></i></div>
        <ul class="findings">${findings}</ul>
        ${t.error ? `<div class="errbox">${esc(t.error)}</div>` : ''}
      </div>
    `;
  }).join('');
}

/* ───────── 啟動 ───────── */

async function init() {
  try {
    const r = await fetch('/api/health');
    const s = await r.json();
    $('footVersion').textContent = `v${s.version ?? '—'}`;
  } catch { /* 忽略 */ }

  loadConfig();
  renderHistory();

  if (state.history.length) {
    const last = state.history[0];
    state.stamp = last.stamp;
    state.runs = last.runs ?? [];
    state.advice = last.advice ?? [];
    state.insights = last.insights ?? [];
    state.activeIndex = 0;
    renderAllResults(true);
  }
}

$('addRelay').addEventListener('click', () => {
  if (state.relays.length >= 12) return alert('一次最多 12 條對照線路');
  const prev = state.relays.at(-1);
  state.relays.push(makeEmptyRelay({
    base: prev?.base ?? 'https://api.star1age.cn',
    family: prev?.family ?? 'auto',
    main: prev?.main ?? '',
  }));
  renderRelayList();
  saveConfig();
});

$('run').addEventListener('click', startRun);
$('abort').addEventListener('click', () => state.controller?.abort());

$('clearHistory').addEventListener('click', () => {
  if (!confirm('清空所有本機紀錄？')) return;
  state.history = [];
  saveHistory();
  renderHistory();
});

['f-repeats', 'f-quick'].forEach((id) => $(id).addEventListener('input', updateEstimate));
['f-repeats', 'f-maxcalls', 'f-concurrency', 'f-quick', ...PROTO_CHECKS.map((p) => `f-${p}`)].forEach((id) => {
  $(id)?.addEventListener('change', saveConfig);
});

init();
