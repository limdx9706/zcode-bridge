// R24：回合进行中的界面插话不是回合边界。
// 真实事故（2026-12-09 hub 0.9.4）：回归任务运行到一半，用户在 ZCode 界面直接发了一条消息，作为插话进入
// 同一个仍在进行的回合。引擎的旧规则「本次输入之后出现新用户行 ⇒ 本回合已收口」把插话前的最后一条
// 中间文本（一行说明 + 一个已完成的工具调用）当成最终结果结算 completed，任务实际还在跑。
// 运行中的前台工作带 sourceCommandId / startedAt：由本次输入发起 ⇒ 新用户行是插话 ⇒ 继续等，
// 并记下插话行让后续切片跨过它，回合真正结束时取最后一条输出。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait, sliceFresh, turnOwnedByThisInput } from '../lib/execution-wait.mjs';
import { summarizeMessage } from '../lib/terminal.mjs';

const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });
const INPUT = 'cmd-r24';

test('R24 切片：已确认的插话行不作边界；未确认的用户行仍是边界并给出其行 id', () => {
  const rows = [
    row('u1', 'user', '跑回归', { sourceCommandId: INPUT }),
    row('a1', 'assistant', '中间文本', { completed: 2 }),
    row('u2', 'user', '界面插话'),
    row('a2', 'assistant', '最终汇报', { completed: 2 }),
  ];
  const cut = sliceFresh(rows, { inputId: INPUT });
  assert.equal(cut.turnClosed, true);
  assert.equal(cut.nextUserRowId, 'u2');
  assert.deepEqual(cut.fresh.map(r => r.id), ['a1']);
  const through = sliceFresh(rows, { inputId: INPUT, interjections: ['u2'] });
  assert.equal(through.turnClosed, false);
  assert.equal(through.nextUserRowId, null);
  assert.deepEqual(through.fresh.map(r => r.id), ['a1', 'u2', 'a2']);
  const newTask = sliceFresh([...rows, row('u3', 'user', '新任务'), row('a3', 'assistant', 'x')],
    { inputId: INPUT, interjections: ['u2'] });
  assert.equal(newTask.turnClosed, true);
  assert.equal(newTask.nextUserRowId, 'u3');
  assert.deepEqual(newTask.fresh.map(r => r.id), ['a1', 'u2', 'a2']);
});

test('R24 归属判定：sourceCommandId 优先；缺失时按开始时间不晚于输入行 + 容差', () => {
  const entry = { input_id: INPUT, input_created: 1_000 };
  assert.equal(turnOwnedByThisInput(entry, { turnSourceCommandId: INPUT, turnStartedAt: 999_999 }), true);
  assert.equal(turnOwnedByThisInput(entry, { turnSourceCommandId: 'cmd-other', turnStartedAt: 995 }), false);
  assert.equal(turnOwnedByThisInput(entry, { turnStartedAt: 995 }), true, '桌面先开回合、后落输入行');
  assert.equal(turnOwnedByThisInput(entry, { turnStartedAt: 5_500 }), true, '容差内');
  assert.equal(turnOwnedByThisInput(entry, { turnStartedAt: 9_000 }), false, '晚于输入行 8 秒：不是本次输入发起的回合');
  assert.equal(turnOwnedByThisInput(entry, {}), false, '无归属信息：按既有口径（边界后新用户行 = 回合收口）');
});

function makeEngine() {
  return createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10 });
}

test('R24 回合进行中的界面插话：不结算；回合真正结束后取最后一条输出', async () => {
  const engine = makeEngine();
  const op = engine.register({ session_id: 'sess_r24_interject', workspace: '/w', input_id: INPUT, confirmed: true });
  let finished = false;
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u1', 'user', '跑全量回归', { sourceCommandId: INPUT, created: 1_000 }),
      row('a1', 'assistant', '第 2 项：PW 受控套件逐组整包：', { completed: 1_010, tools: [{ tool: 'Bash', status: 'completed' }] }),
      row('u2', 'user', '界面插话', { created: 1_020 }),
      // 插话之后同一回合继续：先是一个在跑的工具，最后才是真正的汇报
      row('a2', 'assistant', finished ? '最终汇报：四项全部通过' : '继续 B 组',
        { completed: finished ? 1_040 : null, tools: finished ? [] : [{ tool: 'Bash', status: 'running' }] }),
    ] }),
    readState: async () => ({ running: !finished, phase: finished ? 'completedSuccess' : 'running', pending: [],
      turnSourceCommandId: INPUT, turnStartedAt: 995 }),
  };
  const first = await engine.wait(readers, op.operation_id, { budgetMs: 400 });
  assert.equal(first.status, 'working', `插话不得被当成回合结束（实际 ${first.status}）`);
  assert.equal(first.wait_timed_out, true);
  assert.deepEqual(engine.get(op.operation_id)._interjections, ['u2'], '插话行被记下，后续切片跨过它');
  finished = true;
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 1500 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, '最终汇报：四项全部通过', '结果是回合的最后一条输出，不是插话前的中间文本');
});

