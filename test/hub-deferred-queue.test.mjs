// R25-D：hub 侧排队（受控夹具场景测试：真实 hub 进程 + 夹具桌面，覆盖 HTTP / 派发器 / 等待全链路）。
// 背景：桌面队列不持久化，且会话 Goal 记录未结束时桌面不自动发出排队输入。codex 角色的 mode=queue 改由 hub 排队，
// 会话空闲后发出；手机页（phone 角色）保持桌面队列。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const post = (baseUrl, path, token, body, timeoutMs = 90_000) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(timeoutMs),
}).then(res => res.json());
const get = (baseUrl, path, token) => fetch(baseUrl + path, {
  headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
}).then(res => res.json());
const SESSION = 'sess_fixture-a';
const startStack = () => startControlledStack({
  channelsFactory: ({ state }) => createFixtureChannels({ state }),
  hubEnv: { ZCODE_HUB_DEFER_FLUSH_MS: '300' },
});
const sendsOf = (stack, ...texts) => stack.state.commands
  .filter(envelope => envelope?.type === 'sendText' && texts.includes(envelope.payload?.text));

test('R25-D：忙时 queue 由 hub 排队（桌面未收到 send）→ 空闲后发出并拿到自己的回复', async () => {
  const stack = await startStack();
  try {
    stack.state.setPhase(SESSION, 'running');
    const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text: 'R25D_排队任务一', mode: 'queue', wait_seconds: 0 });
    assert.equal(send.ok, true, JSON.stringify(send).slice(0, 300));
    assert.equal(send.delivery, 'deferred');
    assert.equal(sendsOf(stack, 'R25D_排队任务一').length, 0, '排队期间不向桌面发送');

    const held = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 1200 });
    assert.equal(held.status, 'working');
    assert.equal(held.waiting_on, 'deferred');

    stack.state.setPhase(SESSION, 'completedSuccess');
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 40_000 });
    assert.equal(done.status, 'completed', JSON.stringify(done).slice(0, 300));
    assert.match(done.result.text, /已收到并处理/);
    const sent = sendsOf(stack, 'R25D_排队任务一');
    assert.equal(sent.length, 1, '恰好发出一次');
    assert.equal(sent[0].payload.requestedDelivery, 'startNow');
    assert.equal(sent[0].commandId, send.inputId, '沿用登记时的 commandId');
  } finally { await stack.stop(); }
});

test('R25-D：同会话两个排队输入严格串行——前一个结算后才发下一个', async () => {
  const stack = await startStack();
  try {
    stack.state.setPhase(SESSION, 'running');
    const first = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text: 'R25D_串行一', mode: 'queue', wait_seconds: 0 });
    const second = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text: 'R25D_串行二', mode: 'queue', wait_seconds: 0 });
    assert.equal(first.delivery, 'deferred');
    assert.equal(second.delivery, 'deferred');
    assert.equal(sendsOf(stack, 'R25D_串行一', 'R25D_串行二').length, 0);
    // 任务面读取（GET /v1/operations/:id）与 wait 回执同源：排队位置由派发器按间隔写入
    let snapshot = null;
    for (let i = 0; i < 40 && snapshot?.queue_position !== 2; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
      snapshot = await get(stack.baseUrl, `/v1/operations/${second.operation_id}`, stack.tokens.codex);
    }
    assert.equal(snapshot.state, 'working', JSON.stringify(snapshot).slice(0, 300));
    assert.equal(snapshot.waiting_on, 'deferred');
    assert.equal(snapshot.queue_position, 2);
    const firstSnapshot = await get(stack.baseUrl, `/v1/operations/${first.operation_id}`, stack.tokens.codex);
    assert.equal(firstSnapshot.waiting_on, 'deferred');
    assert.equal(firstSnapshot.queue_position, 1);

    stack.state.setPhase(SESSION, 'completedSuccess');
    const doneFirst = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: first.operation_id, timeout_ms: 40_000 });
    assert.equal(doneFirst.status, 'completed', JSON.stringify(doneFirst).slice(0, 300));
    const doneSecond = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: second.operation_id, timeout_ms: 40_000 });
    assert.equal(doneSecond.status, 'completed', JSON.stringify(doneSecond).slice(0, 300));
    assert.deepEqual(sendsOf(stack, 'R25D_串行一', 'R25D_串行二').map(envelope => envelope.payload.text),
      ['R25D_串行一', 'R25D_串行二']);
  } finally { await stack.stop(); }
});

test('R25-D：发送时会话已空闲 → 立即按 startNow 发出（delivery=startNow）', async () => {
  const stack = await startStack();
  try {
    stack.state.setPhase(SESSION, 'completedSuccess');
    const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text: 'R25D_空闲排队', mode: 'queue', wait_seconds: 0 });
    assert.equal(send.ok, true, JSON.stringify(send).slice(0, 300));
    assert.equal(send.delivery, 'startNow');
    assert.ok(send.ack, '空闲时走桌面受理回执');
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 40_000 });
    assert.equal(done.status, 'completed', JSON.stringify(done).slice(0, 300));
    assert.equal(sendsOf(stack, 'R25D_空闲排队')[0].payload.requestedDelivery, 'startNow');
  } finally { await stack.stop(); }
});

