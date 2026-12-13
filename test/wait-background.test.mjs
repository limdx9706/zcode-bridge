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
const OP = 'sess_r18_hub';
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

// ---- R18-2：完成判据绑定在途工作 ----

test('R18-2/a-引擎：回合结束 + 后台 running → 不结算（waiting_on=background）；后台清空 → completed', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, backgroundPollMs: 15 });
  const handle = engine.register({ session_id: 'sess_r18a', workspace: '/w', input_id: 'cmd-a',
    after_message_id: 'old', confirmed: true });
  const history = [
    row('u', 'user', '跑任务', { created: 1000, sourceCommandId: 'cmd-a' }),
    row('a1', 'assistant', '回合回复', { created: 1010, completed: 1020 }),
  ];
  const state = { running: false, background: [{ workId: 'w1', kind: 'bash', status: 'running',
    title: '探针', startedAt: 1005 }] };
  const readers = {
    readHistory: async () => ({ ok: true, messages: history }),
    readState: async () => ({ running: state.running, phase: null, lastError: null, pending: [],
      background: state.background, subagentsRunning: 0, goalActive: false }),
  };
  const first = await engine.wait(readers, handle.operation_id, { budgetMs: 500 });
  assert.equal(first.status, 'working', `回合结束但后台仍在跑：不得 completed（${JSON.stringify(first).slice(0, 150)}）`);
  const entry = engine.get(handle.operation_id);
  assert.equal(entry.state, 'working');
  assert.equal(entry.waiting_on, 'background');
  assert.deepEqual(entry.background.map(item => item.kind), ['bash']);
  assert.ok(entry.turn_ended_at > 0, '连续等后台的锚点已落');
  state.background = []; // 后台结束（无唤醒需求）
  const second = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(second.status, 'completed');
  assert.equal(second.result?.text, '回合回复', '结果取 fresh 窗口最后一条助手正文');
});

test('R18-2/h：回合失败（phase=error）时带着 running 后台 → 直接结算 failed，background 照实入档', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10 });
  const handle = engine.register({ session_id: 'sess_r18h', workspace: '/w', input_id: 'cmd-h',
    after_message_id: 'old', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { created: 1000, sourceCommandId: 'cmd-h' }),
      row('a1', 'assistant', '中途失败', { created: 1010, completed: 1020 })] }),
    readState: async () => ({ running: false, phase: 'error', lastError: 'boom', pending: [],
      background: [{ workId: 'w-run', kind: 'bash', status: 'running', title: '遗留后台', startedAt: 1008 }],
      subagentsRunning: 0, goalActive: false }),
  };
  const outcome = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(outcome.status, 'failed', '失败是明确结论，不看在途工作');
  assert.equal(outcome.last_error, 'boom');
  const entry = engine.get(handle.operation_id);
  assert.deepEqual(entry.backgroundHistory.map(item => item.workId), ['w-run'], '当时观察到的 background 已入档');
});

test('R18-2/f：resultPending 已被助手行消费（行跨过 endedAt）→ 视为已消费，正常完成（探针 2 形态）', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10 });
  const handle = engine.register({ session_id: 'sess_r18f', workspace: '/w', input_id: 'cmd-f',
    after_message_id: 'old', confirmed: true });
  const readers = {
    // a2 跨过 endedAt=2000（created 1990 ≤ 2000 ≤ completed 2010）→ 唤醒回合已处理结果
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { created: 1000, sourceCommandId: 'cmd-f' }),
      row('a1', 'assistant', '回合回复', { created: 1010, completed: 1020 }),
      row('a2', 'assistant', '唤醒回合已处理后台结果', { created: 1990, completed: 2010 })] }),
    readState: async () => ({ running: false, phase: null, lastError: null, pending: [],
      background: [{ workId: 'w2', kind: 'bash', status: 'resultPending',
        title: '后台', startedAt: 1005, endedAt: 2000 }],
      subagentsRunning: 0, goalActive: false }),
  };
  const done = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(done.status, 'completed', `后台结果已被唤醒回合消费 → 正常完成：${JSON.stringify(done).slice(0, 150)}`);
  assert.equal(engine.get(handle.operation_id).waiting_on, undefined, '从未进入等待后台态');
});

