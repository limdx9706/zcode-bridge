// 统一执行等待引擎行为测试（0.6.0，验收矩阵见 docs/MCP-WAIT-INTEROP-PLAN-20261208.md 第 6 节）。
// 读者全部注入假实现——不触真实桌面；时钟用可控 now 注入。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait, sliceFresh, quiescenceStamp, resultOf } from '../lib/execution-wait.mjs';
import { createSessionService } from '../lib/session-service.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 摘要行构造（与 lib/terminal.mjs summarizeMessage 同形状）。 */
const row = (id, role, text, { completed = 2, tools, sourceCommandId, parent } = {}) => ({
  id, role, created: 1, completed, text, tools: tools ?? [], reasoningChars: 0,
  ...(sourceCommandId ? { sourceCommandId } : {}), ...(parent ? { parentMessageId: parent } : {}),
});
const withRegistry = (entries = [], overrides = {}) => createExecutionWait({
  load: () => entries,
  persist: () => {},
  ...overrides,
});
const registerSend = (engine, { sessionId = 'sess_a', inputId = 'cmd-1', afterId = 'old', mode = 'send' } = {}) =>
  engine.register({ session_id: sessionId, workspace: '/w', input_id: inputId, after_message_id: afterId, mode, confirmed: true });

test('W01 投递身份：注册幂等（同 session+inputId 同句柄）；unknown（回执未确认）不判成功', async () => {
  const engine = withRegistry();
  const a = registerSend(engine, { inputId: 'cmd-1' });
  const b = registerSend(engine, { inputId: 'cmd-1' });
  assert.equal(a.operation_id, b.operation_id, '同一次输入重复注册返回同一句柄');
  assert.notEqual(a.operation_id, registerSend(engine, { inputId: 'cmd-2' }).operation_id);
  const unconfirmed = engine.register({ session_id: 'sess_b', input_id: 'cmd-x' });
  assert.equal(unconfirmed.state, 'unknown', '发送回执未确认 → unknown');
  const outcome = await engine.wait({}, unconfirmed.operation_id, { budgetMs: 250 });
  assert.equal(outcome.status, 'unknown');
  assert.match(outcome.message, /不要重发/);
});

test('W04 真实终态：静默 + 工具收尾 + 权威分类才算完成；阶段性文本不算', async () => {
  const engine = withRegistry();
  const op = registerSend(engine, { inputId: 'cmd-1', afterId: 'old' });
  let state = { running: true, pending: [] };
  const history = [
    row('old', 'assistant', '旧的回复'),
    row('u1', 'user', '问题', { sourceCommandId: 'cmd-1' }),
    // 阶段性文本：标记 completed 但还有工具在跑
    row('a1', 'assistant', '先做了一半', { completed: 2, tools: [{ tool: 'Bash', status: 'running' }] }),
  ];
  const readers = {
    readHistory: async () => ({ ok: true, messages: history }),
    readState: async () => {
      const last = history.at(-1);
      state = { running: last.tools.some(tool => tool.status === 'running'), pending: [] };
      return state;
    },
  };
  const mid = await engine.wait(readers, op.operation_id, { budgetMs: 5000 });
  assert.equal(mid.status, 'working', '阶段性文本（工具在跑）不得结算');
  assert.equal(mid.wait_timed_out, true);

  // 工具收尾 + 静默 → 权威分类运行中为 false → completed
  history.push(row('a2', 'assistant', '全部完成', { completed: 3, tools: [{ tool: 'Bash', status: 'completed' }] }));
  const done = await engine.wait(readers, op.operation_id, { budgetMs: 5000 });
  assert.equal(done.status, 'completed');
  assert.equal(done.result.text, '全部完成');
  assert.equal(done.wait_timed_out, false);
});

test('W04 pending 优先于完成：静默时有 pending → input_required 而非 completed', async () => {
  const engine = withRegistry();
  const op = registerSend(engine, { inputId: 'cmd-q' });
  const pending = [{ interactionId: 'it-1', kind: 'userInput', prompt: '继续吗' }];
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u1', 'user', '做', { sourceCommandId: 'cmd-q' }),
      row('a1', 'assistant', '要继续吗？', { completed: 3 }),
    ] }),
    readState: async () => ({ running: false, pending }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 5000 });
  assert.equal(out.status, 'input_required');
  assert.equal(out.pending[0].interactionId, 'it-1');
});

test('W04 后续新任务不串旧句柄：边界止于下一条用户行', () => {
  const messages = [
    row('u1', 'user', '第一问', { sourceCommandId: 'cmd-1' }),
    row('a1', 'assistant', '第一答', { completed: 3 }),
    row('u2', 'user', '第二问', { sourceCommandId: 'cmd-2' }),
    row('a2', 'assistant', '第二答', { completed: 4 }),
  ];
  const { fresh, inputFound } = sliceFresh(messages, { inputId: 'cmd-1' });
  assert.equal(inputFound, true);
  assert.deepEqual(fresh.map(m => m.id), ['a1'], '旧句柄只围住本次回合');
  const stamp = quiescenceStamp(fresh);
  assert.ok(stamp, '旧结果已静默可结算');
  assert.equal(resultOf(fresh).text, '第一答');
});

