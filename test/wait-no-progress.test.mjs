// R17：sweeper no-progress 误判修复的行为测试。
// a) 活任务持续输出（fresh 内容每轮变化）→ 无论阈值多小都不判 no-progress；
// b) 真静默（输入后内容完全不变 + 权威 running）→ 超过「3 chunk 指纹不变 + 距上次进展 ≥ 阈值」后转 unknown；
// c) 客户端挂等中（inflight）的条目不参与 sweeper 的 no-progress 计数；
// d) 仅 _stableCount 变化不算进展（指纹不含它）；fresh 条数/末条 id 变化才算。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait } from '../lib/execution-wait.mjs';
import { createHubWaitEngine } from '../hub/hub-wait-engine.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });
const OP = 'sess_r17';

/** 构造 hub 引擎：history 由 historyOf(sessionId) 动态返回；inspect 由 inspectOf 动态返回。 */
function makeHub({ historyOf, inspectOf }) {
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 20, pollMaxMs: 40 });
  const fakeEnv = {};
  const hubEngine = createHubWaitEngine({
    waitEngine: engine,
    service: {
      history: async (_env, args) => ({ ok: true, messages: historyOf(args.session_id), session: { sessionId: args.session_id } }),
      inspect: async (_env, args) => inspectOf(args.session_id),
    },
    getContextByRef: () => ({ up: {
      callRead: async (_key, _priority, task) => task(fakeEnv),
      call: async (_priority, task) => task(fakeEnv),
    } }),
  });
  return { engine, hubEngine };
}

test('R17-a：活任务持续输出（fresh 每轮变化）→ 30 个 chunk 后仍是 working，绝不误判 no-progress', async () => {
  let reads = 0;
  const { engine, hubEngine } = makeHub({
    historyOf: () => {
      reads += 1;
      // 每轮多一条新消息：fresh 条数与末条 id 持续变化 = 真实进展
      const rows = [row('u', 'user', '长任务', { sourceCommandId: 'cmd-a' })];
      for (let i = 1; i <= reads; i += 1) rows.push(row(`a-${i}`, 'assistant', `第 ${i} 段输出`, { completed: 2 }));
      return rows;
    },
    inspectOf: () => ({ running: true, phase: null, lastError: null, pending: [] }),
  });
  const op = hubEngine.register({ session_id: OP, workspace: '/w', input_id: 'cmd-a', confirmed: true });
  const stop = hubEngine.startSweeper({ intervalMs: 10, chunkMs: 40, noProgressMinMs: 100 });
  try {
    await sleep(1800); // ≈30 个 chunk（chunk 40ms + interval 10ms）
    const entry = engine.get(op.operation_id);
    assert.equal(entry.state, 'working', `活任务不得被判 no-progress：${JSON.stringify({ state: entry.state, reason: entry.unknown_reason })}`);
    assert.equal(entry.unknown_reason, undefined);
    assert.ok(reads >= 30, `确实推进了多个 chunk（读取 ${reads} 次）`);
  } finally { stop(); }
});