test('R18-2/f-未消费：endedAt 之后窗口里没有任何助手行 → 持续 working 不结算', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, backgroundPollMs: 15,
    backgroundConsumeMs: 600_000 });
  const handle = engine.register({ session_id: 'sess_r18f2', workspace: '/w', input_id: 'cmd-f2',
    after_message_id: 'old', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { created: 1000, sourceCommandId: 'cmd-f2' }),
      row('a1', 'assistant', '回合回复', { created: 1010, completed: 1020 })] }),
    readState: async () => ({ running: false, phase: null, lastError: null, pending: [],
      background: [{ workId: 'w3', kind: 'bash', status: 'resultPending', title: '后台',
        startedAt: 1005, endedAt: Date.now() + 3600_000 }], // endedAt 在窗口所有行之后：没人消费（也未到 stall 阈值）
      subagentsRunning: 0, goalActive: false }),
  };
  const held = await engine.wait(readers, handle.operation_id, { budgetMs: 400 });
  assert.equal(held.status, 'working');
  assert.equal(engine.get(handle.operation_id).waiting_on, 'background');
});

test('R18-2：subagentsRunning>0 / goalActive → 不结算；清零后完成', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, backgroundPollMs: 15 });
  const handle = engine.register({ session_id: 'sess_r18sub', workspace: '/w', input_id: 'cmd-sub',
    after_message_id: 'old', confirmed: true });
  const state = { subagents: 1, goal: true };
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { created: 1000, sourceCommandId: 'cmd-sub' }),
      row('a1', 'assistant', '回合回复', { created: 1010, completed: 1020 })] }),
    readState: async () => ({ running: false, phase: null, lastError: null, pending: [],
      background: [], subagentsRunning: state.subagents, goalActive: state.goal }),
  };
  const held = await engine.wait(readers, handle.operation_id, { budgetMs: 300 });
  assert.equal(held.status, 'working', '子代理/Goal 在途 → 不结算');
  state.subagents = 0; state.goal = false;
  const done = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(done.status, 'completed');
});

test('R18-2/e：登记前已在跑的后台（startedAt < input_created）不阻塞完成，且被记为 preexisting', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10 });
  const handle = engine.register({ session_id: 'sess_r18pre', workspace: '/w', input_id: 'cmd-pre',
    after_message_id: 'old', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { created: 1000, sourceCommandId: 'cmd-pre' }),
      row('a1', 'assistant', '回合回复', { created: 1010, completed: 1020 })] }),
    readState: async () => ({ running: false, phase: null, lastError: null, pending: [],
      background: [{ workId: 'w-old', kind: 'bash', status: 'running', title: '别人的后台',
        startedAt: 900 }], // 900 < input_created=1000：不是本操作留下的
      subagentsRunning: 0, goalActive: false }),
  };
  const outcome = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(outcome.status, 'completed', '登记前的后台不阻塞完成');
  const entry = engine.get(handle.operation_id);
  assert.deepEqual(entry.preexisting_background?.map(item => item.workId), ['w-old'],
    '登记前已在运行的后台已入档（信息性）');
});

