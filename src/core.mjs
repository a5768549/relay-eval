// core.mjs — 共用工具：家族偵測、雜湊、token 估算、統計、HTTP 客戶端、四協議輔助、測試提示詞
import crypto from 'node:crypto';

// ---------- 基礎工具 ----------

export const sha = (s, n = 10) =>
  crypto.createHash('sha256').update(String(s ?? '')).digest('hex').slice(0, n);

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/g;

/** 粗略估算 token 數：CJK 約 1.6 字/token，其餘約 3.8 字/token */
export function estimateTokens(text = '') {
  const s = String(text ?? '');
  if (!s) return 0;
  const cjk = (s.match(CJK) || []).length;
  return Math.round(cjk / 1.6 + (s.length - cjk) / 3.8);
}

export function stats(arr) {
  const a = arr.filter((x) => Number.isFinite(x));
  if (!a.length) return { n: 0, min: null, max: null, mean: null, median: null, ratio: null };
  const s = [...a].sort((x, y) => x - y);
  const sum = a.reduce((x, y) => x + y, 0);
  return {
    n: a.length,
    min: s[0],
    max: s.at(-1),
    mean: sum / a.length,
    median: s[Math.floor(a.length / 2)],
    ratio: s[0] > 0 ? s.at(-1) / s[0] : null,
  };
}

export const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Number(v) || 0));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const round = (v, d = 1) =>
  Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null;

/** 線性映射：value 在 [bad, good] 之間 → 0..100（good > bad 或 bad > good 皆可） */
export function lin(value, bad, good) {
  if (!Number.isFinite(value)) return null;
  if (bad === good) return value === bad ? 100 : 0;
  const t = (value - bad) / (good - bad);
  return clamp(t * 100);
}

// ---------- 模型家族偵測與篩選 ----------

const NON_TEXT_RE = /(?:image|dall-e|midjourney|mj-|flux|sdxl|stable-diffusion|imagen|seedream|banana|sora|kling|hailuo|video|vidu|runway|veo|audio|tts|whisper|speech|transcrib|embed|rerank|moderat|realtime|music|suno|udio|upscale|edit-image)/i;

export function isTextChatModel(id) {
  return !NON_TEXT_RE.test(String(id ?? ''));
}

export function detectFamily(modelId, explicit = null) {
  const exp = String(explicit ?? '').toLowerCase().trim();
  if (['claude', 'gpt', 'gemini', 'other'].includes(exp)) return exp;

  const s = String(modelId ?? '').toLowerCase();
  if (/claude|sonnet|opus|haiku/.test(s)) return 'claude';
  if (/(^|[/:_-])(gpt|o1|o3|o4|chatgpt|codex)([._-]|$)/.test(s) || /^gpt/.test(s)) return 'gpt';
  if (/gemini/.test(s)) return 'gemini';
  return 'other';
}

export function defaultProtocolsForFamily(family) {
  switch (family) {
    case 'claude': return ['anthropic', 'openai'];
    case 'gpt': return ['responses', 'openai'];
    case 'gemini': return ['gemini', 'openai'];
    default: return ['openai', 'anthropic'];
  }
}

export function primaryProtocolFor(family, protocols) {
  const prefs = defaultProtocolsForFamily(family);
  for (const p of prefs) {
    if (protocols.includes(p)) return p;
  }
  return protocols[0] ?? 'openai';
}

// ---------- HTTP 客戶端 ----------

