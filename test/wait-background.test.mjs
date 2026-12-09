// R18：等待绑定到任务（在途工作感知 + 输入行滚出续追）。
// R18-1：inspect 带在途工作（background/subagentsRunning/goalActive）；
//        夹具快照的 backgroundWorks 条目形状照 8.10 地面真相。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionService } from '../lib/session-service.mjs';
import { createExecutionWait, sliceFresh } from '../lib/execution-wait.mjs';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** 摘要行（与 summarizeMessage 同形状；created 可控——时间锚点判据的素材）。 */
const row = (id, role, text, { created, completed = 2, tools, sourceCommandId } = {}) => ({
  id, role, created: created ?? 1, completed, text, tools: tools ?? [], reasoningChars: 0,
  ...(sourceCommandId ? { sourceCommandId } : {}),
});
const withRegistry = (entries = [], overrides = {}) => createExecutionWait({
  load: () => entries, persist: () => {}, ...overrides });

test('R18-1：inspect 从同一 detail 快照带出 background/subagentsRunning/goalActive（8.10 地面真相形状）', async () => {
  const service = createSessionService({ request: async req => {
    if (req.action === 'target') return { workspace: '/w' };
    if (req.action === 'detail') return { snapshot: {
      control: { phase: 'completedSuccess', sessionEnded: true, canStop: false, activeWorks: [] },
      // 探针 1 原始快照（8.10）：后台 shell running 条目
      backgroundWorks: [
        { workId: 'exec_8808a', kind: 'bash', title: 'Run 150-second background probe task',
          status: 'running', startedAt: 1796794864471, cancellable: true, anchorRowId: null },
        { workId: 'exec_8808b', kind: 'bash', title: 'done work',
          status: 'resultPending', startedAt: 1796794860000, endedAt: 1796795014309, cancellable: false },
      ],
      subagents: { revision: 1, childSessionIds: ['s1', 's2'], running: [{ childSessionId: 's2' }], endedTotal: 3 },
      goal: { status: 'active', activeRunStartedAtMs: 1796794864000 },
      queue: { items: [], autoDrain: true },
      pendingInteractions: [], pendingCommands: [],
    } };
    return {};
  } });
  const out = await service.inspect(env, { session_id: 'sess_r18_probe' });
  assert.deepEqual(out.background, [
    { workId: 'exec_8808a', kind: 'bash', title: 'Run 150-second background probe task',
      status: 'running', startedAt: 1796794864471, endedAt: null },
    { workId: 'exec_8808b', kind: 'bash', title: 'done work',
      status: 'resultPending', startedAt: 1796794860000, endedAt: 1796795014309 },
  ]);
  assert.equal(out.subagentsRunning, 1);
  assert.equal(out.goalActive, true);
});

test('R18-1：goal 非活跃 / 无在途时 goalActive=false；字段缺失按空处理', async () => {
  const service = createSessionService({ request: async req => {
    if (req.action === 'target') return { workspace: '/w' };
    if (req.action === 'detail') return { snapshot: {
      control: { phase: 'completedSuccess', activeWorks: [] },
      backgroundWorks: [], goal: { status: 'paused' },
    } };
    return {};
  } });
  const out = await service.inspect(env, { session_id: 'sess_r18_idle' });
  assert.deepEqual(out.background, []);
  assert.equal(out.subagentsRunning, 0);
  assert.equal(out.goalActive, false);
});

test('R18-1/l：夹具 setBackground 注入在途工作，快照条目字段与 8.10 地面真相一致', async () => {
  const stack = await startControlledStack({ channelsFactory: ({ state }) => createFixtureChannels({ state }) });
  try {
    const captured = [];
    const orig = stack.state.emitConversation.bind(stack.state);
    // emitConversation 的第二参是帧工厂（seq => frame）：先建帧再透传
    stack.state.emitConversation = (sessionId, factory) => {
      const frame = typeof factory === 'function' ? factory(1) : factory;
      captured.push(frame);
      return orig(sessionId, factory);
    };
    stack.state.setBackground('sess_fixture-a', {
      backgroundWorks: [{ workId: 'exec_probe1', kind: 'bash', title: 'Run 150-second background probe task',
        status: 'running', startedAt: 1796794864471, cancellable: true, anchorRowId: null }],
      subagentsRunning: [{ childSessionId: 'sub-1' }],
      goal: { status: 'verifying', activeRunStartedAtMs: 1796794864000 },
    });
    stack.state.emitSnapshot('sess_fixture-a');
    const snap = captured.map(frame => frame?.snapshot).find(Boolean);
    assert.ok(snap, '捕获到快照帧');
    assert.deepEqual(snap.backgroundWorks, [{ workId: 'exec_probe1', kind: 'bash',
      title: 'Run 150-second background probe task', status: 'running',
      startedAt: 1796794864471, cancellable: true, anchorRowId: null }]);
    assert.equal(snap.subagents.running.length, 1);
    assert.equal(snap.goal.status, 'verifying');
    // 清除（goal/background 清空）同样生效
    stack.state.setBackground('sess_fixture-a', { backgroundWorks: [], subagentsRunning: [], goal: null });
    stack.state.emitSnapshot('sess_fixture-a');
    const cleared = captured.at(-1)?.snapshot;
    assert.deepEqual(cleared.backgroundWorks, []);
    assert.equal(cleared.goal, null);
  } finally { await stack.stop(); }
});