test('R18-2/a-引擎：等后台期间出现新行（auto-wake 续接回合）→ 解除等待态、锚点作废；该回合结束后重新判定 → completed（turns=2）', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, backgroundPollMs: 15 });
  const handle = engine.register({ session_id: 'sess_r18wake', workspace: '/w', input_id: 'cmd-w',
    after_message_id: 'old', confirmed: true });
  const history = [
    row('u', 'user', '跑长任务', { created: 1000, sourceCommandId: 'cmd-w' }),
    row('a1', 'assistant', '回合 A 回复', { created: 1010, completed: 1020 }),
  ];
  const state = { background: [{ workId: 'w5', kind: 'bash', status: 'running', title: '后台探针',
    startedAt: 1005, endedAt: null }] };
  const readers = {
    readHistory: async () => ({ ok: true, messages: [...history] }),
    readState: async () => ({ running: false, phase: null, lastError: null, pending: [],
      background: state.background, subagentsRunning: 0, goalActive: false }),
  };
  const held = await engine.wait(readers, handle.operation_id, { budgetMs: 300 });
  assert.equal(held.status, 'working');
  assert.equal(engine.get(handle.operation_id).waiting_on, 'background');
  // auto-wake 续接回合：唤醒回合的助手行（无输入行）落到切片里，间隙 ≥5s → turns=2
  history.push(row('a2', 'assistant', '唤醒回合：后台结果已处理，全部通过。', { created: 6520, completed: 6600 }));
  state.background = [];
  const done = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(done.status, 'completed');
  assert.equal(engine.get(handle.operation_id).turns, 2, `唤醒回合记为新回合（turns 在 R18-6 进回执）：${JSON.stringify(engine.get(handle.operation_id).turns)}`);
  assert.equal(done.result?.text, '唤醒回合：后台结果已处理，全部通过。', '正文为唤醒回合回复');
  const entry = engine.get(handle.operation_id);
  assert.deepEqual(entry.backgroundHistory.map(item => item.workId), ['w5'], '期间出现过的后台工作入档');
});

// ---- R18-3：等后台节奏与两类提前返回 ----

test('R18-3/c：后台 running 超过 backgroundMaxMs → checkpoint（working、可续等、锚点重置）；后台结束后续等 → completed', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, backgroundPollMs: 15,
    backgroundMaxMs: 200, backgroundConsumeMs: 600_000 });
  const handle = engine.register({ session_id: 'sess_r18ck', workspace: '/w', input_id: 'cmd-ck',
    after_message_id: 'old', confirmed: true });
  const state = { background: [{ workId: 'w9', kind: 'bash', status: 'running', title: 'npm run dev &',
    startedAt: 1005 }] };
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '起服务', { created: 1000, sourceCommandId: 'cmd-ck' }),
      row('a1', 'assistant', '服务已在后台启动', { created: 1010, completed: 1020 })] }),
    readState: async () => ({ running: false, phase: null, lastError: null, pending: [],
      background: state.background, subagentsRunning: 0, goalActive: false }),
  };
  const before = engine.get(handle.operation_id).turn_ended_at ?? 0;
  const checkpoint = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(checkpoint.status, 'working');
  assert.equal(checkpoint.checkpoint, 'background-running');
  assert.equal(checkpoint.wait_timed_out, false, 'checkpoint 不是预算耗尽');
  assert.deepEqual(checkpoint.background.map(item => item.title), ['npm run dev &']);
  assert.match(checkpoint.message, /同一 operation_id 继续等待/);
  const after = engine.get(handle.operation_id).turn_ended_at ?? 0;
  assert.ok(after > before, 'checkpoint 送达后锚点重置为送达时刻');
  // 续等：后台仍在 → 再次挂满一个周期才再给 checkpoint；后台结束 → completed
  state.background = [];
  const done = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(done.status, 'completed');
  assert.equal(done.result?.text, '服务已在后台启动');
});

