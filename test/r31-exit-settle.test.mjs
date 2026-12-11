// R31（0.11.5）：运行时退出后的结算口径与时延、等后台期间的读取节奏。
// 沿用 test/r30-feed-lease.test.mjs 的受控栈（真实 hub 子进程 + 夹具桌面）：
//   ① 回合已结束、本操作有后台工作在跑 → 运行时退出 → cancelled + runtime-interrupted + last_error.works（事件后 5 秒内）
//   ② 后台工作已结束、续接回合已完成 → 之后退出事件 → completed
//   ③ 回合进行中退出，且此时有一次读取挂住 → 事件后 5 秒内结算，挂住的读取被放弃
//   ④ 退出后的 readHistory 超过短上限 → 仍按事件结算，result_partial: true
//   ⑤ 订阅存活、等后台、60 秒零帧 → history 读取不超过 4 次；期间来帧 → 立即读取并结算
//   ⑥ 冷却期间来帧 → 不等冷却
//   ⑦ 等待开始时回合已在运行（订阅门控零读取）→ 运行时退出、退出后读取挂住 → 5 秒内按中断结算
// 慢读取用夹具 ZCodeAgent 通道的 readSession 闸门注入（history 与 detail 的读取来源都是它）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const SESSION = 'sess_fixture-a';
const WORKSPACE = '/tmp/fixture-workspace';
// 退出后读取的短上限调到 1s：④「超过短上限仍按事件结算」不必等默认 3s。
const EXIT_READ_ENV = { ZCODE_WAIT_EXIT_READ_MS: '1000' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const post = (baseUrl, path, token, body, { timeoutMs = 60_000 } = {}) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(timeoutMs),
}).then(res => res.json());

const getOperation = (stack, operationId) => fetch(`${stack.baseUrl}/v1/operations/${operationId}`, {
  headers: { authorization: `Bearer ${stack.tokens.codex}` },
}).then(r => r.json());

/** 轮询句柄直到条件成立（夹具里订阅建立、分类落定都是百毫秒级）。 */
async function untilOperation(stack, operationId, predicate, label, { timeoutMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const operation = await getOperation(stack, operationId);
    if (predicate(operation)) return operation;
    if (Date.now() > deadline) {
      assert.fail(`${label}：${timeoutMs}ms 内未出现（${JSON.stringify(operation).slice(0, 260)}）`);
    }
    await sleep(120);
  }
}

const appendPartialOutput = (stack, text) => {
  const messages = stack.state.sessionMessages[SESSION];
  const userId = [...messages].reverse().find(m => m?.info?.role === 'user')?.info?.messageId ?? null;
  messages.push({
    info: { messageId: `m-r31-${messages.length + 1}`, role: 'assistant',
      time: { created: Date.now() }, parentMessageId: userId },
    parts: [{ type: 'text', text }],
  });
};

/** 发送后等用户行落历史，再切运行中（会话空闲时 send 才被受理——与生产一致）。 */
async function sendThenRun(stack, text) {
  const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
    { text, mode: 'send', wait_seconds: 0 });
  assert.equal(send.ok, true, JSON.stringify(send).slice(0, 200));
  await sleep(900);
  stack.state.setPhase(SESSION, 'running');
  return send;
}

/** 发送 → 前台回合收口 → 注入本操作的后台工作 → 开始挂等 → 等到 waiting_on=background。
 *  工作在回合收口之后才开始（startedAt 晚于输入行创建时刻，引擎才把它算作本操作留下的）。 */
async function sendThenWaitBackground(stack, text, makeWork) {
  const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
    { text, mode: 'send', wait_seconds: 0 });
  assert.equal(send.ok, true, JSON.stringify(send).slice(0, 200));
  await sleep(400); // 前台回合收口（夹具 replyDelayMs 120ms）
  const workStartedAt = Date.now();
  stack.state.setBackground(SESSION, { backgroundWorks: [makeWork(workStartedAt)] });
    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 120_000 }, { timeoutMs: 180_000 });
    const held = await untilOperation(stack, send.operation_id,
    operation => operation.waiting_on === 'background', '进入等后台');
  assert.equal(held.state, 'working');
  return { send, waitPromise, workStartedAt };
}

/** 夹具通道包装：闸门开着时 readSession 挂到 release()（25s 兜底自动放开，避免用例挂死）。 */
function withReadGate() {
  const gate = { hold: false, held: 0, waiting: 0, release: () => {} };
  const channelsFactory = ctx => {
    const inner = createFixtureChannels({ state: ctx.state, workspacePathOf: () => ctx.workspacePath });
    const wrapped = {};
    for (const [name, handler] of Object.entries(inner)) {
      wrapped[name] = { ...handler, call: async (callCtx, command, args) => {
        if (command === 'readSession' && gate.hold) {
          gate.held += 1;
          gate.waiting += 1;
          try { await gate.promise; } finally { gate.waiting -= 1; }
        }
        return handler.call(callCtx, command, args);
      } };
    }
    return wrapped;
  };
  return { gate, channelsFactory, release: () => gate.release(), open: () => {
    gate.hold = true;
    gate.promise = new Promise(resolve => {
      gate.release = resolve;
      setTimeout(resolve, 25_000).unref?.();
    });
  } };
}

