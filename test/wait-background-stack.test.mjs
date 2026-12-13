// R18-7：受控夹具场景测试（真实 hub 进程 + 夹具 detail 快照，覆盖 HTTP/hub 全链路）。
// 场景编号对照 docs/MCP-WAIT-ACCEPTANCE-CASES-20261208.md §8.11 R18-7 的表。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const post = (baseUrl, path, token, body) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(90_000),
}).then(res => res.json());
const getJson = (stack, token, pathname) => fetch(stack.baseUrl + pathname, {
  headers: { authorization: `Bearer ${token}` } }).then(r => r.json());
const work = (workId, status, extra = {}) => ({ workId, kind: 'bash', title: `后台 ${workId}`,
  status, startedAt: Date.now(), cancellable: true, anchorRowId: null, ...extra });

const startStack = (hubEnv = {}) => startControlledStack({
  channelsFactory: ({ state }) => createFixtureChannels({ state }),
  ...(Object.keys(hubEnv).length ? { hubEnv } : {}),
});

test('R18-7-a：回合结束 + 后台 running → 期间不出现 completed；后台结束 + 唤醒回合 → completed（turns=2，正文为唤醒回合回复）', async () => {
  const stack = await startStack({ ZCODE_WAIT_BACKGROUND_POLL_MS: '300' });
  try {
    const send = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', stack.tokens.codex,
      { text: 'R18a_后台探针', wait_seconds: 0 });
    assert.equal(send.ok, true, JSON.stringify(send).slice(0, 200));
    await sleep(300); // 等夹具回复落地：后台 startedAt 必须 > 输入行 created（不然算登记前）
    stack.state.setBackground('sess_fixture-a', {
      backgroundWorks: [work('exec_a1', 'running', { title: 'Run 150-second background probe task' })] });

    // 回合已结束但后台仍在跑：不得 completed
    const held = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 2500 });
    assert.equal(held.status, 'working', `后台在途不得 completed：${JSON.stringify(held).slice(0, 200)}`);
    assert.equal(held.waiting_on, 'background');
    assert.deepEqual(held.background?.map(item => item.kind), ['bash']);

    // 后台结束 → 唤醒回合处理结果（无输入行的续接回合；created +6s 制造 turns 间隙）
    stack.state.setBackground('sess_fixture-a', { backgroundWorks: [] });
    stack.state.appendWakeReply('sess_fixture-a', '唤醒回合：后台探针全部通过。', { createdOffsetMs: 6000 });
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30000 });
    assert.equal(done.status, 'completed', `最终应完成：${JSON.stringify(done).slice(0, 300)}`);
    assert.equal(done.turns, 2, `跨过唤醒回合：${JSON.stringify(done.turns)}`);
    assert.equal(done.result?.text, '唤醒回合：后台探针全部通过。');
    assert.deepEqual(done.background?.map(item => item.workId), ['exec_a1'], '期间出现过的后台工作入档');
  } finally { await stack.stop(); }
});

test('R18-7-b：两轮后台（跑一轮失败→重跑→通过）→ turns=3，正文为最后一轮', async () => {
  const { createExecutionWait } = await import('../lib/execution-wait.mjs');
  const row = (id, role, text, o = {}) => ({ id, role, created: o.created ?? 1, completed: o.completed ?? 2,
    text, tools: [], ...(o.cmd ? { sourceCommandId: o.cmd } : {}) });
  const T0 = Date.now();
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10,
    backgroundPollMs: 15 });
  const handle = engine.register({ session_id: 'sess_r18b', workspace: '/w', input_id: 'cmd-b2',
    after_message_id: 'old', confirmed: true });
  const history = [
    row('u', 'user', '跑全量测试', { created: T0, cmd: 'cmd-b2' }),
    row('a1', 'assistant', '全量后台运行中。', { created: T0 + 10, completed: T0 + 20 })];
  const state = { background: [{ workId: 'run1', kind: 'bash', status: 'running', title: 'npm test #1',
    startedAt: T0 + 15 }] };
  const readers = {
    readHistory: async () => ({ ok: true, messages: [...history] }),
    readState: async () => ({ running: false, phase: null, lastError: null, pending: [],
      background: state.background, subagentsRunning: 0, goalActive: false }),
  };
  const held = await engine.wait(readers, handle.operation_id, { budgetMs: 300 });
  assert.equal(held.status, 'working', '第一轮后台在途：不结算');
  // 唤醒回合 1：测试失败 → 重跑（第二轮后台）
  history.push(row('a2', 'assistant', '第一轮失败，正在重跑全量。', { created: T0 + 6010, completed: T0 + 6020 }));
  state.background = [{ workId: 'run2', kind: 'bash', status: 'running', title: 'npm test #2',
    startedAt: T0 + 6025 }];
  const held2 = await engine.wait(readers, handle.operation_id, { budgetMs: 300 });
  assert.equal(held2.status, 'working', '第二轮后台在途：仍不结算');
  // 唤醒回合 2：通过、无后台 → 完成
  history.push(row('a3', 'assistant', '重跑全量通过，全部完成。', { created: T0 + 12030, completed: T0 + 12040 }));
  state.background = [];
  const done = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(done.status, 'completed');
  assert.equal(done.turns, 3, `两轮后台两轮唤醒：${JSON.stringify(done.turns)}`);
  assert.equal(done.result?.text, '重跑全量通过，全部完成。');
});