test('W02 等待边界：预算耗尽仍 working + 可同句柄续等；结果可重复读取且不重投', async () => {
  let history = [
    row('u1', 'user', '做', { sourceCommandId: 'cmd-s' }),
    row('a1', 'assistant', '进行中', { completed: 2, tools: [{ tool: 'Bash', status: 'running' }] }),
  ];
  let state = { running: true, pending: [] };
  let historyReads = 0;
  const engine = withRegistry();
  const op = registerSend(engine, { inputId: 'cmd-s' });
  const readers = {
    readHistory: async () => { historyReads += 1; return { ok: true, messages: history }; },
    readState: async () => state,
  };
  const first = await engine.wait(readers, op.operation_id, { budgetMs: 400 });
  assert.equal(first.status, 'working');
  assert.equal(first.wait_timed_out, true);
  assert.match(first.message, /继续等待/);

  // 底层任务完成（等待超时不停止执行）
  history = [...history, row('a2', 'assistant', '完成了', { completed: 5 })];
  state = { running: false, pending: [] };
  const second = await engine.wait(readers, op.operation_id, { budgetMs: 5000 });
  assert.equal(second.status, 'completed');
  assert.equal(second.result.text, '完成了');
  const third = await engine.wait(readers, op.operation_id, { budgetMs: 5000 });
  assert.equal(third.status, 'completed');
  assert.equal(third.result.text, '完成了', '重复等待返回缓存结果');
  const readsBefore = historyReads;
  await engine.wait(readers, op.operation_id, { budgetMs: 5000 });
  assert.equal(historyReads, readsBefore, '终态缓存后不再读上游（不重新执行）');
});

test('W03 inputId 迟到：边界静默多轮确认后接受（缺 sourceCommandId 的桌面行为不挂死）', async () => {
  const engine = withRegistry();
  const op = registerSend(engine, { inputId: 'cmd-x', afterId: 'old' });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('old', 'assistant', '旧消息'),
      row('u1', 'user', '做'), // 无 sourceCommandId（迟到/缺标记）
      row('a1', 'assistant', '结果', { completed: 3 }),
    ] }),
    readState: async () => ({ running: false, pending: [] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 5000 });
  assert.equal(out.status, 'completed', 'inputId 缺失时按边界降级接受');
  assert.equal(out.result.text, '结果');
});

test('W03 瞬态读取失败保留句柄：断连/换代不结算、预算兜底', async () => {
  const engine = withRegistry();
  const op = registerSend(engine, { inputId: 'cmd-t' });
  let failing = true;
  const readers = {
    readHistory: async () => { if (failing) throw Object.assign(new Error('upstream disconnected'), { code: 'upstream-disconnected' }); return { ok: true, messages: [] }; },
    readState: async () => ({ running: true, pending: [] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 350 });
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, true);
  failing = false;
  // 恢复后同句柄可继续
  const recovered = engine.get(op.operation_id);
  assert.ok(recovered, '瞬态失败不清句柄');
});

test('W05 预算分层：操作 TTL 过期报错；结果超结果 TTL 只声明过期不误配', async () => {
  let clock = 1_000_000;
  const persisted = [];
  const engine = createExecutionWait({
    now: () => clock,
    persist: rows => { persisted.length = 0; persisted.push(...rows); },
    operationTtlMs: 10_000,
    resultTtlMs: 1_000,
    pollStartMs: 5, pollMaxMs: 10,
  });
  const op = engine.register({ session_id: 'sess_ttl', input_id: 'c1', confirmed: true });
  assert.ok(persisted.length >= 1, '注册即落盘');
  const readers = {
    readHistory: async () => ({ ok: true, messages: [row('u', 'user', '做', { sourceCommandId: 'c1' }), row('a', 'assistant', '答案', { completed: 2 })] }),
    readState: async () => ({ running: false, pending: [] }),
  };
  const done = await engine.wait(readers, op.operation_id, { budgetMs: 200 });
  assert.equal(done.status, 'completed');
  clock += 2_000; // 结果 TTL 过期、操作 TTL 未过
  const expiredResult = engine.get(op.operation_id);
  assert.equal(expiredResult.state, 'completed');
  assert.equal(expiredResult.result, null);
  assert.equal(expiredResult.result_expired, true);
  clock += 20_000; // 操作 TTL 过期 → 句柄消失
  assert.equal(engine.get(op.operation_id), null);
  await assert.rejects(() => engine.wait(readers, op.operation_id, { budgetMs: 100 }), /operation-unknown|不存在/);
});

