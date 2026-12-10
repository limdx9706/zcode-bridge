// 0.9.7：省略 mode / mode=auto 跟随会话自己的输入路由（官方 computeInputRouting 的结果，快照 inputRouting.mode）。
// 服务层用假桌面请求覆盖各分支；hub 层用受控栈（真实 hub 进程 + 夹具桌面）覆盖 codex 角色的完整 HTTP 链路。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionService, resolveSendMode } from '../lib/session-service.mjs';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const sid = 'sess_auto-1';
const ENV = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
const snapshotOf = (phase, routing, extra = {}) => ({ config: { mode: 'yolo' },
  control: { phase, activeWorks: phase === 'running' ? [{ kind: 'primaryTurn', foregroundExecutionId: 'exec-1' }] : [] },
  pendingInteractions: [], queue: { items: [], autoDrain: true }, inputRouting: { mode: routing }, ...extra });
const QUESTION = { interactionId: 'it-auto', kind: 'userInput', anchorRowId: null, createdAt: 1,
  payload: { kind: 'userInput', prompt: '是否继续？', freeText: false, options: [{ optionId: 'yes', label: '继续' }] } };

/** 假桌面：detail 返回给定快照；send 记录请求体（steer 是桌面的原生插话模式） */
const fakeDesktop = (snapshot, { rejectSend = null } = {}) => {
  const calls = [];
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'detail') return { snapshot };
    if (request.action === 'send') {
      if (rejectSend) throw new Error(rejectSend);
      return { commandId: request.body.id, status: 'accepted',
        result: { delivery: request.body.mode === 'steer' ? 'guide' : request.body.mode, inputId: 'input-auto' } };
    }
    return {};
  } });
  return { service, sends: () => calls.filter(call => call.action === 'send'),
    detaches: () => calls.filter(call => call.action === 'detach').length };
};
const send = (service, args) => service.send(ENV, { session_id: sid, wait_seconds: 0, ...args });
// hub 直接调 submitSend（hold_queued 的 held 回执只在提交层返回）
const submit = (service, args) => service.submitSend(ENV, { session_id: sid, ...args });

test('auto 解析：引导→guide、队列→queue、其余→send；等回答按 send 提交；显式 mode 原样', () => {
  assert.equal(resolveSendMode(undefined, snapshotOf('running', 'guide')), 'guide');
  assert.equal(resolveSendMode('auto', snapshotOf('running', 'enqueue')), 'queue');
  assert.equal(resolveSendMode(undefined, snapshotOf('completedSuccess', 'startNow')), 'send');
  assert.equal(resolveSendMode(undefined, snapshotOf('completedSuccess', 'choice')), 'send');
  assert.equal(resolveSendMode('auto', null), 'send', '读不到快照：按 send，由桌面裁决');
  assert.equal(resolveSendMode(undefined, { config: { mode: 'yolo' } }), 'send', '快照不带路由字段：按 send');
  assert.equal(resolveSendMode(undefined, snapshotOf('running', 'enqueue', { pendingInteractions: [QUESTION] })), 'send');
  for (const mode of ['send', 'queue', 'guide']) {
    assert.equal(resolveSendMode(mode, snapshotOf('running', 'guide')), mode);
    assert.equal(resolveSendMode(mode, null), mode);
  }
});

test('auto：运行中且会话设为引导 → 桌面原生插话，回执带实际投递方式与会话路由', async () => {
  const desktop = fakeDesktop(snapshotOf('running', 'guide'));
  const result = await send(desktop.service, { text: '插话' });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
  assert.equal(desktop.sends().length, 1);
  assert.equal(desktop.sends()[0].body.mode, 'steer');
  assert.equal(result.mode, 'guide');
  assert.equal(result.routing, 'guide');
  assert.equal(desktop.detaches(), 1, '发送后释放附着');
});

test('auto：运行中且会话设为队列 → queue；空闲 → 立即发送', async () => {
  const queued = fakeDesktop(snapshotOf('running', 'enqueue'));
  const queuedResult = await send(queued.service, { text: '排队' });
  assert.equal(queuedResult.ok, true);
  assert.equal(queued.sends()[0].body.mode, 'queue');
  assert.equal(queuedResult.mode, 'queue');
  assert.equal(queuedResult.routing, 'enqueue');

  const idle = fakeDesktop(snapshotOf('completedSuccess', 'startNow'));
  const idleResult = await send(idle.service, { text: '立即发送' });
  assert.equal(idleResult.ok, true);
  assert.equal(idle.sends()[0].body.mode, 'send');
  assert.equal(idleResult.mode, 'send');
  assert.equal(idleResult.routing, 'startNow');
});

