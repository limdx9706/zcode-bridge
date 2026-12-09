// R25：延迟输入（排队中/待并入回合）的结算保护与队列可见（R25-B）、发送错误结构化（R25-C）。
// 真实缺陷（2026-12-10 生产 hub 0.9.5）：mode=queue 的任务被桌面受理后一直留在队列里没有执行，
// 句柄却凭「基准行之后别的回合的回复」结算 completed。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait } from '../lib/execution-wait.mjs';
import { createSessionService } from '../lib/session-service.mjs';

const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], reasoningChars: 0, ...extra });
const INPUT = 'cmd-q1';
const START = 1_700_000_000_000;
const serviceEnv = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };

/** 可控时钟：每次权威分类把时钟拨快 stepMs（引擎的预算与阈值都按这个时钟走）。 */
function rig({ history, state, stepMs = 20_000, register = {} } = {}) {
  const clock = { t: START };
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10,
    backgroundPollMs: 10, now: () => clock.t });
  const op = engine.register({ session_id: 'sess_r25', workspace: '/w', input_id: INPUT,
    after_message_id: 'a0', after_created: START - 10_000, mode: 'queue', delivery: 'queue', confirmed: true, ...register });
  const readers = {
    readHistory: async () => ({ ok: true, messages: history() }),
    readState: async () => { clock.t += stepMs; return state(); },
  };
  return { engine, op, readers, clock };
}
/** 基准行之后是别的回合的稳定回复——旧实现据此把延迟输入结算成 completed。 */
const foreign = () => [row('a0', 'assistant', '前一个任务的回复'), row('a1', 'assistant', '前一个任务的最终回复')];
const queued = (autoDrain = true, extra = {}) => ({ running: false, phase: 'completedSuccess', pending: [],
  queue: { autoDrain, items: [{ sourceCommandId: INPUT, kind: 'sendText', dispatch: { state: 'queued' } }], ...extra } });

test('R25-B：队列暂停（autoDrain=false）→ stalled / queue-held，句柄保持 working，不凭别的回合的行结算', async () => {
  const { engine, op, readers } = rig({ history: foreign, state: () => queued(false, { pauseReason: 'manual' }) });
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 400_000 });
  assert.equal(out.status, 'stalled');
  assert.equal(out.stall_reason, 'queue-held');
  assert.equal(out.queue.autoDrain, false);
  assert.equal(out.queue.pauseReason, 'manual');
  assert.equal(out.result, undefined, '排队中的输入没有结果');
  assert.equal(engine.get(op.operation_id).state, 'working');
  // 冷却期内续等：继续阻塞，不重复回执；预算耗尽时带等待态
  const again = await engine.wait(readers, op.operation_id, { budgetMs: 50_000 });
  assert.equal(again.status, 'working');
  assert.equal(again.wait_timed_out, true);
  assert.equal(again.waiting_on, 'queue');
});

test('R25-B：队列未暂停，但会话空闲后一直不消费 → 空闲满阈值后 stalled / queue-stuck', async () => {
  const { engine, op, readers } = rig({ history: foreign, state: () => queued(true) });
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 400_000 });
  assert.equal(out.status, 'stalled');
  assert.equal(out.stall_reason, 'queue-stuck');
  assert.ok(out.stalled_since >= START);
  assert.equal(out.result, undefined);
});

test('R25-B：排队项消失且从未进入历史 → failed / queued-input-dropped（反向：旧实现在此处返回 completed）', async () => {
  const { engine, op, readers } = rig({ history: foreign,
    state: () => ({ running: false, phase: 'completedSuccess', pending: [], queue: { autoDrain: true, items: [] } }) });
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 400_000 });
  assert.equal(out.status, 'failed');
  assert.equal(out.last_error.code, 'queued-input-dropped');
  assert.equal(out.result, undefined);
  // 终态落盘后重复等待返回同一结论
  const again = await engine.wait(readers, op.operation_id, { budgetMs: 5_000 });
  assert.equal(again.status, 'failed');
});