test('R24 边界后的用户行属于新任务（运行中的回合由别的输入发起）：仍按原口径结算', async () => {
  const engine = makeEngine();
  const op = engine.register({ session_id: 'sess_r24_newtask', workspace: '/w', input_id: INPUT, confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u1', 'user', '旧任务', { sourceCommandId: INPUT, created: 1_000 }),
      row('a1', 'assistant', '旧任务做完了', { completed: 1_010 }),
      row('u2', 'user', '新任务', { sourceCommandId: 'cmd-other', created: 2_000 }),
      row('a3', 'assistant', '新任务在跑', { completed: null }),
    ] }),
    readState: async () => ({ running: true, phase: 'running', pending: [],
      turnSourceCommandId: 'cmd-other', turnStartedAt: 2_001 }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 1500 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, '旧任务做完了');
});

test('R24 权威分类不带归属字段（旧桌面/夹具）：保持既有口径', async () => {
  const engine = makeEngine();
  const op = engine.register({ session_id: 'sess_r24_legacy', workspace: '/w', input_id: INPUT, confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u1', 'user', '旧任务', { sourceCommandId: INPUT, created: 1_000 }),
      row('a1', 'assistant', '旧任务做完了', { completed: 1_010 }),
      row('u2', 'user', '新任务', { created: 2_000 }),
    ] }),
    readState: async () => ({ running: true, phase: 'running', pending: [] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 1500 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, '旧任务做完了');
});


test('R24 inspect：带出运行中前台工作的 sourceCommandId 与最早 startedAt', async () => {
  const { createSessionService } = await import('../lib/session-service.mjs');
  const service = createSessionService({ request: async req => {
    if (req.action === 'target') return { workspace: '/w' };
    if (req.action === 'detail') return { snapshot: { control: { activeWorks: [
      { kind: 'primaryTurn', foregroundExecutionId: 'x', sourceCommandId: 'cmd-1', startedAt: 200 },
      { kind: 'other', startedAt: 150 },
    ] } } };
    return {};
  } });
  const out = await service.inspect({ services: { zcodeAgentService: { ensureSessionReady: async () => {} } } },
    { session_id: 'sess_r24_inspect' });
  assert.equal(out.running, true);
  assert.equal(out.turnSourceCommandId, 'cmd-1');
  assert.equal(out.turnStartedAt, 150);
});

// ---- R25-A：插话行按行元数据判定，不再依赖「分类时回合仍在跑」 ----
// 生产实测（2026-12-10）：工具调用行结束 2.8 秒后回合就结束了，分类晚于回合结束，
// R24 的补登记来不及——切片止于插话行，结果取到插话前的工具调用行（正文为空）。
test('R25-A：插话行带元数据时，分类晚于回合结束也取回合最后一条输出（真实行序复刻）', async () => {
  const engine = makeEngine();
  const op = engine.register({ session_id: 'sess_r25a', workspace: '/w', input_id: INPUT, confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u1', 'user', '跑全量回归', { sourceCommandId: INPUT, created: 1_000 }),
      row('a1', 'assistant', '', { completed: 1_010, tools: [{ tool: 'Bash', status: 'completed' }] }),
      row('u2', 'user', '界面插话', { created: 1_020, steer: true }),
      row('a2', 'assistant', 'T1 完成', { completed: 1_040 }),
    ] }),
    readState: async () => ({ running: false, phase: 'completedSuccess', pending: [] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 1500 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, 'T1 完成', '结果是回合最后一条输出');
  assert.equal(out.result.toolCalls, 0);
});