test('R28-A：手机 REST 兼容入口（phone 角色）的 queue 与 codex 共用 hub deferred 派发器', async () => {
  const stack = await startStack();
  try {
    stack.state.setPhase(SESSION, 'running');
    const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.phone,
      { text: 'R28A_手机REST排队', mode: 'queue', wait_seconds: 0 });
    assert.equal(send.ok, true, JSON.stringify(send).slice(0, 300));
    assert.equal(send.delivery, 'deferred');
    assert.equal(send.queue_item?.source, 'phone');
    assert.equal(sendsOf(stack, 'R28A_手机REST排队').length, 0, '排队期间不向桌面发送');
    const listed = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.phone);
    assert.ok(listed.items.some(item => item.operation_id === send.operation_id));
    const cancelled = await post(stack.baseUrl, '/v1/hub-queue/cancel', stack.tokens.phone,
      { operation_id: send.operation_id, session_id: SESSION });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    stack.state.setPhase(SESSION, 'completedSuccess');
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.equal(sendsOf(stack, 'R28A_手机REST排队').length, 0, '取消后永不发出');
    const waited = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.phone,
      { operation_id: send.operation_id, timeout_ms: 3000 });
    assert.equal(waited.status, 'cancelled', JSON.stringify(waited).slice(0, 300));
  } finally { await stack.stop(); }
});

test('R25-D：hub 重启后排队输入仍在，会话空闲后照常发出（句柄与正文随盘保留）', async () => {
  const stack = await startStack();
  try {
    stack.state.setPhase(SESSION, 'running');
    const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text: 'R25D_重启后排队', mode: 'queue', wait_seconds: 0 });
    assert.equal(send.delivery, 'deferred');
    await stack.restartHub();
    assert.equal(sendsOf(stack, 'R25D_重启后排队').length, 0);
    stack.state.setPhase(SESSION, 'completedSuccess');
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 40_000 });
    assert.equal(done.status, 'completed', JSON.stringify(done).slice(0, 300));
    assert.equal(sendsOf(stack, 'R25D_重启后排队').length, 1);
  } finally { await stack.stop(); }
});

test('R28-A：跨设备/角色隔离——列表只见本目标排队项，别的目标不能取消', async () => {
  const device = (sid, mid, prefix) => ({
    sid, mid, name: `队列设备 ${prefix}`, workspacePath: `/tmp/proj-${prefix}`,
    workspaces: [{ workspacePath: `/tmp/proj-${prefix}`, label: `proj-${prefix}` }],
    channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: {
      tasks: [{ taskId: `sess_queue${prefix}-001`, title: `${prefix} 任务`, workspacePath: `/tmp/proj-${prefix}`, pinned: false, updatedAt: Date.now(), phase: 'running' }],
    } }),
  });
  const stack = await startControlledStack({ devices: [device('q-a-sid', 'q-a-mid', 'A'), device('q-b-sid', 'q-b-mid', 'B')] });
  try {
    const [a, b] = stack.devices;
    const sendOn = (target, token, text) => post(stack.baseUrl,
      `/v1/sessions/${target === a.ref ? 'sess_queueA-001' : 'sess_queueB-001'}/send?target=${encodeURIComponent(target)}`,
      token, { text, mode: 'queue', wait_seconds: 0 });
    const listed = (target, token) => get(stack.baseUrl,
      `/v1/hub-queue?target=${encodeURIComponent(target)}`, token);
    const cancelled = (target, token, operation_id) => post(stack.baseUrl,
      `/v1/hub-queue/cancel?target=${encodeURIComponent(target)}`, token,
      { operation_id, session_id: target === a.ref ? 'sess_queueA-001' : 'sess_queueB-001' });

    const fromPhone = await sendOn(a.ref, stack.tokens.phone, 'R28A_手机A排队');
    const fromCodex = await sendOn(b.ref, stack.tokens.codex, 'R28A_CodexB排队');
    assert.equal(fromPhone.delivery, 'deferred', JSON.stringify(fromPhone).slice(0, 400));
    assert.equal(fromCodex.delivery, 'deferred', JSON.stringify(fromCodex).slice(0, 400));
    assert.equal(fromPhone.queue_item.source, 'phone');
    assert.equal(fromCodex.queue_item.source, 'codex');

    const phoneA = await listed(a.ref, stack.tokens.phone);
    const codexB = await listed(b.ref, stack.tokens.codex);
    assert.deepEqual(phoneA.items.map(item => item.operation_id), [fromPhone.operation_id]);
    assert.deepEqual(codexB.items.map(item => item.operation_id), [fromCodex.operation_id]);
    assert.equal((await listed(b.ref, stack.tokens.phone)).items.length, 0, '手机看不到 codex 登记的排队项');
    const adminA = await listed(a.ref, stack.tokens.admin);
    assert.deepEqual(adminA.items.map(item => item.operation_id), [fromPhone.operation_id]);
    const adminB = await listed(b.ref, stack.tokens.admin);
    assert.deepEqual(adminB.items.map(item => item.operation_id), [fromCodex.operation_id]);

    const foreign = await cancelled(a.ref, stack.tokens.codex, fromCodex.operation_id);
    assert.equal(foreign.ok, false);
    assert.equal(foreign.error, 'operation-not-owned');
    const mismatchRole = await cancelled(b.ref, stack.tokens.phone, fromCodex.operation_id);
    assert.equal(mismatchRole.ok, false);
    assert.equal(mismatchRole.error, 'role-mismatch', '同目标跨角色取消被拒');
    const own = await cancelled(b.ref, stack.tokens.codex, fromCodex.operation_id);
    assert.equal(own.ok, true, 'codex 可取消自己登记的排队项');
    assert.equal((await listed(b.ref, stack.tokens.codex)).items.length, 0);
    assert.deepEqual((await listed(a.ref, stack.tokens.phone)).items.map(item => item.operation_id), [fromPhone.operation_id], '另一设备不受影响');
    const adminCancel = await cancelled(a.ref, stack.tokens.admin, fromPhone.operation_id);
    assert.equal(adminCancel.ok, true, 'admin 可跨角色取消');
    assert.equal((await listed(a.ref, stack.tokens.phone)).items.length, 0);
  } finally { await stack.stop(); }
});
