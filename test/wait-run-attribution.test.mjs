// R26：运行归属——排队发出的任务与前一任务的后台续接交错时，各句柄拿各自的结果。
// 真实事故（2026-12-10 hub 0.9.7 生产探针 run2，.local/acceptance-auto-20261210/run2）：A2（前台回合结束后后台
// sleep 仍在跑）运行中发出 B2，hub 在会话空闲时把 B2 发出；B2 回复后 A2 的后台结束、续接回合输出「A2 完成」。
// 旧的边界切片把 B2 输入行之后直到下一条用户行的全部输出当作 B2 的结果——B2 的句柄返回了「A2 完成」；
// A2 的句柄则停在续接之前的「等待 25 秒计时完成。」。
// 官方落库形状（桌面 4.2.0，~/.zcode/cli/db/db.sqlite）：助手行带 parentID 指向发起这段输出的用户行；后台唤醒
// 是一条界面历史不返回的合成用户行（source=background_task、originMeta.workId），时间与后台工作的 endedAt
// 相同，其后的助手行以它为父行。历史接口把 parentID 作为 info.parentMessageId 返回。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait, attributeRun, rowsOfRun, sliceFresh } from '../lib/execution-wait.mjs';
import { summarizeMessage, publicSummary } from '../lib/terminal.mjs';

const row = (id, role, text, extra = {}) => ({
  id, role, created: 1, completed: 2, text, tools: [], reasoningChars: 0, ...extra,
});
const ids = rows => rows.map(item => item.id);
// backgroundPollMs 默认 15 秒（等后台期间的读取节奏）；引擎级用例把它压到 20 毫秒
const makeEngine = () => createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10, backgroundPollMs: 20 });

// 生产探针 run2 的行序与桌面时钟（毫秒）。
const RUN2 = [
  row('uA', 'user', 'A2 任务', { sourceCommandId: 'cmd-a', created: 1796872169827 }),
  row('aA1', 'assistant', '', { parentId: 'uA', created: 1796872169890, completed: 1796872176652,
    tools: [{ tool: 'Bash', status: 'completed' }] }),
  row('aA2', 'assistant', '等待 25 秒计时完成。', { parentId: 'uA', created: 1796872176667, completed: 1796872178645 }),
  row('uB', 'user', 'B2 任务', { sourceCommandId: 'cmd-b', created: 1796872189183 }),
  row('aB1', 'assistant', 'B2 完成', { parentId: 'uB', created: 1796872189311, completed: 1796872189916 }),
  // 父行是后台唤醒的合成输入（不在窗口里）
  row('aA3', 'assistant', 'A2 完成', { parentId: 'msg_wake_a', created: 1796872201529, completed: 1796872204478 }),
];
const WORK_A = { workId: 'exec_A', startedAt: 1796872176631, endedAt: 1796872201494, status: 'resultPending' };

test('R26 summarizeMessage：助手行带出父行 id（历史接口 parentMessageId / 落库 parentID）', () => {
  const summarized = summarizeMessage({ info: { messageId: 'm1', role: 'assistant', parentMessageId: 'u1',
    time: { created: 1, completed: 2 } }, parts: [{ type: 'text', text: 'x' }] });
  assert.equal(summarized.parentId, 'u1');
  assert.equal(summarizeMessage({ info: { id: 'm2', role: 'assistant', parentID: 'u2' }, parts: [] }).parentId, 'u2');
  assert.equal(summarizeMessage({ info: { id: 'm3', role: 'assistant' }, parts: [] }).parentId, null);
});

test('R26 工具回执：摘要行里的父行 id 只供等待引擎使用，读会话的回执不带它', () => {
  const summarized = summarizeMessage({ info: { messageId: 'm1', role: 'assistant', parentMessageId: 'u1',
    time: { created: 1, completed: 2 } }, parts: [{ type: 'text', text: 'x' }] });
  const outgoing = publicSummary({ ok: true, totalMessages: 1, messages: [summarized] });
  assert.deepEqual(Object.keys(outgoing.messages[0]).sort(), Object.keys(summarized).filter(key => key !== 'parentId').sort());
  assert.equal(summarized.parentId, 'u1', '引擎读取的行保留父行 id');
  const plain = { ok: true, messages: [{ id: 'u1', role: 'user', text: 'x' }] };
  assert.equal(publicSummary(plain), plain, '没有该字段时原样返回');
});

