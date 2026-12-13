// R30（0.11.4）：挂等中的会话订阅不再被闲置回收 + 运行时退出后的订阅重建。
// 受控栈把闲置阈值/扫描间隔调到 1–2s（ZCODE_WAIT_FEED_IDLE_MS / ZCODE_WAIT_SWEEP_MS），
// 复现「终结事件发生在挂等开始 60 秒（此处 1.5 秒）之后」的生产时序：
//   验收①  等待开始经过 3+ 回收周期后运行时退出 → 同片 ≤15s cancelled + runtime-interrupted（带退出码）
//   验收②  同样时序的正常完成（前台收口 / 后台任务结束）→ 同片 ≤15s completed
//   验收③  挂等跨越多个回收周期：上游订阅不被回收（订阅 id 不变、引用不重建），静默期间读取为 0
//   验收④  等待结束（超时/abort/正常返回）后在用计数归零，闲置满阈值被回收（上游订阅释放）
//   验收⑤  句柄 dispose 后 healthy()=false、view()=null、waitForChange() 立即返回（单元，真实 broker）
// 单元另覆盖：读取持续抛错结束等待后在用计数归零并被回收；运行时退出 → 投影失权 + 重发 subscribe。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createExecutionWait } from '../lib/execution-wait.mjs';
import { createHubWaitEngine } from '../hub/hub-wait-engine.mjs';
import { createSubscriptionBroker } from '../hub/subscription-broker.mjs';
import { feedViewOf } from '../lib/session-service.mjs';

const SESSION = 'sess_fixture-a';
const WORKSPACE = '/tmp/fixture-workspace';
// 阈值 1.5s + 扫描 1s：等待开始后睡 4.5s 即跨越 ≥3 个回收周期（修复前此窗口内订阅必被回收）。
const LEASE_ENV = { ZCODE_WAIT_FEED_IDLE_MS: '1500', ZCODE_WAIT_SWEEP_MS: '1000' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const post = (baseUrl, path, token, body, { timeoutMs = 60_000, signal = null } = {}) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: signal ?? AbortSignal.timeout(timeoutMs),
}).then(res => res.json());

const getOperation = (stack, operationId) => fetch(`${stack.baseUrl}/v1/operations/${operationId}`, {
  headers: { authorization: `Bearer ${stack.tokens.codex}` },
}).then(r => r.json());

const observe = stack => fetch(`${stack.baseUrl}/v1/admin/observe`, {
  headers: { authorization: `Bearer ${stack.tokens.admin}` },
}).then(r => r.json());

const conversationRow = (report, sessionId = SESSION) =>
  (report.subscriptions ?? []).find(row => row.topic === `conversation/${sessionId}`) ?? null;
const countsSnapshot = stack => JSON.stringify(stack.state.actionCounts ?? {});

/** 追加一条「流式进行中」的助手消息（无 completed 时间——生产中断形态的最后输出）。 */
const appendPartialOutput = (stack, text) => {
  const messages = stack.state.sessionMessages[SESSION];
  const userId = [...messages].reverse().find(m => m?.info?.role === 'user')?.info?.messageId ?? null;
  messages.push({
    info: { messageId: `m-r30-${messages.length + 1}`, role: 'assistant',
      time: { created: Date.now() }, parentMessageId: userId },
    parts: [{ type: 'text', text }],
  });
};

/** 发送后等用户行落历史，再切运行中（会话空闲时 send 才被受理——与生产一致）。 */
async function sendThenRun(stack, text) {
  const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
    { text, mode: 'send', wait_seconds: 0 });
  assert.equal(send.ok, true, JSON.stringify(send).slice(0, 200));
  await sleep(900);
  stack.state.setPhase(SESSION, 'running');
  return send;
}