/** 一帧未建模增量（官方 schema 内的 pluginUi 事件；官方 store 归约后快照不变）：hub 投影转待复核。 */
const emitUnmodeledDelta = stack => stack.state.emitConversation(SESSION, { kind: 'deltas', deltas: [
  { op: 'pluginUi.resourceUpdated', pluginId: 'fixture-plugin', serverName: 'fixture-server',
    uri: 'fixture://ui', subscribers: [] },
] });

test('R31-5 ①：回合已结束、本操作有后台工作在跑 → 运行时退出 → cancelled + runtime-interrupted + last_error.works（事件后 5 秒内）', async () => {
  const stack = await startControlledStack();
  try {
    const { waitPromise, workStartedAt } = await sendThenWaitBackground(stack, 'QA_R31_等后台时退出',
      startedAt => ({ workId: 'exec_r31a', kind: 'bash', title: '后台睡眠 95 秒', status: 'running',
        startedAt, cancellable: true, anchorRowId: null }));
    await sleep(1200); // 订阅建立、投影稳定在「回合已结束 + 后台工作在跑」

    const killedAt = Date.now();
    stack.state.exitRuntime(WORKSPACE, { exitCode: 137, signal: 'SIGKILL', cause: 'r31-kill' });
    const receipt = await waitPromise;
    const elapsed = Date.now() - killedAt;
    assert.equal(receipt.status, 'cancelled', `等后台期间运行时退出应判 cancelled：${JSON.stringify(receipt).slice(0, 400)}`);
    assert.ok(elapsed < 5000, `退出事件到返回应 ≤5s（实际 ${elapsed}ms）`);
    assert.equal(receipt.last_error?.code, 'runtime-interrupted');
    assert.equal(receipt.last_error?.exitCode, 137);
    assert.equal(receipt.last_error?.cause, 'r31-kill');
    assert.deepEqual(receipt.last_error?.works, [{ workId: 'exec_r31a', kind: 'bash',
      title: '后台睡眠 95 秒', startedAt: workStartedAt }], '回执应列出被中断的工作');
    assert.equal(receipt.result?.text, '夹具回复：已收到并处理。', 'result 是中断前的最后一条助手输出');
    assert.equal(receipt.background?.[0]?.status, 'interrupted', '回执 background 里被中断的工作不再显示为运行中');
    assert.equal(receipt.settle_path, 'history');
    assert.notEqual(receipt.result_partial, true, '退出后的读取在短上限内成功，输出完整');
  } finally { await stack.stop(); }
});

test('R31-5 ②：后台工作已结束、续接回合已完成 → 之后退出事件 → completed', async () => {
  const stack = await startControlledStack();
  try {
    const { waitPromise, workStartedAt } = await sendThenWaitBackground(stack, 'QA_R31_续接完成后退出',
      startedAt => ({ workId: 'exec_r31b', kind: 'bash', title: '后台睡眠 30 秒', status: 'running',
        startedAt, cancellable: true, anchorRowId: null }));
    await sleep(1200);

    // 同一拍里：后台工作结束 → 续接回合完成 → 工作被消费 → 退出事件（引擎尚未处理这些帧）
    stack.state.setBackground(SESSION, { backgroundWorks: [
      { workId: 'exec_r31b', kind: 'bash', title: '后台睡眠 30 秒', status: 'resultPending',
        startedAt: workStartedAt, endedAt: Date.now(), cancellable: true, anchorRowId: null }] });
    stack.state.appendWakeReply(SESSION, '后台任务结束后的续接回复');
    stack.state.setBackground(SESSION, { backgroundWorks: [] });
    stack.state.setPhase(SESSION, 'completedSuccess');
    const killedAt = Date.now();
    stack.state.exitRuntime(WORKSPACE, { exitCode: 1, cause: 'r31-after-done' });

    const receipt = await waitPromise;
    const elapsed = Date.now() - killedAt;
    assert.equal(receipt.status, 'completed', `续接回合已完成，随后的退出不改写结论：${JSON.stringify(receipt).slice(0, 400)}`);
    assert.equal(receipt.last_error, undefined, '退出前已无在途工作：不带 runtime-interrupted');
    assert.equal(receipt.result?.text, '后台任务结束后的续接回复');
    assert.equal(receipt.settle_path, 'history');
    assert.ok(elapsed < 5000, `事件后 5 秒内返回（实际 ${elapsed}ms）`);
  } finally { await stack.stop(); }
});

