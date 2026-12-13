// R29-0：手机排队派发的可靠性。
// 背景（R28 验收 P0）：派发曾绕过 broker 直接按页面原参数发 V4——桌面按连接校验 envelope.clientId
// （4.2.0 zcodeAgentConnectionScope：terminal-client 连接强制 envelope.clientId === 绑定值，否则
// fault.command.clientMismatch），命令被拒收后 hub 判失败移出队列，消息无影无踪。
// 本文件覆盖：夹具 agent 的 clientId 绑定校验、瞬时失败的退避重试与对账（只执行一次）、
// 永久失败的可见性（列表 failed 项 + 原因 + 重新发送）、WS2 resend 路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';
import { openPageAgent } from './helpers/page-agent.mjs';
import { createExecutionWait } from '../lib/execution-wait.mjs';

const SESSION = 'sess_fixture-a';
const post = (baseUrl, path, token, body, timeoutMs = 90_000) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(timeoutMs),
}).then(res => res.json());
const get = (baseUrl, path, token) => fetch(baseUrl + path, {
  headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
}).then(res => res.json());
const startStack = () => startControlledStack({
  channelsFactory: ({ state }) => createFixtureChannels({ state }),
  hubEnv: { ZCODE_HUB_DEFER_FLUSH_MS: '300' },
});
const sendsOf = (stack, ...texts) => stack.state.commands
  .filter(envelope => envelope?.type === 'sendText' && texts.includes(envelope.payload?.text));
const until = async (probe, timeoutMs = 30_000, stepMs = 150) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
};

test('R29-0（引擎）：瞬时失败退避重排；失败项保留完整命令并出现在失败列表；取消失败项 = 移除', () => {
  let disk = [];
  const engine = createExecutionWait({ load: () => disk, persist: () => { disk = [...disk]; } });
  const entry = engine.register({ session_id: 'sess_a', input_id: 'cmd-r29', mode: 'queue', delivery: 'deferred',
    confirmed: true, target: 'acct::mid::sid', deferred_text: 'R29 排队',
    deferred_command: { envelope: { commandId: 'cmd-r29', payload: { text: 'R29 排队' } } }, source_role: 'phone' });
  // 退避：第一次尝试后 2s 内不重试；次数越多退避越长（2s → 4s → …，30s 封顶）
  engine.noteDeferredAttempt(entry.operation_id);
  const stored = engine.get(entry.operation_id);
  assert.equal(stored._deferAttempts, 1);
  assert.ok(stored._deferNextAt > Date.now(), '退避未到不得重试');
  assert.equal(engine.deferredRetryDue(entry.operation_id), false);
  assert.equal(engine.deferredRetryDue(entry.operation_id, stored._deferNextAt), true);
  engine.noteDeferredAttempt(entry.operation_id);
  assert.ok(engine.get(entry.operation_id)._deferNextAt > stored._deferNextAt, '退避随尝试次数增长');
  // 永久失败：终态 failed 且保留正文与完整命令（浮层可见 + 可重发）
  const failed = engine.failDeferred(entry.operation_id, { code: 'deferred-send-failed', reason_code: 'fixture_admission_rejected' });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.deferred_text, 'R29 排队', '失败项保留正文');
  assert.deepEqual(failed.deferred_command, { envelope: { commandId: 'cmd-r29', payload: { text: 'R29 排队' } } }, '失败项保留完整命令');
  assert.deepEqual(engine.failedDeferredOperationIds(), [entry.operation_id]);
  assert.deepEqual(engine.deferredOperationIds(), [], '失败项不再参与派发');
  // 取消失败项 = 从浮层移除（事实保持 failed，不二次改写终态）
  const dismissed = engine.cancelDeferred(entry.operation_id, { reason: null });
  assert.equal(dismissed.state, 'failed');
  assert.ok(dismissed.dismissed_at > 0);
  assert.deepEqual(engine.failedDeferredOperationIds(), []);
  assert.equal(engine.cancelDeferred(entry.operation_id, {}), null, '重复 dismiss 不是第二次成功');
});