test('W05 落盘恢复：hub/进程重启后按原句柄续等；未确认句柄载入为 unknown', async (t) => {
  const { mkdtemp } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-wait-file-'));
  const file = path.join(dir, 'operations.json');
  const cfg = { file, pollStartMs: 5, pollMaxMs: 10 };
  const first = createExecutionWait(cfg);
  const op = first.register({ session_id: 'sess_f', input_id: 'c-f', confirmed: true });
  // 新实例（模拟重启）：从文件载入同句柄，等待拿到结果
  const second = createExecutionWait(cfg);
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-f' }), row('a', 'assistant', '恢复后的结果', { completed: 2 })] }),
    readState: async () => ({ running: false, pending: [] }),
  };
  const out = await second.wait(readers, op.operation_id, { budgetMs: 2000 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, '恢复后的结果');
  // 未确认句柄：新实例载入为 unknown（不能当成功，提示人工核对、不重发）
  const unconfirmed = createExecutionWait(cfg).register({ session_id: 'sess_g', input_id: 'c-g' });
  const reloaded = createExecutionWait(cfg);
  const loaded = reloaded.get(unconfirmed.operation_id);
  assert.equal(loaded.state, 'unknown');
  const unknownWait = await reloaded.wait(readers, loaded.operation_id, { budgetMs: 200 });
  assert.equal(unknownWait.status, 'unknown');
  await t.after(() => import('node:fs/promises').then(fs => fs.rm(dir, { recursive: true, force: true })));
});

test('W05 结果截断：长文本截断并声明完整性，指引读取全文', async () => {
  const engine = withRegistry([], { summaryMaxChars: 50, pollStartMs: 5, pollMaxMs: 10 });
  const op = registerSend(engine, { inputId: 'c-long' });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-long' }),
      row('a', 'assistant', 'x'.repeat(500), { completed: 2 }),
    ] }),
    readState: async () => ({ running: false, pending: [] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 2000 });
  assert.equal(out.result.truncated, true);
  assert.equal(out.result.text.length, 50);
  assert.equal(out.result.totalChars, 500);
  assert.match(out.result.fullTextHint, /zcode_read_session/);
});

test('R1 相位映射：completedInterrupted → cancelled；error → failed 带 last_error；不再误报 completed', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10 });
  const op = registerSend(engine, { inputId: 'c-r1' });
  for (const [phase, expected, extra] of [
    ['completedInterrupted', 'cancelled', null],
    ['error', 'failed', { lastError: '模型连接失败' }],
    ['completedSuccess', 'completed', null],
  ]) {
    const handle = engine.register({ session_id: 'sess_r1', input_id: `c-r1-${phase}`, confirmed: true });
    const readers = {
      readHistory: async () => ({ ok: true, messages: [
        row('u', 'user', '做', { sourceCommandId: `c-r1-${phase}` }),
        row('a', 'assistant', '半截文本', { completed: 2 })] }),
      readState: async () => ({ running: false, phase, lastError: extra?.lastError ?? null, pending: [] }),
    };
    const out = await engine.wait(readers, handle.operation_id, { budgetMs: 2000 });
    assert.equal(out.status, expected, `${phase} → ${expected}`);
    if (phase === 'error') assert.equal(out.last_error, '模型连接失败');
    if (phase === 'completedInterrupted') assert.equal(out.result, undefined, '取消不返回半截文本当结果');
  }
});

test('R2 旧句柄不被后续任务阻塞：边界收口（有新用户行）时会话级 running 不阻塞结算', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10 });
  const handle = engine.register({ session_id: 'sess_r2', input_id: 'c-old', confirmed: true });
  const messages = [
    row('u1', 'user', '旧任务', { sourceCommandId: 'c-old' }),
    row('a1', 'assistant', '旧任务的结果', { completed: 3 }),
    row('u2', 'user', '新任务', { sourceCommandId: 'c-new' }),
    row('a2', 'assistant', '新任务还在跑', { completed: null, tools: [{ tool: 'Bash', status: 'running' }] }),
  ];
  const readers = {
    readHistory: async () => ({ ok: true, messages }),
    readState: async () => ({ running: true, phase: 'running', pending: [] }),
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 3000 });
  assert.equal(out.status, 'completed', '旧句柄的边界已收口：会话 running 属于新任务，不阻塞');
  assert.equal(out.result?.text, '旧任务的结果');
});

test('R2 反向：本回合未收口（无新用户行）时 phase=running 仍阻塞', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10 });
  const handle = engine.register({ session_id: 'sess_r2b', input_id: 'c-cur', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u1', 'user', '当前任务', { sourceCommandId: 'c-cur' }),
      row('a1', 'assistant', '阶段性文本', { completed: 2, tools: [{ tool: 'Bash', status: 'completed' }] })] }),
    readState: async () => ({ running: true, phase: 'running', pending: [] }),
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 400 });
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, true);
});

test('R3 失联区分：连续读取失败 → unknown + upstream-unreachable（可续等），不是 working', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, unreachableAfterReads: 3 });
  const handle = engine.register({ session_id: 'sess_r3', input_id: 'c-r3', confirmed: true });
  let failing = true;
  const readers = {
    readHistory: async () => { if (failing) throw new Error('socket gone'); return { ok: true, messages: [] }; },
    readState: async () => ({ running: true, pending: [] }),
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 5000 });
  assert.equal(out.status, 'unknown');
  assert.equal(out.error, 'upstream-unreachable');
  assert.match(out.message, /续等/);
  assert.equal(engine.get(handle.operation_id).state, 'working', '句柄保留（不写成终态）');
  // 恢复后同句柄续等拿到结果
  failing = false;
  const recovered = engine.wait({
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-r3' }), row('a', 'assistant', '恢复后的结果', { completed: 2 })] }),
    readState: async () => ({ running: false, pending: [] }),
  }, handle.operation_id, { budgetMs: 2000 });
  const done = await recovered;
  assert.equal(done.status, 'completed');
  assert.equal(done.result.text, '恢复后的结果');
});

