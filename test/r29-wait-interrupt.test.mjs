// R29-1（0.11.0）：等待终态检测订阅驱动——运行时异常退出不再依赖「末条助手行 completed」的
// 静默戳。受控栈（真实 hub 进程 + 夹具桌面）逐条对应验收：
//   验收1  运行中运行时退出 → ≤15s 终态 cancelled + reason=runtime-interrupted + 中断前最后输出
//   验收2  静默活任务零 hub→桌面读取（订阅健康期间 actionCounts 全程不变）且不误判
//   验收3  中断后旧句柄终态不变；新任务照常完成/中断归属各归各（按退出事件区分）
//   验收4  hub 重启后同句柄续等自动恢复 → completed（登记落盘 + 订阅重建）
//   验收5  5 个等待者 + 既有消费者同会话 = 1 条上游托管订阅（broker refs 合流）
//   验收6  direct 传输同过验收 1、2（SessionDataLayer 投影 + onAgentRuntimeExited）
// 夹具等价物：state.exitRuntime = 杀 zcode-runtime-host（completedInterrupted + onAgentRuntimeExited），
// state.holdReply = 回合停在输出流进行中（末条助手行 completed 为空的生产中断形态）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge } from '../lib/bridge.mjs';
import { withRelay } from '../lib/terminal.mjs';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const SESSION = 'sess_fixture-a';
const WORKSPACE = '/tmp/fixture-workspace';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const post = (baseUrl, path, token, body, timeoutMs = 60_000) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(timeoutMs),
}).then(res => res.json());

const getOperation = (stack, operationId) => fetch(`${stack.baseUrl}/v1/operations/${operationId}`, {
  headers: { authorization: `Bearer ${stack.tokens.codex}` },
}).then(r => r.json());

const observe = stack => fetch(`${stack.baseUrl}/v1/admin/observe`, {
  headers: { authorization: `Bearer ${stack.tokens.admin}` },
}).then(r => r.json());

const countsSnapshot = stack => JSON.stringify(stack.state.actionCounts ?? {});

/** 追加一条「流式进行中」的助手消息（无 completed 时间——生产中断形态的最后输出）。 */
const appendPartialOutput = (stack, text) => {
  const messages = stack.state.sessionMessages[SESSION];
  const userId = [...messages].reverse().find(m => m?.info?.role === 'user')?.info?.messageId ?? null;
  messages.push({
    info: { messageId: `m-a-${messages.length + 1}`, role: 'assistant',
      time: { created: Date.now() }, parentMessageId: userId },
    parts: [{ type: 'text', text }],
  });
};

async function startInterruptStack() {
  const stack = await startControlledStack({});
  stack.state.holdReply = true; // 回合停在输出流进行中（用户行已落、回复永不完成）
  return stack;
}

/** 发送后把会话切到运行中，再等用户行落历史（会话空闲时 send 才被受理——与生产一致）。
 *  相位在受理后立即切换（桌面受理输入即起跑）：验收3 的第二次发送紧跟在一次运行时退出之后，
 *  此时夹具相位还停在上一次的 completedInterrupted——输入行 120ms 落库、相位 900ms 后才切的
 *  窗口里，后台推进器若驱动这个新句柄，分类会按会话级的陈旧相位把它结算成 cancelled。 */
async function sendThenRun(stack, text) {
  const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
    { text, mode: 'send', wait_seconds: 0 });
  assert.equal(send.ok, true, JSON.stringify(send).slice(0, 200));
  stack.state.setPhase(SESSION, 'running'); // 会话进入运行中（activeWorks 非空）
  await sleep(900); // 用户行落历史（replyDelayMs 120 + 余量）
  return send;
}

test('R29-1 验收1：运行中运行时异常退出 → ≤15s 终态 cancelled + runtime-interrupted + 最后输出', async () => {
  const stack = await startInterruptStack();
  try {
    const send = await sendThenRun(stack, 'QA_R291_中断');
    const operationId = send.operation_id;

    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: operationId, timeout_ms: 30_000 });
    await sleep(1200); // 订阅建立、驱动挂等（投影=运行中）
    appendPartialOutput(stack, '中断前已流出的部分输出…');
    await sleep(400); // 输出行进入历史

    const killedAt = Date.now();
    const payload = stack.state.exitRuntime(WORKSPACE, { exitCode: 137, signal: 'SIGKILL', cause: 'qa-kill' });
    assert.equal(payload.workspaceKey, WORKSPACE);

    const receipt = await waitPromise;
    const elapsed = Date.now() - killedAt;
    assert.equal(receipt.status, 'cancelled', `应判 cancelled：${JSON.stringify(receipt).slice(0, 300)}`);
    assert.ok(elapsed < 15_000, `中断判定应 ≤15s（实际 ${elapsed}ms）`);
    assert.equal(receipt.last_error?.code, 'runtime-interrupted',
      `取消应带中断原因：${JSON.stringify(receipt.last_error ?? null)}`);
    assert.equal(receipt.last_error?.exitCode, 137);
    assert.equal(receipt.last_error?.cause, 'qa-kill');
    assert.ok(receipt.result?.text?.includes('中断前已流出的部分输出…'),
      `回执应带中断时点前的最后输出：${JSON.stringify(receipt.result ?? null).slice(0, 200)}`);
  } finally { await stack.stop(); }
});