test('R30 验收①：等待跨 3+ 回收周期后运行时退出 → 同片 ≤15s cancelled + runtime-interrupted（带退出码）', async () => {
  const stack = await startControlledStack({ hubEnv: LEASE_ENV });
  try {
    stack.state.holdReply = true; // 回合停在输出流进行中（用户行已落、回复永不完成）
    const send = await sendThenRun(stack, 'QA_R30_晚退出中断');
    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30_000 });
    await sleep(1200); // 订阅建立、驱动挂等（投影=运行中）
    appendPartialOutput(stack, '中断前已流出的部分输出…');
    await sleep(4500); // ≥3 个回收周期——修复前订阅在这里被闲置回收、投影冻结到预算耗尽

    const killedAt = Date.now();
    stack.state.exitRuntime(WORKSPACE, { exitCode: 137, signal: 'SIGKILL', cause: 'r30-kill' });
    const receipt = await waitPromise;
    const elapsed = Date.now() - killedAt;
    assert.equal(receipt.status, 'cancelled', `应判 cancelled：${JSON.stringify(receipt).slice(0, 300)}`);
    assert.ok(elapsed < 15_000, `中断判定应 ≤15s（实际 ${elapsed}ms）`);
    assert.equal(receipt.last_error?.code, 'runtime-interrupted',
      `取消应带中断原因：${JSON.stringify(receipt.last_error ?? null)}`);
    assert.equal(receipt.last_error?.exitCode, 137);
    assert.equal(receipt.last_error?.cause, 'r30-kill');
    assert.ok(receipt.result?.text?.includes('中断前已流出的部分输出…'),
      `回执应带中断时点前的最后输出：${JSON.stringify(receipt.result ?? null).slice(0, 200)}`);
  } finally { await stack.stop(); }
});

test('R30 验收②a：同样时序的前台正常完成 → 同片 ≤15s completed', async () => {
  const stack = await startControlledStack({ hubEnv: LEASE_ENV });
  try {
    stack.state.replyDelayMs = 6000; // 回合输出在挂等开始 ~6s 后才收口（跨 ≥3 回收周期）
    const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text: 'QA_R30_晚完成前台', mode: 'send', wait_seconds: 0 });
    assert.equal(send.ok, true);
    await sleep(900);
    stack.state.setPhase(SESSION, 'running'); // 先切运行中：等待期投影=活任务

    const startedAt = Date.now();
    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30_000 });
    setTimeout(() => stack.state.setPhase(SESSION, 'completedSuccess'), 5500); // 前台收口
    const receipt = await waitPromise;
    const elapsed = Date.now() - startedAt;
    assert.equal(receipt.status, 'completed', `应判 completed：${JSON.stringify(receipt).slice(0, 300)}`);
    assert.ok(elapsed < 15_000, `完成判定应 ≤15s（实际 ${elapsed}ms）`);
    assert.equal(receipt.result?.text, '夹具回复：已收到并处理。');
  } finally { await stack.stop(); }
});

test('R30 验收②b：同样时序的后台任务结束 → 同片 ≤15s completed', async () => {
  const stack = await startControlledStack({
    hubEnv: { ...LEASE_ENV, ZCODE_WAIT_BACKGROUND_POLL_MS: '300' } });
  try {
    const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text: 'QA_R30_晚完成后台', mode: 'send', wait_seconds: 0 });
    assert.equal(send.ok, true);
    await sleep(400); // 前台回合先正常收口
    stack.state.setBackground(SESSION, {
      backgroundWorks: [{ workId: 'exec_r30b', kind: 'bash', title: '后台探针', status: 'running',
        startedAt: Date.now(), cancellable: true, anchorRowId: null }] });

    const startedAt = Date.now();
    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30_000 });
    await sleep(5500); // 挂到 waiting_on=background（首轮分类后）并跨 ≥3 个回收周期
    const held = await getOperation(stack, send.operation_id);
    assert.equal(held.state, 'working', `后台在途不得结算：${JSON.stringify(held).slice(0, 200)}`);
    assert.equal(held.waiting_on, 'background');

    stack.state.setBackground(SESSION, { backgroundWorks: [] }); // 后台任务结束
    const receipt = await waitPromise;
    const elapsed = Date.now() - startedAt;
    assert.equal(receipt.status, 'completed', `应判 completed：${JSON.stringify(receipt).slice(0, 300)}`);
    assert.ok(elapsed < 15_000, `完成判定应 ≤15s（实际 ${elapsed}ms）`);
  } finally { await stack.stop(); }
});