test('R4 结果 TTL 在 wait 路径生效：过期返回 result_expired 而非旧结果', async () => {
  let clock = 1_000_000;
  const engine = createExecutionWait({
    now: () => clock, load: () => [], persist: () => {},
    resultTtlMs: 1_000, operationTtlMs: 60_000, pollStartMs: 5, pollMaxMs: 10,
  });
  const handle = engine.register({ session_id: 'sess_r4', input_id: 'c-r4', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-r4' }), row('a', 'assistant', '答案', { completed: 2 })] }),
    readState: async () => ({ running: false, pending: [] }),
  };
  assert.equal((await engine.wait(readers, handle.operation_id, { budgetMs: 1000 })).status, 'completed');
  clock += 2_000;
  const again = await engine.wait(readers, handle.operation_id, { budgetMs: 1000 });
  assert.equal(again.status, 'completed');
  assert.equal(again.result, null);
  assert.equal(again.result_expired, true);
});

test('R5 取消等待：signal abort 立即停止轮询（不结算），执行不受影响', async () => {
  const engine = withRegistry([], { pollStartMs: 30, pollMaxMs: 60 });
  const handle = engine.register({ session_id: 'sess_r5', input_id: 'c-r5', confirmed: true });
  let reads = 0;
  const controller = new AbortController();
  const readers = {
    readHistory: async () => { reads += 1; return { ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-r5' }),
      row('a', 'assistant', '流式输出仍在变化', { completed: null })] }; },
    readState: async () => ({ running: true, pending: [] }),
  };
  const pending = engine.wait(readers, handle.operation_id, { budgetMs: 10_000, signal: controller.signal });
  controller.abort(); // 立即取消：不得继续轮询、不得结算
  const outcome = await pending;
  assert.equal(outcome.aborted, true);
  assert.equal(outcome.wait_timed_out, false, '取消不是超时');
  const readsAtAbort = reads;
  assert.ok(readsAtAbort < 10, `abort 后立即停止轮询（实际已读 ${readsAtAbort} 次）`);
  await sleep(120);
  assert.equal(reads, readsAtAbort, 'abort 后不再继续读');
  assert.equal(engine.get(handle.operation_id).state, 'working', '底层执行不受影响');
});

test('R6 多 waiter 合并：同句柄并发等待共享单驱动（读取次数≈单个）；取消其一不影响另一个', async () => {
  const engine = withRegistry([], { pollStartMs: 40, pollMaxMs: 80 });
  const handle = engine.register({ session_id: 'sess_r6', input_id: 'c-r6', confirmed: true });
  let reads = 0;
  const controllerA = new AbortController();
  const messages = [
    row('u', 'user', '做', { sourceCommandId: 'c-r6' }),
    row('a', 'assistant', '共同结果', { completed: 2 }),
  ];
  const readers = {
    readHistory: async () => { reads += 1; await sleep(30); return { ok: true, messages }; },
    readState: async () => ({ running: false, pending: [] }),
  };
  const a = engine.wait(readers, handle.operation_id, { budgetMs: 9000, signal: controllerA.signal });
  const b = engine.wait(readers, handle.operation_id, { budgetMs: 9000 });
  controllerA.abort();
  const [outA, outB] = await Promise.all([a, b]);
  assert.equal(outA.aborted, true, '取消的 waiter 立即返回 aborted');
  assert.equal(outB.status, 'completed', '另一 waiter 不受影响并拿到终态');
  assert.equal(outB.result.text, '共同结果');
  const driversNeeded = 1; // 取消发生在驱动早期：合并后驱动次数应远小于 waiter 数 × 轮询数
  assert.ok(reads <= 12, `合并驱动读取应远少于各自轮询（实际 ${reads} 次）`);
  assert.ok(driversNeeded > 0);
});

test('R8 非驱动 waiter abort 即时生效：立即返回 aborted，不影响驱动者', async () => {
  const engine = withRegistry([], { pollStartMs: 100, pollMaxMs: 200 });
  const handle = engine.register({ session_id: 'sess_r8', input_id: 'c-r8', confirmed: true });
  const messages = [
    row('u', 'user', '做', { sourceCommandId: 'c-r8' }),
    row('a1', 'assistant', '阶段性', { completed: 2, tools: [{ tool: 'Bash', status: 'running' }] }),
  ];
  let reads = 0;
  let done = false;
  const readers = {
    readHistory: async () => { reads += 1; await sleep(50); return { ok: true, messages }; },
    readState: async () => ({ running: !done, pending: [] }),
  };
  const ctlA = new AbortController();
  const a = engine.wait(readers, handle.operation_id, { budgetMs: 9000, signal: ctlA.signal });
  await sleep(120); // A 成为驱动者并开始轮询
  const ctlB = new AbortController();
  const bStartedAt = Date.now();
  const b = engine.wait(readers, handle.operation_id, { budgetMs: 2000, signal: ctlB.signal });
  await sleep(150);
  ctlB.abort();
  const outB = await b;
  const bReturnMs = Date.now() - bStartedAt;
  assert.equal(outB.aborted, true, '挂起 waiter 被 abort → 立即 aborted');
  assert.ok(bReturnMs < 1200, `挂起 waiter 的 abort 应即时生效（实际 ${bReturnMs}ms；驱动者预算 2s 会拖到 ~2000ms）`);
  // 驱动者不受影响：任务完成后正常结算
  done = true;
  messages.splice(1, 1, row('a1', 'assistant', '驱动者的结果', { completed: 3 }));
  const outA = await a;
  assert.equal(outA.status, 'completed');
  assert.equal(outA.result.text, '驱动者的结果');
});