test('R29-1 验收2：静默活任务零 hub→桌面读取（订阅健康期间 actionCounts 不变）且不误判', async () => {
  const stack = await startInterruptStack();
  try {
    const send = await sendThenRun(stack, 'QA_R291_静默');
    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30_000 });

    await sleep(3000); // 建立：订阅就绪、驱动挂到运行中投影
    const before = countsSnapshot(stack);
    await sleep(8000); // 静默窗：订阅健康，引擎零读取
    const after = countsSnapshot(stack);
    assert.equal(after, before, `静默窗内不应有任何桌面命令：\n前 ${before}\n后 ${after}`);

    const during = await getOperation(stack, send.operation_id);
    assert.equal(during.state, 'working', `静默活任务不得被误判：${JSON.stringify(during).slice(0, 200)}`);

    stack.state.exitRuntime(WORKSPACE, { exitCode: 9, cause: 'qa-silent-kill' });
    const receipt = await waitPromise;
    assert.equal(receipt.status, 'cancelled', JSON.stringify(receipt).slice(0, 200));
    assert.equal(receipt.last_error?.code, 'runtime-interrupted');
  } finally { await stack.stop(); }
});

test('R29-1 验收3：中断后旧句柄终态不变；新任务完成/再中断各自归属（按退出事件区分）', async () => {
  const stack = await startInterruptStack();
  try {
    // 第一次中断：句柄1 cancelled（exitCode 137）
    const send1 = await sendThenRun(stack, 'QA_R291_任务一');
    const wait1 = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send1.operation_id, timeout_ms: 30_000 });
    await sleep(1200);
    stack.state.exitRuntime(WORKSPACE, { exitCode: 137, cause: 'kill-one' });
    const receipt1 = await wait1;
    assert.equal(receipt1.status, 'cancelled');
    assert.equal(receipt1.last_error?.exitCode, 137);

    // 旧句柄复查：终态不被后续事件改写（GET 返回条目原样，字段是 state）
    const old1 = await getOperation(stack, send1.operation_id);
    assert.equal(old1.state, 'cancelled');
    assert.equal(old1.last_error?.exitCode, 137, '旧句柄的中断原因不被新事件覆盖');

    // 第二次中断：句柄2 cancelled（exitCode 143，自己的退出事件）
    const send2 = await sendThenRun(stack, 'QA_R291_任务二');
    const wait2 = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send2.operation_id, timeout_ms: 30_000 });
    await sleep(1200);
    stack.state.exitRuntime(WORKSPACE, { exitCode: 143, cause: 'kill-two' });
    const receipt2 = await wait2;
    assert.equal(receipt2.status, 'cancelled');
    assert.equal(receipt2.last_error?.exitCode, 143, '新句柄归属自己的退出事件');

    // 中断后新任务照常完成：回复合常、相位收口 → completed
    stack.state.holdReply = false;
    stack.state.setPhase(SESSION, 'completedSuccess');
    const send3 = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text: 'QA_R291_任务三', mode: 'send', wait_seconds: 0 });
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send3.operation_id, timeout_ms: 30_000 });
    assert.equal(done.status, 'completed', `中断后的新任务应正常完成：${JSON.stringify(done).slice(0, 200)}`);
    assert.equal(done.result?.text, '夹具回复：已收到并处理。');
  } finally { await stack.stop(); }
});

test('R29-1 验收4：等待期间 hub 重启 → 同句柄续等自动恢复（登记落盘 + 订阅重建）→ completed', async () => {
  const stack = await startControlledStack({});
  try {
    stack.state.holdReply = false;
    const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text: 'QA_R291_重启', mode: 'send', wait_seconds: 0 });
    assert.equal(send.ok, true);
    await sleep(900);
    stack.state.setPhase(SESSION, 'running'); // 回合完成后会话仍标运行中：句柄持续挂等

    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 60_000 }).then(
      value => ({ kind: 'resolved', value }),
      error => ({ kind: 'rejected', error: String(error?.message ?? error) }),
    );
    await sleep(1500); // 驱动挂等中
    await stack.restartHub(); // 等待期间 hub 重启（数据目录与夹具不动）

    // 重启后相位收口：新 hub 起来后订阅首帧快照即 completedSuccess
    stack.state.setPhase(SESSION, 'completedSuccess');
    const outcome = await waitPromise;
    assert.equal(outcome.kind, 'rejected', `重启应打断旧长轮询：${JSON.stringify(outcome).slice(0, 200)}`);

    const resumed = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 30_000 });
    assert.equal(resumed.status, 'completed', `重启后同句柄应恢复并结算：${JSON.stringify(resumed).slice(0, 300)}`);
    assert.equal(resumed.wait_timed_out, false);
    assert.equal(resumed.result?.text, '夹具回复：已收到并处理。');
  } finally { await stack.stop(); }
});

