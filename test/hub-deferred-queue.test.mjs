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

test('R25-D：手机页（phone 角色）的 queue 保持桌面队列语义，不经 hub 排队', async () => {
  const stack = await startStack();
  try {
    stack.state.setPhase(SESSION, 'running');
    const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.phone,
      { text: 'R25D_手机排队', mode: 'queue', wait_seconds: 0 });
    assert.equal(send.ok, true, JSON.stringify(send).slice(0, 300));
    assert.equal(send.delivery, 'queue');
    assert.equal(send.ack?.result?.input?.delivery ?? send.ack?.result?.delivery, 'queue');
    assert.equal(sendsOf(stack, 'R25D_手机排队').length, 1, '手机排队输入直接进桌面队列');
    stack.state.setPhase(SESSION, 'completedSuccess');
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