test('R25-B：前一回合还在跑时继续等；排队项被消费、输入行落盘后按自己的回合完成', async () => {
  let landed = false;
  const history = () => (landed
    ? [...foreign(), row('u1', 'user', '我的任务', { sourceCommandId: INPUT }), row('a2', 'assistant', '我的回复')]
    : foreign());
  const { engine, op, readers } = rig({ history,
    state: () => ({ running: !landed, phase: 'completedSuccess', pending: [],
      queue: { autoDrain: true, items: landed ? [] : [{ sourceCommandId: INPUT }] } }) });
  const first = await engine.wait(readers, op.operation_id, { budgetMs: 50_000 });
  assert.equal(first.status, 'working');
  assert.equal(first.wait_timed_out, true);
  landed = true;
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 400_000 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, '我的回复');
});

test('R25-B：快照不带队列信息 → 无从判定，继续等（不结算）', async () => {
  const { engine, op, readers } = rig({ history: foreign,
    state: () => ({ running: false, phase: 'completedSuccess', pending: [] }) });
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 100_000 });
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, true);
});

test('R25-B：startNow 输入保持既有口径——输入行缺失时仍按基准行之后的稳定回复结算', async () => {
  const { engine, op, readers } = rig({ history: foreign,
    state: () => ({ running: false, phase: 'completedSuccess', pending: [] }),
    register: { mode: 'send', delivery: 'startNow' } });
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 400_000 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, '前一个任务的最终回复');
});

test('R25-A/B：inspect 带出全部在途工作的 sourceCommandId 与队列摘要；state() 的队列项带正文', async () => {
  const service = createSessionService({ request: async req => {
    if (req.action === 'target') return { workspace: '/w' };
    if (req.action === 'detail') return { snapshot: {
      control: { phase: 'running', activeWorks: [
        { kind: 'turnSteer', sourceCommandId: 'cmd-steer', startedAt: 200 },
        { kind: 'primaryTurn', foregroundExecutionId: 'x', sourceCommandId: 'cmd-1', startedAt: 150 },
      ] },
      queue: { autoDrain: true, items: [{ sourceCommandId: 'cmd-2', kind: 'sendText', text: '排队中', dispatch: { state: 'queued' } }] },
      pendingInteractions: [],
    } };
    return {};
  } });
  const out = await service.inspect(serviceEnv, { session_id: 'sess_r25' });
  assert.deepEqual(out.turnSourceCommandIds, ['cmd-steer', 'cmd-1']);
  assert.equal(out.turnSourceCommandId, 'cmd-steer', '兼容字段保持原语义（第一条带 id 的工作）');
  assert.deepEqual(out.queue, { autoDrain: true, pauseReason: null, count: 1,
    items: [{ sourceCommandId: 'cmd-2', kind: 'sendText', dispatch: 'queued' }] });
  const state = await service.state(serviceEnv, { session_id: 'sess_r25' });
  assert.equal(state.queue.items[0].text, '排队中');
});

test('R25-B：send 回执记录投递方式；被桌面排队时附队列摘要，队列暂停时给出警告', async () => {
  const registered = [];
  const engine = { register: fields => { registered.push(fields); return { operation_id: 'op_r25' }; } };
  const service = createSessionService({ engine, request: async req => {
    if (req.action === 'target') return { workspace: '/w' };
    if (req.action === 'history') return { messages: [{ info: { messageId: 'a0', role: 'assistant', time: { created: 5 } } }] };
    if (req.action === 'detail') return { snapshot: { config: { mode: 'yolo' },
      queue: { autoDrain: false, pauseReason: 'stopped', items: [] }, pendingInteractions: [] } };
    if (req.action === 'send') return { status: 'accepted', result: { type: 'inputAccepted', delivery: 'queue', inputId: req.body.id } };
    return {};
  } });
  const out = await service.submitSend(serviceEnv, { session_id: 'sess_r25', text: 'x', mode: 'queue' });
  assert.equal(out.ok, true);
  assert.equal(out.delivery, 'queue');
  assert.equal(out.queue.autoDrain, false);
  assert.match(out.warning, /暂停/);
  assert.equal(registered[0].delivery, 'queue');
  assert.equal(registered[0].input_id, out.inputId);
});