test('R29-0（引擎）：重新发送把 failed 归位为可派发；working/无正文不可重发', () => {
  let disk = [];
  const engine = createExecutionWait({ load: () => disk, persist: () => { disk = [...disk]; } });
  const entry = engine.register({ session_id: 'sess_a', input_id: 'cmd-r29b', mode: 'queue', delivery: 'deferred',
    confirmed: true, target: 'acct::mid::sid', deferred_text: 'R29 重发',
    deferred_command: { envelope: { commandId: 'cmd-r29b', payload: { text: 'R29 重发' } } }, source_role: 'phone' });
  assert.equal(engine.requeueDeferred(entry.operation_id), null, 'working 态不可重发');
  engine.failDeferred(entry.operation_id, { code: 'deferred-send-failed', reason_code: 'fault.command.clientMismatch' });
  const requeued = engine.requeueDeferred(entry.operation_id);
  assert.equal(requeued.state, 'working');
  assert.equal(requeued.delivery, 'deferred');
  assert.equal(requeued.deferred_text, 'R29 重发');
  assert.equal(requeued.last_error, undefined);
  assert.ok(engine.deferredRetryDue(entry.operation_id), '重发后立即可派发');
  assert.deepEqual(engine.failedDeferredOperationIds(), []);
  assert.deepEqual(engine.deferredOperationIds(), [entry.operation_id]);
  // 重发保留尝试计数：再次失败后，重发前的对账（防重复执行）照常生效
  engine.noteDeferredAttempt(entry.operation_id);
  assert.equal(engine.get(entry.operation_id)._deferAttempts, 1);
});

test('R29-0（端到端）：手机 WS2 排队（附件+context_refs）→ 首次派发被运行时拒绝 → 退避重试 → 逐字段送达且只执行一次', async () => {
  const stack = await startStack();
  let page = null;
  try {
    stack.state.setPhase(SESSION, 'running');
    const commandId = '11111111-2222-4333-8444-555555555555';
    const payload = {
      text: 'R29A_手机WS2排队', requestedDelivery: 'queue',
      attachments: [{ id: 'att-1', name: 'a.txt', data: 'AAAA' }],
      context_refs: [{ id: 'ctx-1' }, { id: 'ctx-2' }], modelSelection: { modelId: 'glm' },
    };
    page = await openPageAgent(stack);
    const ack = await page.agent.sendConversationCommandV4({
      workspacePath: stack.devices[0].workspacePath,
      envelope: { commandId, clientId: 'client-page-r29', sessionId: SESSION, type: 'sendText', issuedAt: 1, payload },
    });
    assert.equal(ack.status, 'accepted', JSON.stringify(ack).slice(0, 200));
    assert.equal(ack.result.input.delivery, 'hub-deferred');
    assert.equal(ack.result.inputId, commandId, '原 commandId 作为 inputId 回执');

    const listed = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.phone);
    const item = listed.items.find(row => row.input_id === commandId);
    assert.ok(item, '手机列表可见自己的排队项');
    assert.equal(item.source, 'phone');
    assert.equal(item.attachments, 1);
    assert.equal(item.context_refs, 2);
    assert.equal(sendsOf(stack, 'R29A_手机WS2排队').length, 0, '排队期间不向桌面发送');

    // 首次派发：运行时未就绪（桌面回 failed + ZCODE_AGENT_RUNTIME_UNAVAILABLE）
    stack.state.failNextSendWithRuntimeUnavailable = 1;
    stack.state.setPhase(SESSION, 'completedSuccess');
    assert.ok(await until(() => stack.state.failNextSendWithRuntimeUnavailable === 0, 8000),
      '首次派发已发生（注入开关被消耗）');
    assert.equal(sendsOf(stack, 'R29A_手机WS2排队').length, 0, '运行时拒绝的输入不落命令台账、不入会话');
    const stillQueued = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.phone);
    assert.ok(stillQueued.items.some(row => row.input_id === commandId && row.state === 'working'),
      '瞬时失败后句柄仍在队列（不判失败、不丢弃）');

    // 退避后的重试：派发成功，桌面只收到一次，payload 逐字段保留
    assert.ok(await until(() => sendsOf(stack, 'R29A_手机WS2排队').length === 1, 20_000), '退避后重试成功');
    const sentEnvelope = sendsOf(stack, 'R29A_手机WS2排队')[0];
    assert.equal(sentEnvelope.commandId, commandId, '沿用登记时的 commandId');
    assert.equal(sentEnvelope.clientId, stack.state.boundClientId,
      '派发经 broker 重写 clientId（页面原 clientId 会被桌面 clientMismatch 拒收）');
    assert.deepEqual(sentEnvelope.payload, { ...payload, requestedDelivery: 'startNow' },
      'attachments/context_refs/modelSelection 逐字段原样保留，只有 requestedDelivery 改为 startNow');

    const waited = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.phone,
      { operation_id: item.operation_id, timeout_ms: 40_000 });
    assert.equal(waited.status, 'completed', JSON.stringify(waited).slice(0, 900));
    assert.match(waited.result.text, /已收到并处理/);
    const history = await post(stack.baseUrl, `/v1/sessions/${SESSION}/history`, stack.tokens.codex, { limit: 50 });
    const userRow = (history.messages ?? []).find(message =>
      message?.role === 'user' && message?.text === 'R29A_手机WS2排队');
    assert.ok(userRow, '历史里出现该输入行');
    assert.ok(userRow.sourceCommandId, '输入行带桌面对账 id（重写后的 input_id；行级 sourceCommandId 仍是原 commandId）');

    // 页面对账：同一 commandId 的台账是桌面真实 ACK（accepted）
    const query = await page.agent.queryConversationCommandsV4({ commands: [{ sessionId: SESSION, commandId }] });
    assert.equal(query.results[0].result.status, 'accepted', '台账随派发结算为 accepted');
    // 队列列表不再有该输入（已归位为等待中的句柄）
    const afterList = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.phone);
    assert.equal(afterList.items.filter(row => row.input_id === commandId).length, 0);
  } finally {
    page?.close();
    await stack.stop();
  }
});