// ---- R18-4：输入行滚出窗口后的时间锚点续追 ----

test('R18-4 sliceFresh：输入行在窗口 → 记录 inputCreated/inputRowId；滚出后按时间锚点切片（视同 inputFound）', () => {
  const rows = [
    row('old', 'assistant', '旧回复', { created: 900 }),
    row('u', 'user', '做任务', { created: 1000, sourceCommandId: 'cmd-x' }),
    row('a1', 'assistant', '第一段', { created: 1010 }),
    row('a2', 'assistant', 'auto-wake 续接（无输入行）', { created: 2500 }),
  ];
  const seen = sliceFresh(rows, { inputId: 'cmd-x', afterMessageId: 'old' });
  assert.equal(seen.inputFound, true);
  assert.equal(seen.inputCreated, 1000);
  assert.equal(seen.inputRowId, 'u');
  assert.deepEqual(seen.fresh.map(r => r.id), ['a1', 'a2']);

  // 窗口滚过输入行：只剩 created > 1000 的行；下一条更晚的用户行收口
  const scrolled = sliceFresh([
    row('a1', 'assistant', '第一段', { created: 1010 }),
    row('a2', 'assistant', '续接', { created: 2500 }),
  ], { inputId: 'cmd-x', afterMessageId: 'old', inputCreated: 1000 });
  assert.equal(scrolled.inputFound, true, '锚点切片视同 inputFound');
  assert.deepEqual(scrolled.fresh.map(r => r.id), ['a1', 'a2']);
  assert.equal(scrolled.turnClosed, false);

  const closed = sliceFresh([
    row('a1', 'assistant', '第一段', { created: 1010 }),
    row('u2', 'user', '新任务', { created: 3000 }),
    row('a3', 'assistant', '新回复', { created: 3100 }),
  ], { inputId: 'cmd-x', inputCreated: 1000 });
  assert.deepEqual(closed.fresh.map(r => r.id), ['a1'], '止于下一条更晚的用户行');
  assert.equal(closed.turnClosed, true);
});

test('R18-4/i：任务 120 行、每轮只给最近 40 行——全程锚点续追到 completed，不出现 boundary-scrolled-out', async () => {
  // 桌面时钟基线：输入行 created = T0，回合内每行 +10
  const T0 = 1_700_000_000_000;
  let reads = 0;
  let running = true;
  const mkRow = n => row(`a-${n}`, 'assistant', `第 ${n} 段输出，内容各不相同——${'x'.repeat(n % 7)}`,
    { created: T0 + 10 + n * 10, completed: T0 + 15 + n * 10 });
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, classifyStartMs: 40, classifyMaxMs: 80 });
  const handle = engine.register({ session_id: 'sess_r18scroll', workspace: '/w', input_id: 'cmd-s',
    after_message_id: 'old', confirmed: true });
  const readers = {
    readHistory: async () => {
      reads += 1;
      if (reads >= 8) running = false; // 滚出窗口几个回合后回合收尾
      const total = Math.min(reads * 8, 119);
      // 窗口 = 最近 40 行；开头几轮窗口还盖得住输入行，之后输入行滚出（只剩锚点续追）
      const start = Math.max(1, total - 39);
      const rows = [];
      if (start === 1) rows.push(row('u-in', 'user', '做长任务', { created: T0, sourceCommandId: 'cmd-s' }));
      for (let n = start; n <= total; n += 1) rows.push(mkRow(n));
      return { ok: true, messages: rows };
    },
    readState: async () => ({ running, phase: running ? null : 'completedSuccess', lastError: null, pending: [] }),
  };
  const outcome = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(outcome.status, 'completed', `滚出后仍应续追到终态：${JSON.stringify(outcome).slice(0, 200)}`);
  assert.equal(outcome.unknown_reason, undefined);
  const entry = engine.get(handle.operation_id);
  assert.equal(entry.unknown_reason, undefined);
  assert.ok(entry.input_created > 0, 'input_created 已按输入行的桌面时钟记录');
  assert.match(entry.result?.text ?? '', /119|118/, '结果取锚点窗口最后一条助手正文');
});

test('R18-4：输入行从未出现过、基准行也不在窗口 → 仍转 unknown/boundary-scrolled-out（旧行为保留）', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, boundaryMissLimit: 3 });
  const handle = engine.register({ session_id: 'sess_r18miss', workspace: '/w', input_id: 'cmd-m',
    after_message_id: 'old', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [row('other', 'assistant', '无关内容', { created: 5 })] }),
    readState: async () => ({ running: false, phase: null, lastError: null, pending: [] }),
  };
  const outcome = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(outcome.status, 'unknown');
  assert.equal(outcome.unknown_reason, 'boundary-scrolled-out');
});
