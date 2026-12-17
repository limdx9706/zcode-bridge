// hub 面等待引擎接线测试（R11 hub 面残留修复）：readState 必须把剩余预算透传 service.inspect。
// 评审要求：用单元测试直接断言 service.inspect 收到的 budgetMs 参数（受控夹具无 detail 处理器，
// 端到端测不到这条路径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait } from '../lib/execution-wait.mjs';
import { createHubWaitEngine } from '../hub/hub-wait-engine.mjs';
import { createSubscriptionBroker } from '../hub/subscription-broker.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });

/** hub 引擎 + 可注入的 service 桩：inspect 记录收到的 budgetMs；history 行可定制、可慢。 */
function makeHub({ historyDelayMs = 0 } = {}) {
  const inspected = [];
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 20, pollMaxMs: 40 });
  const fakeEnv = {};
  const hubEngine = createHubWaitEngine({
    waitEngine: engine,
    service: {
      history: async (_env, args) => {
        if (historyDelayMs) await sleep(historyDelayMs);
        return { ok: true, messages: [
          row('u1', 'user', '做', { sourceCommandId: 'cmd-hub' }),
          row('a1', 'assistant', 'hub 面结果', { completed: 2 }),
        ], session: { sessionId: args.session_id } };
      },
      inspect: async (_env, args) => {
        inspected.push({ budgetMs: args.budgetMs ?? null, sessionId: args.session_id });
        return { running: false, phase: null, lastError: null, pending: [] };
      },
    },
    getContextByRef: () => ({ up: {
      callRead: async (_key, _priority, task) => task(fakeEnv),
      call: async (_priority, task) => task(fakeEnv),
    } }),
  });
  return { hubEngine, inspected };
}

test('R11 hub 面：readState 把剩余预算透传 service.inspect（budgetMs ∈ (0, 预算]），正常结算', async () => {
  const { hubEngine, inspected } = makeHub();
  const op = hubEngine.register({ session_id: 'sess_hub_r11', workspace: '/w', input_id: 'cmd-hub', confirmed: true });
  const out = await hubEngine.wait(null, op.operation_id, { budgetMs: 3000 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, 'hub 面结果');
  assert.ok(inspected.length >= 1, 'readState 走到了 service.inspect');
  const budgets = inspected.map(row => row.budgetMs);
  assert.ok(budgets.every(b => Number.isInteger(b) && b > 0 && b <= 3000),
    `hub 面必须把预算（≤ wait 预算 3000）透传给 inspect：实际 ${JSON.stringify(budgets)}`);
});

test('R11 hub 面：readHistory 慢（1.5s）耗尽预算 → working+timed_out 且 elapsed≈预算（不撑爆）', async () => {
  const { hubEngine, inspected } = makeHub({ historyDelayMs: 1500 });
  const op = hubEngine.register({ session_id: 'sess_hub_slow', workspace: '/w', input_id: 'cmd-slow', confirmed: true });
  const budget = 2000;
  const startedAt = Date.now();
  const out = await hubEngine.wait(null, op.operation_id, { budgetMs: budget });
  const elapsed = Date.now() - startedAt;
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, true);
  assert.ok(elapsed < budget + 800, `elapsed 应≈预算（实际 ${elapsed}ms vs ${budget}ms；无界时 readHistory 1.5s/次 + classify 会明显超出）`);
  // classify 若被调用，其 readState 预算不得超出剩余（≤ 预算）
  assert.ok(inspected.every(b => b === null || b <= budget),
    `classify 的 readState 预算不得超出剩余：${JSON.stringify(inspected)}`);
});