test('R31-5 ③：回合进行中退出，且此时有一次读取挂住 → 事件后 5 秒内结算，挂住的读取被放弃', async () => {
  const readGate = withReadGate();
  const stack = await startControlledStack({ channelsFactory: readGate.channelsFactory, hubEnv: EXIT_READ_ENV });
  try {
    stack.state.holdReply = true;
    const send = await sendThenRun(stack, 'QA_R31_读取挂住时退出');
    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 60_000 });
    await sleep(1500); // 订阅建立、投影 = 运行中
    appendPartialOutput(stack, '挂住的读取还没返回前流出的输出…');

    // 闸门关上 → 投影转待复核 → 门控放行 → 引擎发出的 history 读取被挂住（桌面 15–20 秒不响应的形态）
    readGate.open();
    emitUnmodeledDelta(stack);
    await untilOperation(stack, send.operation_id, () => readGate.gate.held >= 1, '读取被挂住');

    const killedAt = Date.now();
    stack.state.exitRuntime(WORKSPACE, { exitCode: 137, signal: 'SIGKILL', cause: 'r31-stuck-read' });
    const receipt = await waitPromise;
    const elapsed = Date.now() - killedAt;
    assert.equal(receipt.status, 'cancelled', `回合进行中退出应判 cancelled：${JSON.stringify(receipt).slice(0, 400)}`);
    assert.ok(elapsed < 5000, `不等挂住的读取（20 秒上限）：退出事件到返回应 ≤5s（实际 ${elapsed}ms）`);
    assert.equal(receipt.last_error?.code, 'runtime-interrupted');
    assert.equal(receipt.last_error?.exitCode, 137);
    assert.equal(receipt.result_partial, true, '退出后的读取超过短上限：输出可能不完整');
    assert.equal(receipt.settle_path, 'projection', '读取不成，相位取自退出前的订阅投影');

    // 挂住的读取迟到的结果不采用：放开闸门后句柄结论与输出都不变
    readGate.release();
    await sleep(1500);
    const settled = await getOperation(stack, send.operation_id);
    assert.equal(settled.state, 'cancelled');
    assert.equal(settled.last_error?.exitCode, 137);
    assert.ok(!String(settled.result?.text ?? '').includes('挂住的读取还没返回前流出的输出'),
      '被放弃的读取迟到的结果不采用');
  } finally { readGate.release(); await stack.stop(); }
});

test('R31-5 ④：退出后的 readHistory 超过短上限 → 仍按事件结算，result_partial: true', async () => {
  const readGate = withReadGate();
  const stack = await startControlledStack({ channelsFactory: readGate.channelsFactory, hubEnv: EXIT_READ_ENV });
  try {
    stack.state.holdReply = true;
    const send = await sendThenRun(stack, 'QA_R31_退出后读取超时');
    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 60_000 });
    await sleep(1500); // 订阅建立、投影 = 运行中；此刻没有读取在途

    // 桌面在运行时退出后不响应：之后的所有读取都挂住
    readGate.open();
    stack.state.setPhase(SESSION, 'completedInterrupted');
    emitUnmodeledDelta(stack); // 退出前最后一帧是未建模增量：没有可用的权威投影留底
    const killedAt = Date.now();
    for (const listener of [...(stack.state.runtimeExitListeners ?? [])]) {
      listener({ workspaceKey: WORKSPACE, runtimeIdentity: `runtime-${WORKSPACE}`,
        exitCode: 9, signal: null, cause: 'r31-slow-desktop', exitedAt: killedAt });
    }

    const receipt = await waitPromise;
    const elapsed = Date.now() - killedAt;
    assert.equal(receipt.status, 'cancelled', `读取超时仍按退出事件结算：${JSON.stringify(receipt).slice(0, 400)}`);
    assert.ok(elapsed < 5000, `退出事件到返回应 ≤5s（实际 ${elapsed}ms）`);
    assert.equal(receipt.last_error?.code, 'runtime-interrupted');
    assert.equal(receipt.last_error?.exitCode, 9);
    assert.equal(receipt.last_error?.cause, 'r31-slow-desktop');
    assert.equal(receipt.result_partial, true);
    assert.equal(receipt.settle_path, 'exit-event', '没有权威投影留底：只凭退出事件与引擎已观察到的状态');
    assert.ok(readGate.gate.held >= 1, '退出后的读取确实发出并被挂住');
  } finally { readGate.release(); await stack.stop(); }
});