test('R30 验收③：挂等跨越多个回收周期——上游订阅不回收不重建，静默期间读取为 0', async () => {
  const stack = await startControlledStack({ hubEnv: LEASE_ENV });
  try {
    stack.state.holdReply = true;
    const send = await sendThenRun(stack, 'QA_R30_跨周期');
    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30_000 });
    await sleep(3000); // 订阅建立、挂等

    const before = await observe(stack);
    const rowBefore = conversationRow(before);
    assert.ok(rowBefore?.upstreamSubscriptionId, `订阅应在：${JSON.stringify(before.subscriptions ?? []).slice(0, 300)}`);
    assert.ok((rowBefore.refs ?? []).some(ref => String(ref).startsWith('wait:')), '等待观察者应挂在共享订阅上');
    const countsBefore = countsSnapshot(stack);

    await sleep(7000); // 7 个扫描周期 ≫ 阈值 1.5s——挂等中的订阅不被回收（修复前此处必回收重建）

    const after = await observe(stack);
    const rowAfter = conversationRow(after);
    assert.ok(rowAfter, '挂等期间订阅不得被回收');
    assert.equal(rowAfter.upstreamSubscriptionId, rowBefore.upstreamSubscriptionId,
      '不得重新订阅（上游订阅 id 不变）');
    assert.equal(countsSnapshot(stack), countsBefore, '静默期间 hub→桌面读取应为 0');

    stack.state.exitRuntime(WORKSPACE, { exitCode: 9, cause: 'r3-cleanup' });
    const receipt = await waitPromise;
    assert.equal(receipt.status, 'cancelled', `订阅仍应推事件结算：${JSON.stringify(receipt).slice(0, 200)}`);
    assert.equal(receipt.last_error?.code, 'runtime-interrupted');
  } finally { await stack.stop(); }
});

test('R30 验收④：等待结束（超时/abort/正常返回）后在用计数归零——闲置满阈值被回收', async () => {
  const stack = await startControlledStack({ hubEnv: LEASE_ENV });
  try {
    stack.state.holdReply = true;
    const send = await sendThenRun(stack, 'QA_R30_归还回收');

    // 超时片：短预算等待返回（timeout 路径归还计数）
    const timedOut = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 1500 });
    assert.equal(timedOut.status, 'working');
    assert.equal(timedOut.wait_timed_out, true);

    // abort 片：调用方断开（abort 路径归还计数）
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 800);
    await assert.rejects(
      post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
        { operation_id: send.operation_id, timeout_ms: 30_000 }, { signal: abort.signal }),
      /abort/i);

    // 正常返回片：运行时退出 → 同句柄等出终态（正常返回路径归还计数）
    stack.state.exitRuntime(WORKSPACE, { exitCode: 1, cause: 'r4-finish' });
    const receipt = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 15_000 });
    assert.equal(receipt.status, 'cancelled', JSON.stringify(receipt).slice(0, 200));

    // 条目已终态、无在用者：闲置满阈值（1.5s）+ 扫描周期（1s）后等待观察者被回收
    //（引用归零向上游退订）。上游订阅条目本身可能因 Codex 数据层的独立引用仍在（30s 空闲引用），
    // 断言只看等待引擎的 wait: 租约是否归还。
    await sleep(4000);
    const report = await observe(stack);
    const row = conversationRow(report);
    const waitRefs = (row?.refs ?? []).filter(ref => String(ref).startsWith('wait:'));
    assert.equal(waitRefs.length, 0,
      `闲置句柄应被回收（wait: 租约释放）：${JSON.stringify(row ?? null).slice(0, 300)}`);
  } finally { await stack.stop(); }
});

test('R30-4 观测面：observe.waitFeeds 带在用计数/订阅状态/帧龄；[feed] 回收与新建日志、[wait] 超时片日志', async () => {
  const stack = await startControlledStack({ hubEnv: LEASE_ENV });
  try {
    stack.state.holdReply = true;
    const send = await sendThenRun(stack, 'QA_R30_观测');

    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 1500 }); // 故意超时：验证 [wait] 超时片日志
    await sleep(2500); // 订阅建立、挂等中（在用）

    const report = await observe(stack);
    const feed = (report.waitFeeds ?? []).find(row => row.session_id === SESSION.slice(-8));
    assert.ok(feed, `observe.waitFeeds 应含本会话：${JSON.stringify(report.waitFeeds ?? []).slice(0, 300)}`);
    assert.equal(feed.in_use, 1, '挂等中的观察者在用计数为 1');
    assert.equal(feed.sub_state, 'live', '订阅健康');
    assert.ok((feed.frames ?? 0) >= 1, `已收到快照帧：${JSON.stringify(feed)}`);
    assert.equal(feed.idle_ms, 0, '在用期间不闲置');
    assert.equal(feed.disposed, false);

    const timedOut = await waitPromise;
    assert.equal(timedOut.wait_timed_out, true);
    assert.ok(stack.logs().includes('timed_out=true'),
      `[wait] 应记超时片：${stack.logs().split('\n').filter(l => l.startsWith('[wait]')).join(' | ').slice(0, 300)}`);

    // 条目终态后 sweeper 不再推进（在用真正归零）：闲置满阈值后被回收 → waitFeeds 消失 + [feed] evict 日志
    stack.state.exitRuntime(WORKSPACE, { exitCode: 1, cause: 'r4-observe-finish' });
    await sleep(4000);
    const after = await observe(stack);
    assert.equal((after.waitFeeds ?? []).some(row => row.session_id === SESSION.slice(-8)), false,
      `回收后 waitFeeds 不再列出：${JSON.stringify(after.waitFeeds ?? []).slice(0, 200)}`);
    const feedLogs = stack.logs().split('\n').filter(line => line.startsWith('[feed]'));
    assert.ok(feedLogs.some(line => /\[feed\] create /.test(line)), `应记订阅新建：${feedLogs.join(' | ').slice(0, 300)}`);
    assert.ok(feedLogs.some(line => /\[feed\] evict .*reason=idle-expired/.test(line)),
      `应记订阅回收（含原因）：${feedLogs.join(' | ').slice(0, 300)}`);
  } finally { await stack.stop(); }
});