test('显式 mode 不跟随路由：运行中 send 仍原样提交，回执不带 routing', async () => {
  const desktop = fakeDesktop(snapshotOf('running', 'guide'));
  const result = await send(desktop.service, { text: '显式发送', mode: 'send' });
  assert.equal(result.ok, true);
  assert.equal(desktop.sends()[0].body.mode, 'send');
  assert.equal(result.mode, 'send');
  assert.equal('routing' in result, false);
});

test('auto：会话在等交互回答 → awaiting-input 与 pending 列表，不排队', async () => {
  const desktop = fakeDesktop(snapshotOf('running', 'enqueue', { pendingInteractions: [QUESTION] }),
    { rejectSend: 'Native session is busy or awaiting input' });
  const result = await send(desktop.service, { text: '继续' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'awaiting-input');
  assert.equal(result.pending[0].interactionId, 'it-auto');
  assert.equal(desktop.sends()[0].body.mode, 'send');
});

test('auto：桌面队列里还有未发出的输入 → desktop-queue-pending，不向桌面发送', async () => {
  const stuck = fakeDesktop(snapshotOf('completedSuccess', 'startNow', {
    queue: { items: [{ sourceCommandId: 'cmd-old', kind: 'sendText' }], autoDrain: true } }));
  const stuckResult = await send(stuck.service, { text: '下一条' });
  assert.equal(stuckResult.ok, false);
  assert.equal(stuckResult.error, 'desktop-queue-pending');
  assert.equal(stuckResult.queue.count, 1);
  assert.match(stuckResult.message, /还有 1 条排队输入未发出/);
  assert.match(stuckResult.hint, /立即/);
  assert.equal(stuck.sends().length, 0);
  assert.equal(stuck.detaches(), 1);

  // 队列已暂停（官方 choice：先选清空或保留）
  const held = fakeDesktop(snapshotOf('completedSuccess', 'choice', {
    queue: { items: [{ sourceCommandId: 'cmd-old', kind: 'sendText' }], autoDrain: false, pauseReason: 'stopped' } }));
  const heldResult = await send(held.service, { text: '下一条' });
  assert.equal(heldResult.error, 'desktop-queue-pending');
  assert.match(heldResult.message, /已暂停/);
  assert.equal(held.sends().length, 0);
});

test('hub 排队交接（hold_queued）：跟随路由落到 queue 时不向桌面发送，回执 held；引导插话与显式 queue 照常投递', async () => {
  const queued = fakeDesktop(snapshotOf('running', 'enqueue'));
  const held = await submit(queued.service, { text: '排队', hold_queued: true });
  assert.equal(held.ok, true);
  assert.equal(held.held, true);
  assert.equal(held.mode, 'queue');
  assert.equal(held.routing, 'enqueue');
  assert.equal(queued.sends().length, 0, '不向桌面发送');
  assert.equal(queued.detaches(), 1, '释放附着');

  const steering = fakeDesktop(snapshotOf('running', 'guide'));
  const steered = await submit(steering.service, { text: '插话', hold_queued: true });
  assert.equal(steered.ok, true);
  assert.equal(steered.held, undefined);
  assert.equal(steering.sends()[0].body.mode, 'steer');

  const explicit = fakeDesktop(snapshotOf('running', 'enqueue'));
  const delivered = await submit(explicit.service, { text: '显式排队', mode: 'queue', hold_queued: true });
  assert.equal(delivered.ok, true);
  assert.equal(delivered.held, undefined);
  assert.equal(explicit.sends()[0].body.mode, 'queue');
});


test('auto：运行中且队列模式，桌面队列未清时不交接 hub 排队——同样回 desktop-queue-pending', async () => {
  const desktop = fakeDesktop(snapshotOf('running', 'enqueue', {
    queue: { items: [{ sourceCommandId: 'cmd-old', kind: 'sendText' }], autoDrain: true } }));
  const result = await submit(desktop.service, { text: '下一条', hold_queued: true });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'desktop-queue-pending');
  assert.equal(desktop.sends().length, 0);
});

