// mock-eval.test.mjs — 驗證 v1.5.0 閉源模型規格（無思考明文必拿 A ≥ 95、黑心中轉必拿 F < 30、指定不存在模型直接報錯）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runRelay, compareFingerprints, buildPriorityAdvice, TESTS } from '../src/runner.mjs';
import { grade, toMarkdown } from '../src/report.mjs';
import { PROMPTS, detectFamily, isTextChatModel } from '../src/core.mjs';

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* ignore */ }
      const send = (status, obj) => {
        const s = JSON.stringify(obj);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
        res.end(s);
      };
      const sendSSE = async (frames) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
        for (const f of frames) {
          if (f.delayMs) await new Promise((r) => setTimeout(r, f.delayMs));
          const prefix = f.event ? `event: ${f.event}\n` : '';
          const data = typeof f.data === 'string' ? f.data : JSON.stringify(f.data);
          res.write(`${prefix}data: ${data}\n\n`);
        }
        res.end();
      };
      await handler(req, body, send, sendSSE);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

const DEFAULTS = { timeoutMs: 10000, maxCalls: 110, repeats: 3 };

test('八項評測權重總和必為 100%（快取+思考佔 55%）且家族偵測正確', () => {
  const sum = TESTS.reduce((s, t) => s + t.weight, 0);
  assert.equal(sum, 100);
  assert.equal(TESTS.length, 8);
  assert.equal(TESTS.find((t) => t.id === 'reasoning').weight + TESTS.find((t) => t.id === 'cache').weight, 55);
  assert.equal(detectFamily('claude-sonnet-5-5'), 'claude');
  assert.equal(detectFamily('gpt-5.6-terra'), 'gpt');
  assert.equal(detectFamily('gemini-4-argon-high'), 'gemini');
  assert.equal(isTextChatModel('gpt-image-2'), false);
});

