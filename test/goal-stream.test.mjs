// R29-3（0.11.2）：Goal pause/resume stale 重试的视图路径单测——订阅投影安静窗判定、
// 不重读快照、revisionAtDecision 快追、3 秒预算内至多 10 次重发。
// 自建 request/environment（不占受控栈端口）；桌面 revision 用时间函数建模「每秒推进一次、行间安静」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionService } from '../lib/session-service.mjs';

const SESSION = 'sess_stream';
// 夹具与服务内部的等待定时器都是 unref 的（生产进程里有常驻句柄兜底）；裸测试进程要靠
// keepAlive 句柄撑住事件循环，否则循环排空、未决 Promise 被判 ERR_TEST_FAILURE。
const keepAlive = async fn => {
  const keep = setInterval(() => {}, 1000);
  try { return await fn(); } finally { clearInterval(keep); }
};
const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

/** 自建桌面：snapshot revision 固定 100/epoch-s；goal 命令带可注入往返延迟，
 *  baseRevision !== revAt() 判 stale（revisionAtDecision=判定时的当前值）——真机 ACK 形状。 */
const makeHarness = ({ revAt, viewOf = null, latencyMs = 250, streaming = true }) => {
  const state = { goalCommands: [], goal: { targetId: 'goal-stream-1', objective: '流式目标', status: 'active' }, decides: 0 };
  const request = async req => {
    switch (req.action) {
      case 'target': return { workspace: '/w' };
      case 'attach': case 'detach': case 'access': return {};
      case 'detail': return { snapshot: {
        revision: 100, logEpoch: 'epoch-s',
        goal: { ...state.goal },
        control: { activeWorks: streaming ? [{ foregroundExecutionId: 'fg' }] : [] },
        config: { mode: 'yolo' },
        availability: { pauseGoal: { allowed: true }, resumeGoal: { allowed: true } },
      } };
      case 'goal': {
        if (latencyMs > 0) await sleep(latencyMs);
        const current = revAt(state);
        const type = { pause: 'pauseGoal', resume: 'resumeGoal', set: 'sendGoalCommand' }[req.body.operation];
        if (req.body.operation !== 'set' && req.body.revision !== current) {
          state.goalCommands.push({ type, baseRevision: req.body.revision, status: 'stale', revisionAtDecision: current });
          return { commandId: req.body.id ?? 'cmd', status: 'stale',
            reasonCode: 'proto.staleRevision', revisionAtDecision: current };
        }
        if (type !== 'sendGoalCommand') state.goal.status = type === 'pauseGoal' ? 'paused' : 'active';
        state.goalCommands.push({ type, baseRevision: req.body.revision, status: 'accepted' });
        return { commandId: req.body.id ?? 'cmd', status: 'accepted', revisionAtDecision: current, result: { type } };
      }
      default: throw new Error(`fixture: 未实现的 action ${req.action}`);
    }
  };
  const service = createSessionService({ request, engine: viewOf ? { goalBindingFor: viewOf } : null });
  const environment = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  return { service, environment, state };
};
const call = (harness, operation, extra = {}) => harness.service.goalChange(harness.environment,
  { session_id: SESSION, operation, expected_goal_id: 'goal-stream-1', ...extra });

test('0.11.2：无投影时靠 revisionAtDecision 快追——首发落后一步，一次重发即中，全程只有命令往返', { timeout: 20_000 }, async () => keepAlive(async () => {
  // 桌面当前 = 快照 +1（快照落后一步的静态形态）：首发改判过期，重发用 ACK 的 revisionAtDecision 命中
  const harness = makeHarness({ revAt: () => 101, latencyMs: 250, streaming: false });
  const started = Date.now();
  const out = await call(harness, 'pause');
  const elapsed = Date.now() - started;
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.revision_retries, 1, '首发改判过期，重发一次命中');
  assert.equal(elapsed < 3000, true, `耗时 ${elapsed}ms 应 ≤3 秒`);
  assert.deepEqual(harness.state.goalCommands.map(row => row.baseRevision), [100, 101],
    '重发绑定取自 revisionAtDecision，全程没有重读快照');
}));