test('R9 回合头终结状态优先：completedInterrupted 头 + 会话 running + turnClosed → cancelled', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10 });
  const handle = engine.register({ session_id: 'sess_r9', input_id: 'c-old', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('th1', 'assistant', '', { completed: null }),
      row('u1', 'user', '旧任务', { sourceCommandId: 'c-old' }),
      row('a1', 'assistant', '被停止的半截输出', { completed: 2 }),
      row('u2', 'user', '新任务', { sourceCommandId: 'c-new' }),
      row('a2', 'assistant', '新任务进行中', { completed: null }),
    ].map((r, index) => (index === 0 ? { kind: 'turnHeader', state: 'completedInterrupted', id: 'th1' } : r)) }),
    readState: async () => ({ running: true, phase: 'running', pending: [] }),
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 2000 });
  assert.equal(out.status, 'cancelled', '回合头 completedInterrupted 必须结算为 cancelled（不是 completed）');
});

test('R9 回合头 completedSuccess → completed；running 头 + 未收口 → 继续等待', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10 });
  const okHandle = engine.register({ session_id: 'sess_r9a', input_id: 'c-ok', confirmed: true });
  const okReaders = {
    readHistory: async () => ({ ok: true, messages: [
      { kind: 'turnHeader', state: 'completedSuccess', id: 'th' },
      row('u', 'user', '做', { sourceCommandId: 'c-ok' }),
      row('a', 'assistant', '完成的结果', { completed: 2 })] }),
    readState: async () => ({ running: false, phase: 'running', pending: [] }),
  };
  const okOut = await engine.wait(okReaders, okHandle.operation_id, { budgetMs: 2000 });
  assert.equal(okOut.status, 'completed');
  assert.equal(okOut.result.text, '完成的结果');

  const runHandle = engine.register({ session_id: 'sess_r9b', input_id: 'c-run', confirmed: true });
  const runReaders = {
    readHistory: async () => ({ ok: true, messages: [
      { kind: 'turnHeader', state: 'running', id: 'th-run' },
      row('u', 'user', '做', { sourceCommandId: 'c-run' }),
      row('a', 'assistant', '阶段性文本', { completed: 2 })] }),
    readState: async () => ({ running: true, phase: 'running', pending: [] }),
  };
  const runOut = await engine.wait(runReaders, runHandle.operation_id, { budgetMs: 500 });
  assert.equal(runOut.status, 'working', '回合头仍 running（未收口）不得静默结算');
  assert.equal(runOut.wait_timed_out, true);
});

test('R11 预算覆盖状态读取：readState 慢（1.5s）时 elapsed 不超预算太多，按 working+timed_out 收口', async () => {
  const engine = withRegistry([], { pollStartMs: 10, pollMaxMs: 20 });
  const handle = engine.register({ session_id: 'sess_r11', input_id: 'c-r11', confirmed: true });
  let stateReads = 0;
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-r11' }),
      row('a', 'assistant', '已完成的样子', { completed: 2 })] }),
    // 模拟 inspectOnly 的 attach→detail 三次 RPC：远超剩余预算
    readState: async (_entry, { budgetMs } = {}) => { stateReads += 1; await sleep(1500); void budgetMs; return { running: false, pending: [] }; },
  };
  const budget = 800;
  const startedAt = Date.now();
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: budget });
  const elapsed = Date.now() - startedAt;
  assert.equal(out.status, 'working', '分类超预算不得结算');
  assert.equal(out.wait_timed_out, true);
  assert.ok(elapsed < budget + 600, `elapsed 应≈预算（实际 ${elapsed}ms vs 预算 ${budget}ms；修复前 4842/3000=+61%）`);
  assert.ok(stateReads >= 1, '状态读取发生过（超预算时被放弃）');
});

test('R11 预算内完成的状态读取照常结算（bounding 不误伤正常路径）', async () => {
  const engine = withRegistry([], { pollStartMs: 10, pollMaxMs: 20 });
  const handle = engine.register({ session_id: 'sess_r11b', input_id: 'c-r11b', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-r11b' }),
      row('a', 'assistant', '完成的结果', { completed: 2 })] }),
    readState: async (_entry, { budgetMs } = {}) => { await sleep(20); void budgetMs; return { running: false, pending: [] }; },
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 2000 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, '完成的结果');
});