test('R26 归属：后台续接回合按「结束时刻紧贴的工作」归到发起它的运行；两个句柄各取各自的输出', () => {
  const lineage = attributeRun(RUN2, { works: [WORK_A] });
  assert.equal(lineage.hasKnown, true);
  assert.equal(lineage.runOf.get('aA3'), 'uA', '续接回合归到 A2 的运行');
  assert.equal(lineage.runAt(WORK_A.startedAt), 'uA');
  const freshA = sliceFresh(RUN2, { inputId: 'cmd-a' }).fresh;
  const freshB = sliceFresh(RUN2, { inputId: 'cmd-b' }).fresh;
  assert.deepEqual(ids(freshB), ['aB1', 'aA3'], '边界切片把别的运行的续接行也围了进来');
  assert.deepEqual(ids(rowsOfRun(RUN2, { inputRowId: 'uA', fresh: freshA, lineage })), ['aA1', 'aA2', 'aA3'],
    'A2 的输出 = 自己的回合 + 自己后台工作的续接回合（排在 B2 的输入行之后）');
  assert.deepEqual(ids(rowsOfRun(RUN2, { inputRowId: 'uB', fresh: freshB, lineage })), ['aB1'],
    'B2 的输出不含 A2 的续接回合');
});

test('R26 归属：回合中插话的句柄与原任务句柄同属一次运行，结果都是该运行的最后一条输出', () => {
  const rows = [
    row('uA3', 'user', 'A3 任务', { sourceCommandId: 'cmd-a3', created: 1796872428808 }),
    row('a3tool', 'assistant', '', { parentId: 'uA3', created: 1796872428877, completed: 1796872433993 }),
    row('a3wait', 'assistant', '等待 25 秒计时完成。', { parentId: 'uA3', created: 1796872434011, completed: 1796872437117 }),
    row('uG', 'user', 'G 插话', { sourceCommandId: 'cmd-g', steer: true, created: 1796872438143 }),
    row('aG', 'assistant', 'G 已收到。', { parentId: 'uG', created: 1796872438186, completed: 1796872445175 }),
    row('aA3final', 'assistant', 'A3 完成', { parentId: 'msg_wake_a3', created: 1796872458891, completed: 1796872462660 }),
  ];
  const lineage = attributeRun(rows, { works: [
    { workId: 'exec_A3', startedAt: 1796872433967, endedAt: 1796872458851, status: 'resultPending' }] });
  assert.equal(lineage.runOf.get('uG'), 'uA3', '插话行归它插入的那次运行');
  assert.equal(lineage.runOf.get('aA3final'), 'uA3');
  assert.deepEqual(ids(rowsOfRun(rows, { inputRowId: 'uA3',
    fresh: sliceFresh(rows, { inputId: 'cmd-a3' }).fresh, lineage })), ['a3tool', 'a3wait', 'uG', 'aG', 'aA3final']);
  assert.deepEqual(ids(rowsOfRun(rows, { inputRowId: 'uG',
    fresh: sliceFresh(rows, { inputId: 'cmd-g' }).fresh, lineage })), ['aG', 'aA3final']);
});