test('R29-0（端到端）：ack 在传输层丢失 → 重试前按桌面命令台账对账归位，不重复执行，等待照常完成', async () => {
  const stack = await startStack();
  let page = null;
  try {
    stack.state.setPhase(SESSION, 'running');
    const commandId = '99999999-8888-4777-8666-555555555555';
    const payload = { text: 'R29A_回执丢失', requestedDelivery: 'queue' };
    page = await openPageAgent(stack);
    const ack = await page.agent.sendConversationCommandV4({
      workspacePath: stack.devices[0].workspacePath,
      envelope: { commandId, clientId: 'client-page-r29-lost', sessionId: SESSION, type: 'sendText', issuedAt: 1, payload },
    });
    assert.equal(ack.status, 'accepted', JSON.stringify(ack).slice(0, 200));
    const listed = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.phone);
    const item = listed.items.find(row => row.input_id === commandId);
    assert.ok(item, '排队项已登记');

    // 首次派发：桌面受理并执行，但 ack 在传输层丢失（桌面台账在受理决定时已登记 accepted）
    stack.state.dropAckForCommandIds = new Set([commandId]);
    stack.state.setPhase(SESSION, 'completedSuccess');
    assert.ok(await until(() => stack.state.dropAckForCommandIds.size === 0, 8000), '首次派发已发生');
    assert.equal(sendsOf(stack, 'R29A_回执丢失').length, 1, '桌面恰好执行一次（ack 丢失不影响桌面侧）');

    // 退避后的重试：对账命中桌面台账 → 归位（input_id 改写为桌面登记的 inputId），绝不重发
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.phone,
      { operation_id: item.operation_id, timeout_ms: 40_000 });
    assert.equal(done.status, 'completed', JSON.stringify(done).slice(0, 900));
    assert.match(done.result.text, /已收到并处理/);
    assert.equal(sendsOf(stack, 'R29A_回执丢失').length, 1, '对账归位后没有第二次执行');
    assert.ok(stack.logs().includes('reconciled-accepted'), '走的是桌面台账对账分支');
    const afterList = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.phone);
    assert.equal(afterList.items.filter(row => row.input_id === commandId).length, 0);
    // 页面对账：同一 commandId 在 hub 台账随归位回填桌面受理回执
    const query = await page.agent.queryConversationCommandsV4({ commands: [{ sessionId: SESSION, commandId }] });
    assert.equal(query.results[0].result.status, 'accepted', '台账可见桌面受理（回执虽曾丢失）');
  } finally {
    page?.close();
    await stack.stop();
  }
});

