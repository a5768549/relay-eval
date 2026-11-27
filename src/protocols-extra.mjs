// protocols-extra.mjs — 四協議即時 SSE 串流解析與 Tool Calling（含多輪回填）

function safeJsonParse(str) {
  if (str && typeof str === 'object') return { ok: true, value: str };
  if (typeof str !== 'string') return { ok: false, value: null };
  try {
    return { ok: true, value: JSON.parse(str) };
  } catch {
    return { ok: false, value: null };
  }
}

function normalizeFinish(raw) {
  if (!raw) return null;
  const s = String(raw).toLowerCase();
  if (s === 'stop' || s === 'end_turn' || s === 'completed') return 'stop';
  if (s === 'length' || s === 'max_tokens' || s === 'max_output_tokens') return 'length';
  if (s === 'tool_calls' || s === 'tool_use') return 'tool_calls';
  return s;
}

function makeHeadersFor(client, protocol) {
  const isOfficialAnthropic = client.state.host === 'api.anthropic.com';
  const isOfficialGoogle = client.state.host === 'generativelanguage.googleapis.com';
  if (protocol === 'anthropic') {
    return {
      extraHeaders: {
        'anthropic-version': '2023-06-01',
        ...(client.state.key ? { 'x-api-key': client.state.key } : {}),
      },
      omitAuthBearer: isOfficialAnthropic,
    };
  }
  if (protocol === 'gemini') {
    return {
      extraHeaders: client.state.key ? { 'x-goog-api-key': client.state.key } : {},
      omitAuthBearer: isOfficialGoogle,
    };
  }
  return { extraHeaders: {}, omitAuthBearer: false };
}

// ---------- 四協議即時 SSE 串流 ----------