test('R21 等待读取按任务下发上限：history 20s；状态读取 = 本轮预算 + 5s（放弃的读取不占执行位到 90s）', async () => {
  const calls = [];
  const engine = createExecutionWait({ load: () => [], persist: () => {} });
  const hubEngine = createHubWaitEngine({
    waitEngine: engine,
    service: {
      history: async () => ({ ok: true, messages: [
        row('u1', 'user', '做', { sourceCommandId: 'cmd-r21' }),
        row('a1', 'assistant', 'hub 面结果', { completed: 2 }),
      ], session: { sessionId: 'sess_hub_r21' } }),
      inspect: async () => ({ running: false, phase: null, lastError: null, pending: [] }),
    },
    getContextByRef: () => ({ up: {
      callRead: async (_key, _priority, task, options) => { calls.push({ kind: 'history', options }); return task({}); },
      call: async (_priority, task, options) => { calls.push({ kind: 'state', options }); return task({}); },
    } }),
  });
  const op = hubEngine.register({ session_id: 'sess_hub_r21', workspace: '/w', input_id: 'cmd-r21', confirmed: true });
  const out = await hubEngine.wait(null, op.operation_id, { budgetMs: 8000 });
  assert.equal(out.status, 'completed');
  assert.ok(calls.some(c => c.kind === 'history' && c.options?.timeoutMs === 20000), 'history 任务上限 20s');
  const stateTimeouts = calls.filter(c => c.kind === 'state').map(c => c.options?.timeoutMs);
  assert.ok(stateTimeouts.length > 0 && stateTimeouts.every(ms => ms > 5000 && ms <= 20000),
    `状态读取上限 = 预算 + 5s，且不超过 20s：${JSON.stringify(stateTimeouts)}`);
});

test('P3 无 waiter：sweeper 把 working 操作推进到终态并落盘（persist 收到终态条目）', async () => {
  const persisted = [];
  const engine = createExecutionWait({
    load: () => [], persist: entries => persisted.push(entries), pollStartMs: 20, pollMaxMs: 40 });
  const fakeEnv = {};
  const hubEngine = createHubWaitEngine({
    waitEngine: engine,
    service: {
      history: async () => ({ ok: true, messages: [
        row('u1', 'user', '做', { sourceCommandId: 'cmd-p3' }),
        row('a1', 'assistant', 'hub 面结果', { completed: 2 }),
      ], session: { sessionId: 'sess_hub_p3' } }),
      inspect: async () => ({ running: false, phase: null, lastError: null, pending: [] }),
    },
    getContextByRef: () => ({ up: {
      callRead: async (_key, _priority, task) => task(fakeEnv),
      call: async (_priority, task) => task(fakeEnv),
    } }),
  });
  const op = hubEngine.register({ session_id: 'sess_hub_p3', workspace: '/w', input_id: 'cmd-p3', confirmed: true });
  const stop = hubEngine.startSweeper({ intervalMs: 30, chunkMs: 500 });
  try {
    // 关键：全程不调用 wait——推进完全由 sweeper 承担
    const deadline = Date.now() + 3000;
    let entry = null;
    while (Date.now() < deadline) {
      entry = engine.get(op.operation_id);
      if (entry.state !== 'working') break;
      await sleep(30);
    }
    assert.equal(entry.state, 'completed', `无 waiter 也应推进到终态：${JSON.stringify(entry)}`);
    assert.equal(entry.result.text, 'hub 面结果');
    const persistedEntry = persisted.flat().find(e => e.operation_id === op.operation_id);
    assert.ok(persistedEntry, '至少落盘一次');
    assert.equal(persistedEntry.state, 'completed', '终态必须落盘（重启后按原句柄直读结论）');
    assert.equal(persistedEntry.result.text, 'hub 面结果');
    // R13 验收：sweeper 推进到终态后，wait 必须从缓存秒回（≤500ms），不得重新驱动
    const cacheStartedAt = Date.now();
    const cached = await hubEngine.wait(null, op.operation_id, { budgetMs: 5000 });
    const cacheElapsed = Date.now() - cacheStartedAt;
    assert.equal(cached.status, 'completed');
    assert.equal(cached.result.text, 'hub 面结果');
    assert.ok(cacheElapsed <= 500, `缓存命中应秒回（实际 ${cacheElapsed}ms）`);
  } finally { stop(); }
});