test('R25-C：send 之前撞上上游换代 → upstream-reconnecting（未送达、可重试），不登记句柄', async () => {
  const registered = [];
  const engine = { register: fields => { registered.push(fields); return { operation_id: 'op_x' }; } };
  const service = createSessionService({ engine, request: async req => {
    if (req.action === 'target') return { workspace: '/w' };
    if (req.action === 'history') throw new Error('ChannelClient disposed');
    return {};
  } });
  const out = await service.submitSend(serviceEnv, { session_id: 'sess_r25', text: 'x' });
  assert.equal(out.ok, false);
  assert.equal(out.error, 'upstream-reconnecting');
  assert.equal(out.retryable, true);
  assert.equal(out.operation_id, undefined);
  assert.equal(registered.length, 0);
});

test('R25-C：send 发出后撞上上游换代 → send-unconfirmed 并带 command_id（先核对历史再重发）', async () => {
  let sentId = null;
  const service = createSessionService({ engine: { register: () => ({ operation_id: 'op_x' }) }, request: async req => {
    if (req.action === 'target') return { workspace: '/w' };
    if (req.action === 'history') return { messages: [] };
    if (req.action === 'detail') return { snapshot: { config: { mode: 'yolo' } } };
    if (req.action === 'send') { sentId = req.body.id; throw new Error('ChannelClient disposed'); }
    return {};
  } });
  const out = await service.submitSend(serviceEnv, { session_id: 'sess_r25', text: 'x' });
  assert.equal(out.ok, false);
  assert.equal(out.error, 'send-unconfirmed');
  assert.equal(out.command_id, sentId);
  assert.equal(out.operation_id, undefined);
});

// ---- R25-E：input_required 可恢复（作答后续等同一句柄） ----
test('R25-E：交互被作答后，同一句柄续等恢复为等待并拿到最终回复；交互仍在时重复回执', async () => {
  let pending = true;
  let finished = false;
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10 });
  const op = engine.register({ session_id: 'sess_r25e', workspace: '/w', input_id: INPUT, confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u1', 'user', '任务', { sourceCommandId: INPUT }),
      row('a1', 'assistant', '请选择方案', { completed: 2 }),
      ...(finished ? [row('a2', 'assistant', '最终结果')] : []),
    ] }),
    readState: async () => (pending
      ? { running: true, phase: 'running', pending: [{ interactionId: 'i1', kind: 'userInput' }] }
      : { running: !finished, phase: finished ? 'completedSuccess' : 'running', pending: [] }),
  };
  const first = await engine.wait(readers, op.operation_id, { budgetMs: 800 });
  assert.equal(first.status, 'input_required');
  assert.equal(first.pending[0].interactionId, 'i1');
  const again = await engine.wait(readers, op.operation_id, { budgetMs: 800 });
  assert.equal(again.status, 'input_required', '交互仍在 pending：重复回执');
  pending = false;
  finished = true;
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 1500 });
  assert.equal(out.status, 'completed', '作答后同一句柄继续等待到最终回复');
  assert.equal(out.result.text, '最终结果');
});

test('R25-E：核对 pending 时状态读取失败 → 仍回执 input_required（不误恢复）', async () => {
  let fail = false;
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10 });
  const op = engine.register({ session_id: 'sess_r25e2', workspace: '/w', input_id: INPUT, confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [row('u1', 'user', '任务', { sourceCommandId: INPUT }), row('a1', 'assistant', '请选择')] }),
    readState: async () => { if (fail) throw new Error('boom'); return { running: true, phase: 'running', pending: [{ interactionId: 'i1' }] }; },
  };
  assert.equal((await engine.wait(readers, op.operation_id, { budgetMs: 800 })).status, 'input_required');
  fail = true;
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 800 });
  assert.equal(out.status, 'input_required');
  assert.equal(engine.get(op.operation_id).state, 'input_required');
});
