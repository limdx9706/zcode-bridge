// R18：等待绑定到任务（在途工作感知 + 输入行滚出续追）。
// R18-1：inspect 带在途工作（background/subagentsRunning/goalActive）；
//        夹具快照的 backgroundWorks 条目形状照 8.10 地面真相。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionService } from '../lib/session-service.mjs';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };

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