test('R29-0（端到端）：永久拒绝 → 列表 failed 项带原因、会话没有该输入 → WS2 重新发送成功且只执行一次；取消失败项 = 移除', async () => {
  const stack = await startStack();
  let page = null;
  try {
    stack.state.setPhase(SESSION, 'running');
    const text = 'R29A_永久拒绝';
    stack.state.rejectSendTexts = new Set([text]);
    const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.phone,
      { text, mode: 'queue', wait_seconds: 0 });
    assert.equal(send.delivery, 'deferred', JSON.stringify(send).slice(0, 200));
    stack.state.setPhase(SESSION, 'completedSuccess');
    const failedItem = await until(async () => {
      const listed = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.phone);
      return listed.items.find(row => row.state === 'failed') ?? null;
    }, 15_000);
    assert.ok(failedItem, '永久失败项保留在列表');
    assert.equal(failedItem.last_error?.reason_code, 'fixture_admission_rejected', '失败原因可见');
    assert.equal(failedItem.text, text);
    assert.equal(sendsOf(stack, text).length, 0, '被拒收的输入不在会话命令流里');
    const history = await post(stack.baseUrl, `/v1/sessions/${SESSION}/history`, stack.tokens.codex, { limit: 50 });
    assert.equal((history.messages ?? []).filter(message => message?.text === text).length, 0, '历史里没有该输入');
    const waited = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.phone,
      { operation_id: send.operation_id, timeout_ms: 5000 });
    assert.equal(waited.status, 'failed', JSON.stringify(waited).slice(0, 200));

    // 重新发送（WS2 phone 角色）：fixture 撤掉拒绝后原样重发，只执行一次
    stack.state.rejectSendTexts.delete(text);
    page = await openPageAgent(stack);
    page.ws.sendJson({ type: 'data', payload: { zcode_type: 'hub-queue-resend-request',
      requestId: 'resend-1', operation_id: send.operation_id, session_id: SESSION } });
    const resendReply = await page.ws.next(m => m.payload?.zcode_type === 'hub-queue-resend-response');
    assert.equal(resendReply.payload.success, true, JSON.stringify(resendReply.payload).slice(0, 200));
    assert.equal(resendReply.payload.operation_id, send.operation_id);
    const done = await until(async () => {
      const outcome = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.phone,
        { operation_id: send.operation_id, timeout_ms: 30_000 });
      return outcome.status === 'completed' ? outcome : null;
    }, 60_000);
    assert.ok(done, '重新发送后句柄完成');
    assert.match(done.result.text, /已收到并处理/);
    const sent = sendsOf(stack, text);
    assert.equal(sent.length, 1, '重发只送达一次');
    assert.equal(sent[0].payload.requestedDelivery, 'startNow');
    assert.equal(sent[0].commandId, send.inputId, '重发沿用同一 commandId');
    const afterList = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.phone);
    assert.equal(afterList.items.filter(row => row.state === 'failed').length, 0, '重发成功后失败项消失');

    // 再制造一次失败 → WS2 取消（phone 角色）= 从浮层移除
    stack.state.setPhase(SESSION, 'running');
    stack.state.rejectSendTexts.add('R29A_重发后再失败');
    const again = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.phone,
      { text: 'R29A_重发后再失败', mode: 'queue', wait_seconds: 0 });
    assert.equal(again.delivery, 'deferred', JSON.stringify(again).slice(0, 200));
    stack.state.setPhase(SESSION, 'completedSuccess');
    assert.ok(await until(async () => {
      const listed = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.admin);
      return listed.items.some(row => row.state === 'failed' && row.text === 'R29A_重发后再失败');
    }, 15_000), '第二个失败项可见');
    page.ws.sendJson({ type: 'data', payload: { zcode_type: 'hub-queue-cancel-request',
      requestId: 'dismiss-1', operation_id: again.operation_id, session_id: SESSION } });
    const dismissReply = await page.ws.next(m => m.payload?.zcode_type === 'hub-queue-cancel-response');
    assert.equal(dismissReply.payload.success, true, JSON.stringify(dismissReply.payload).slice(0, 200));
    assert.equal(dismissReply.payload.dismissed, true, '取消失败项 = 从浮层移除');
    assert.equal((await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.admin)).items
      .filter(row => row.text === 'R29A_重发后再失败').length, 0);
  } finally {
    page?.close();
    await stack.stop();
  }
});