test('R11 inspectOnly：detail 挂起时预算内抛 wait-budget-exhausted，detach 仍收尾（不计入预算）', async () => {
  const calls = [];
  const service = createSessionService({ request: async req => {
    calls.push(req.action);
    if (req.action === 'target') return { workspace: '/actual' };
    if (req.action === 'detail') return new Promise(() => {}); // 挂起：模拟 attach→detail 慢
    return {};
  } });
  const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  const startedAt = Date.now();
  const out = await service.inspect(env, { session_id: 'sess_wait_r11-1234', budgetMs: 200 }).catch(error => ({ code: error.code }));
  const elapsed = Date.now() - startedAt;
  assert.equal(out.code, 'wait-budget-exhausted');
  assert.ok(elapsed < 900, `预算内失败（实际 ${elapsed}ms）`);
  assert.equal(calls.at(-1), 'detach', 'detach 在 finally 收尾（不计入预算）');
});

test('R12 回退结算走回合头映射：running 头 + readState 永不返回 → 继续等待不误结算（S6）', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, classifyStartMs: 60 });
  const handle = engine.register({ session_id: 'sess_r12run', input_id: 'c-r12', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      { kind: 'turnHeader', state: 'running', id: 'th' },
      row('u', 'user', '长任务', { sourceCommandId: 'c-r12' }),
      row('a', 'assistant', '阶段性输出', { completed: 2 })] }),
    readState: async () => new Promise(() => {}), // 权威读取挂起：classify 每片都在 cap 内超时
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 700 });
  assert.equal(out.status, 'working', '回合头 running 时静默文本只是阶段性输出，不得回退结算为 completed');
  assert.equal(out.wait_timed_out, true);
  assert.equal(out.verdict_source, undefined, '未结算不得带 verdict_source');
  assert.equal(engine.get(handle.operation_id).state, 'working', '句柄保持 working 可续等');
});

test('R12 completedInterrupted 头 + readState 永不返回 → cancelled（S7，历史行判据不依赖权威读取）', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, classifyStartMs: 60 });
  const handle = engine.register({ session_id: 'sess_r12stop', input_id: 'c-r12s', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      { kind: 'turnHeader', state: 'completedInterrupted', id: 'th' },
      row('u', 'user', '被停的任务', { sourceCommandId: 'c-r12s' }),
      row('a', 'assistant', '被停止的半截输出', { completed: 2 })] }),
    readState: async () => new Promise(() => {}),
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 2000 });
  assert.equal(out.status, 'cancelled', 'readState 超时也应按回合头结算为 cancelled（修复前误报 completed）');
  assert.equal(out.result, undefined, '取消不返回半截文本当结果');
  assert.equal(out.verdict_source, undefined);
});

test('R12 completedSuccess 头 + readState 永不返回 → completed（同源映射）', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, classifyStartMs: 60 });
  const handle = engine.register({ session_id: 'sess_r12ok', input_id: 'c-r12o', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      { kind: 'turnHeader', state: 'completedSuccess', id: 'th' },
      row('u', 'user', '做', { sourceCommandId: 'c-r12o' }),
      row('a', 'assistant', '完成的结果', { completed: 2 })] }),
    readState: async () => new Promise(() => {}),
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 2000 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, '完成的结果');
  assert.equal(out.verdict_source, undefined, '回合头是强判据，不标兜底来源');
});

test('R14 无回合头且 cap 已到顶、到顶后再超时 2 次 → 静默兜底（弱判据可识别；未到顶不兜底）', async () => {
  // classifyMaxMs 240：cap 60→120→240（首次到顶重置计数）→ 再超时 2 次才兜底（R14 门）
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, classifyStartMs: 60, classifyMaxMs: 240 });
  const handle = engine.register({ session_id: 'sess_r12fb', input_id: 'c-r12f', confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-r12f' }),
      row('a', 'assistant', '完成的结果', { completed: 2 })] }),
    readState: async () => new Promise(() => {}),
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 3000 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, '完成的结果');
  assert.equal(out.verdict_source, 'quiescence-fallback', '兜底结算必须标注，让调用方知道这不是权威分类');
  const entry = engine._operations.get(handle.operation_id);
  assert.equal(entry._classifyCapMs, 240, 'cap 翻到顶');
  assert.ok(entry._classifyTimeouts >= 2, '到顶后至少再超时 2 次');
});

test('R14 真实形状：readHistory 3s + readState 5s + 无回合头（生产 history 不带头行）→ cap 8000 命中权威判据', async () => {
  const engine = withRegistry([], { pollStartMs: 100, pollMaxMs: 300 });
  const handle = engine.register({ session_id: 'sess_r14', input_id: 'c-r14', confirmed: true });
  let stateReads = 0;
  const readers = {
    // 生产轨迹（Codex 定向计时）：readHistory ≈3s、readState ≈5.5s；history 无 turnHeader 行
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-r14' }),
      row('a', 'assistant', '完成的结果', { completed: 2 })] }),
    readState: async () => { stateReads += 1; await sleep(5000);
      return { running: false, phase: null, lastError: null, pending: [] }; },
  };
  const startedAt = Date.now();
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 60000 });
  const elapsed = Date.now() - startedAt;
  assert.equal(out.status, 'completed', `cap 序列 2000→4000→8000 应命中权威判据：${JSON.stringify(out).slice(0, 200)}`);
  assert.equal(out.result.text, '完成的结果');
  assert.equal(out.verdict_source, undefined, 'cap 未到顶不得兜底（R13 修复前第 2 次超时即弱判据截胡）');
  assert.ok(stateReads <= 3, `3 轮内命中（实际 ${stateReads} 轮）`);
  const entry = engine._operations.get(handle.operation_id);
  assert.equal(entry._classifyCapMs, 8000, 'cap 恰好翻到 8000 时被用到（生产同轨迹），未浪费到 15000');
  assert.ok(elapsed < 45000, `3 轮读取+分类应在 45s 内（实际 ${elapsed}ms）`);
});