test('Anthropic 閉源 Claude 5.5（adaptive、無思考明文、隨 effort 拉升）必拿 A 級 ≥ 95', async () => {
  let cacheHits = 0;
  let longCount = 0;
  const mock = await startMockServer(async (req, body, send, sendSSE) => {
    if (req.url === '/v1/models') {
      return send(200, {
        data: [
          { id: 'claude-sonnet-5-5' },
          { id: 'claude-haiku-4-5' },
          { id: 'claude-opus-5-5' },
          { id: 'gpt-5.6-terra' },
        ],
      });
    }
    if (req.url === '/v1/messages') {
      if (body.stream) {
        return sendSSE([
          { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 40 } } }, delayMs: 10 },
          { event: 'content_block_delta', data: { type: 'content_block_delta', delta: { type: 'text_delta', text: '- Streaming delivers tokens incrementally.\n- Lower perceived wait.' } }, delayMs: 15 },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
      }
      if (Array.isArray(body.tools) && body.tools.length) {
        const lastMsg = body.messages?.at(-1);
        if (Array.isArray(lastMsg?.content) && lastMsg.content.some((b) => b.type === 'tool_result')) {
          return send(200, { id: 'msg_t2', content: [{ type: 'text', text: 'Order ORD-8842 is shipped (DHL), total $149.5.' }], stop_reason: 'end_turn', usage: { input_tokens: 90, output_tokens: 20 } });
        }
        if (String(lastMsg?.content ?? '').includes('ORD-8842')) {
          return send(200, { id: 'msg_t1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: { order_id: 'ORD-8842' } }], stop_reason: 'tool_use', usage: { input_tokens: 80, output_tokens: 25 } });
        }
        return send(200, { id: 'msg_ctrl', content: [{ type: 'text', text: '4' }], stop_reason: 'end_turn', usage: { input_tokens: 40, output_tokens: 2 } });
      }
      if (body.output_config?.effort && !['low', 'medium', 'high'].includes(body.output_config.effort)) {
        return send(400, { error: { message: 'Invalid output_config.effort' } });
      }
      const hasFakeSig = (body.messages ?? []).some((m) =>
        Array.isArray(m.content) && m.content.some((b) => b.type === 'thinking' && b.signature === 'xxxxx')
      );
      if (hasFakeSig) return send(400, { error: { message: 'Invalid thinking signature' } });

      const isBig = Array.isArray(body.system) && body.system.some((s) => (s.text?.length ?? 0) > 1000);
      if (isBig) {
        cacheHits++;
        const usage = cacheHits === 1
          ? { input_tokens: 30, cache_creation_input_tokens: 4300, cache_read_input_tokens: 0, output_tokens: 5 }
          : { input_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 4300, output_tokens: 5 };
        return send(200, { id: 'msg_cache', content: [{ type: 'text', text: 'alpha' }], stop_reason: 'end_turn', usage });
      }
      const userText = String(body.messages?.at(-1)?.content ?? '');
      if (body.thinking?.type === 'adaptive') {
        const eff = body.output_config?.effort ?? 'medium';
        const outTok = eff === 'low' ? 350 : eff === 'medium' ? 680 : 1250;
        // 刻意不回傳任何 thinking 明文（閉源真實行為）
        return send(200, {
          id: 'msg_adapt',
          content: [{ type: 'text', text: '{"count":1,"sample":{"1":"D/AF"}}' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 160, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: outTok },
        });
      }
      if (userText.includes('telemetry probe')) {
        return send(200, {
          id: 'msg_echo',
          content: [{ type: 'text', text: 'The quick brown telemetry probe verifies exact billing transparency across every relay node.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 20 },
        });
      }
      if (userText.includes('LINE-A-aaa')) {
        return send(200, { id: 'msg_stop', content: [{ type: 'text', text: PROMPTS.stopLines.join('\n') + '\nDONE' }], stop_reason: 'end_turn', usage: { input_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 45 } });
      }
      if (userText.includes('TCP congestion control')) {
        longCount++;
        return send(200, { id: 'msg_long', content: [{ type: 'text', text: 'TCP congestion control essay '.repeat(350) }], stop_reason: 'end_turn', usage: { input_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: longCount === 1 ? 1450 : 1680 } });
      }
      return send(200, { id: 'msg_ok', content: [{ type: 'text', text: `Reply from ${body.model}.` }], stop_reason: 'end_turn', usage: { input_tokens: 24, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 12 } });
    }
    if (req.url === '/v1/chat/completions') {
      return send(200, {
        id: 'chatcmpl_1',
        choices: [{ message: { role: 'assistant', content: 'beta' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 24, completion_tokens: 4, total_tokens: 28, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } },
      });
    }
    send(404, { error: { message: 'not found' } });
  });

  try {
    const run = await runRelay(
      { name: 'claude-5.5-closed', base: mock.base, key: 'sk-test', baseline: true, models: { main: 'claude-sonnet-5-5' } },
      DEFAULTS,
      { quick: true, repeats: 3, cacheDelayMs: 0 }
    );
    assert.equal(run.family, 'claude');
    assert.ok(run.total >= 95, `閉源 Claude 5.5 應 ≥ 95，實際 ${run.total}`);
    assert.equal(run.tests.find((t) => t.id === 'reasoning').score, 100);
    assert.equal(run.tests.find((t) => t.id === 'billing').score, 100);
  } finally {
    await mock.close();
  }
});

test('OpenAI 閉源 GPT（無 summary、純靠 reasoning_tokens 隨 low→med→high 增長）必拿 A 級 ≥ 95', async () => {
  let cacheHits = 0;
  let longCount = 0;
  const mock = await startMockServer(async (req, body, send, sendSSE) => {
    if (req.url === '/v1/models') {
      return send(200, { data: [{ id: 'gpt-5.6-terra' }, { id: 'gpt-5-mini' }, { id: 'gpt-6-pro' }] });
    }
    if (req.url === '/v1/responses') {
      if (body.stream) {
        return sendSSE([
          { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: '- Streaming lowers TTFT.' }, delayMs: 15 },
          { event: 'response.completed', data: { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 } } } },
        ]);
      }
      if (Array.isArray(body.tools) && body.tools.length) {
        if (Array.isArray(body.input) && body.input.some((x) => x.type === 'function_call_output')) {
          return send(200, { id: 'r_t2', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Order ORD-8842 is shipped ($149.5).' }] }], usage: { input_tokens: 70, output_tokens: 18, total_tokens: 88 } });
        }
        if (String(body.input ?? '').includes('ORD-8842')) {
          return send(200, { id: 'r_t1', status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', name: 'lookup_order', arguments: '{"order_id":"ORD-8842"}' }], usage: { input_tokens: 60, output_tokens: 20, total_tokens: 80 } });
        }
        return send(200, { id: 'r_ctrl', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '4' }] }], usage: { input_tokens: 40, output_tokens: 2, total_tokens: 42 } });
      }
      const effort = body.reasoning?.effort;
      if (effort && !['low', 'medium', 'high'].includes(effort)) {
        return send(400, { error: { message: 'Invalid reasoning.effort' } });
      }
      if ((body.instructions?.length ?? 0) > 1000) {
        cacheHits++;
        return send(200, {
          id: 'r_cache', status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'alpha' }] }],
          usage: { input_tokens: 4320, input_tokens_details: { cached_tokens: cacheHits === 1 ? 0 : 4096 }, output_tokens: 8, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 4328 },
        });
      }
      const txt = typeof body.input === 'string' ? body.input : JSON.stringify(body.input);
      if (txt.includes('Six servers')) {
        const rtok = effort === 'low' ? 420 : effort === 'medium' ? 680 : 1120;
        // 刻意不吐 reasoning summary，驗證閉源模式不扣分
        return send(200, {
          id: 'r_reason', status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: '{"count":1,"sample":{"1":"D/AF"}}' }] }],
          usage: { input_tokens: 160, input_tokens_details: { cached_tokens: 0 }, output_tokens: rtok + 15, output_tokens_details: { reasoning_tokens: rtok }, total_tokens: 175 + rtok },
        });
      }
      if (txt.includes('telemetry probe')) {
        return send(200, {
          id: 'r_echo', status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'The quick brown telemetry probe verifies exact billing transparency across every relay node.' }] }],
          usage: { input_tokens: 40, input_tokens_details: { cached_tokens: 0 }, output_tokens: 22, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 62 },
        });
      }
      if (txt.includes('LINE-A-aaa')) {
        return send(200, { id: 'r_stop', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: PROMPTS.stopLines.join('\n') + '\nDONE' }] }], usage: { input_tokens: 60, input_tokens_details: { cached_tokens: 0 }, output_tokens: 45, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 105 } });
      }
      if (txt.includes('TCP congestion control')) {
        longCount++;
        return send(200, { id: 'r_long', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'TCP congestion control essay '.repeat(350) }] }], usage: { input_tokens: 30, input_tokens_details: { cached_tokens: 0 }, output_tokens: longCount === 1 ? 1500 : 1750, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1780 } });
      }
      return send(200, { id: 'r_ok', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: `Unique reply by ${body.model}.` }] }], usage: { input_tokens: 26, input_tokens_details: { cached_tokens: 0 }, output_tokens: 12, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 38 } });
    }
    if (req.url === '/v1/chat/completions') {
      return send(200, {
        id: 'chatcmpl_ok',
        choices: [{ message: { role: 'assistant', content: 'beta' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 26, completion_tokens: 5, total_tokens: 31, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } },
      });
    }
    send(404, { error: { message: 'not found' } });
  });

  try {
    const run = await runRelay(
      { name: 'openai-closed', base: mock.base, key: 'sk-test', baseline: true, models: { main: 'gpt-5.6-terra' } },
      DEFAULTS,
      { quick: true, repeats: 3, cacheDelayMs: 0 }
    );
    assert.equal(run.family, 'gpt');
    assert.ok(run.total >= 95, `閉源 GPT 應 ≥ 95，實際 ${run.total}`);
    assert.equal(run.tests.find((t) => t.id === 'reasoning').score, 100);
  } finally {
    await mock.close();
  }
});