test('R31-5 ⑤：订阅存活、等后台、60 秒零帧 → history 读取不超过 4 次；期间来帧 → 立即读取并结算', { timeout: 150_000 }, async () => {
  const stack = await startControlledStack();
  try {
    const { send, waitPromise } = await sendThenWaitBackground(stack, 'QA_R31_等后台读取节奏',
      startedAt => ({ workId: 'exec_r31e', kind: 'bash', title: '后台睡眠 120 秒', status: 'running',
        startedAt, cancellable: true, anchorRowId: null }));
    const historyReads = () => stack.state.actionCounts.readSession ?? 0;

    await sleep(4000); // 进等后台后的短间隔对账先落定；此后零帧的读取间隔 = backgroundPollMs（15s）
    const before = historyReads();
    await sleep(60_000); // 零帧窗口
    const window = historyReads() - before;
    const during = await getOperation(stack, send.operation_id);
    assert.equal(during.state, 'working', `后台在途不得结算：${JSON.stringify(during).slice(0, 200)}`);
    assert.equal(during.waiting_on, 'background');
    assert.ok(window <= 4, `等后台且零帧：60 秒的 history 读取不超过 4 次（实际 ${window} 次）`);

    const endedAt = Date.now();
    stack.state.setBackground(SESSION, { backgroundWorks: [] }); // 来帧：后台工作结束
    const receipt = await waitPromise;
    assert.equal(receipt.status, 'completed', `来帧后立即读取并结算：${JSON.stringify(receipt).slice(0, 300)}`);
    assert.ok(Date.now() - endedAt < 3000, `来帧后 3 秒内结算（实际 ${Date.now() - endedAt}ms）`);
  } finally { await stack.stop(); }
});

// R31-2a：等待片开始时回合已经在跑——订阅门控按投影等帧，本片不读历史；
// 起跑事实由「句柄已受理 + 门控见过运行中」给出，退出后的读取挂住也不重试。
test('R31-2a：等待开始时回合已在运行（本轮不读历史）→ 运行时退出、退出后读取挂住 → 5 秒内 cancelled + runtime-interrupted', async () => {
  const readGate = withReadGate();
  const stack = await startControlledStack({ channelsFactory: readGate.channelsFactory, hubEnv: EXIT_READ_ENV });
  try {
    stack.state.holdReply = true;
    const send = await sendThenRun(stack, 'QA_R31_零读取时退出');
    // 先起一片短等待把订阅建立起来（本片允许读取）；随后主片从门控直接进入等帧。
    const primed = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 3000 }, { timeoutMs: 30_000 });
    assert.equal(primed.status, 'working', JSON.stringify(primed).slice(0, 240));
    const readsAfterPrime = stack.state.actionCounts.readSession ?? 0;

    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 60_000 });
    await sleep(1500);
    assert.equal(stack.state.actionCounts.readSession ?? 0, readsAfterPrime,
      '订阅存活、回合运行中：门控等帧期间不读历史');

    readGate.open();
    const killedAt = Date.now();
    stack.state.exitRuntime(WORKSPACE, { exitCode: 137, signal: 'SIGKILL', cause: 'r31-zero-read' });
    const receipt = await waitPromise;
    const elapsed = Date.now() - killedAt;
    assert.equal(receipt.status, 'cancelled', `零读取时退出应按中断结算：${JSON.stringify(receipt).slice(0, 400)}`);
    assert.ok(elapsed < 5000, `退出事件到返回应 ≤5s（实际 ${elapsed}ms）`);
    assert.equal(receipt.last_error?.code, 'runtime-interrupted');
    assert.equal(receipt.last_error?.cause, 'r31-zero-read');
    assert.ok(['projection', 'exit-event'].includes(receipt.settle_path), `settle_path 缺失或异常：${JSON.stringify(receipt).slice(0, 300)}`);
    assert.equal(receipt.result_partial, true, '退出后的读取挂住：输出可能不完整');
    assert.ok(readGate.gate.held >= 1, '退出后的读取确实发出并被挂住');
  } finally { readGate.release(); await stack.stop(); }
});

test('R31-5 ⑥：冷却期间来帧 → 不等冷却', async () => {
  const stack = await startControlledStack();
  try {
    const { waitPromise } = await sendThenWaitBackground(stack, 'QA_R31_冷却期来帧',
      startedAt => ({ workId: 'exec_r31f', kind: 'bash', title: '后台睡眠 60 秒', status: 'running',
        startedAt, cancellable: true, anchorRowId: null }));
    await sleep(2500); // 落在上一轮读取之后的冷却里（等后台的冷却 15s）

    const firedAt = Date.now();
    stack.state.setBackground(SESSION, { backgroundWorks: [] });
    const receipt = await waitPromise;
    const elapsed = Date.now() - firedAt;
    assert.equal(receipt.status, 'completed', JSON.stringify(receipt).slice(0, 300));
    assert.ok(elapsed < 3000, `冷却期间来帧应立即读取并结算，不等冷却到点（实际 ${elapsed}ms）`);
  } finally { await stack.stop(); }
});