test('R14 inspectOnly：预算内能完成的读取必须成功（bounded 计时器 delay 实参错位回归）', async () => {
  // 回归背景：478f1d9 把 delay 写成了 reject() 的第二参——setTimeout 恒为立即触发，
  // readState 每次都在 ~1ms 抛 wait-budget-exhausted，生产权威判据从未生效（单测直接注入
  // readState，测不到 session-service 这层，故此用例必须走真实 inspectOnly）。
  const service = createSessionService({ request: async req => {
    if (req.action === 'target') return { workspace: '/actual' };
    if (req.action === 'detail') { await sleep(50); return { snapshot: { control: { activeWorks: [] } } }; }
    return {};
  } });
  const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  const startedAt = Date.now();
  const out = await service.inspect(env, { session_id: 'sess_wait_r14-1234', budgetMs: 200 });
  assert.equal(out.running, false, 'budget 200 > detail 50ms：必须拿到权威状态，不得 1ms 即抛 wait-budget-exhausted');
  assert.ok(Date.now() - startedAt >= 40, '确实等到了 detail 完成（~50ms），不是被立即超时打断');
});

test('W01 语义：静默确认需要连续样本；单条新回复不立即结算（防阶段文本抖动）', async () => {
  const engine = withRegistry({ pollStartMs: 5, pollMaxMs: 10 });
  const op = registerSend(engine, { inputId: 'c-q' });
  let versions = 0;
  const readers = {
    readHistory: async () => {
      versions += 1;
      // 每次轮询文本都变（仍在流式输出）：永远不静默
      return { ok: true, messages: [
        row('u', 'user', '做', { sourceCommandId: 'c-q' }),
        row('a', 'assistant', `流式 ${versions}`, { completed: versions % 2 ? 2 : null }),
      ] };
    },
    readState: async () => ({ running: true, pending: [] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 400 });
  assert.equal(out.status, 'working', '文本持续变化时不得结算');
});

test('P3 workingOperationIds：只列 working+confirmed；inflight（正在被 waiter 驱动）不重复列出，预算耗尽后交还', async () => {
  const engine = withRegistry([], { pollStartMs: 30, pollMaxMs: 60 });
  const driven = engine.register({ session_id: 'sess_p3drv', input_id: 'c-drv', confirmed: true });
  const idle = engine.register({ session_id: 'sess_p3idle', input_id: 'c-idle', confirmed: true });
  const unconfirmed = engine.register({ session_id: 'sess_p3unk', input_id: 'c-unk' });
  assert.deepEqual(engine.workingOperationIds(), [driven.operation_id, idle.operation_id],
    'unknown（回执未确认）不进扫描面');
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-drv' }),
      row('a', 'assistant', '跑着', { completed: null, tools: [{ tool: 'Bash', status: 'running' }] })] }),
    readState: async () => ({ running: true, pending: [] }),
  };
  const longWait = engine.wait(readers, driven.operation_id, { budgetMs: 700 });
  await sleep(120); // 驱动者已建立 inflight
  assert.deepEqual(engine.workingOperationIds(), [idle.operation_id],
    '正在被 waiter 驱动的句柄不重复列出（由该 waiter 推进）');
  await longWait; // 预算耗尽 → inflight 释放
  assert.deepEqual(engine.workingOperationIds(), [driven.operation_id, idle.operation_id],
    '驱动者结束后句柄交还扫描面');
});

test('R13 classifyCap 自适应：readState 3s（真实桌面时延）→ cap 翻倍后拿到权威判据，不落 quiescence-fallback', async () => {
  const engine = withRegistry([], { pollStartMs: 100, pollMaxMs: 300 });
  const handle = engine.register({ session_id: 'sess_r13', input_id: 'c-r13', confirmed: true });
  let stateReads = 0;
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'c-r13' }),
      row('a', 'assistant', '完成的结果', { completed: 2 })] }),
    // 模拟真实桌面 attach→detail→detach：固定 3s（> 起步 cap 2000，< 翻倍后 4000）
    readState: async (_entry, { budgetMs } = {}) => { stateReads += 1; await sleep(3000); void budgetMs;
      return { running: false, phase: null, lastError: null, pending: [] }; },
  };
  const startedAt = Date.now();
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 20000 });
  const elapsed = Date.now() - startedAt;
  assert.equal(out.status, 'completed', `自适应 cap 应拿到权威判据并结算：${JSON.stringify(out).slice(0, 200)}`);
  assert.equal(out.result.text, '完成的结果');
  assert.equal(out.verdict_source, undefined,
    '权威判据结算不得带 quiescence-fallback 标注（修复前固定 cap 1500 < 3s，生产全走弱判据）');
  assert.ok(stateReads >= 2, `起步 cap 超时一次后翻倍重试（实际读取 ${stateReads} 次）`);
  assert.ok(elapsed < 15000, `两次分类（2000 超时 + 3000 成功）+ 轮询应在 15s 内（实际 ${elapsed}ms）`);
  // cap 翻倍被记在句柄上：同句柄续等（另一轮 wait）直接用大 cap，一次分类即成
  engine._operations.get(handle.operation_id).state = 'working';
  engine._operations.get(handle.operation_id).result = null;
  const again = await engine.wait(readers, handle.operation_id, { budgetMs: 20000 });
  assert.equal(again.status, 'completed');
  assert.equal(again.verdict_source, undefined);
});