test('R26 归属：登记前已在运行的后台工作，它的续接行落在谁的切片里都不算谁的输出', () => {
  const rows = [
    row('uP', 'user', 'P 任务', { sourceCommandId: 'cmd-p', created: 1000 }),
    row('aP1', 'assistant', 'P 启动了后台', { parentId: 'uP', created: 1010, completed: 1020 }),
    row('uX', 'user', 'X 任务', { sourceCommandId: 'cmd-x', created: 5000 }),
    row('aX1', 'assistant', 'X 完成', { parentId: 'uX', created: 5010, completed: 5020 }),
    row('aP2', 'assistant', 'P 的后台完成', { parentId: 'msg_wake_p', created: 20040, completed: 20060 }),
  ];
  const lineage = attributeRun(rows, { works: [{ workId: 'exec_P', startedAt: 1500, endedAt: 20000 }] });
  assert.equal(lineage.runOf.get('aP2'), 'uP');
  assert.deepEqual(ids(rowsOfRun(rows, { inputRowId: 'uX', fresh: sliceFresh(rows, { inputId: 'cmd-x' }).fresh, lineage })), ['aX1']);
  assert.deepEqual(ids(rowsOfRun(rows, { inputRowId: 'uP', fresh: sliceFresh(rows, { inputId: 'cmd-p' }).fresh, lineage })), ['aP1', 'aP2']);
});

test('R26 归属：工作结束与续接行之间隔着别的回合的输出时不下结论（那次唤醒已被运行中的回合消化）', () => {
  const rows = [
    row('uP', 'user', 'P 任务', { sourceCommandId: 'cmd-p', created: 1000 }),
    row('aP1', 'assistant', 'P 启动了后台', { parentId: 'uP', created: 1010, completed: 1020 }),
    row('uX', 'user', 'X 任务', { sourceCommandId: 'cmd-x', created: 5000 }),
    row('aX1', 'assistant', 'X 完成', { parentId: 'uX', created: 5010, completed: 5020 }),
    row('aX2', 'assistant', 'X 仍在输出', { parentId: 'uX', created: 20010, completed: 20020 }),
    row('aP2', 'assistant', '续接', { parentId: 'msg_wake_p', created: 20040, completed: 20060 }),
  ];
  const lineage = attributeRun(rows, { works: [{ workId: 'exec_P', startedAt: 1500, endedAt: 20000 }] });
  assert.equal(lineage.runOf.get('aP2'), null);
});

test('R26 归属：R24 已确认的插话行（无插话标记）不另起一次运行', () => {
  const rows = [
    row('uX', 'user', 'X 任务', { sourceCommandId: 'cmd-x', created: 1000 }),
    row('aX1', 'assistant', '中间文本', { parentId: 'uX', created: 1010, completed: 1015 }),
    row('uN', 'user', '界面插话', { created: 1020 }),
    row('aN', 'assistant', '最终汇报', { parentId: 'uN', created: 1030, completed: 1040 }),
  ];
  const plain = attributeRun(rows);
  assert.equal(plain.runOf.get('aN'), 'uN');
  assert.deepEqual(ids(rowsOfRun(rows, { inputRowId: 'uX', fresh: sliceFresh(rows, { inputId: 'cmd-x' }).fresh,
    lineage: plain })), ['aX1']);
  const through = attributeRun(rows, { interjections: ['uN'] });
  assert.equal(through.runOf.get('aN'), 'uX');
  assert.deepEqual(ids(rowsOfRun(rows, { inputRowId: 'uX',
    fresh: sliceFresh(rows, { inputId: 'cmd-x', interjections: ['uN'] }).fresh, lineage: through })), ['aX1', 'uN', 'aN']);
});

test('R26 归属不可得（行不带父行 id）：沿用边界切片', () => {
  const rows = [
    row('u1', 'user', '任务', { sourceCommandId: 'cmd-x', created: 1000 }),
    row('a1', 'assistant', '第一段', { created: 1010 }),
    row('a2', 'assistant', '续接', { created: 2500 }),
  ];
  const lineage = attributeRun(rows, { works: [{ workId: 'w', startedAt: 1100, endedAt: 2490 }] });
  assert.equal(lineage.hasKnown, false);
  const fresh = sliceFresh(rows, { inputId: 'cmd-x' }).fresh;
  assert.equal(rowsOfRun(rows, { inputRowId: 'u1', fresh, lineage }), fresh);
});

