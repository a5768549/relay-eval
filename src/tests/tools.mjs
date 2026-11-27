// Tool Calling 透傳：驗證工具定義是否被原樣轉發、JSON 參數是否完整、多輪 tool_result 回填與免工具控制組
import { clamp } from '../core.mjs';
import { SAMPLE_TOOL, toolTurn1, toolTurn2 } from '../protocols-extra.mjs';

const NEED_TOOL_PROMPT =
  'Please use the lookup_order tool to check the shipping status and total USD amount of order ORD-8842.';
const NO_TOOL_PROMPT =
  'What is 2 + 2? Answer with just the number. Do not call any tool.';
const MOCK_ORDER_RESULT = {
  order_id: 'ORD-8842',
  status: 'shipped',
  carrier: 'DHL',
  total_usd: 149.5,
};

export default {
  id: 'tools',
  name: 'Tool Calling 透傳',
  weight: 10,
  async run(ctx) {
    const { models, primaryProto } = ctx;
    const model = models.main;
    const findings = [];
    const details = { protocol: primaryProto };

    // 1) 第一輪：強制需要呼叫工具（50%）
    const t1 = await toolTurn1(ctx, primaryProto, model, NEED_TOOL_PROMPT, SAMPLE_TOOL);
    const tc = t1.toolCalls[0] ?? null;
    const calledRightName = tc?.name === SAMPLE_TOOL.name;
    const argOk = Boolean(tc?.parseOk && String(tc?.argumentsObj?.order_id ?? '').toUpperCase().includes('ORD-8842'));

    details.turn1 = {
      ok: t1.ok,
      status: t1.status,
      calledCount: t1.toolCalls.length,
      name: tc?.name ?? null,
      parseOk: tc?.parseOk ?? false,
      arguments: tc?.argumentsObj ?? tc?.argumentsRaw ?? null,
      finish: t1.rawFinish,
      error: t1.error,
    };

    let turn1Score = 0;
    if (!t1.ok) {
      findings.push({ level: 'bad', text: `帶 tools 的請求失敗（HTTP ${t1.status}：${t1.error ?? ''}）` });
    } else if (!tc) {
      findings.push({ level: 'bad', text: '沒有觸發任何 tool_call（中轉可能剝離了 tools 欄位或不支援工具呼叫）' });
    } else if (!calledRightName) {
      turn1Score = 30;
      findings.push({ level: 'bad', text: `工具名稱錯亂：預期 ${SAMPLE_TOOL.name}，實際收到 ${tc.name}` });
    } else if (!tc.parseOk) {
      turn1Score = 40;
      findings.push({ level: 'bad', text: `tool_call 參數 JSON 破損無法解析：${String(tc.argumentsRaw).slice(0, 80)}` });
    } else if (!argOk) {
      turn1Score = 70;
      findings.push({ level: 'warn', text: `tool_call 有觸發但 order_id 參數未帶對（收到：${JSON.stringify(tc.argumentsObj)}）` });
    } else {
      turn1Score = 100;
      findings.push({ level: 'good', text: `第一輪 tool_call 觸發正確（${tc.name}, order_id=ORD-8842, JSON 合法）` });
    }

    // 2) 第二輪：tool_result 多輪回填（35%）
    let turn2Score = 0;
    if (t1.ok && tc && calledRightName && tc.parseOk) {
      const t2 = await toolTurn2(ctx, primaryProto, model, NEED_TOOL_PROMPT, t1, MOCK_ORDER_RESULT, SAMPLE_TOOL);
      const low = (t2.text ?? '').toLowerCase();
      const hasStatus = low.includes('shipped') || low.includes('出貨') || low.includes('发货');
      const hasAmount = low.includes('149.5');
      details.turn2 = {
        ok: t2.ok,
        status: t2.status,
        hasStatus,
        hasAmount,
        text: (t2.text ?? '').slice(0, 140),
        error: t2.error,
      };
      if (!t2.ok) {
        findings.push({ level: 'bad', text: `多輪 tool_result 回填失敗（HTTP ${t2.status}：${t2.error ?? ''}）` });
      } else if (hasStatus && hasAmount) {
        turn2Score = 100;
        findings.push({ level: 'good', text: '第二輪 tool_result 回填正常，模型正確消化工具結果（shipped / 149.5）' });
      } else if (hasStatus || hasAmount) {
        turn2Score = 60;
        findings.push({ level: 'warn', text: `第二輪回填僅部分反映工具資料（status=${hasStatus}, amount=${hasAmount}）` });
      } else {
        turn2Score = 20;
        findings.push({ level: 'bad', text: `第二輪回答未反映 tool_result 內容（可能回填格式被中轉破壞）` });
      }
    } else {
      details.turn2 = { skipped: true };
    }

    // 3) 第三輪：免工具控制組（15%）— 確保沒有被中轉強制鎖死 tool_choice=required
    const ctrl = await toolTurn1(ctx, primaryProto, model, NO_TOOL_PROMPT, SAMPLE_TOOL);
    const ctrlOk = ctrl.ok && ctrl.toolCalls.length === 0 && (ctrl.text ?? '').includes('4');
    details.control = {
      ok: ctrl.ok,
      toolCallCount: ctrl.toolCalls.length,
      text: (ctrl.text ?? '').slice(0, 60),
    };
    const ctrlScore = ctrlOk ? 100 : (ctrl.ok && ctrl.toolCalls.length === 0 ? 70 : 0);
    if (!ctrlOk) {
      findings.push({
        level: 'warn',
        text: ctrl.toolCalls.length > 0
          ? '免工具控制組卻誤觸發 tool_call（中轉可能強改 tool_choice）'
          : `免工具控制組回應異常（HTTP ${ctrl.status}，回覆：「${(ctrl.text ?? '').slice(0, 40)}」）`,
      });
    }

    const score = 0.50 * turn1Score + 0.35 * turn2Score + 0.15 * ctrlScore;
    return { score: clamp(score), findings, details };
  },
};