test('0.11.2：投影安静窗——revision 每秒推进、行间约 1 秒安静，发送落进安静窗一次成功', { timeout: 20_000 }, async () => keepAlive(async () => {
  const t0 = Date.now();
  const revAt = () => 100 + Math.floor((Date.now() - t0) / 1000);
  const harness = makeHarness({ revAt, latencyMs: 250, viewOf: () => ({ revision: revAt(), logEpoch: 'epoch-s' }) });
  const started = Date.now();
  const out = await call(harness, 'pause');
  const elapsed = Date.now() - started;
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(elapsed < 3000, true, `耗时 ${elapsed}ms 应 ≤3 秒`);
  const sent = harness.state.goalCommands.at(-1);
  assert.equal(sent.status, 'accepted', '最后一次发送应被桌面受理');
  assert.equal(out.revision_retries ?? 0, harness.state.goalCommands.length - 1);
}));

test('0.11.2：调用方带来过期 revision，投影可用时换绑投影值，零 stale 行', { timeout: 20_000 }, async () => keepAlive(async () => {
  const harness = makeHarness({ revAt: () => 101, latencyMs: 100, streaming: false,
    viewOf: () => ({ revision: 101, logEpoch: 'epoch-s' }) });
  const out = await call(harness, 'pause', { revision: 999_999_999, log_epoch: 'bogus-epoch' });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.revision_retries, undefined, '换绑投影值一次命中');
  assert.equal(harness.state.goalCommands.length, 1, '零 stale 行');
  assert.equal(harness.state.goalCommands[0].baseRevision, 101, '绑定取投影值，不照发调用方的过期值');
}));

test('0.11.2：无投影且判定永远追不上——3 秒预算内 10 次重发耗尽，恰好 11 次命令，回 goal-stale-revision', { timeout: 20_000 }, async () => keepAlive(async () => {
  const harness = makeHarness({ revAt: state => 300 + (state.decides += 1), latencyMs: 150, streaming: false });
  const started = Date.now();
  const out = await call(harness, 'pause');
  const elapsed = Date.now() - started;
  assert.equal(out.ok, false);
  assert.equal(out.error, 'goal-stale-revision');
  assert.equal(out.revision_retries, 10, '重发 10 次耗尽');
  assert.equal(harness.state.goalCommands.length, 11, '首次 + 10 次重发');
  assert.equal(elapsed < 3000, true, `耗尽耗时 ${elapsed}ms，应在 3 秒预算内`);
  assert.equal(out.current?.targetId, 'goal-stream-1');
  assert.equal(out.current?.revision, harness.state.goalCommands.at(-1).revisionAtDecision,
    '回执 current.revision 取末次 ACK 的 revisionAtDecision');
  assert.equal(harness.state.goal.status, 'active', '失败不改变目标状态');
}));

test('0.11.2：安静窗等不到（投影推进快于 300ms）——预算耗尽仍尽力发一次，不悬挂', { timeout: 30_000 }, async () => keepAlive(async () => {
  const t0 = Date.now();
  const harness = makeHarness({
    revAt: state => 400 + Math.floor((Date.now() - t0) / 100) + state.decides,
    latencyMs: 100, viewOf: () => ({ revision: 400 + Math.floor((Date.now() - t0) / 100), logEpoch: 'epoch-s' }) });
  const started = Date.now();
  const out = await call(harness, 'pause');
  const elapsed = Date.now() - started;
  assert.equal(out.ok, false);
  assert.equal(out.error, 'goal-stale-revision');
  assert.equal(elapsed < 5000, true, `耗时 ${elapsed}ms，预算耗尽后应尽快返回`);
  assert.equal(harness.state.goalCommands.length >= 1, true, '预算内至少尽力发送一次');
}));