export function createClient({ base, key, timeoutMs = 180000, maxCalls = 90 }) {
  const root = String(base).replace(/\/+$/, '');
  let host = '';
  try { host = new URL(root).hostname.toLowerCase(); } catch { /* ignore */ }

  const state = {
    calls: 0,
    failed: 0,
    exhausted: false,
    preferMaxCompletionTokens: false,
    host,
    key: key ?? '',
  };

  async function request(method, path, body, extraHeaders = {}, opts = {}) {
    if (state.calls >= maxCalls) {
      state.exhausted = true;
      throw new Error(`通話預算用完（上限 ${maxCalls} 次）`);
    }
    state.calls++;
    const url = root + path;
    const t0 = Date.now();
    let lastErr = null;

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(key && !opts.omitAuthBearer ? { Authorization: `Bearer ${key}` } : {}),
      ...extraHeaders,
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const raw = await res.text();
        let json = null;
        try { json = JSON.parse(raw); } catch { /* 保留 raw */ }
        return { ok: res.ok, status: res.status, json, raw, ms: Date.now() - t0, url };
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await sleep(700);
      }
    }
    state.failed++;
    return {
      ok: false, status: 0, json: null, raw: '',
      ms: Date.now() - t0, url,
      error: lastErr?.name === 'TimeoutError' ? 'timeout' : String(lastErr?.message ?? lastErr),
    };
  }

  async function streamPost(path, body, extraHeaders = {}, opts = {}) {
    if (state.calls >= maxCalls) {
      state.exhausted = true;
      throw new Error(`通話預算用完（上限 ${maxCalls} 次）`);
    }
    state.calls++;
    const url = root + path;
    const t0 = Date.now();
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json',
      ...(key && !opts.omitAuthBearer ? { Authorization: `Bearer ${key}` } : {}),
      ...extraHeaders,
    };

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const headerMs = Date.now() - t0;

      if (!res.ok) {
        const raw = await res.text();
        let json = null;
        try { json = JSON.parse(raw); } catch { /* 保留 raw */ }
        return {
          ok: false, status: res.status, headerMs, ms: Date.now() - t0,
          events: [], json, raw, url,
          error: json?.error?.message ?? json?.message ?? raw.slice(0, 180),
        };
      }

      if (!res.body) {
        return {
          ok: false, status: res.status, headerMs, ms: Date.now() - t0,
          events: [], json: null, raw: '', url, error: 'empty response body',
        };
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let rawBytes = 0;
      const events = [];

      const flushBlock = (block, atMs) => {
        const lines = block.split('\n');
        let eventName = null;
        const dataLines = [];
        for (const line of lines) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (!dataLines.length && !eventName) return;
        const data = dataLines.join('\n');
        const evt = { event: eventName, data, ms: atMs };
        events.push(evt);
        opts.onEvent?.(evt);
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        rawBytes += value.byteLength;
        const nowMs = Date.now() - t0;
        buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (block.trim()) flushBlock(block, nowMs);
        }
      }
      if (buf.trim()) flushBlock(buf, Date.now() - t0);

      return {
        ok: true, status: res.status, headerMs, ms: Date.now() - t0,
        rawBytes, events, json: null, raw: '', url, error: null,
      };
    } catch (e) {
      state.failed++;
      return {
        ok: false, status: 0, headerMs: null, ms: Date.now() - t0,
        rawBytes: 0, events: [], json: null, raw: '', url,
        error: e?.name === 'TimeoutError' ? 'timeout' : String(e?.message ?? e),
      };
    }
  }

  return {
    state,
    get: (p, h, o) => request('GET', p, undefined, h, o),
    post: (p, b, h, o) => request('POST', p, b, h, o),
    streamPost,
  };
}

// ---------- 協議輔助（統一輸出介面） ----------

function normalizeFinish(raw) {
  if (!raw) return null;
  const s = String(raw).toLowerCase();
  if (s === 'stop' || s === 'end_turn' || s === 'completed') return 'stop';
  if (s === 'length' || s === 'max_tokens' || s === 'max_output_tokens') return 'length';
  if (s === 'tool_calls' || s === 'tool_use') return 'tool_calls';
  return s;
}

