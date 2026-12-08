// 受控栈端到端回归（DEF-008/011）：真实 hub 子进程 + 假桌面边界 + Codex/手机令牌走 HTTP 面。
// 曾失效的形状：send 的外层任务（callFor）内 broker.sendCommand 再向同一队列入队并等待 → 自锁到
// 单任务超时，且超时后内层命令才迟到送达。此处要求：有界时间内 accepted、恰好送达一次、
// 回复按 inputId 对账、队列与台账归零。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const post = (baseUrl, path, token, body) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(45_000),
}).then(res => res.json());

async function observe(stack) {
  const res = await fetch(stack.baseUrl + '/v1/admin/observe', {
    headers: { authorization: `Bearer ${stack.tokens.admin}` },
  }).then(r => r.json());
  return res;
}

test('受控栈 wait 全链路（W01/W02/W04）：send 句柄 → operations/wait 完成 → 缓存幂等 → 未知句柄 404', async () => {
  const stack = await startControlledStack({});
  try {
    const token = stack.tokens.codex;
    // 1) wait=0 投递：返回稳定句柄（增量字段，ack 兼容）
    const send = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', token, {
      text: 'QA_等待链路', mode: 'send', wait_seconds: 0 });
    assert.equal(send.ok, true);
    assert.equal(send.ack?.status, 'accepted');
    assert.match(send.operation_id, /^op_[0-9a-f]{24}$/, `send 返回 op_ 句柄：${JSON.stringify(send).slice(0, 200)}`);

    // 2) 同句柄等待：夹具回复即时落定 → completed + 结果完整
    const wait = await post(stack.baseUrl, '/v1/operations/wait', token,
      { operation_id: send.operation_id, timeout_ms: 20000 });
    assert.equal(wait.ok, true, `wait 失败：${JSON.stringify(wait).slice(0, 200)}`);
    assert.equal(wait.status, 'completed');
    assert.equal(wait.wait_timed_out, false);
    assert.equal(wait.result?.text, '夹具回复：已收到并处理。');
    assert.equal(wait.operation.session_id, 'sess_fixture-a');

    // 3) 重复等待同一句柄：返回缓存结果，桌面侧不重投（send 命令总数不变）
    const sendsBefore = stack.state.commands.filter(envelope => envelope?.type === 'sendText').length;
    const again = await post(stack.baseUrl, '/v1/operations/wait', token, { operation_id: send.operation_id, timeout_ms: 5000 });
    assert.equal(again.status, 'completed');
    assert.equal(again.result?.text, '夹具回复：已收到并处理。');
    const sendsAfter = stack.state.commands.filter(envelope => envelope?.type === 'sendText').length;
    assert.equal(sendsAfter, sendsBefore, '重复等待不重新执行');

    // 4) 未知句柄：operation-unknown 明确报错
    const missing = await post(stack.baseUrl, '/v1/operations/wait', token, { operation_id: `op_${'0'.repeat(24)}`, timeout_ms: 500 });
    assert.equal(missing.error, 'operation-unknown');
  } finally { await stack.stop(); }
});

for (const [role, pick] of [['codex', s => s.tokens.codex], ['phone', s => s.tokens.phone]]) {
  test(`受控栈 send（${role} 角色）：不自锁、恰好送达一次、回复按 inputId 对账`, async () => {
    const stack = await startControlledStack({});
    try {
      const token = pick(stack);
      const started = Date.now();
      const send = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', token, {
        text: `QA_受控发送_${role}`, mode: 'send', wait_seconds: 10,
      });
      const elapsed = Date.now() - started;
      assert.equal(send.ok, true, `send 失败：${JSON.stringify(send)}`);
      assert.equal(send.ack?.status, 'accepted');
      assert.ok(send.ack?.result?.inputId, 'ack 带 result.inputId（4.1.2 实测形状）');
      assert.equal(send.inputId, send.ack.result.inputId, 'R10：hub 面 send 返回值带 inputId（与 direct 面和 operation.input_id 对齐）');
      assert.match(send.operation_id, /^op_[0-9a-f]{24}$/);
      assert.ok(elapsed < 30_000, `有界时间内完成（实际 ${elapsed}ms；自锁时 ≥90s）`);
      assert.equal(send.reply?.status, 'replied', `回复未对账：${JSON.stringify(send.reply)}`);
      assert.equal(send.reply?.text, '夹具回复：已收到并处理。');
      assert.equal(send.reply?.role, 'assistant');

      // 桌面侧恰好收到一次命令，正文保真
      const sent = stack.state.commands.filter(envelope => envelope?.type === 'sendText');
      assert.equal(sent.length, 1, '命令恰好送达一次（不迟到重投）');
      assert.equal(sent[0].payload?.text, `QA_受控发送_${role}`);
      assert.equal(sent[0].payload?.requestedDelivery, 'startNow');
      assert.ok(sent[0].commandId, 'envelope 带 commandId');
      assert.equal(sent[0].sessionId, 'sess_fixture-a');

      // 历史含本次回合（用户 + 助手）
      const history = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/history', token, { limit: 10 });
      assert.equal(history.ok, true);
      const messages = history.messages;
      assert.equal(messages.filter(m => m.role === 'user').length, 2);
      assert.equal(messages.at(-1)?.role, 'assistant');
      assert.equal(messages.at(-1)?.text, '夹具回复：已收到并处理。');

      // 队列排空、台账全部结算（无 pending 残留）
      await new Promise(r => setTimeout(r, 200));
      const report = await observe(stack);
      assert.equal(report.queue.queued, 0, '队列归零');
      assert.equal(report.queue.draining, false, '执行槽释放');
      assert.equal(report.ledger.pending, 0, `台账无 pending：${JSON.stringify(report.ledger)}`);
      assert.equal(report.ledger.settled, 1);
    } finally {
      await stack.stop();
    }
  });
}

test('受控栈：手机与 Codex 同时 send 同一会话，两条命令各自送达且互不对串', async () => {
  const stack = await startControlledStack({});
  try {
    stack.state.replyDelayMs = 0;
    const [byPhone, byCodex] = await Promise.all([
      post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', stack.tokens.phone, { text: 'QA_并发_手机', mode: 'send' }),
      post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', stack.tokens.codex, { text: 'QA_并发_Codex', mode: 'send' }),
    ]);
    assert.equal(byPhone.ok, true, JSON.stringify(byPhone));
    assert.equal(byCodex.ok, true, JSON.stringify(byCodex));
    assert.notEqual(byPhone.ack.result.inputId, byCodex.ack.result.inputId, '两次输入各自独立的 inputId');
    const texts = stack.state.commands.filter(e => e?.type === 'sendText').map(e => e.payload.text).sort();
    assert.deepEqual(texts, ['QA_并发_Codex', 'QA_并发_手机'], '两条命令各送达一次');
    const history = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/history', stack.tokens.codex, { limit: 20, full: true });
    const users = history.messages.filter(m => m.info?.role === 'user');
    assert.equal(users.length, 3, '历史含全部用户输入（初始 1 + 两次发送）');
    const ids = users.slice(-2).map(m => m.info.metadata?.inputIntent?.sourceCommandId).sort();
    assert.deepEqual(ids, [byPhone.ack.result.inputId, byCodex.ack.result.inputId].sort(), 'inputId 与历史消息一一对应');
  } finally {
    await stack.stop();
  }
});