export async function streamByProtocol(ctx, protocol, model, messages, extra = {}) {
  const { client } = ctx;
  const { extraHeaders, omitAuthBearer } = makeHeadersFor(client, protocol);
  const maxTok = extra.max_tokens ?? 300;

  let text = '';
  let reasoning = '';
  let firstDataMs = null;
  let ttftMs = null;
  let textChunks = 0;
  let reasoningChunks = 0;
  let sawTerminal = false;
  let rawFinish = null;
  let usage = null;
  let hasUsage = false;

  const markFirst = (ms) => { if (firstDataMs == null) firstDataMs = ms; };
  const addText = (s, ms) => {
    if (!s) return;
    markFirst(ms);
    if (ttftMs == null && s.trim().length > 0) ttftMs = ms;
    text += s;
    textChunks++;
  };
  const addReason = (s, ms) => {
    if (!s) return;
    markFirst(ms);
    reasoning += s;
    reasoningChunks++;
  };

  let res;
  if (protocol === 'openai') {
    const body = {
      model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(client.state.preferMaxCompletionTokens ? { max_completion_tokens: maxTok } : { max_tokens: maxTok }),
    };
    const onEvent = (evt) => {
      if (evt.data === '[DONE]') { sawTerminal = true; return; }
      const p = safeJsonParse(evt.data);
      if (!p.ok || !p.value) return;
      const j = p.value;
      if (j.usage && Object.keys(j.usage).length) { usage = j.usage; hasUsage = true; }
      const c = j.choices?.[0];
      if (!c) return;
      const d = c.delta ?? {};
      if (typeof d.content === 'string') addText(d.content, evt.ms);
      if (typeof d.reasoning_content === 'string') addReason(d.reasoning_content, evt.ms);
      else if (typeof d.reasoning === 'string') addReason(d.reasoning, evt.ms);
      if (c.finish_reason) rawFinish = c.finish_reason;
    };
    res = await client.streamPost('/v1/chat/completions', body, extraHeaders, { omitAuthBearer, onEvent });
    if (!res.ok && res.status === 400 && 'max_tokens' in body && /max_completion_tokens/i.test(res.error ?? '')) {
      client.state.preferMaxCompletionTokens = true;
      const retryBody = { ...body, max_completion_tokens: body.max_tokens };
      delete retryBody.max_tokens;
      res = await client.streamPost('/v1/chat/completions', retryBody, extraHeaders, { omitAuthBearer, onEvent });
    }
  } else if (protocol === 'responses') {
    const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const rest = messages.filter((m) => m.role !== 'system');
    const body = {
      model,
      input: rest.length === 1 && rest[0].role === 'user' ? rest[0].content : rest,
      max_output_tokens: maxTok,
      stream: true,
      ...(sys ? { instructions: sys } : {}),
    };
    const onEvent = (evt) => {
      if (evt.data === '[DONE]') { sawTerminal = true; return; }
      const p = safeJsonParse(evt.data);
      if (!p.ok || !p.value) return;
      const j = p.value;
      const typ = j.type ?? evt.event;
      if (typ === 'response.output_text.delta' && typeof j.delta === 'string') {
        addText(j.delta, evt.ms);
      } else if ((typ === 'response.reasoning_summary_text.delta' || typ === 'response.reasoning.delta') && typeof j.delta === 'string') {
        addReason(j.delta, evt.ms);
      } else if (typ === 'response.completed' || typ === 'response.incomplete') {
        sawTerminal = true;
        const resp = j.response ?? j;
        rawFinish = resp.status === 'incomplete' ? (resp.incomplete_details?.reason ?? 'incomplete') : (resp.status ?? 'completed');
        if (resp.usage) { usage = resp.usage; hasUsage = true; }
      }
    };
    res = await client.streamPost('/v1/responses', body, extraHeaders, { omitAuthBearer, onEvent });
  } else if (protocol === 'anthropic') {
    const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n') || undefined;
    const rest = messages.filter((m) => m.role !== 'system');
    const body = {
      model,
      max_tokens: maxTok,
      messages: rest,
      stream: true,
      ...(sys ? { system: sys } : {}),
    };
    const onEvent = (evt) => {
      const p = safeJsonParse(evt.data);
      if (!p.ok || !p.value) return;
      const j = p.value;
      const typ = j.type ?? evt.event;
      if (typ === 'message_start' && j.message?.usage) {
        usage = { ...(usage ?? {}), ...j.message.usage };
        hasUsage = true;
      } else if (typ === 'content_block_delta') {
        if (j.delta?.type === 'text_delta' && typeof j.delta.text === 'string') addText(j.delta.text, evt.ms);
        else if (j.delta?.type === 'thinking_delta' && typeof j.delta.thinking === 'string') addReason(j.delta.thinking, evt.ms);
      } else if (typ === 'message_delta') {
        if (j.delta?.stop_reason) rawFinish = j.delta.stop_reason;
        if (j.usage) { usage = { ...(usage ?? {}), ...j.usage }; hasUsage = true; }
      } else if (typ === 'message_stop') {
        sawTerminal = true;
      }
    };
    res = await client.streamPost('/v1/messages', body, extraHeaders, { omitAuthBearer, onEvent });
  } else if (protocol === 'gemini') {
    const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n') || undefined;
    const contents = messages.filter((m) => m.role !== 'system').map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(m.content ?? '') }],
    }));
    const body = {
      contents,
      generationConfig: { maxOutputTokens: maxTok },
      ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
    };
    const onEvent = (evt) => {
      const p = safeJsonParse(evt.data);
      if (!p.ok || !p.value) return;
      const j = p.value;
      if (j.usageMetadata) { usage = j.usageMetadata; hasUsage = true; }
      const cand = j.candidates?.[0];
      const parts = cand?.content?.parts ?? [];
      for (const part of parts) {
        if (part?.thought && typeof part.text === 'string') addReason(part.text, evt.ms);
        else if (typeof part?.text === 'string') addText(part.text, evt.ms);
      }
      if (cand?.finishReason) {
        rawFinish = cand.finishReason;
        sawTerminal = true;
      }
    };
    const path = `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    res = await client.streamPost(path, body, extraHeaders, { omitAuthBearer, onEvent });
  } else {
    throw new Error(`不支援串流協議：${protocol}`);
  }

  const outTokens =
    usage?.output_tokens ??
    usage?.completion_tokens ??
    usage?.candidatesTokenCount ??
    null;

  return {
    protocol,
    ok: res.ok,
    status: res.status,
    headerMs: res.headerMs,
    firstDataMs,
    ttftMs,
    ms: res.ms,
    eventCount: res.events.length,
    textChunks,
    reasoningChunks,
    text,
    reasoning,
    empty200: res.ok && text.trim().length === 0,
    sawTerminal,
    finish: normalizeFinish(rawFinish),
    rawFinish,
    hasUsage,
    usage,
    outTokens,
    error: res.error,
  };
}

// ---------- 四協議 Tool Calling（單輪觸發 + 二輪結果回填） ----------

export const SAMPLE_TOOL = {
  name: 'lookup_order',
  description: 'Look up the shipping status and total USD amount of a customer order by its order ID.',
  parameters: {
    type: 'object',
    properties: {
      order_id: { type: 'string', description: 'The order ID, e.g. ORD-8842' },
      include_items: { type: 'boolean', description: 'Whether to include item breakdown' },
    },
    required: ['order_id'],
  },
};

export async function toolTurn1(ctx, protocol, model, userPrompt, tool = SAMPLE_TOOL) {
  const { client } = ctx;
  const { extraHeaders, omitAuthBearer } = makeHeadersFor(client, protocol);

  if (protocol === 'openai') {
    const body = {
      model,
      messages: [{ role: 'user', content: userPrompt }],
      tools: [{ type: 'function', function: tool }],
      tool_choice: 'auto',
      ...(client.state.preferMaxCompletionTokens ? { max_completion_tokens: 512 } : { max_tokens: 512 }),
    };
    let r = await client.post('/v1/chat/completions', body, extraHeaders, { omitAuthBearer });
    if (!r.ok && r.status === 400 && 'max_tokens' in body && /max_completion_tokens/i.test(r.json?.error?.message ?? r.raw)) {
      client.state.preferMaxCompletionTokens = true;
      const retry = { ...body, max_completion_tokens: body.max_tokens };
      delete retry.max_tokens;
      r = await client.post('/v1/chat/completions', retry, extraHeaders, { omitAuthBearer });
    }
    const c = r.json?.choices?.[0];
    const msg = c?.message ?? {};
    const toolCalls = (msg.tool_calls ?? []).map((tc) => {
      const parsed = safeJsonParse(tc?.function?.arguments);
      return {
        id: tc.id ?? 'call_1',
        name: tc?.function?.name ?? null,
        argumentsRaw: tc?.function?.arguments ?? '',
        argumentsObj: parsed.value,
        parseOk: parsed.ok,
      };
    });
    return {
      ok: r.ok, status: r.status, ms: r.ms,
      text: typeof msg.content === 'string' ? msg.content : '',
      toolCalls,
      finish: normalizeFinish(c?.finish_reason),
      rawFinish: c?.finish_reason ?? null,
      rawAssistant: msg,
      error: r.ok ? null : (r.json?.error?.message ?? r.raw.slice(0, 160)),
    };
  }

  if (protocol === 'responses') {
    const r = await client.post('/v1/responses', {
      model,
      input: userPrompt,
      tools: [{ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters }],
      tool_choice: 'auto',
      max_output_tokens: 512,
    }, extraHeaders, { omitAuthBearer });
    const outArr = Array.isArray(r.json?.output) ? r.json.output : [];
    const text = outArr
      .filter((x) => x?.type === 'message')
      .flatMap((x) => x.content ?? [])
      .map((c) => c?.text ?? '')
      .join('');
    const toolCalls = outArr
      .filter((x) => x?.type === 'function_call')
      .map((fc) => {
        const parsed = safeJsonParse(fc.arguments);
        return {
          id: fc.call_id ?? fc.id ?? 'call_1',
          name: fc.name ?? null,
          argumentsRaw: fc.arguments ?? '',
          argumentsObj: parsed.value,
          parseOk: parsed.ok,
        };
      });
    return {
      ok: r.ok, status: r.status, ms: r.ms,
      text,
      toolCalls,
      finish: normalizeFinish(r.json?.status),
      rawFinish: r.json?.status ?? null,
      rawAssistant: outArr,
      error: r.ok ? null : (r.json?.error?.message ?? r.raw.slice(0, 160)),
    };
  }

  if (protocol === 'anthropic') {
    const r = await client.post('/v1/messages', {
      model,
      max_tokens: 512,
      messages: [{ role: 'user', content: userPrompt }],
      tools: [{ name: tool.name, description: tool.description, input_schema: tool.parameters }],
    }, extraHeaders, { omitAuthBearer });
    const content = Array.isArray(r.json?.content) ? r.json.content : [];
    const text = content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
    const toolCalls = content
      .filter((b) => b.type === 'tool_use')
      .map((tu) => {
        const parsed = safeJsonParse(tu.input);
        return {
          id: tu.id ?? 'toolu_1',
          name: tu.name ?? null,
          argumentsRaw: JSON.stringify(tu.input ?? {}),
          argumentsObj: parsed.value,
          parseOk: parsed.ok,
        };
      });
    return {
      ok: r.ok, status: r.status, ms: r.ms,
      text,
      toolCalls,
      finish: normalizeFinish(r.json?.stop_reason),
      rawFinish: r.json?.stop_reason ?? null,
      rawAssistant: content,
      error: r.ok ? null : (r.json?.error?.message ?? r.raw.slice(0, 160)),
    };
  }

  if (protocol === 'gemini') {
    const path = `/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const r = await client.post(path, {
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      tools: [{ functionDeclarations: [tool] }],
      generationConfig: { maxOutputTokens: 512 },
    }, extraHeaders, { omitAuthBearer });
    const cand = r.json?.candidates?.[0] ?? {};
    const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
    const text = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
    const toolCalls = parts
      .filter((p) => p.functionCall)
      .map((p, idx) => {
        const parsed = safeJsonParse(p.functionCall.args);
        return {
          id: `fc_${idx + 1}`,
          name: p.functionCall.name ?? null,
          argumentsRaw: JSON.stringify(p.functionCall.args ?? {}),
          argumentsObj: parsed.value,
          parseOk: parsed.ok,
        };
      });
    return {
      ok: r.ok, status: r.status, ms: r.ms,
      text,
      toolCalls,
      finish: normalizeFinish(cand?.finishReason),
      rawFinish: cand?.finishReason ?? null,
      rawAssistant: parts,
      error: r.ok ? null : (r.json?.error?.message ?? r.raw.slice(0, 160)),
    };
  }

  throw new Error(`不支援工具協議：${protocol}`);
}