test('R14 sweeper chunk 覆盖真实时延：readHistory/readState 各 1.2s（不传 chunkMs 用默认 30000）→ 推进到终态，推进后 wait 秒回', async () => {
  const persisted = [];
  const engine = createExecutionWait({
    load: () => [], persist: entries => persisted.push(entries), pollStartMs: 100, pollMaxMs: 200 });
  const fakeEnv = {};
  const hubEngine = createHubWaitEngine({
    waitEngine: engine,
    service: {
      // 模拟真实桌面：一轮读取 + 一次权威分类 ≈ 2.6s+（> 旧默认 chunk 2500，容不下完整一轮）
      history: async () => { await sleep(1200); return { ok: true, messages: [
        row('u1', 'user', '做', { sourceCommandId: 'cmd-r13sw' }),
        row('a1', 'assistant', '真实时延下的结果', { completed: 2 }),
      ], session: { sessionId: 'sess_hub_r13sw' } }; },
      inspect: async () => { await sleep(1200); return { running: false, phase: null, lastError: null, pending: [] }; },
    },
    getContextByRef: () => ({ up: {
      callRead: async (_key, _priority, task) => task(fakeEnv),
      call: async (_priority, task) => task(fakeEnv),
    } }),
  });
  const op = hubEngine.register({ session_id: 'sess_hub_r13sw', workspace: '/w', input_id: 'cmd-r13sw', confirmed: true });
  // 关键：不传 chunkMs——断言默认值容得下一轮完整读取+分类（修复前 2500 永远切在半截）
  const stop = hubEngine.startSweeper({ intervalMs: 50 });
  try {
    const deadline = Date.now() + 12000;
    let entry = null;
    while (Date.now() < deadline) {
      entry = engine.get(op.operation_id);
      if (entry.state !== 'working') break;
      await sleep(100);
    }
    assert.equal(entry.state, 'completed', `默认 chunk 应覆盖一轮真实时延读取：${JSON.stringify(entry)}`);
    assert.equal(entry.result.text, '真实时延下的结果');
    assert.equal(engine.get(op.operation_id).verdict_source, undefined, '慢 readState 在 cap 内完成 → 权威判据，非兜底');
    const cacheStartedAt = Date.now();
    const cached = await hubEngine.wait(null, op.operation_id, { budgetMs: 5000 });
    assert.equal(cached.status, 'completed');
    assert.ok(Date.now() - cacheStartedAt <= 500, `推进完成后 wait 应秒回缓存（实际 ${Date.now() - cacheStartedAt}ms）`);
  } finally { stop(); }
});

test('P3 stopSweeper：停止后不再推进（读取次数不再增长）', async () => {
  let historyReads = 0;
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 30, pollMaxMs: 60 });
  const fakeEnv = {};
  const hubEngine = createHubWaitEngine({
    waitEngine: engine,
    service: {
      history: async () => { historyReads += 1; return { ok: true, messages: [
        { kind: 'turnHeader', state: 'running', id: 'th' },
        row('u1', 'user', '长任务', { sourceCommandId: 'cmd-p3s' }),
        row('a1', 'assistant', '阶段性输出', { completed: 2 })], session: { sessionId: 'sess_hub_p3s' } }; },
      inspect: async () => new Promise(() => {}), // 权威读取挂起：永不出结果
    },
    getContextByRef: () => ({ up: {
      callRead: async (_key, _priority, task) => task(fakeEnv),
      call: async (_priority, task) => task(fakeEnv),
    } }),
  });
  hubEngine.register({ session_id: 'sess_hub_p3s', workspace: '/w', input_id: 'cmd-p3s', confirmed: true });
  const stop = hubEngine.startSweeper({ intervalMs: 40, chunkMs: 150 });
  await sleep(400);
  stop();
  await sleep(500); // 排干可能仍在飞的一个分片（chunkMs=150）
  const at = historyReads;
  await sleep(300);
  assert.equal(historyReads, at, 'stopSweeper 后不再有任何读取/推进');
  hubEngine.stopSweeper(); // 幂等：重复停止不抛
});

test('P3 waitSweepIntervalMs：默认 5000；ZCODE_WAIT_SWEEP_MS 整数生效；非法回退', async () => {
  const { waitSweepIntervalMs } = await import('../lib/execution-wait.mjs');
  const previous = process.env.ZCODE_WAIT_SWEEP_MS;
  try {
    delete process.env.ZCODE_WAIT_SWEEP_MS;
    assert.equal(waitSweepIntervalMs(), 5000);
    process.env.ZCODE_WAIT_SWEEP_MS = '250';
    assert.equal(waitSweepIntervalMs(), 250);
    process.env.ZCODE_WAIT_SWEEP_MS = 'abc';
    assert.equal(waitSweepIntervalMs(), 5000);
    process.env.ZCODE_WAIT_SWEEP_MS = '0';
    assert.equal(waitSweepIntervalMs(), 5000);
  } finally {
    if (previous === undefined) delete process.env.ZCODE_WAIT_SWEEP_MS; else process.env.ZCODE_WAIT_SWEEP_MS = previous;
  }
});