test('R29-1 验收5：5 个等待者同会话 = 1 条上游托管订阅（refs 合流），静默零读，中断全员同判', async () => {
  const stack = await startInterruptStack();
  try {
    const send = await sendThenRun(stack, 'QA_R291_多等待');
    const waiters = Array.from({ length: 5 }, () =>
      post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
        { operation_id: send.operation_id, timeout_ms: 30_000 }));
    await sleep(3000);

    const report = await observe(stack);
    const rows = (report.subscriptions ?? []).filter(row => row.topic === `conversation/${SESSION}`);
    assert.equal(rows.length, 1, `同会话应只有一条上游订阅：${JSON.stringify(report.subscriptions ?? []).slice(0, 400)}`);
    assert.ok(rows[0]?.upstreamSubscriptionId, '上游订阅 id 存在');

    const before = countsSnapshot(stack);
    await sleep(6000); // 5 等待者挂等期间零读取
    assert.equal(countsSnapshot(stack), before, '多等待者静默窗同样零 hub→桌面读取');

    stack.state.exitRuntime(WORKSPACE, { exitCode: 1, cause: 'kill-multi' });
    const receipts = await Promise.all(waiters);
    // 5 个 HTTP 等待者合并到同一个驱动/观察者（R21 waiter merge）：refs 里只有一个 wait: owner，
    // 上游订阅也始终一条——这正是「多等待者共享一个观察者」的验收形态。
    const refs = rows[0]?.refs ?? [];
    assert.ok(refs.filter(ref => String(ref).startsWith('wait:')).length >= 1,
      `等待者观察者应挂在共享订阅上（refs=${JSON.stringify(refs)}）`);
    for (const [index, receipt] of receipts.entries()) {
      assert.equal(receipt.status, 'cancelled', `等待者 ${index + 1} 应同判 cancelled：${JSON.stringify(receipt).slice(0, 200)}`);
      assert.equal(receipt.last_error?.code, 'runtime-interrupted');
    }
  } finally { await stack.stop(); }
});

test('R29-1 验收6：direct 传输同过验收 1、2（SessionDataLayer 投影 + 运行时退出事件）', { timeout: 90_000 }, async () => {
  const stack = await startInterruptStack();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r291-direct-'));
  try {
    const makeDeps = origin => ({
      fetcher: async (input, init) => {
        const url = typeof input === 'string' ? new URL(input) : input;
        return fetch(origin + url.pathname, init);
      },
      createSocket: url => {
        const parsed = new URL(url);
        return new WebSocket(origin.replace(/^http/, 'ws') + parsed.pathname + parsed.search);
      },
    });
    const bridge = createBridge({
      transport: 'direct', env: {},
      config: {
        loadAuth: () => ({ jwt: 'fixture-jwt-direct', provider: 'zai', name: '直连账号', expiresAt: Date.now() + 600_000 }),
        authSummary: () => ({ loggedIn: true, provider: 'zai', name: '直连账号' }),
        loadLink: () => `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(stack.sid)}&mid=${encodeURIComponent(stack.mid)}`,
        loadHub: () => null, loadCodexToken: () => null,
        home: () => homeDir,
      },
      deviceProbe: async () => [{ device_sid: stack.sid, device_mid: stack.mid, online: true, name: stack.name }],
      connect: (options, run) => withRelay({ ...options, deps: makeDeps(stack.devices[0].httpOrigin) }, run),
    });

    const sent = await bridge.call('zcode_send_message',
      { session_id: SESSION, text: 'QA_R291_direct', mode: 'send', wait_seconds: 0 });
    assert.equal(sent.ok, true, JSON.stringify(sent).slice(0, 300));
    assert.ok(sent.operation_id, 'direct send 返回句柄');
    await sleep(900);
    stack.state.setPhase(SESSION, 'running'); // 会话进入运行中（空闲时 send 才被受理）

    const waitPromise = bridge.call('zcode_wait', { operation_id: sent.operation_id, timeout_ms: 30_000 });
    await sleep(3000); // direct feed（SessionDataLayer）建立并挂等

    // 静默窗零读取（direct 的读取同样经夹具通道计数）
    const before = countsSnapshot(stack);
    await sleep(6000);
    const after = countsSnapshot(stack);
    assert.equal(after, before, `direct 静默窗不应有桌面命令：\n前 ${before}\n后 ${after}`);

    stack.state.exitRuntime(WORKSPACE, { exitCode: 137, cause: 'direct-kill' });
    const receipt = await waitPromise;
    assert.equal(receipt.status, 'cancelled', `direct 中断应终态：${JSON.stringify(receipt).slice(0, 300)}`);
    assert.equal(receipt.last_error?.code, 'runtime-interrupted');
    assert.equal(receipt.last_error?.cause, 'direct-kill');
    await bridge.close();
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    await stack.stop();
  }
});