// ---------- hub 链路（受控栈：真实 hub 进程 + 夹具桌面；夹具运行中 inputRouting=guide）----------
const SESSION = 'sess_fixture-a';
const post = (baseUrl, path, token, body, timeoutMs = 90_000) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(timeoutMs),
}).then(res => res.json());
const startStack = () => startControlledStack({
  channelsFactory: ({ state }) => createFixtureChannels({ state }),
  hubEnv: { ZCODE_HUB_DEFER_FLUSH_MS: '300' },
});
const sendsOf = (stack, text) => stack.state.commands
  .filter(envelope => envelope?.type === 'sendText' && envelope.payload?.text === text);
const SEND_PATH = '/v1/sessions/' + SESSION + '/send';

test('hub：运行中（会话=引导）省略 mode → 插话直达桌面，不经 hub 排队；state 暴露路由与设置', async () => {
  const stack = await startStack();
  try {
    stack.state.setPhase(SESSION, 'running');
    stack.state.updateState(SESSION, { inputRouting: { mode: 'guide' } });
    const state = await post(stack.baseUrl, '/v1/sessions/' + SESSION + '/state', stack.tokens.codex, {});
    assert.equal(state.ok, true, JSON.stringify(state).slice(0, 300));
    assert.equal(state.inputRouting, 'guide');
    assert.equal(state.followupMode, 'queue');

    const send = await post(stack.baseUrl, SEND_PATH, stack.tokens.codex, { text: 'AUTO_插话', wait_seconds: 0 });
    assert.equal(send.ok, true, JSON.stringify(send).slice(0, 300));
    assert.equal(send.mode, 'guide');
    assert.equal(send.routing, 'guide');
    assert.equal(send.delivery, 'guide');
    const sent = sendsOf(stack, 'AUTO_插话');
    assert.equal(sent.length, 1, '恰好送达一次');
    assert.equal(sent[0].payload.requestedDelivery, 'guide');
  } finally { await stack.stop(); }
});

test('hub：运行中（会话=队列）mode=auto → 由 hub 排队；空闲后发出一次', async () => {
  const stack = await startStack();
  try {
    stack.state.setPhase(SESSION, 'running');
    stack.state.updateState(SESSION, { inputRouting: { mode: 'enqueue' } });
    const send = await post(stack.baseUrl, SEND_PATH, stack.tokens.codex, { text: 'AUTO_排队', mode: 'auto', wait_seconds: 0 });
    assert.equal(send.ok, true, JSON.stringify(send).slice(0, 300));
    assert.equal(send.delivery, 'deferred');
    assert.equal(send.mode, 'queue');
    assert.equal(send.routing, 'enqueue');
    assert.equal(sendsOf(stack, 'AUTO_排队').length, 0, '排队期间不向桌面发送');

    stack.state.setPhase(SESSION, 'completedSuccess');
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 40_000 });
    assert.equal(done.status, 'completed', JSON.stringify(done).slice(0, 300));
    assert.match(done.result.text, /已收到并处理/);
    const sent = sendsOf(stack, 'AUTO_排队');
    assert.equal(sent.length, 1, '恰好发出一次');
    assert.equal(sent[0].payload.requestedDelivery, 'startNow');
  } finally { await stack.stop(); }
});

test('hub：空闲时省略 mode → 立即发送', async () => {
  const stack = await startStack();
  try {
    const send = await post(stack.baseUrl, SEND_PATH, stack.tokens.codex, { text: 'AUTO_空闲', wait_seconds: 0 });
    assert.equal(send.ok, true, JSON.stringify(send).slice(0, 300));
    assert.equal(send.mode, 'send');
    assert.equal(send.routing, 'startNow');
    assert.equal(send.delivery, 'startNow');
    assert.equal(sendsOf(stack, 'AUTO_空闲').length, 1);
  } finally { await stack.stop(); }
});

test('hub：会话在等交互回答时省略 mode → awaiting-input，不排队', async () => {
  const stack = await startStack();
  try {
    stack.state.setPhase(SESSION, 'running');
    stack.state.addInteraction(SESSION, { interactionId: 'it-auto-hub', kind: 'userInput', anchorRowId: null, createdAt: Date.now(),
      payload: { kind: 'userInput', prompt: '是否继续？', freeText: false, options: [{ optionId: 'yes', label: '继续' }] } });
    const send = await post(stack.baseUrl, SEND_PATH, stack.tokens.codex, { text: 'AUTO_继续', wait_seconds: 0 });
    assert.equal(send.ok, false, JSON.stringify(send).slice(0, 300));
    assert.equal(send.error, 'awaiting-input');
    assert.equal(send.pending[0].interactionId, 'it-auto-hub');
    assert.equal(sendsOf(stack, 'AUTO_继续').length, 0);
  } finally { await stack.stop(); }
});
