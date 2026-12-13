// 追踪上限锚点「最后一次有人等待」的行为测试（0.11.1）：
// a) 无人续等满追踪上限 → sweeper 转 unknown/stale（锚点回落 created_at）；
// b) 句柄创建超过追踪上限但一直有调用方续等（hubEngine.wait 包装 → callerWait 刷新 last_waited_at）
//    → 一直追踪、仍能等到终态；同一 sweeper 下无人续等的对照句柄照常过期；
//    锚点随句柄落盘，重启（新引擎 load）后同样适用。
// 后台推进器的驱动不刷新锚点（callerWait=false），否则无人续等的句柄永不退休。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait } from '../lib/execution-wait.mjs';
import { createHubWaitEngine } from '../hub/hub-wait-engine.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });

/** 构造 hub 引擎：history 由 historyOf(sessionId) 动态返回；inspect 由 inspectOf 动态返回。 */
function makeHub({ historyOf, inspectOf, captured = null }) {
  const engine = createExecutionWait({
    load: () => [], persist: rows => { if (captured) captured.rows = rows; },
    pollStartMs: 20, pollMaxMs: 40,
  });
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

test('追踪上限：无人续等满上限 → sweeper 转 unknown/stale（锚点=created_at）', async () => {
  const { engine, hubEngine } = makeHub({
    // 权威状态恒 running、内容不变：任务活着的形态，过期只来自追踪上限
    historyOf: () => [row('u', 'user', '长任务', { sourceCommandId: 'cmd-t1' }), row('a1', 'assistant', '第一段', { completed: 2 })],
    inspectOf: () => ({ running: true, phase: null, lastError: null, pending: [] }),
  });
  const op = hubEngine.register({ session_id: 'sess_ttl-a', workspace: '/w', input_id: 'cmd-t1', confirmed: true });
  const stop = hubEngine.startSweeper({ intervalMs: 20, chunkMs: 40, noProgressMinMs: 10 ** 9, maxTrackMs: 400 });
  try {
    await sleep(900);
    const entry = engine.get(op.operation_id);
    assert.equal(entry.state, 'unknown', `无人续等满上限必须过期：${JSON.stringify({ state: entry.state, reason: entry.unknown_reason })}`);
    assert.equal(entry.unknown_reason, 'stale');
    assert.equal(entry.last_waited_at, undefined, '无人续等：锚点停留在 created_at');
  } finally { stop(); }
});

test('追踪上限：创建超上限但持续续等 → 一直追踪到终态；对照句柄过期；锚点随落盘保留', async () => {
  const captured = {};
  let settled = false;
  const { engine, hubEngine } = makeHub({
    historyOf: sessionId => settled
      ? [row('u', 'user', '长任务', { sourceCommandId: `cmd-${sessionId}` }),
         row('a1', 'assistant', '完成', { completed: 3 })]
      : [row('u', 'user', '长任务', { sourceCommandId: `cmd-${sessionId}` })],
    inspectOf: () => settled
      ? { running: false, phase: 'completedSuccess', lastError: null, pending: [] }
      : { running: true, phase: null, lastError: null, pending: [] },
    captured,
  });
  const opWaited = hubEngine.register({ session_id: 'sess_ttl-b', workspace: '/w', input_id: 'cmd-sess_ttl-b', confirmed: true });
  const opIdle = hubEngine.register({ session_id: 'sess_ttl-c', workspace: '/w', input_id: 'cmd-sess_ttl-c', confirmed: true });
  const stop = hubEngine.startSweeper({ intervalMs: 20, chunkMs: 40, noProgressMinMs: 10 ** 9, maxTrackMs: 500 });
  try {
    // 创建时间超过追踪上限的持续续等：每次 hubEngine.wait（真实调用方路径，包装强制 callerWait）都刷新锚点
    const deadline = Date.now() + 1300;
    let workingReceipts = 0;
    while (Date.now() < deadline) {
      const outcome = await hubEngine.wait(null, opWaited.operation_id, { budgetMs: 250 });
      if (outcome.status === 'working') workingReceipts += 1;
    }
    assert.ok(workingReceipts >= 2, `续等期间应拿到 working 回执：${workingReceipts}`);
    const waited = engine.get(opWaited.operation_id);
    assert.equal(waited.state, 'working', `持续续等的句柄不得过期：${JSON.stringify({ state: waited.state, reason: waited.unknown_reason })}`);
    assert.ok(waited.last_waited_at > waited.created_at, '锚点已从 created_at 前移到最后一次等待');
    assert.ok(Date.now() - waited.created_at > 500, `创建时间确实超过追踪上限（${Date.now() - waited.created_at}ms）`);
    const idle = engine.get(opIdle.operation_id);
    assert.equal(idle.state, 'unknown', '同一 sweeper 下无人续等的对照句柄照常过期');
    assert.equal(idle.unknown_reason, 'stale');

    // 锚点随句柄落盘：新引擎从落盘数据恢复后锚点仍在（重启后同样适用）
    assert.ok(Array.isArray(captured.rows) && captured.rows.some(r => r.operation_id === opWaited.operation_id && r.last_waited_at > 0),
      'last_waited_at 必须落盘');
    const reloaded = createExecutionWait({ load: () => captured.rows, persist: () => {}, pollStartMs: 20, pollMaxMs: 40 });
    const restored = reloaded.get(opWaited.operation_id);
    assert.equal(restored.state, 'working');
    assert.ok(restored.last_waited_at > restored.created_at, '重启恢复的句柄保留最后等待锚点');

    // 任务结束：续等句柄照常等到终态（过期判据从未碰它）
    settled = true;
    const final = await hubEngine.wait(null, opWaited.operation_id, { budgetMs: 4000 });
    assert.equal(final.status, 'completed', `续等句柄最终等到终态：${JSON.stringify(final).slice(0, 200)}`);
  } finally { stop(); }
});