test('R18-3/d：resultPending 未消费超过 backgroundConsumeMs → stalled（提醒续等）；新回合后 → completed', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, backgroundPollMs: 15,
    backgroundMaxMs: 600_000, backgroundConsumeMs: 150 });
  const handle = engine.register({ session_id: 'sess_r18st', workspace: '/w', input_id: 'cmd-st',
    after_message_id: 'old', confirmed: true });
  const now0 = Date.now();
  const state = { background: [{ workId: 'w10', kind: 'bash', status: 'resultPending',
    title: '测试已结束', startedAt: 1005, endedAt: now0 - 1000 }] };
  const history = [
    row('u', 'user', '跑测试', { created: 1000, sourceCommandId: 'cmd-st' }),
    row('a1', 'assistant', '回合 A 回复', { created: 1010, completed: 1020 })];
  const readers = {
    readHistory: async () => ({ ok: true, messages: [...history] }),
    readState: async () => ({ running: false, phase: null, lastError: null, pending: [],
      background: state.background, subagentsRunning: 0, goalActive: false }),
  };
  const stalled = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(stalled.status, 'stalled');
  assert.equal(stalled.stall_reason, 'background-result-unconsumed');
  assert.match(stalled.hint, /发一条简短消息提醒它继续/);
  assert.equal(engine.get(handle.operation_id).state, 'working', '句柄内部保持 working（可续等）');
  // 提醒后：唤醒回合处理结果（新行 + 后台清空）→ 续等 completed
  history.push(row('a2', 'assistant', '唤醒回合：测试通过。', { created: now0 + 200, completed: now0 + 400 }));
  state.background = [];
  const done = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(done.status, 'completed');
  assert.equal(done.result?.text, '唤醒回合：测试通过。');
});

test('R18-3/k：等后台期间读取密度远低于回合内节奏（readState 按 backgroundPollMs）', async () => {
  let stateReads = 0;
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, backgroundPollMs: 120,
    backgroundMaxMs: 600_000, backgroundConsumeMs: 600_000 });
  const handle = engine.register({ session_id: 'sess_r18k', workspace: '/w', input_id: 'cmd-k',
    after_message_id: 'old', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { created: 1000, sourceCommandId: 'cmd-k' }),
      row('a1', 'assistant', '回合回复', { created: 1010, completed: 1020 })] }),
    readState: async () => { stateReads += 1;
      return { running: false, phase: null, lastError: null, pending: [],
        background: [{ workId: 'wk', kind: 'bash', status: 'running', title: '后台', startedAt: 1005 }],
        subagentsRunning: 0, goalActive: false }; },
  };
  await engine.wait(readers, handle.operation_id, { budgetMs: 600 }); // 全程处于等后台
  // 回合内节奏上限是 pollMaxMs=10ms → 600ms 会读 ≥30 次；等后台节奏 120ms → 应显著更少
  assert.ok(stateReads <= 12, `等后台期间 readState 次数应 ≤12（实际 ${stateReads}，回合内节奏会 ≥30）`);
  assert.ok(stateReads >= 2, `确实按节奏读取了（${stateReads} 次）`);
});

// ---- R18-5：sweeper 与 R17 no-progress 的并存 ----
import { createHubWaitEngine } from '../hub/hub-wait-engine.mjs';

/** 构造 hub 引擎（同 test/wait-no-progress.test.mjs 的 makeHub）：history/inspect 动态注入。 */
function makeHub({ historyOf, inspectOf }) {
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 20, pollMaxMs: 40,
    backgroundPollMs: 15 }); // 测试 chunk 60ms：节奏按 15ms 才能在片内 classify（生产 chunk 30s > 15s 无此问题）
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

test('R18-5/g：有在途工作时内容长期不变 → no-progress 不触发；在途清空且内容长期不变 → 仍按 R17 判定', async () => {
  const state = { background: [{ workId: 'wg', kind: 'bash', status: 'running', title: '后台', startedAt: 1005 }],
    running: false };
  const { engine, hubEngine } = makeHub({
    historyOf: () => [
      row('u', 'user', '做', { created: 1000, sourceCommandId: 'cmd-g' }),
      row('a1', 'assistant', '内容长期不变', { completed: 2 })],
    inspectOf: () => ({ running: state.running, phase: null, lastError: null, pending: [],
      background: state.background, subagentsRunning: 0, goalActive: false }),
  });
  const op = hubEngine.register({ session_id: OP, workspace: '/w', input_id: 'cmd-g', confirmed: true });
  const stop = hubEngine.startSweeper({ intervalMs: 10, chunkMs: 60, noProgressMinMs: 100 });
  try {
    await sleep(800);
    const entry = engine.get(op.operation_id);
    assert.equal(entry.state, 'working', `在途工作期间不判 no-progress：${JSON.stringify({ state: entry.state, reason: entry.unknown_reason })}`);
    assert.equal(entry.unknown_reason, undefined);
    assert.equal(entry.waiting_on, 'background');

    // 在途清空、回合又跑起来但卡住（running + 内容不变）→ 等待态解除 → R17 判定恢复生效
    state.background = [];
    state.running = true;
    const deadline = Date.now() + 6000;
    let done = null;
    while (Date.now() < deadline) {
      done = engine.get(op.operation_id);
      if (done.state !== 'working') break;
      await sleep(30);
    }
    assert.equal(done.state, 'unknown', `在途清空后内容长期不变 → no-progress：${JSON.stringify({ state: done.state, reason: done.unknown_reason })}`);
    assert.equal(done.unknown_reason, 'no-progress');
  } finally { stop(); }
}, { timeout: 15000 });