test('R15 sweeper：1 僵尸 + 1 新 op → 新 op 优先 2 个 chunk 内到终态，僵尸一个 chunk 内转 unknown', async () => {
  const persisted = [];
  const engine = createExecutionWait({
    load: () => [], persist: entries => persisted.push(entries),
    pollStartMs: 20, pollMaxMs: 40, boundaryMissLimit: 2 });
  const fakeEnv = {};
  const hubEngine = createHubWaitEngine({
    waitEngine: engine,
    service: {
      history: async (_env, args) => {
        if (args.session_id.startsWith('sess_zombie')) {
          await sleep(150); // 慢：若 sweeper 先处理僵尸，新 op 会排在后面拖过 2 个 chunk
          return { ok: true, messages: [
            row('u-x', 'user', '别人的新任务', { sourceCommandId: 'cmd-x' }),
            row('a-x', 'assistant', '别人的回复', { completed: 2 })], session: { sessionId: args.session_id } };
        }
        return { ok: true, messages: [
          row('u-n', 'user', '做', { sourceCommandId: 'cmd-new' }),
          row('a-n', 'assistant', '新 op 的结果', { completed: 2 })], session: { sessionId: args.session_id } };
      },
      inspect: async () => ({ running: false, phase: null, lastError: null, pending: [] }),
    },
    getContextByRef: () => ({ up: {
      callRead: async (_key, _priority, task) => task(fakeEnv),
      call: async (_priority, task) => task(fakeEnv),
    } }),
  });
  // 僵尸先注册（created_at 更早、Map 插入序在前）；inputId/afterId 都不在其窗口 → 边界滚出。
  // 3 个僵尸各吃满一个 chunk（hist 250ms + 轮询 ≈ chunk 300ms）：旧插入序下新 op 要等 ≥900ms
  // 才轮到，倒序下新 op 先行 ~100ms 到终态——deadline 700ms 使该断言能区分两种顺序。
  const zombies = ['z1', 'z2', 'z3'].map(tag =>
    hubEngine.register({ session_id: `sess_zombie_${tag}`, workspace: '/w', input_id: `cmd-old-${tag}`, after_message_id: 'old-row', confirmed: true }));
  const fresh = hubEngine.register({ session_id: 'sess_new', workspace: '/w', input_id: 'cmd-new', confirmed: true });
  const stop = hubEngine.startSweeper({ intervalMs: 30, chunkMs: 300 });
  try {
    // 新 op：倒序先行，~100ms 到终态（旧顺序下 3 僵尸×300ms 会把它压过 700ms）
    const deadline = Date.now() + 700;
    let freshEntry = null;
    while (Date.now() < deadline) {
      freshEntry = engine.get(fresh.operation_id);
      if (freshEntry.state !== 'working') break;
      await sleep(20);
    }
    assert.equal(freshEntry.state, 'completed', `新 op 应优先（倒序）在 2 个 chunk 内推进到终态：${JSON.stringify(freshEntry).slice(0, 150)}`);
    assert.equal(freshEntry.result.text, '新 op 的结果');
    // 僵尸：boundaryMissLimit=2，各在两个 chunk 内转 unknown
    const zDeadline = Date.now() + 4000;
    let unknownCount = 0;
    while (Date.now() < zDeadline) {
      unknownCount = zombies.filter(z => engine.get(z.operation_id).state === 'unknown').length;
      if (unknownCount === zombies.length) break;
      await sleep(30);
    }
    assert.equal(unknownCount, zombies.length, '全部僵尸应转 unknown 停止空转');
    for (const z of zombies) {
      const zombieEntry = engine.get(z.operation_id);
      assert.equal(zombieEntry.unknown_reason, 'boundary-scrolled-out');
    }
    const persistedUnknown = persisted.flat().filter(e => e.state === 'unknown' && e.unknown_reason === 'boundary-scrolled-out');
    assert.ok(persistedUnknown.length >= zombies.length, '僵尸终态落盘（不再每 chunk 写回 working）');
  } finally { stop(); }
});