test('Gemini 閉源原生（無 thought 明文、純靠 thoughtsTokenCount 隨預算增長）必拿 A 級 ≥ 95 且不出現 >100% 快取率', async () => {
  let cacheHits = 0;
  let longCount = 0;
  const mock = await startMockServer(async (req, body, send, sendSSE) => {
    if (req.url === '/v1/models') return send(404, { error: { message: 'not found' } });
    if (req.url === '/v1beta/models') {
      return send(200, { models: [{ name: 'models/gemini-4-argon' }, { name: 'models/gemini-4-flash' }, { name: 'models/gemini-4-pro' }] });
    }
    if (req.url.includes(':streamGenerateContent')) {
      return sendSSE([
        { data: { candidates: [{ content: { parts: [{ text: '- Streaming reduces wait.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 20, totalTokenCount: 60 } }, delayMs: 15 },
      ]);
    }
    const m = req.url.match(/^\/v1beta\/models\/([^:]+):generateContent$/);
    if (m) {
      const model = decodeURIComponent(m[1]);
      if (Array.isArray(body.tools) && body.tools.length) {
        const lastParts = body.contents?.at(-1)?.parts ?? [];
        if (lastParts.some((p) => p.functionResponse)) {
          return send(200, { responseId: 'g_t2', candidates: [{ content: { parts: [{ text: 'Order ORD-8842 is shipped ($149.5).' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 16, totalTokenCount: 86 } });
        }
        if (String(lastParts[0]?.text ?? '').includes('ORD-8842')) {
          return send(200, { responseId: 'g_t1', candidates: [{ content: { parts: [{ functionCall: { name: 'lookup_order', args: { order_id: 'ORD-8842' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 18, totalTokenCount: 78 } });
        }
        return send(200, { responseId: 'g_ctrl', candidates: [{ content: { parts: [{ text: '4' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 2, totalTokenCount: 42 } });
      }
      const tc = body.generationConfig?.thinkingConfig;
      if (tc && typeof tc.thinkingBudget === 'number' && tc.thinkingBudget < -1) {
        return send(400, { error: { message: 'Invalid thinkingBudget' } });
      }
      if ((body.systemInstruction?.parts?.[0]?.text?.length ?? 0) > 1000) {
        cacheHits++;
        // 模擬 promptTokenCount 不含 cachedContentTokenCount 的邊界情況，驗證命中率仍 <= 100%
        return send(200, {
          responseId: 'g_cache',
          candidates: [{ content: { parts: [{ text: 'alpha' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: cacheHits === 1 ? 4300 : 20, cachedContentTokenCount: cacheHits === 1 ? 0 : 4280, candidatesTokenCount: 4, thoughtsTokenCount: 0, totalTokenCount: 4304 },
        });
      }
      const userText = body.contents?.at(-1)?.parts?.[0]?.text ?? '';
      if (userText.includes('Six servers')) {
        const b = tc?.thinkingBudget ?? 2048;
        const thTok = b <= 600 ? 220 : b <= 2500 ? 550 : 1200;
        // 刻意不回傳 thought 文字，驗證閉源模式不扣分
        return send(200, {
          responseId: 'g_think',
          candidates: [{ content: { parts: [{ text: '{"count":1,"sample":{"1":"D/AF"}}' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 140, cachedContentTokenCount: 0, candidatesTokenCount: 15, thoughtsTokenCount: thTok, totalTokenCount: 155 + thTok },
        });
      }
      if (userText.includes('telemetry probe')) {
        return send(200, {
          responseId: 'g_echo',
          candidates: [{ content: { parts: [{ text: 'The quick brown telemetry probe verifies exact billing transparency across every relay node.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 40, cachedContentTokenCount: 0, candidatesTokenCount: 20, thoughtsTokenCount: 0, totalTokenCount: 60 },
        });
      }
      if (userText.includes('LINE-A-aaa')) {
        return send(200, { responseId: 'g_stop', candidates: [{ content: { parts: [{ text: PROMPTS.stopLines.join('\n') + '\nDONE' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 50, cachedContentTokenCount: 0, candidatesTokenCount: 40, thoughtsTokenCount: 0, totalTokenCount: 90 } });
      }
      if (userText.includes('TCP congestion control')) {
        longCount++;
        return send(200, { responseId: 'g_long', candidates: [{ content: { parts: [{ text: 'TCP congestion control essay '.repeat(350) }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 30, cachedContentTokenCount: 0, candidatesTokenCount: longCount === 1 ? 1400 : 1650, thoughtsTokenCount: 0, totalTokenCount: 1680 } });
      }
      return send(200, { responseId: 'g_ok', candidates: [{ content: { parts: [{ text: `Distinct Gemini reply from ${model}.` }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 22, cachedContentTokenCount: 0, candidatesTokenCount: 12, thoughtsTokenCount: 0, totalTokenCount: 34 } });
    }
    send(404, { error: { message: 'not found' } });
  });

  try {
    const run = await runRelay(
      { name: 'gemini-closed', base: mock.base, key: 'AIza-test', family: 'gemini', baseline: true, models: { main: 'gemini-4-argon' } },
      DEFAULTS,
      { quick: true, repeats: 3, cacheDelayMs: 0 }
    );
    assert.equal(run.family, 'gemini');
    assert.ok(run.total >= 95, `閉源 Gemini 應 ≥ 95，實際 ${run.total}`);
    assert.ok(run.metrics.cacheHitPct <= 100, `快取命中率不得超過 100%，實際 ${run.metrics.cacheHitPct}`);
  } finally {
    await mock.close();
  }
});

test('明確指定不存在主模型時直接失敗報錯，不再靜默換成清單其他模型', async () => {
  const mock = await startMockServer(async (req, body, send) => {
    if (req.url === '/v1/models') {
      return send(200, { data: [{ id: 'claude-sonnet-5-5' }] });
    }
    if (body?.model === 'gemini-4-argon-high' || req.url.includes('gemini-4-argon-high')) {
      return send(400, { error: { message: 'unknown provider for model gemini-4-argon-high' } });
    }
    return send(200, { id: 'should_not_use', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 2 } });
  });

  try {
    const run = await runRelay(
      { name: 'missing-gemini', base: mock.base, key: 'sk-test', family: 'gemini', models: { main: 'gemini-4-argon-high' } },
      DEFAULTS,
      { quick: true, repeats: 3, cacheDelayMs: 0 }
    );
    assert.ok(run.error && run.error.includes('gemini-4-argon-high'), `期望直接報錯，實際：${JSON.stringify(run)}`);
    assert.equal(run.total, null);
  } finally {
    await mock.close();
  }
});

test('黑心中轉站（鎖死思考、0% 快取+輪詢、HTTP 200 空輸出、剝離 tools）必拿 F 級', async () => {
  let cacheReq = 0;
  const mock = await startMockServer(async (req, body, send, sendSSE) => {
    if (req.url === '/v1/models') {
      return send(200, { data: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-haiku-4-5' }, { id: 'claude-opus-5-5' }] });
    }
    if (req.url === '/v1/messages') {
      if (body.stream) {
        return sendSSE([{ event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 20 } } } }]);
      }
      const isBig = Array.isArray(body.system) && body.system.some((s) => (s.text?.length ?? 0) > 1000);
      if (isBig) {
        cacheReq++;
        return send(200, {
          id: 'shady_cache',
          content: [{ type: 'text', text: 'alpha' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: cacheReq % 2 === 0 ? 4200 : 2100, cache_creation_input_tokens: 2000, cache_read_input_tokens: 0, output_tokens: 5 },
        });
      }
      const userText = String(body.messages?.at(-1)?.content ?? '');
      if (userText.includes('TCP congestion control')) {
        return send(200, { id: 'shady_long', content: [{ type: 'text', text: 'truncated' }], stop_reason: 'max_tokens', usage: { input_tokens: 30, output_tokens: 512 } });
      }
      if (userText.includes('telemetry probe')) {
        return send(200, { id: 'shady_bill', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 50, output_tokens: 380 } });
      }
      // 鎖死思考（low/med/high 都報一樣 100 tok）、接受非法等級、接受假簽名、剝離 tools
      return send(200, {
        id: 'shady_any',
        content: [{ type: 'text', text: 'Identical canned response from same cheap backend.' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 50, output_tokens: 100 },
      });
    }
    send(404, { error: { message: 'not found' } });
  });

  try {
    const shady = await runRelay(
      { name: 'shady-relay', base: mock.base, key: 'sk-shady', models: { main: 'claude-sonnet-5-5' } },
      DEFAULTS,
      { quick: true, repeats: 3, cacheDelayMs: 0 }
    );
    assert.ok(shady.total < 30, `黑心中轉應 < 30 (F)，實際 ${shady.total}`);
    assert.equal(grade(shady.total), 'F');
    assert.ok(shady.tests.find((t) => t.id === 'reasoning').score <= 15);
    assert.ok(shady.tests.find((t) => t.id === 'cache').score <= 15);
    assert.equal(shady.tests.find((t) => t.id === 'stream').score, 0);

    const insights = compareFingerprints([shady]);
    const advice = buildPriorityAdvice([shady]);
    const md = toMarkdown([shady], { generatedAt: new Date().toISOString(), quick: true, repeats: 3, insights, advice });
    assert.ok(md.includes('不以看不到思考明文扣分'));
  } finally {
    await mock.close();
  }
});