test('R18-7-c：后台 running 超过 ZCODE_WAIT_BACKGROUND_MAX_MS → checkpoint（HTTP 透传）；续等后台结束 → completed', async () => {
  const stack = await startStack({
    ZCODE_WAIT_BACKGROUND_POLL_MS: '300',
    ZCODE_WAIT_BACKGROUND_MAX_MS: '1500',
  });
  try {
    const send = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', stack.tokens.codex,
      { text: 'R18c_dev服务', wait_seconds: 0 });
    await sleep(300); // 等夹具回复落地：后台 startedAt 必须 > 输入行 created（不然算登记前）
    stack.state.setBackground('sess_fixture-a', {
      backgroundWorks: [work('exec_c1', 'running', { title: 'npm run dev &' })] });
    const checkpoint = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30000 });
    assert.equal(checkpoint.status, 'working');
    assert.equal(checkpoint.checkpoint, 'background-running', `应返回 checkpoint：${JSON.stringify(checkpoint).slice(0, 250)}`);
    assert.equal(checkpoint.wait_timed_out, false);
    assert.match(checkpoint.message, /同一 operation_id 继续等待/);
    // 句柄仍是 working（GET 快照可查）
    const snap = await getJson(stack, stack.tokens.codex, `/v1/operations/${send.operation_id}`);
    assert.equal(snap.state, 'working');
    assert.equal(snap.waiting_on, 'background');
    // 后台仍在跑：续等可再挂满一个周期（再给一次 checkpoint）
    const again = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30000 });
    assert.equal(again.checkpoint, 'background-running', '锚点重置后可再次拿到 checkpoint');
    // 后台结束（不退出型任务的调用方自行判断后不再续等；这里结束它）→ completed
    stack.state.setBackground('sess_fixture-a', { backgroundWorks: [] });
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30000 });
    assert.equal(done.status, 'completed');
  } finally { await stack.stop(); }
});

test('R18-7-d：resultPending 未消费超过 ZCODE_WAIT_BACKGROUND_CONSUME_MS → stalled（HTTP 透传）；提醒后唤醒回合 → completed', async () => {
  const stack = await startStack({ ZCODE_WAIT_BACKGROUND_POLL_MS: '300',
    ZCODE_WAIT_BACKGROUND_CONSUME_MS: '400' });
  try {
    const send = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', stack.tokens.codex,
      { text: 'R18d_跑测试', wait_seconds: 0 });
    await sleep(300); // 等夹具回复落地：后台 startedAt 必须 > 输入行 created（不然算登记前）
    stack.state.setBackground('sess_fixture-a', {
      backgroundWorks: [work('exec_d1', 'resultPending', { title: '测试已结束',
        startedAt: Date.now() - 60, endedAt: Date.now() })] });
    const stalled = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30000 });
    assert.equal(stalled.status, 'stalled', `应返回 stalled：${JSON.stringify(stalled).slice(0, 250)}`);
    assert.equal(stalled.stall_reason, 'background-result-unconsumed');
    assert.match(stalled.hint, /发一条简短消息提醒它继续/);
    // 提醒：唤醒回合消费结果（created 晚于 endedAt → 已消费），后台清空
    stack.state.setBackground('sess_fixture-a', { backgroundWorks: [] });
    stack.state.appendWakeReply('sess_fixture-a', '唤醒回合：测试结果已处理，全部通过。');
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30000 });
    assert.equal(done.status, 'completed', `提醒后续等应完成：${JSON.stringify(done).slice(0, 250)}`);
    assert.equal(done.result?.text, '唤醒回合：测试结果已处理，全部通过。');
  } finally { await stack.stop(); }
});

test('R18-7-e：登记前已在跑的后台不阻塞完成，回执带 preexisting_background', async () => {
  const stack = await startStack({ ZCODE_WAIT_BACKGROUND_POLL_MS: '300' });
  try {
    // 登记前：后台先跑起来（startedAt 早于输入行的 created）
    stack.state.setBackground('sess_fixture-a', {
      backgroundWorks: [work('exec_pre', 'running', { title: '别人的后台', startedAt: Date.now() - 60_000 })] });
    const send = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', stack.tokens.codex,
      { text: 'R18e_普通任务', wait_seconds: 0 });
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30000 });
    assert.equal(done.status, 'completed', `登记前的后台不阻塞：${JSON.stringify(done).slice(0, 250)}`);
    assert.deepEqual(done.preexisting_background?.titles, ['别人的后台']);
    assert.equal(done.preexisting_background.count, 1);
  } finally { await stack.stop(); }
});

test('R18-7-h：回合失败带着 running 后台 → 结算 failed，回执带 background；GET 快照同样可查', async () => {
  const stack = await startStack({ ZCODE_WAIT_BACKGROUND_POLL_MS: '300' });
  try {
    const send = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', stack.tokens.codex,
      { text: 'R18h_会失败的任务', wait_seconds: 0 });
    stack.state.setPhase('sess_fixture-a', 'error', { lastError: {
      code: 'runtime_error', message: '模型连接失败', recoverable: false,
      at: Date.now(), source: 'runtime' } });
    stack.state.setBackground('sess_fixture-a', {
      backgroundWorks: [work('exec_h1', 'running', { title: '遗留后台' })] });
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30000 });
    assert.equal(done.status, 'failed', `失败是明确结论：${JSON.stringify(done).slice(0, 250)}`);
    assert.equal(done.last_error?.message, '模型连接失败', `失败回执带 last_error：${JSON.stringify(done.last_error)}`);
    assert.deepEqual(done.background?.map(item => item.workId), ['exec_h1'], '当时观察到的 background 照实入档');
  } finally { await stack.stop(); }
});