test('R15 无进展降级：连续 3 个 chunk 指纹无变化 → unknown（no-progress），不无限重试', async () => {
  const engine = createExecutionWait({
    load: () => [], persist: () => {}, pollStartMs: 20, pollMaxMs: 40 });
  const fakeEnv = {};
  const hubEngine = createHubWaitEngine({
    waitEngine: engine,
    service: {
      history: async (_env, args) => ({ ok: true, messages: [
        row('u', 'user', '做', { sourceCommandId: 'cmd-np' }),
        row('a', 'assistant', '安静的静态回复', { completed: 2 })], session: { sessionId: args.session_id } }),
      // 权威分类恒 running → classify 'blocked' → 条目永远 working 且指纹不变
      inspect: async () => ({ running: true, phase: null, lastError: null, pending: [] }),
    },
    getContextByRef: () => ({ up: {
      callRead: async (_key, _priority, task) => task(fakeEnv),
      call: async (_priority, task) => task(fakeEnv),
    } }),
  });
  const op = hubEngine.register({ session_id: 'sess_np', workspace: '/w', input_id: 'cmd-np', confirmed: true });
  // R17：no-progress 还需「距上次真实进展 ≥ noProgressMinMs」——测试里给小阈值快速触发
  const stop = hubEngine.startSweeper({ intervalMs: 25, chunkMs: 150, noProgressMinMs: 300 });
  try {
    const deadline = Date.now() + 6000;
    let entry = null;
    while (Date.now() < deadline) {
      entry = engine.get(op.operation_id);
      if (entry.state !== 'working') break;
      await sleep(30);
    }
    assert.equal(entry.state, 'unknown', `3 个 chunk 无进展应降级 unknown：${JSON.stringify(entry).slice(0, 150)}`);
    assert.equal(entry.unknown_reason, 'no-progress');
    assert.ok(entry._classifyTimeouts !== undefined || entry._stableCount !== undefined, '指纹字段已落 entry');
  } finally { stop(); }
});

// ---- 静默订阅失效（hub-0186 线上问题）：断帧后权威读取结算 + 失效重建 ----
const runningSnapshot = () => ({
  revision: 1, logEpoch: 'e',
  control: { phase: 'running', activeWorks: [{ sourceCommandId: 'cmd-hub' }] },
  pendingInteractions: [],
});
const idleView = () => ({ running: false, phase: 'completedSuccess', lastError: null, pending: [] });
const runningView = () => ({ running: true, phase: 'running', lastError: null, pending: [] });

/** 假 broker：投递一份运行中快照后停止推帧；silentFor 随时钟增长；inspect 可编排时序。 */
function makeSilentBroker({ inspectAt, waitMs = 20, silentProbeMs = 100 }) {
  const startedAt = Date.now();
  const inspected = [];
  const invalidations = [];
  let subState = 'live';
  const feed = {
    healthy: () => subState === 'live',
    rawState: () => runningSnapshot(),
    viewFresh: () => subState === 'live',
    view: () => ({ running: true, pending: [] }),
    silentFor: () => Date.now() - startedAt,
    status: () => ({ subState, frames: 1 }),
    waitForChange: ({ timeoutMs = 30 } = {}) => sleep(Math.min(timeoutMs, waitMs)),
    invalidate: reason => { subState = 'recovering'; invalidations.push(reason); },
    observeRuntimeExit() {},
    dispose() {},
  };
  const broker = { conversationFeed: () => feed };
  const engine = createExecutionWait({ load: () => [], persist: () => {},
    pollStartMs: 20, pollMaxMs: 40, feedChunkMs: 30, silentProbeMs });
  const hubEngine = createHubWaitEngine({
    waitEngine: engine,
    service: {
      history: async () => ({ ok: true, messages: [
        row('u1', 'user', '做', { sourceCommandId: 'cmd-hub' }),
        row('a1', 'assistant', 'hub 面结果', { completed: 2 }),
      ], session: { sessionId: 'sess_hub_silent' } }),
      inspect: async (_env, args) => {
        inspected.push({ at: Date.now() - startedAt, budgetMs: args.budgetMs ?? null });
        return inspectAt(inspected.length);
      },
    },
    getContextByRef: () => ({ broker, up: {
      callRead: async (_key, _priority, task) => task({}),
      call: async (_priority, task) => task({}),
    } }),
  });
  const op = hubEngine.register({ session_id: 'sess_hub_silent', workspace: '/w',
    input_id: 'cmd-hub', confirmed: true });
  return { hubEngine, engine, op, feed, inspected, invalidations };
}