// ---- 单元（真实 broker + 假上游通道）：失效句柄语义 / 运行时换代重建 / 读取抛错归还 ----

/** 假上游通道：call 记录方法名并回 ack；listen 返回注册器（帧源与运行时退出事件可手工投递）。 */
function makeFakeUpstream() {
  const calls = [];
  const sinks = new Map();   // event -> handler
  const listenArgs = new Map();
  let subSeq = 0;
  const channel = {
    call: async (method, args) => {
      calls.push({ method, args });
      if (method === 'helloConversationV4') return { connectionId: 'conn-r30' };
      if (method === 'subscribeConversationV4') return { ack: { subscriptionId: `sub-${++subSeq}` } };
      if (method === 'unsubscribeConversationV4') return {};
      if (method === 'resyncConversationV4') return { ack: { subscriptionId: `sub-${subSeq}`, mode: 'snapshot', logEpoch: '' } };
      throw new Error(`fake channel: 未实现的 ${method}`);
    },
    listen: (event, arg) => {
      listenArgs.set(event, arg);
      return handler => { sinks.set(event, handler); return { dispose: () => sinks.delete(event) }; };
    },
  };
  const broker = createSubscriptionBroker({
    getClient: () => ({ getChannel: () => channel }), upstreamClientId: 'r30-test-client' });
  return { broker, calls, sinks };
}

test('R30 验收⑤：句柄 dispose 后 healthy()=false、view()=null、waitForChange() 立即返回', async () => {
  const { broker, sinks } = makeFakeUpstream();
  const handle = broker.conversationFeed('sess_r30d', { workspacePath: '/w' });
  handle.observeRuntimeExit();
  await sleep(30); // 订阅建立
  sinks.get('onDynamicConversationFrame')({ topic: 'conversation/sess_r30d',
    frame: { payload: { kind: 'snapshot', snapshot: { revision: 1, logEpoch: 'e', control: {} } } } });
  assert.equal(handle.healthy(), true, 'dispose 前应健康');
  assert.ok(feedViewOf(handle), 'dispose 前投影可用');

  handle.dispose();
  assert.equal(handle.healthy(), false, 'dispose 后不得冒充健康');
  assert.equal(feedViewOf(handle), null, 'dispose 后投影应为 null');
  assert.equal(handle.rawState(), null);
  const started = Date.now();
  await handle.waitForChange();
  assert.ok(Date.now() - started < 50, 'dispose 后 waitForChange 应立即返回');
  await handle.dispose(); // 幂等：重复 dispose 不再减引用
});