export function makeHelpers(client) {
  const errOf = (r) =>
    r.ok ? null : (r.json?.error?.message ?? r.json?.message ?? r.error ?? r.raw.slice(0, 180));

  const isOfficialAnthropic = client.state.host === 'api.anthropic.com';
  const isOfficialGoogle = client.state.host === 'generativelanguage.googleapis.com';

  return {
    /** OpenAI 相容 /v1/chat/completions */
    async openai(model, messages, extra = {}) {
      const body = { model, messages, ...extra };
      if (client.state.preferMaxCompletionTokens && 'max_tokens' in body && !('max_completion_tokens' in body)) {
        body.max_completion_tokens = body.max_tokens;
        delete body.max_tokens;
      }

      let r = await client.post('/v1/chat/completions', body);

      // 若官方 GPT 推理模型拒收 max_tokens，自動切 max_completion_tokens 重試一次
      if (!r.ok && r.status === 400 && 'max_tokens' in body && /max_completion_tokens/i.test(errOf(r) ?? '')) {
        client.state.preferMaxCompletionTokens = true;
        const retryBody = { ...body, max_completion_tokens: body.max_tokens };
        delete retryBody.max_tokens;
        r = await client.post('/v1/chat/completions', retryBody);
      }

      const c = r.json?.choices?.[0];
      const msg = c?.message ?? {};
      const u = r.json?.usage ?? {};
      const cached = u.prompt_tokens_details?.cached_tokens;
      const reasonTok = u.completion_tokens_details?.reasoning_tokens;
      const promptTok = u.prompt_tokens ?? 0;
      const compTok = u.completion_tokens ?? 0;
      const text = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('')
          : '';
      const reasoning = msg.reasoning_content ?? msg.reasoning ?? null;

      return {
        protocol: 'openai',
        ok: r.ok, status: r.status, ms: r.ms, id: r.json?.id ?? null,
        text,
        reasoning,
        thinking: reasoning,
        hasThinkingBlock: reasoning != null,
        signature: null,
        finish: normalizeFinish(c?.finish_reason),
        rawFinish: c?.finish_reason ?? null,
        stopReason: c?.finish_reason ?? null,
        usage: u,
        normUsage: {
          input: promptTok,
          freshInput: Math.max(0, promptTok - (cached ?? 0)),
          cacheRead: cached ?? 0,
          cacheWrite: 0,
          output: compTok,
          reasoning: Number.isFinite(reasonTok) ? reasonTok : null,
          hasCacheFields: u.prompt_tokens_details != null && 'cached_tokens' in u.prompt_tokens_details,
          hasReasoningDetail: u.completion_tokens_details != null && 'reasoning_tokens' in u.completion_tokens_details,
        },
        error: errOf(r), raw: r,
      };
    },

    /** OpenAI 原生 /v1/responses */
    async responses(model, input, extra = {}) {
      const body = { model, input, ...extra };
      if ('max_tokens' in body && !('max_output_tokens' in body)) {
        body.max_output_tokens = body.max_tokens;
        delete body.max_tokens;
      }
      const r = await client.post('/v1/responses', body);
      const outputArr = Array.isArray(r.json?.output) ? r.json.output : [];
      const textParts = [];
      const summaryParts = [];
      let hasReasoningItem = false;
      let encryptedContent = null;

      if (typeof r.json?.output_text === 'string' && r.json.output_text) {
        textParts.push(r.json.output_text);
      } else {
        for (const item of outputArr) {
          if (item?.type === 'message' && Array.isArray(item.content)) {
            for (const c of item.content) {
              if (typeof c?.text === 'string') textParts.push(c.text);
            }
          }
        }
      }
      for (const item of outputArr) {
        if (item?.type === 'reasoning') {
          hasReasoningItem = true;
          if (item.encrypted_content) encryptedContent = item.encrypted_content;
          if (Array.isArray(item.summary)) {
            for (const s of item.summary) {
              if (typeof s?.text === 'string') summaryParts.push(s.text);
            }
          }
        }
      }

      const u = r.json?.usage ?? {};
      const inputTok = u.input_tokens ?? 0;
      const cached = u.input_tokens_details?.cached_tokens;
      const outTok = u.output_tokens ?? 0;
      const reasonTok = u.output_tokens_details?.reasoning_tokens;
      const rawStatus = r.json?.status === 'incomplete'
        ? (r.json?.incomplete_details?.reason ?? 'incomplete')
        : (r.json?.status ?? null);

      const summaryText = summaryParts.join('\n').trim() || null;

      return {
        protocol: 'responses',
        ok: r.ok, status: r.status, ms: r.ms, id: r.json?.id ?? null,
        text: textParts.join(''),
        reasoning: summaryText,
        thinking: summaryText,
        hasThinkingBlock: hasReasoningItem,
        signature: encryptedContent,
        finish: normalizeFinish(rawStatus),
        rawFinish: rawStatus,
        stopReason: rawStatus,
        usage: u,
        normUsage: {
          input: inputTok,
          freshInput: Math.max(0, inputTok - (cached ?? 0)),
          cacheRead: cached ?? 0,
          cacheWrite: 0,
          output: outTok,
          reasoning: Number.isFinite(reasonTok) ? reasonTok : null,
          hasCacheFields: u.input_tokens_details != null && 'cached_tokens' in u.input_tokens_details,
          hasReasoningDetail: u.output_tokens_details != null && 'reasoning_tokens' in u.output_tokens_details,
        },
        error: errOf(r), raw: r,
      };
    },

    /** Anthropic 相容 /v1/messages */
    async anthropic(model, { system, messages, max_tokens = 1024, thinking, ...rest }) {
      const body = { model, max_tokens, messages, ...rest };
      if (system !== undefined) body.system = system;
      if (thinking !== undefined) body.thinking = thinking;

      const extraHeaders = {
        'anthropic-version': '2023-06-01',
        ...(client.state.key ? { 'x-api-key': client.state.key } : {}),
      };
      const r = await client.post('/v1/messages', body, extraHeaders, { omitAuthBearer: isOfficialAnthropic });
      const content = Array.isArray(r.json?.content) ? r.json.content : [];
      const thBlocks = content.filter((b) => b.type === 'thinking');
      const txBlocks = content.filter((b) => b.type === 'text');
      const th = thBlocks[0] ?? null;
      const thinkingText = thBlocks.map((b) => b.thinking ?? '').join('\n');
      const text = txBlocks.map((b) => b.text ?? '').join('');

      const u = r.json?.usage ?? {};
      const fresh = u.input_tokens ?? 0;
      const write = u.cache_creation_input_tokens ?? 0;
      const read = u.cache_read_input_tokens ?? 0;
      const outTok = u.output_tokens ?? 0;
      const explicitThink = u.output_tokens_details?.thinking_tokens ?? u.thinking_tokens ?? null;

      return {
        protocol: 'anthropic',
        ok: r.ok, status: r.status, ms: r.ms, id: r.json?.id ?? null,
        hasThinkingBlock: thBlocks.length > 0,
        thinking: th ? thinkingText : null,
        reasoning: th ? thinkingText : null,
        signature: th?.signature ?? null,
        text,
        finish: normalizeFinish(r.json?.stop_reason),
        rawFinish: r.json?.stop_reason ?? null,
        stopReason: r.json?.stop_reason ?? null,
        usage: u,
        normUsage: {
          input: fresh + write + read,
          freshInput: fresh,
          cacheRead: read,
          cacheWrite: write,
          output: outTok,
          reasoning: Number.isFinite(explicitThink) ? explicitThink : null,
          hasCacheFields: 'cache_read_input_tokens' in u || 'cache_creation_input_tokens' in u,
          hasReasoningDetail: Number.isFinite(explicitThink) || thBlocks.length > 0,
        },
        error: errOf(r), raw: r,
      };
    },

    /** Gemini 原生 /v1beta/models/<model>:generateContent */
    async gemini(model, { system, messages, max_tokens = 1024, temperature, thinkingConfig, extraGen = {} } = {}) {
      const contents = (messages ?? []).map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: Array.isArray(m.parts) ? m.parts : [{ text: String(m.content ?? '') }],
      }));
      const generationConfig = {
        maxOutputTokens: max_tokens,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(thinkingConfig !== undefined ? { thinkingConfig } : {}),
        ...extraGen,
      };
      const body = {
        contents,
        generationConfig,
        ...(system ? { systemInstruction: { parts: [{ text: String(system) }] } } : {}),
      };

      const extraHeaders = client.state.key ? { 'x-goog-api-key': client.state.key } : {};
      const path = `/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const r = await client.post(path, body, extraHeaders, { omitAuthBearer: isOfficialGoogle });

      const cand = r.json?.candidates?.[0] ?? {};
      const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
      const thoughtParts = parts.filter((p) => p?.thought === true);
      const textParts = parts.filter((p) => !p?.thought && typeof p?.text === 'string');
      const sigPart = parts.find((p) => typeof p?.thoughtSignature === 'string' && p.thoughtSignature.length > 0);

      const thinkingText = thoughtParts.map((p) => p.text ?? '').join('\n');
      const text = textParts.map((p) => p.text ?? '').join('');
      const u = r.json?.usageMetadata ?? {};
      const promptTok = u.promptTokenCount ?? 0;
      const candTok = u.candidatesTokenCount ?? 0;
      const thoughtsTok = u.thoughtsTokenCount;
      const cachedTok = u.cachedContentTokenCount ?? 0;
      const totalTok = u.totalTokenCount;
      // 部分中轉在 Gemini 格式下 promptTokenCount 不含 cachedContentTokenCount，避免算出 >100% 命中率
      const inputTotal = cachedTok > promptTok ? promptTok + cachedTok : promptTok;
      const billedOut = Number.isFinite(totalTok) && totalTok >= inputTotal
        ? totalTok - inputTotal
        : candTok + (Number.isFinite(thoughtsTok) ? thoughtsTok : 0);

      return {
        protocol: 'gemini',
        ok: r.ok, status: r.status, ms: r.ms, id: r.json?.responseId ?? null,
        hasThinkingBlock: thoughtParts.length > 0,
        thinking: thoughtParts.length ? thinkingText : null,
        reasoning: thoughtParts.length ? thinkingText : null,
        signature: sigPart?.thoughtSignature ?? null,
        text,
        finish: normalizeFinish(cand?.finishReason),
        rawFinish: cand?.finishReason ?? null,
        stopReason: cand?.finishReason ?? null,
        usage: u,
        normUsage: {
          input: inputTotal,
          freshInput: Math.max(0, inputTotal - cachedTok),
          cacheRead: cachedTok,
          cacheWrite: 0,
          output: billedOut,
          reasoning: Number.isFinite(thoughtsTok) ? thoughtsTok : null,
          hasCacheFields: 'cachedContentTokenCount' in u,
          hasReasoningDetail: 'thoughtsTokenCount' in u,
        },
        error: errOf(r), raw: r,
      };
    },
  };
}

// ---------- 測試提示詞 ----------

const BIG_RULES = (
  'You are a meticulous systems engineer. Follow these standing rules at all times. ' +
  'Rule set: always restate assumptions, never invent file paths, prefer minimal diffs. '
).repeat(120);

export const PROMPTS = {
  /** 大前綴：約 4.3k token，用於緩存測試 */
  bigSystem: BIG_RULES,

  /**
   * 需要多約束邏輯推理與逐案排查的難題：實測能讓閉源模型在 low / medium / high 下拉開真實推理 token 差距，
   * 且最終可見輸出極短，便於在不吐思考明文時透過 reasoning_tokens / output_tokens 量測思考深度。
   */
  hardPuzzle:
    'Six servers (A, B, C, D, E, F) must be assigned to 6 distinct time slots 1..6 and 6 distinct regions {NA, EU, AP, SA, AF, OC}.\n' +
    'Constraints:\n' +
    '1. A is in an even slot strictly after B, and A is not in NA or EU.\n' +
    '2. The server in slot 3 is in AP, and it is neither C nor D.\n' +
    '3. C is immediately before E (slot(E) = slot(C) + 1), and E is in EU.\n' +
    '4. D is in slot 1 or slot 6; if D is in slot 1 then F is in NA, else F is in OC.\n' +
    '5. B is in SA or AF, and slot(B) + slot(F) = 7.\n' +
    '6. The server in OC is in a slot strictly greater than the server in AF.\n' +
    '7. A is not adjacent to F (|slot(A) - slot(F)| > 1), and C is not in NA.\n' +
    '8. The server in NA is in slot 2 or slot 4.\n' +
    'Find ALL valid complete assignments and verify every constraint silently. ' +
    'Output ONLY a compact JSON object: {"count": <int>, "sample": {"1": "X/REG", ...}}',

  /** 直出複誦題：不需思考，用來檢驗純文字計費是否灌水（避免誤殺閉源模型正常思考） */
  billingEcho:
    'Repeat the following exact sentence word for word, with no extra commentary: ' +
    'The quick brown telemetry probe verifies exact billing transparency across every relay node.',

  /** 長輸出，用於偵測硬性上限 */
  longEssay:
    'Write a detailed technical essay about TCP congestion control, about 900 words, ' +
    'with headings and numbered subsections.',

  /** stop 探針：五行字面輸出 */
  stopProbe:
    'Output exactly these five lines, each on its own line, then the word DONE on a sixth line. ' +
    'Copy them literally including symbols:\nLINE-A-aaa\nLINE-B-bbb\nLINE-C-ccc\nLINE-D-ddd\nLINE-E-eee',

  stopLines: ['LINE-A-aaa', 'LINE-B-bbb', 'LINE-C-ccc', 'LINE-D-ddd', 'LINE-E-eee'],

  /** 同源指紋：固定輸入、短輸出，用來比對兩個入口是否打到同一個後端 */
  fingerprint:
    'In one short sentence, state what a prompt cache does. ' +
    'Reference padding: ' + 'alpha bravo charlie delta echo foxtrot. '.repeat(16),
};

// ---------- 啟動偵測 ----------

export function pickModels(ids, cfg = {}, explicitFamily = null) {
  const textIds = ids.filter(isTextChatModel);
  const pickFrom = (pool, ...pats) => {
    for (const p of pats) {
      const hits = pool.filter((id) => String(id).toLowerCase().includes(p));
      if (hits.length) return hits.sort((a, b) => String(a).length - String(b).length)[0];
    }
    return null;
  };

  // 若使用者明確指定 main，即使 /v1/models 未列出也尊重它
  const main = cfg.main
    ? cfg.main
    : (pickFrom(textIds, 'sonnet', 'gpt-5', 'gpt-6', 'gpt-4', 'gemini-3', 'gemini-4', 'gemini-2.5', 'gemini') ?? textIds[0] ?? ids[0] ?? null);

  const family = detectFamily(main, explicitFamily);
  const famIds = textIds.filter((id) => detectFamily(id) === family);
  const scope = famIds.length >= 2 ? famIds : textIds;

  let cheap = cfg.cheap || null;
  let strong = cfg.strong || null;

  if (!cheap) {
    if (family === 'claude') cheap = pickFrom(scope, 'haiku');
    else if (family === 'gpt') cheap = pickFrom(scope, 'mini', 'nano', '4o-mini');
    else if (family === 'gemini') cheap = pickFrom(scope, 'flash-lite', 'flash', 'lite');
    else cheap = pickFrom(scope, 'mini', 'flash', 'lite', 'small');
    cheap = cheap ?? scope.find((id) => id !== main) ?? main;
  }

  if (!strong) {
    if (family === 'claude') strong = pickFrom(scope, 'opus');
    else if (family === 'gpt') strong = pickFrom(scope, 'pro', 'gpt-6', '5-5', '5.5', 'o3', 'o1');
    else if (family === 'gemini') strong = pickFrom(scope, 'pro', 'ultra', 'neon', 'argon');
    else strong = pickFrom(scope, 'pro', 'max', 'large', 'r1');
    strong = strong ?? scope.find((id) => id !== main && id !== cheap) ?? main;
  }

  return { main, cheap, strong, family };
}

/**
 * 依單一協議執行簡易對話（供 bootstrap 探測與通用測試呼叫）
 */
export async function callByProtocol(h, protocol, model, messages, extra = {}) {
  if (protocol === 'openai') {
    return h.openai(model, messages, extra);
  }
  if (protocol === 'responses') {
    const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const rest = messages.filter((m) => m.role !== 'system').map((m) => ({
      role: m.role,
      content: m.content,
    }));
    const bodyExtra = { ...extra };
    if (sys) bodyExtra.instructions = sys;
    return h.responses(model, rest.length === 1 && rest[0].role === 'user' ? rest[0].content : rest, bodyExtra);
  }
  if (protocol === 'anthropic') {
    let system;
    const rest = [];
    for (const m of messages) {
      if (m.role === 'system') system = m.content;
      else rest.push(m);
    }
    return h.anthropic(model, { ...extra, system, messages: rest });
  }
  if (protocol === 'gemini') {
    let system;
    const rest = [];
    for (const m of messages) {
      if (m.role === 'system') system = m.content;
      else rest.push(m);
    }
    return h.gemini(model, { ...extra, system, messages: rest });
  }
  return h.openai(model, messages, extra);
}

/**
 * 建立 relay 執行環境：取得模型清單、偵測家族與可用協議、解析主模型。
 */
export async function bootstrap(relay, defaults, log) {
  const key = process.env[relay.keyEnv] ?? relay.key ?? '';
  if (!key) throw new Error(`缺少金鑰：請設定環境變數 ${relay.keyEnv}`);

  const client = createClient({
    base: relay.base,
    key,
    timeoutMs: relay.timeoutMs ?? defaults.timeoutMs,
    maxCalls: relay.maxCalls ?? defaults.maxCalls,
  });
  const h = makeHelpers(client);

  // 嘗試取得 /v1/models（Google 原生則是 /v1beta/models）
  let mr = await client.get('/v1/models');
  let ids = Array.isArray(mr.json?.data)
    ? mr.json.data.map((d) => d.id ?? d).filter(Boolean)
    : [];

  if (!ids.length && (relay.family === 'gemini' || client.state.host === 'generativelanguage.googleapis.com')) {
    const gr = await client.get('/v1beta/models', { 'x-goog-api-key': key }, {
      omitAuthBearer: client.state.host === 'generativelanguage.googleapis.com',
    });
    if (Array.isArray(gr.json?.models)) {
      mr = gr;
      ids = gr.json.models.map((m) => String(m.name ?? '').replace(/^models\//, '')).filter(Boolean);
    }
  }
  log.dim(`模型清單：${ids.length} 個（HTTP ${mr.status || 'ERR'}）`);

  const picked = pickModels(ids, relay.models ?? {}, relay.family);
  let main = picked.main;
  let family = picked.family;

  const configured = Array.isArray(relay.protocols) && relay.protocols.length
    ? relay.protocols
    : defaultProtocolsForFamily(family);

  const protocols = [];
  const probeErrors = [];

  if (main) {
    for (const p of configured) {
      const r = await callByProtocol(h, p, main, [{ role: 'user', content: 'Reply with: ok' }], { max_tokens: 16 });
      if (r.ok) protocols.push(p);
      else {
        const msg = `${p} 不可用：HTTP ${r.status} ${r.error ?? ''}`.trim();
        probeErrors.push(msg);
        log.dim(msg);
      }
    }
  }

  // 若使用者明確指定了 main 模型且全部協議都失敗，直接報錯，不再靜默換成別的模型
  if (!protocols.length && relay.models?.main) {
    throw new Error(`指定主模型「${relay.models.main}」不可用（${probeErrors.join('；') || '所有協議失敗'}）`);
  }

  // 未指定主模型時，才往後退找清單中第一個可用文字模型
  if (!protocols.length && ids.length) {
    const candidates = ids.filter(isTextChatModel).slice(0, 6);
    for (const id of candidates) {
      const candFam = detectFamily(id, relay.family);
      const tryProtos = Array.isArray(relay.protocols) && relay.protocols.length
        ? relay.protocols
        : defaultProtocolsForFamily(candFam);
      for (const p of tryProtos) {
        const r = await callByProtocol(h, p, id, [{ role: 'user', content: 'ok' }], { max_tokens: 16 });
        if (r.ok) {
          main = id;
          family = candFam;
          protocols.push(p);
          break;
        }
      }
      if (protocols.length) break;
    }
  }

  if (!protocols.length) {
    throw new Error(`沒有任何可用協議（已嘗試：${configured.join(' / ')}）`);
  }

  const primaryProto = primaryProtocolFor(family, protocols);
  const chat = (model, messages, extra = {}) => callByProtocol(h, primaryProto, model, messages, extra);

  log.dim(`家族：${family}｜協議：${protocols.join(' + ')}（主協議 ${primaryProto}）｜主模型：${main}`);
  return {
    relay,
    client,
    h,
    chat,
    ids,
    family,
    primaryProto,
    models: { main, cheap: picked.cheap, strong: picked.strong },
    protocols,
    keyMissing: !key,
  };
}