test('静默失效①：断帧后假 inspect 转空闲 → 下一次探测结算 completed，回执带静默诊断', async () => {
  const fx = makeSilentBroker({ inspectAt: n => (n >= 2 ? idleView() : runningView()) });
  const out = await fx.hubEngine.wait(null, fx.op.operation_id, { budgetMs: 2500, callerWait: true });
  assert.equal(out.status, 'completed', JSON.stringify(out).slice(0, 400));
  assert.equal(out.result.text, 'hub 面结果');
  assert.ok(fx.inspected.length >= 2, `至少两次权威探测：${JSON.stringify(fx.inspected)}`);
  assert.ok(out.silent_diagnostics, `回执应带静默诊断：${JSON.stringify(out).slice(0, 400)}`);
  assert.ok(out.silent_diagnostics.silent_ms >= 100);
  assert.ok(out.silent_diagnostics.probe_count >= 2);
  assert.equal(out.silent_diagnostics.last_authoritative.running, false);
  assert.ok(fx.invalidations.includes('authoritative-contradiction'),
    `权威说已结束、投影说运行中，应判失效：${JSON.stringify(fx.invalidations)}`);
});

test('静默失效②：持续静默但 inspect 仍运行 → 探测有上限、回执带诊断、进展不再刷新', async () => {
  const fx = makeSilentBroker({ inspectAt: () => runningView() });
  const out = await fx.hubEngine.wait(null, fx.op.operation_id, { budgetMs: 800, callerWait: true });
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, true);
  assert.ok(fx.inspected.length >= 2, `持续静默应重复探测：${JSON.stringify(fx.inspected)}`);
  assert.ok(fx.inspected.length <= 10, `探测必须有退避上限：${JSON.stringify(fx.inspected)}`);
  assert.equal(out.silent_diagnostics.probe_count, fx.inspected.length);
  assert.equal(out.silent_diagnostics.last_authoritative.running, true);
  assert.equal(out.silent_diagnostics.feed_state, 'live');
  assert.equal(fx.invalidations.length, 0, '权威仍运行中，不判失效');
  const entry = fx.engine.get(fx.op.operation_id);
  assert.ok(Date.now() - entry._lastProgressAt > 300,
    `静默期间不刷新进展：_lastProgressAt=${entry._lastProgressAt}`);
});

test('静默失效④：订阅持续推帧 → 权威探测为 0（活跃会话不多一次 RPC）', async () => {
  const fx = makeSilentBroker({ inspectAt: () => runningView() });
  fx.feed.silentFor = () => 0; // 每轮都有新帧
  const out = await fx.hubEngine.wait(null, fx.op.operation_id, { budgetMs: 500, callerWait: true });
  assert.equal(out.status, 'working');
  assert.equal(fx.inspected.length, 0, '活跃会话零权威读取');
  assert.equal(fx.invalidations.length, 0);
});