test('R25-A（反向）：同一行序去掉插话标记 → 切片止于该行，结果是它之前的最后一行', async () => {
  const engine = makeEngine();
  const op = engine.register({ session_id: 'sess_r25a_rev', workspace: '/w', input_id: INPUT, confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u1', 'user', '跑全量回归', { sourceCommandId: INPUT, created: 1_000 }),
      row('a1', 'assistant', '', { completed: 1_010, tools: [{ tool: 'Bash', status: 'completed' }] }),
      row('u2', 'user', '界面插话', { created: 1_020 }),
      row('a2', 'assistant', 'T1 完成', { completed: 1_040 }),
    ] }),
    readState: async () => ({ running: false, phase: 'completedSuccess', pending: [] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 1500 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.id, 'a1', '没有标记时该行仍是回合边界');
});

test('R25-A：两条插话行都被跨过；插话行之后属于另一任务的用户行仍是边界', () => {
  const rows = [
    row('u1', 'user', '跑回归', { sourceCommandId: INPUT }),
    row('a1', 'assistant', '中间文本'),
    row('u2', 'user', '插话一', { steer: true }),
    row('a2', 'assistant', '继续'),
    row('u3', 'user', '插话二', { steer: true }),
    row('a3', 'assistant', '最终汇报'),
    row('u4', 'user', '新任务', { sourceCommandId: 'cmd-other' }),
    row('a4', 'assistant', '新任务回复'),
  ];
  const cut = sliceFresh(rows, { inputId: INPUT });
  assert.equal(cut.turnClosed, true);
  assert.equal(cut.nextUserRowId, 'u4');
  assert.deepEqual(cut.fresh.map(r => r.id), ['a1', 'u2', 'a2', 'u3', 'a3']);
});

test('R25-A：summarizeMessage 识别五种插话落库形状；普通输入与回退为排队的 steer 不算', () => {
  const raw = metadata => ({ info: { messageId: 'u', role: 'user', time: {}, metadata }, parts: [{ type: 'text', text: 'x' }] });
  assert.equal(summarizeMessage(raw({ turnSteerDelivery: 'guide' })).steer, true);
  assert.equal(summarizeMessage(raw({ inputPresentation: 'user_steer' })).steer, true);
  assert.equal(summarizeMessage(raw({ conversationInputIntent: { steer: { state: 'guided' } } })).steer, true);
  assert.equal(summarizeMessage(raw({ conversationInputIntent: { delivery: { admitted: 'guide' } } })).steer, true);
  assert.equal(summarizeMessage(raw({ inputIntent: { admittedDelivery: 'guide' } })).steer, true);
  assert.equal(summarizeMessage(raw({ inputIntent: { requestedDelivery: 'startNow', admittedDelivery: 'startNow' },
    conversationInputIntent: { steer: { state: 'notRequested' }, delivery: { admitted: 'startNow' } } })).steer, false);
  assert.equal(summarizeMessage(raw({ conversationInputIntent: { steer: { state: 'fellBack' }, delivery: { admitted: 'queue' } } })).steer, false);
  // 生产原始行（2026-12-10 00:17 的 guide 行）：多个标记同时成立
  const real = summarizeMessage(raw({ turnSteerDelivery: 'guide', inputPresentation: 'user_steer',
    inputIntent: { requestedDelivery: 'guide', admittedDelivery: 'guide' },
    conversationInputIntent: { steer: { state: 'guided' }, delivery: { admitted: 'guide' }, dispatch: { state: 'drained' } } }));
  assert.equal(real.steer, true);
});

test('R25-A：归属按全部在途工作比对——插话自己的 turnSteer 工作排在前面时仍认得本次输入', () => {
  assert.equal(turnOwnedByThisInput({ input_id: 'X' }, { turnSourceCommandIds: ['steer', 'X'], turnStartedAt: 999_999 }), true);
  assert.equal(turnOwnedByThisInput({ input_id: 'Z' }, { turnSourceCommandIds: ['steer', 'X'], turnStartedAt: 1 }), false);
  assert.equal(turnOwnedByThisInput({ input_id: 'X', input_created: 1_000 }, { turnSourceCommandIds: [], turnStartedAt: 995 }), true,
    '没有任何工作带 id 时才按开始时间回退');
});

