// hub 面等待引擎接线测试（R11 hub 面残留修复）：readState 必须把剩余预算透传 service.inspect。
// 评审要求：用单元测试直接断言 service.inspect 收到的 budgetMs 参数（受控夹具无 detail 处理器，
// 端到端测不到这条路径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait } from '../lib/execution-wait.mjs';
import { createHubWaitEngine } from '../hub/hub-wait-engine.mjs';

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

test('R13 sweeper chunk 覆盖真实时延：readHistory/readState 各 1.2s（不传 chunkMs 用默认 8000）→ 推进到终态，推进后 wait 秒回', async () => {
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
  // 关键：不传 chunkMs——断言默认值 8000 容得下一轮完整读取+分类（修复前 2500 永远切在半截）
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