test('R17-b/d：真静默（内容不变 + 权威 running）→ 超过阈值转 unknown/no-progress；仅 _stableCount 变化不算进展', async () => {
  const { engine, hubEngine } = makeHub({
    // 输入后内容完全不变（同样的两行）；权威状态恒 running → 永远 working
    historyOf: () => [
      row('u', 'user', '做', { sourceCommandId: 'cmd-b' }),
      row('a1', 'assistant', '第一段之后就再无输出', { completed: 2 })],
    inspectOf: () => ({ running: true, phase: null, lastError: null, pending: [] }),
  });
  const op = hubEngine.register({ session_id: OP, workspace: '/w', input_id: 'cmd-b', confirmed: true });
  const stop = hubEngine.startSweeper({ intervalMs: 10, chunkMs: 60, noProgressMinMs: 300 });
  try {
    await sleep(300);
    const stableThen = engine.get(op.operation_id)._stableCount;
    await sleep(300);
    const entry = engine.get(op.operation_id);
    const stableNow = entry._stableCount;
    // d：静默下 _stableCount 随静默轮数递增（变化了），但它不算进展——计数照常累积
    assert.notEqual(stableNow, stableThen, `_stableCount 在静默期间确实变化（${stableThen} → ${stableNow}）`);
    const deadline = Date.now() + 5000;
    let done = null;
    while (Date.now() < deadline) {
      done = engine.get(op.operation_id);
      if (done.state !== 'working') break;
      await sleep(30);
    }
    assert.equal(done.state, 'unknown', `真静默超过阈值应降级：${JSON.stringify({ state: done.state, reason: done.unknown_reason })}`);
    assert.equal(done.unknown_reason, 'no-progress');
    assert.equal(done._freshCount, 1, 'fresh 内容停在 1 条（真静默）');
    assert.equal(done._freshLastId, 'a1');
  } finally { stop(); }
});

test('R17-c：客户端挂等中（inflight）的条目不参与 sweeper 的 no-progress 计数', async () => {
  const { engine, hubEngine } = makeHub({
    historyOf: () => [
      row('u', 'user', '做', { sourceCommandId: 'cmd-c' }),
      row('a1', 'assistant', '静态内容', { completed: 2 })],
    inspectOf: () => ({ running: true, phase: null, lastError: null, pending: [] }),
  });
  const op = hubEngine.register({ session_id: OP, workspace: '/w', input_id: 'cmd-c', confirmed: true });
  const stop = hubEngine.startSweeper({ intervalMs: 10, chunkMs: 60, noProgressMinMs: 100 });
  try {
    // 客户端挂等 2s（内容静默 + 阈值 100ms——若 sweeper 参与计数，早该被判 unknown）
    const clientWait = engine.wait({
      readHistory: async () => ({ ok: true, messages: [
        row('u', 'user', '做', { sourceCommandId: 'cmd-c' }),
        row('a1', 'assistant', '静态内容', { completed: 2 })] }),
      readState: async () => ({ running: true, pending: [] }),
    }, op.operation_id, { budgetMs: 2000 });
    await sleep(1200);
    const entry = engine.get(op.operation_id);
    assert.equal(entry.state, 'working', `客户端挂等中的条目不得被判 no-progress：${JSON.stringify({ state: entry.state, reason: entry.unknown_reason })}`);
    assert.equal(entry.unknown_reason, undefined);
    const out = await clientWait;
    assert.equal(out.status, 'working', '客户端自己的等待不受 sweeper 影响');
  } finally { stop(); }
});

test('R17-3 上限：追踪超过 maxTrackMs 的句柄转 unknown/stale（不是 completed）', async () => {
  const { engine, hubEngine } = makeHub({
    historyOf: () => [
      row('u', 'user', '做', { sourceCommandId: 'cmd-s' }),
      row('a1', 'assistant', '内容不变', { completed: 2 })],
    inspectOf: () => ({ running: true, phase: null, lastError: null, pending: [] }),
  });
  const op = hubEngine.register({ session_id: OP, workspace: '/w', input_id: 'cmd-s', confirmed: true });
  // 把 created_at 拨回 4 小时前：已超过 3 小时追踪上限
  const entry = engine._operations.get(op.operation_id);
  entry.created_at = Date.now() - 4 * 60 * 60_000;
  const stop = hubEngine.startSweeper({ intervalMs: 10, chunkMs: 60, noProgressMinMs: 600_000, maxTrackMs: 3 * 60 * 60_000 });
  try {
    const deadline = Date.now() + 3000;
    let done = null;
    while (Date.now() < deadline) {
      done = engine.get(op.operation_id);
      if (done.state !== 'working') break;
      await sleep(30);
    }
    assert.equal(done.state, 'unknown');
    assert.equal(done.unknown_reason, 'stale', '追踪超时的句柄标 stale，绝不冒充 completed');
  } finally { stop(); }
});