export async function toolTurn2(ctx, protocol, model, userPrompt, turn1Res, toolResultObj, tool = SAMPLE_TOOL) {
  const { client } = ctx;
  const { extraHeaders, omitAuthBearer } = makeHeadersFor(client, protocol);
  const tc = turn1Res.toolCalls[0];
  const resultStr = JSON.stringify(toolResultObj);

  if (protocol === 'openai') {
    const body = {
      model,
      tools: [{ type: 'function', function: tool }],
      messages: [
        { role: 'user', content: userPrompt },
        {
          role: 'assistant',
          content: turn1Res.text || null,
          tool_calls: [{ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.argumentsRaw || '{}' } }],
        },
        { role: 'tool', tool_call_id: tc.id, content: resultStr },
      ],
      ...(client.state.preferMaxCompletionTokens ? { max_completion_tokens: 256 } : { max_tokens: 256 }),
    };
    const r = await client.post('/v1/chat/completions', body, extraHeaders, { omitAuthBearer });
    const msg = r.json?.choices?.[0]?.message ?? {};
    return {
      ok: r.ok, status: r.status, ms: r.ms,
      text: typeof msg.content === 'string' ? msg.content : '',
      error: r.ok ? null : (r.json?.error?.message ?? r.raw.slice(0, 160)),
    };
  }

  if (protocol === 'responses') {
    const r = await client.post('/v1/responses', {
      model,
      tools: [{ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters }],
      input: [
        { role: 'user', content: userPrompt },
        { type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.argumentsRaw || '{}' },
        { type: 'function_call_output', call_id: tc.id, output: resultStr },
      ],
      max_output_tokens: 256,
    }, extraHeaders, { omitAuthBearer });
    const outArr = Array.isArray(r.json?.output) ? r.json.output : [];
    const text = typeof r.json?.output_text === 'string' && r.json.output_text
      ? r.json.output_text
      : outArr.filter((x) => x?.type === 'message').flatMap((x) => x.content ?? []).map((c) => c?.text ?? '').join('');
    return {
      ok: r.ok, status: r.status, ms: r.ms, text,
      error: r.ok ? null : (r.json?.error?.message ?? r.raw.slice(0, 160)),
    };
  }

  if (protocol === 'anthropic') {
    const r = await client.post('/v1/messages', {
      model,
      max_tokens: 256,
      tools: [{ name: tool.name, description: tool.description, input_schema: tool.parameters }],
      messages: [
        { role: 'user', content: userPrompt },
        { role: 'assistant', content: [{ type: 'tool_use', id: tc.id, name: tc.name, input: tc.argumentsObj ?? {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: tc.id, content: resultStr }] },
      ],
    }, extraHeaders, { omitAuthBearer });
    const content = Array.isArray(r.json?.content) ? r.json.content : [];
    const text = content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
    return {
      ok: r.ok, status: r.status, ms: r.ms, text,
      error: r.ok ? null : (r.json?.error?.message ?? r.raw.slice(0, 160)),
    };
  }

  if (protocol === 'gemini') {
    const path = `/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const r = await client.post(path, {
      tools: [{ functionDeclarations: [tool] }],
      contents: [
        { role: 'user', parts: [{ text: userPrompt }] },
        { role: 'model', parts: [{ functionCall: { name: tc.name, args: tc.argumentsObj ?? {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: tc.name, response: toolResultObj } }] },
      ],
      generationConfig: { maxOutputTokens: 256 },
    }, extraHeaders, { omitAuthBearer });
    const parts = r.json?.candidates?.[0]?.content?.parts ?? [];
    const text = parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
    return {
      ok: r.ok, status: r.status, ms: r.ms, text,
      error: r.ok ? null : (r.json?.error?.message ?? r.raw.slice(0, 160)),
    };
  }

  throw new Error(`不支援工具協議：${protocol}`);
}