test('R26 引擎：排队发出的任务与前一任务的后台续接交错，两个句柄各拿自己的最终回复', async () => {
  const engine = makeEngine();
  const opA = engine.register({ session_id: 'sess_r26_interleave', workspace: '/w', input_id: 'cmd-a', confirmed: true });
  const opB = engine.register({ session_id: 'sess_r26_interleave', workspace: '/w', input_id: 'cmd-b', confirmed: true });
  let stage = 'b-turn'; // b-turn：A 的前台回合已结束、A 的后台仍在跑，B 的回合进行中 → done：B 已回复，A 的后台结束并续接
  const readers = {
    readHistory: async () => ({ ok: true, messages: stage === 'b-turn' ? RUN2.slice(0, 5) : RUN2 }),
    readState: async () => (stage === 'b-turn'
      ? { running: true, phase: 'running', pending: [], turnSourceCommandId: 'cmd-b', turnStartedAt: 1796872189180,
        background: [{ ...WORK_A, endedAt: null, status: 'running' }] }
      : { running: false, phase: 'completedSuccess', pending: [], background: [WORK_A] }),
  };
  const held = await engine.wait(readers, opA.operation_id, { budgetMs: 300 });
  assert.equal(held.status, 'working', 'A 的后台工作还在跑：A 的句柄不结算');
  stage = 'done';
  const outB = await engine.wait(readers, opB.operation_id, { budgetMs: 2500 });
  assert.equal(outB.status, 'completed');
  assert.equal(outB.result.text, 'B2 完成', 'B2 的句柄不再拿到 A2 的续接输出');
  const outA = await engine.wait(readers, opA.operation_id, { budgetMs: 2500 });
  assert.equal(outA.status, 'completed');
  assert.equal(outA.result.text, 'A2 完成', 'A2 的句柄等到自己后台工作的续接回合');
});