test('R30-2：运行时退出 → 投影立即失权 + 重发 subscribe（新上游订阅 id，绑定新运行时）', async () => {
  const { broker, calls, sinks } = makeFakeUpstream();
  const handle = broker.conversationFeed('sess_r30r', { workspacePath: '/w' });
  handle.observeRuntimeExit();
  await sleep(30);
  const subOf = () => (broker.observeSubscriptions()
    .find(row => row.topic === 'conversation/sess_r30r') ?? null);
  const sub1 = subOf();
  assert.ok(sub1?.upstreamSubscriptionId, '首订应建立');
  const subscribesBefore = calls.filter(row => row.method === 'subscribeConversationV4').length;
  sinks.get('onDynamicConversationFrame')({ topic: 'conversation/sess_r30r',
    frame: { payload: { kind: 'snapshot', snapshot: { revision: 5, logEpoch: 'e', control: {} } } } });
  assert.equal(handle.healthy(), true);
  assert.ok(feedViewOf(handle), '退出前投影可用');

  sinks.get('onAgentRuntimeExited')({ workspaceKey: '/w', exitCode: 1, exitedAt: Date.now() });
  assert.equal(handle.healthy(), false, '退出瞬间投影失权（旧运行时订阅不再推帧）');
  assert.equal(feedViewOf(handle), null, '旧投影不得冒充权威');

  await sleep(120); // healthy() 的自动恢复触发 refresh：释放旧租约 + 重发 subscribe
  const sub2 = subOf();
  const subscribesAfter = calls.filter(row => row.method === 'subscribeConversationV4').length;
  assert.ok(sub2?.upstreamSubscriptionId, '重订后订阅应在');
  assert.notEqual(sub2.upstreamSubscriptionId, sub1.upstreamSubscriptionId, '必须是新上游订阅');
  assert.equal(subscribesAfter, subscribesBefore + 1, '恰好多发一次 subscribe');
  assert.equal(handle.healthy(), true, '重订完成恢复健康');
  sinks.get('onDynamicConversationFrame')({ topic: 'conversation/sess_r30r',
    frame: { payload: { kind: 'snapshot', snapshot: { revision: 6, logEpoch: 'e', control: {} } } } });
  assert.ok(feedViewOf(handle), '新运行时的快照恢复投影');
  assert.equal(handle.lastRuntimeExit()?.exitCode, 1, '退出事件仍可读（在用等待按事件结算的依据）');
});

test('R30-1：读取抛错结束等待后计数归还（后续等待照常结算）；终态后闲置满阈值被回收', { timeout: 20_000 }, async () => {
  process.env.ZCODE_WAIT_FEED_IDLE_MS = '50';
  try {
    const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 10, pollMaxMs: 20 });
    const disposed = [];
    let lastHandle = null;
    const failing = { on: true };
    const row = (id, role, text) => ({ id, role, created: 1, completed: 2, text, tools: [],
      ...(role === 'user' ? { sourceCommandId: 'cmd-r30t' } : {}) });
    const broker = {
      conversationFeed: sessionId => {
        const handle = {
          __disposed: false,
          observeRuntimeExit() {},
          healthy: () => !handle.__disposed,
          viewFresh: () => false, // 投影不可用：readState 走 service.inspect（不抛错，读取抛错在 history）
          rawState: () => null,
          status: () => ({}),
          dispose() { handle.__disposed = true; disposed.push(sessionId); },
        };
        lastHandle = handle;
        return handle;
      },
    };
    const hub = createHubWaitEngine({
      waitEngine: engine,
      service: {
        history: async () => {
          if (failing.on) throw new Error('r30：读取失败');
          return { ok: true, messages: [row('u1', 'user', '做'), row('a1', 'assistant', '完成')] };
        },
        inspect: async () => ({ running: false, phase: 'completedSuccess', lastError: null, pending: [] }),
      },
      getContextByRef: () => ({ broker, up: {
        callRead: async (_key, _priority, task) => task({}),
        call: async (_priority, task) => task({}),
      } }),
    });
    const op = hub.register({ session_id: 'sess_r30t', workspace: '/w', input_id: 'cmd-r30t', confirmed: true });

    // 读取抛错路径：连续失败 → unreachable 结束，try/finally 归还计数（句柄仍在，闲置期保留）
    failing.on = true;
    const first = await hub.wait(null, op.operation_id, { budgetMs: 900 });
    assert.equal(first.status, 'unknown', `抛错路径应结束等待：${JSON.stringify(first).slice(0, 150)}`);
    assert.equal(lastHandle.__disposed, false, '等待结束时句柄仍在（闲置期保留）');

    // 计数已归还：后续等待照常取到句柄并结算（若抛错路径泄漏计数，行为不受影响但回收被锁死）
    failing.on = false;
    const done = await hub.wait(null, op.operation_id, { budgetMs: 5000 });
    assert.equal(done.status, 'completed');

    // 条目已终态、无在用者：闲置满阈值（50ms）后被回收
    hub.startSweeper({ intervalMs: 20 });
    try { await sleep(400); } finally { hub.stopSweeper(); }
    assert.ok(disposed.includes('sess_r30t'), '在用归零 + 闲置满阈值后应被回收');
  } finally { delete process.env.ZCODE_WAIT_FEED_IDLE_MS; }
});