test('R18-5：后台摘要签名变化（running → resultPending）刷新 _lastProgressAt，重置 no-progress 计数', async () => {
  const state = { background: [{ workId: 'ws', kind: 'bash', status: 'running', title: '后台', startedAt: 1005, endedAt: null }] };
  const { engine, hubEngine } = makeHub({
    historyOf: () => [
      row('u', 'user', '做', { created: 1000, sourceCommandId: 'cmd-s2' }),
      row('a1', 'assistant', '静态内容', { completed: 2 })],
    inspectOf: () => ({ running: false, phase: null, lastError: null, pending: [],
      background: state.background, subagentsRunning: 0, goalActive: false }),
  });
  const op = hubEngine.register({ session_id: OP, workspace: '/w', input_id: 'cmd-s2', confirmed: true });
  const stop = hubEngine.startSweeper({ intervalMs: 10, chunkMs: 60, noProgressMinMs: 100 });
  try {
    await sleep(400);
    const before = engine.get(op.operation_id)._lastProgressAt;
    // 后台状态变化：签名变化 = 真实进展
    await sleep(150);
    state.background = [{ workId: 'ws', kind: 'bash', status: 'resultPending', title: '后台',
      startedAt: 1005, endedAt: Date.now() }];
    await sleep(400);
    const after = engine.get(op.operation_id);
    assert.equal(after.state, 'working', '签名变化刷新进展锚点，不降级');
    assert.ok((after._lastProgressAt ?? 0) > before, `_lastProgressAt 已刷新（${before} → ${after._lastProgressAt}）`);
  } finally { stop(); }
}, { timeout: 15000 });

test('审核：权威状态抛错或返回无效值时不把静默文字当作完成', async () => {
  for (const readState of [async () => { throw Error('offline'); }, async () => null, async () => ({ ok: false })]) {
    const engine = withRegistry([], { pollStartMs: 2, pollMaxMs: 4 });
    const op = engine.register({ session_id: OP, input_id: 'review', confirmed: true });
    const out = await engine.wait({
      readHistory: async () => ({ messages: [
        row('u', 'user', 'task', { sourceCommandId: 'review' }), row('a', 'assistant', '后台运行中'),
      ] }), readState,
    }, op.operation_id, { budgetMs: 250 });
    assert.equal(out.status, 'working');
    assert.equal(out.result, undefined);
  }
});

test('审核：长前台任务不触发 background checkpoint', async () => {
  const engine = withRegistry([], { pollStartMs: 2, pollMaxMs: 4, backgroundMaxMs: 10 });
  const op = engine.register({ session_id: OP, input_id: 'foreground', confirmed: true });
  const out = await engine.wait({
    readHistory: async () => ({ messages: [
      row('u', 'user', 'task', { sourceCommandId: 'foreground' }), row('a', 'assistant', '阶段性输出'),
    ] }), readState: async () => ({ running: true, phase: 'running', background: [] }),
  }, op.operation_id, { budgetMs: 250 });
  assert.equal(out.status, 'working');
  assert.equal(out.checkpoint, undefined);
  assert.equal(out.wait_timed_out, true);
});