test('静默失效③：权威读不到会话 / 订阅条目清除 → feed recovering 并按 R30-2 重建', async () => {
  let clock = 1000;
  let subSeq = 0;
  const calls = [];
  const sinks = new Map();
  const channel = {
    call: async (method, args) => {
      calls.push({ method, args });
      if (method === 'helloConversationV4') return { connectionId: 'conn-silent' };
      if (method === 'subscribeConversationV4') return { ack: { subscriptionId: `sub-${++subSeq}` } };
      if (method === 'unsubscribeConversationV4') return {};
      if (method === 'resyncConversationV4') return { ack: { subscriptionId: `sub-${subSeq}`, mode: 'snapshot', logEpoch: '' } };
      throw new Error(`fake channel: 未实现的 ${method}`);
    },
    listen: event => handler => { sinks.set(event, handler); return { dispose: () => sinks.delete(event) }; },
  };
  const broker = createSubscriptionBroker({
    getClient: () => ({ getChannel: () => channel }), upstreamClientId: 'silent-test', now: () => clock });
  const handle = broker.conversationFeed('sess_silent_rebuild', { workspacePath: '/w' });
  handle.observeRuntimeExit();
  await sleep(30);
  assert.equal(handle.healthy(), true);
  assert.equal(handle.status().subState, 'live');

  // silentFor：无帧时从订阅建立算起，收帧后从最后一帧算起
  clock = 1600;
  assert.equal(handle.silentFor(), 600, '无帧时从订阅建立算起');
  sinks.get('onDynamicConversationFrame')({ topic: 'conversation/sess_silent_rebuild',
    frame: { payload: { kind: 'snapshot', snapshot: runningSnapshot() } } });
  clock = 1750;
  assert.equal(handle.silentFor(), 150, '收帧后从最后一帧算起');

  // 权威与投影矛盾 → 失效：投影立即失权、subState=recovering，随后按 R30-2 重建订阅
  const subscribesBefore = calls.filter(c => c.method === 'subscribeConversationV4').length;
  handle.invalidate('authoritative-contradiction');
  assert.equal(handle.healthy(), false, '失效后不得继续显示 live');
  assert.equal(handle.status().subState, 'recovering');
  assert.equal(handle.status().lastInvalidation?.reason, 'authoritative-contradiction');
  assert.equal(handle.rawState(), null, '旧投影立即失权');
  assert.equal(handle.viewFresh(), false);
  await sleep(120);
  assert.equal(handle.healthy(), true, '重建完成恢复健康');
  assert.equal(handle.status().subState, 'live');
  assert.equal(calls.filter(c => c.method === 'subscribeConversationV4').length, subscribesBefore + 1,
    '恰好多发一次 subscribe 重建订阅');

  // 订阅条目被清除（上游换代）同样进入 recovering，并重建
  broker.resetForGeneration();
  assert.equal(handle.healthy(), false);
  assert.equal(handle.status().subState, 'recovering');
  await sleep(120);
  assert.equal(handle.healthy(), true, '条目清除后重新订阅');
  assert.equal(calls.filter(c => c.method === 'subscribeConversationV4').length, subscribesBefore + 2);
  handle.dispose();
});

test('静默失效③b：上游不认订阅 id（not-owned）→ feed recovering，重建后恢复 live', async () => {
  let subSeq = 0;
  let failOnce = true;
  const calls = [];
  const channel = {
    call: async (method, args) => {
      calls.push({ method, args });
      if (method === 'helloConversationV4') return { connectionId: 'conn-not-owned' };
      if (method === 'subscribeConversationV4') {
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error('fault.subscription.notOwned'), { code: 'fault.subscription.notOwned' });
        }
        return { ack: { subscriptionId: `sub-${++subSeq}` } };
      }
      if (method === 'unsubscribeConversationV4') return {};
      if (method === 'resyncConversationV4') return { ack: { subscriptionId: `sub-${subSeq}`, mode: 'snapshot', logEpoch: '' } };
      throw new Error(`fake channel: 未实现的 ${method}`);
    },
    listen: () => handler => ({ dispose: () => {} }),
  };
  const broker = createSubscriptionBroker({
    getClient: () => ({ getChannel: () => channel }), upstreamClientId: 'not-owned-test' });
  const handle = broker.conversationFeed('sess_not_owned', { workspacePath: '/w' });
  await sleep(30);
  assert.equal(handle.healthy(), false, 'not-owned 后不得显示 live');
  assert.equal(handle.status().subState, 'recovering');
  assert.equal(handle.status().lastInvalidation?.reason, 'not-owned');
  await handle.refresh();
  assert.equal(handle.healthy(), true, '重订后恢复健康');
  assert.equal(handle.status().subState, 'live');
  handle.dispose();
});

test('静默订阅停在前台成功、后台运行时，以真实后台状态决定何时交付', async () => {
  const job = { workId: 'job', kind: 'bash', status: 'running' };
  const fx = makeSilentBroker({ inspectAt: n => ({ ...idleView(), background: n === 1 ? [job] : [] }) });
  fx.feed.rawState = () => ({ control: { phase: 'completedSuccess', activeWorks: [] }, backgroundWorks: [job] });
  const out = await fx.hubEngine.wait(null, fx.op.operation_id, { budgetMs: 2500, callerWait: true });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, 'hub 面结果');
  assert.ok(fx.inspected.length >= 2);
  assert.ok(fx.invalidations.includes('authoritative-contradiction'));
});