test('R26 引擎：续接回合归属要用到权威快照里的工作结束时刻——结算前按最新工作列表重算', async () => {
  // 首次等待即面对「续接行已落盘」的窗口：读取历史时本句柄还没有任何后台工作信息
  const engine = makeEngine();
  const opB = engine.register({ session_id: 'sess_r26_settle', workspace: '/w', input_id: 'cmd-b', confirmed: true });
  let states = 0;
  const readers = {
    readHistory: async () => ({ ok: true, messages: RUN2 }),
    readState: async () => { states += 1; return { running: false, phase: 'completedSuccess', pending: [], background: [WORK_A] }; },
  };
  const out = await engine.wait(readers, opB.operation_id, { budgetMs: 2500 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, 'B2 完成');
  assert.ok(states >= 2, '第一次分类后发现归属变化，回到等待重新确认静默后再结算');
});

test('R26 引擎：别的运行的续接回合还在前台跑，不挡住本次句柄按自己的输出结算', async () => {
  const engine = makeEngine();
  const op = engine.register({ session_id: 'sess_r26_closed', workspace: '/w', input_id: 'cmd-x', confirmed: true });
  const messages = [
    row('uP', 'user', 'P 任务', { sourceCommandId: 'cmd-p', created: 1000 }),
    row('aP1', 'assistant', 'P 启动了后台', { parentId: 'uP', created: 1010, completed: 1020 }),
    row('uX', 'user', 'X 任务', { sourceCommandId: 'cmd-x', created: 5000 }),
    row('aX1', 'assistant', 'X 完成', { parentId: 'uX', created: 5010, completed: 5020 }),
    row('aP2', 'assistant', 'P 的后台还在说', { parentId: 'msg_wake_p', created: 20040, completed: null }),
  ];
  const readers = {
    readHistory: async () => ({ ok: true, messages }),
    readState: async () => ({ running: true, phase: 'running', pending: [],
      background: [{ workId: 'exec_P', startedAt: 1500, endedAt: 20000, status: 'resultPending' }] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 2500 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, 'X 完成');
});

test('R26 引擎：后来发出的任务自己启动的后台工作，不计入前一个句柄的在途工作', async () => {
  const engine = makeEngine();
  const op = engine.register({ session_id: 'sess_r26_later', workspace: '/w', input_id: 'cmd-x', confirmed: true });
  const messages = [
    row('uX', 'user', 'X 任务', { sourceCommandId: 'cmd-x', created: 1000 }),
    row('aX1', 'assistant', 'X 完成', { parentId: 'uX', created: 1010, completed: 1020 }),
    row('uY', 'user', 'Y 任务', { sourceCommandId: 'cmd-y', created: 2000 }),
    row('aY1', 'assistant', 'Y 在跑', { parentId: 'uY', created: 2010, completed: null }),
  ];
  const readers = {
    readHistory: async () => ({ ok: true, messages }),
    readState: async () => ({ running: true, phase: 'running', pending: [],
      background: [{ workId: 'exec_Y', startedAt: 2100, endedAt: null, status: 'running' }] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 2500 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, 'X 完成');
});


test('R26 引擎：插话在原任务前台回合结束后到达——插话句柄连带同一次运行的后台工作，结果与原任务句柄一致', async () => {
  // 生产 run5 的行序与桌面时钟（毫秒）：A5 的前台回合 12:06:00 结束，G5 12:06:02 插话，A5 的后台 12:06:25 结束并续接
  const base = [
    row('uA5', 'user', 'A5 任务', { sourceCommandId: 'cmd-a5', created: 1796875557563 }),
    row('a5tool', 'assistant', '', { parentId: 'uA5', created: 1796875557581, completed: 1796875560798 }),
    row('a5wait', 'assistant', 'sleep 25 已在后台启动，计时结束后回复 A5 完成。', { parentId: 'uA5', created: 1796875560798, completed: 1796875561500 }),
    row('uG5', 'user', 'G5 插话', { sourceCommandId: 'cmd-g5', steer: true, created: 1796875562789 }),
    row('aG5', 'assistant', '后台 sleep 25 仍在计时中，结束后回复 A5 完成。\n\nG5 已收到。', { parentId: 'uG5', created: 1796875562812, completed: 1796875565756 }),
  ];
  const final = row('aA5final', 'assistant', 'A5 完成。', { parentId: 'msg_wake_a5', created: 1796875585721, completed: 1796875588569 });
  const work = status => ({ workId: 'exec_A5', startedAt: 1796875557600, endedAt: status === 'running' ? null : 1796875585600, status });
  const engine = makeEngine();
  const opA = engine.register({ session_id: 'sess_r26_guide_late', workspace: '/w', input_id: 'cmd-a5', confirmed: true });
  const opG = engine.register({ session_id: 'sess_r26_guide_late', workspace: '/w', input_id: 'cmd-g5', confirmed: true });
  let stage = 'g-done';
  const readers = {
    readHistory: async () => ({ ok: true, messages: stage === 'g-done' ? base : [...base, final] }),
    readState: async () => ({ running: false, phase: 'completedSuccess', pending: [], background: [work(stage === 'g-done' ? 'running' : 'resultPending')] }),
  };
  const held = await engine.wait(readers, opG.operation_id, { budgetMs: 300 });
  assert.equal(held.status, 'working', '同一次运行的后台工作还在跑：插话句柄不结算');
  assert.equal(held.waiting_on, 'background');
  stage = 'a-done';
  const outG = await engine.wait(readers, opG.operation_id, { budgetMs: 2500 });
  assert.equal(outG.status, 'completed');
  assert.equal(outG.result.text, 'A5 完成。', '插话句柄返回该运行的最后一条输出');
  const outA = await engine.wait(readers, opA.operation_id, { budgetMs: 2500 });
  assert.equal(outA.status, 'completed');
  assert.equal(outA.result.text, 'A5 完成。');
});

test('R26 引擎：本次运行自己的后台工作仍在跑时照旧等它（续接行归属到本次运行）', async () => {
  const engine = makeEngine();
  const op = engine.register({ session_id: 'sess_r26_own', workspace: '/w', input_id: 'cmd-a', confirmed: true });
  // 窗口是 run2 的全量行，但 A 的后台工作还在跑（续接行尚未出现）
  const messages = RUN2.slice(0, 5);
  const readers = {
    readHistory: async () => ({ ok: true, messages }),
    readState: async () => ({ running: false, phase: 'completedSuccess', pending: [],
      background: [{ ...WORK_A, endedAt: null, status: 'running' }] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 400 });
  assert.equal(out.status, 'working');
  assert.equal(out.waiting_on, 'background');
});