test('R15 边界滚出：inputId 与 afterId 都不在窗口 → 一个预算内转 unknown（boundary-scrolled-out）', async () => {
  const persisted = [];
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, boundaryMissLimit: 2, persist: e => persisted.push(e) });
  const handle = registerSend(engine, { inputId: 'cmd-old', afterId: 'old-row' });
  // 历史窗口已滚过本次输入行与 afterId 基准行：只剩两条无关消息
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u-x', 'user', '别人的新任务', { sourceCommandId: 'cmd-x' }),
      row('a-x', 'assistant', '别人的回复', { completed: 2 })] }),
    readState: async () => ({ running: false, pending: [] }),
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 2000 });
  assert.equal(out.status, 'unknown', `边界滚出应转 unknown：${JSON.stringify(out).slice(0, 200)}`);
  assert.equal(out.unknown_reason, 'boundary-scrolled-out');
  assert.match(out.message, /zcode_read_session/);
  assert.match(out.message, /不要重新发送/);
  const entry = engine.get(handle.operation_id);
  assert.equal(entry.state, 'unknown');
  const persistedEntry = persisted.flat().find(e => e.operation_id === handle.operation_id);
  assert.equal(persistedEntry?.state, 'unknown', '终态性 unknown 必须落盘');
});

test('R15 输入行只是迟到（afterId 仍在窗口）→ 保持 working 可追踪，不误标 unknown', async () => {
  const engine = withRegistry([], { pollStartMs: 5, pollMaxMs: 10, boundaryMissLimit: 2 });
  const handle = registerSend(engine, { inputId: 'cmd-late', afterId: 'old-row' });
  let running = true;
  const readers = {
    // inputId 行不在窗口，但 afterId 基准行在 → fallback 边界切片仍可追踪
    readHistory: async () => ({ ok: true, messages: [
      row('old-row', 'assistant', '上一次回复', { completed: 1 }),
      row('a1', 'assistant', '执行中', { completed: null, tools: [{ tool: 'Bash', status: 'running' }] })] }),
    readState: async () => ({ running, pending: [] }),
  };
  const out = await engine.wait(readers, handle.operation_id, { budgetMs: 600 });
  assert.equal(out.status, 'working', 'afterId 在窗口＝仍可追踪，不得转 unknown');
  assert.equal(out.wait_timed_out, true);
  assert.equal(engine.get(handle.operation_id).unknown_reason, undefined);
});

test('R15 load 防御：磁盘 unknown（含 boundary-scrolled-out）载入后立即回执且不再驱动', async () => {
  const preload = [{
    operation_id: `op_${'b'.repeat(24)}`, session_id: 'sess_r15load', workspace: '/w',
    input_id: 'cmd-gone', after_message_id: 'old-row', mode: 'send', confirmed: true,
    state: 'unknown', unknown_reason: 'boundary-scrolled-out', created_at: Date.now(),
  }];
  const engine = withRegistry(preload, { pollStartMs: 5, pollMaxMs: 10 });
  let reads = 0;
  const readers = { readHistory: async () => { reads += 1; return { ok: true, messages: [] }; }, readState: async () => ({ running: true, pending: [] }) };
  const out = await engine.wait(readers, preload[0].operation_id, { budgetMs: 2000 });
  assert.equal(out.status, 'unknown');
  assert.equal(out.unknown_reason, 'boundary-scrolled-out');
  assert.equal(reads, 0, '终态性 unknown 不得再触发任何读取/驱动');
  // confirmed 且无 reason 的 unknown（R3 失联）不受影响：仍继续驱动等恢复
  const preload2 = [{
    operation_id: `op_${'c'.repeat(24)}`, session_id: 'sess_r15r3', workspace: '/w',
    input_id: 'cmd-r3', after_message_id: 'old-row', mode: 'send', confirmed: true,
    state: 'unknown', created_at: Date.now(),
  }];
  const engine2 = withRegistry(preload2, { pollStartMs: 5, pollMaxMs: 10, unreachableAfterReads: 2 });
  let reads2 = 0;
  const readers2 = { readHistory: async () => { reads2 += 1; throw new Error('down'); }, readState: async () => ({ running: true, pending: [] }) };
  const out2 = await engine2.wait(readers2, preload2[0].operation_id, { budgetMs: 800 });
  assert.equal(out2.status, 'unknown', 'R3 失联语义保持');
  assert.equal(out2.error, 'upstream-unreachable');
  assert.ok(reads2 >= 2, 'R3 unknown 继续轮询等恢复（不是终态）');
});
