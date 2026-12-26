// SEP-2663 原生 Tasks 适配器行为测试（0.7.0，W07/W08；验收矩阵见 docs/MCP-WAIT-INTEROP-PLAN-20261208.md §6「客户端兼容」）。
// 假 bridge 的 waitEngine 为真实现（lib/execution-wait.mjs，判据与生产同源）；call 记录投递次数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createRpcHandler, startMcpServer } from '../mcp/server.mjs';
import { createExecutionWait } from '../lib/execution-wait.mjs';
import { TASKS_EXTENSION_ID, TASKS_PROTOCOL_VERSION } from '../mcp/tasks-2663.mjs';

const EXT = { [TASKS_EXTENSION_ID]: {} };
const brief = { workspace: '/tmp', task: 'fix', self_test: 'check', acceptance: 'review' };
const META = { [TASKS_EXTENSION_ID]: {} };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const request = (method, params, id = 'rpc-1') => ({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });

/** 假 bridge：真引擎 + 记录投递；settleReaders 注入后由测试驱动引擎到终态。 */
function fakeBridge({ inputId = 'cmd-1' } = {}) {
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 10, pollMaxMs: 30 });
  const calls = [];
  let settled = false;
  return {
    calls,
    waitEngine: engine,
    settleReaders: {
      readHistory: async () => ({ ok: true, messages: [
        { kind: 'turnHeader', state: 'completedSuccess', id: 'th' },
        row('u1', 'user', '做', { sourceCommandId: inputId }),
        row('a1', 'assistant', '任务完成的结果', { completed: 3 }),
      ] }),
      readState: async () => ({ running: settled, pending: [] }),
    },
    markDone() { settled = true; },
    send(args = {}) {
      calls.push(args);
      // 句柄以引擎生成的 operation_id 为准（生产里 submitSend 的 receipt 用 register 返回值同源）
      const operation = engine.register({ session_id: args.session_id ?? 'sess_12345678', workspace: '/w',
        input_id: inputId, after_message_id: null, mode: args.mode ?? 'send', confirmed: true });
      return { ok: true, session: { sessionId: args.session_id ?? 'sess_12345678', workspace: '/w' },
        mode: args.mode ?? 'send', ack: { status: 'accepted', result: { inputId } },
        inputId, operation_id: operation.operation_id };
    },
    async call(name, args) {
      if (name === 'zcode_task_submit') return this.send(args);
      return { ok: true };
    },
    close() {},
  };
}

async function initHandler(bridge, { version = TASKS_PROTOCOL_VERSION, declare = true, notifications = null } = {}) {
  const handle = createRpcHandler(bridge, notifications ? { emitNotification: n => notifications.push(n) } : {});
  const init = await handle(request('initialize', {
    protocolVersion: version,
    capabilities: declare ? { extensions: EXT } : {},
  }));
  return { handle, init };
}

test('W07 协商：2026-07-28 + 客户端声明扩展 → 服务端宣告 extensions；旧日期 / 未声明 → 不宣告', async () => {
  const bridge = fakeBridge();
  const modern = await initHandler(bridge);
  assert.equal(modern.init.result.protocolVersion, TASKS_PROTOCOL_VERSION);
  assert.ok(modern.init.result.capabilities.extensions?.[TASKS_EXTENSION_ID] !== undefined, '宣告扩展');
  const oldDate = await initHandler(bridge, { version: '2025-06-18' });
  assert.equal(oldDate.init.result.protocolVersion, '2025-06-18');
  assert.equal(oldDate.init.result.capabilities.extensions, undefined, 'pre-2026 握手不宣告扩展');
  const noDecl = await initHandler(bridge, { declare: false });
  assert.equal(noDecl.init.result.capabilities.extensions, undefined, 'modern era 但客户端未声明 → 不宣告');
});

test('W07 optional 任务形态：逐请求 _meta opt-in 的 send → CreateTaskResult（扁平 resultType task）；wait 强制 0、只投递一次', async () => {
  const bridge = fakeBridge();
  const { handle } = await initHandler(bridge);
  const created = (await handle(request('tools/call', {
    name: 'zcode_task_submit',
    arguments: { session_id: 'sess_12345678', task_id:'TEST', ...brief },
    _meta: META,
  }))).result;
  assert.equal(created.resultType, 'task', '任务形态回执（扁平 CreateTaskResult）');
  assert.match(created.taskId, /^op_[0-9a-f]{24}$/);
  assert.equal(created.status, 'working');
  assert.equal(typeof created.ttlMs, 'number');
  assert.equal(created.pollIntervalMs, 2000);
  assert.deepEqual(bridge.calls, [{ policy:'strict',session_id: 'sess_12345678', task_id:'TEST', contract: {
    baseline: { workspace: '/tmp' }, task: 'fix', self_test: 'check', acceptance: 'review',
  } }], 'wait 强制 0：等待由任务承载');

  // 未 opt-in：普通内联返回（不创建任务）
  const inline = (await handle(request('tools/call', {
    name: 'zcode_task_submit', arguments: { wait:false, session_id: 'sess_12345678', task_id:'TEST', ...brief },
  }))).result;
  assert.equal(inline.resultType, undefined, '未 opt-in 不返回 task 形态');
  assert.equal(JSON.parse(inline.content[0].text).ok, true);
});

test('W07 tasks/get：working →（结算后）completed 携带内联 result；未知任务 -32001', async () => {
  const bridge = fakeBridge();
  const { handle } = await initHandler(bridge);
  const created = (await handle(request('tools/call', {
    name: 'zcode_task_submit', arguments: { session_id: 'sess_12345678', task_id:'TEST', ...brief }, _meta: META,
  }))).result;
  const working = (await handle(request('tasks/get', { taskId: created.taskId, _meta: META }))).result;
  assert.equal(working.resultType, 'complete');
  assert.equal(working.status, 'working');
  assert.equal(working.pollIntervalMs, 2000);

  const missing = await handle(request('tasks/get', { taskId: 'op_' + '9'.repeat(24), _meta: META }));
  assert.equal(missing.error.code, -32001, '未知任务 -32001');

  // 底层执行结算（引擎真判据）→ tasks/get 拿到 completed + 工具结果内联
  bridge.markDone();
  const done = await bridge.waitEngine.wait(bridge.settleReaders, created.taskId, { budgetMs: 2000 });
  assert.equal(done.status, 'completed');
  const settled = (await handle(request('tasks/get', { taskId: created.taskId, _meta: META }))).result;
  assert.equal(settled.status, 'completed');
  assert.equal(settled.result.isError, false);
  const payload = JSON.parse(settled.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.operation_id, created.taskId, '任务结果回带 operation_id');
  assert.equal(payload.reply.text, '任务完成的结果', '等待结果内联（send 受理 + 本次回复同源）');
  assert.equal(settled.result.structuredContent.reply.text, '任务完成的结果');
});

test('W07 tasks/* 逐请求 _meta 门：未声明 → -32021 + requiredCapabilities；pre-2026 握手同型', async () => {
  const bridge = fakeBridge();
  const { handle } = await initHandler(bridge);
  for (const method of ['tasks/get', 'tasks/cancel', 'tasks/update']) {
    const denied = await handle(request(method, { taskId: 'op_' + '1'.repeat(24) }));
    assert.equal(denied.error.code, -32021, `${method} 缺逐请求声明`);
    assert.deepEqual(denied.error.data.requiredCapabilities.extensions[TASKS_EXTENSION_ID], {});
  }
  const oldHandler = (await initHandler(bridge, { version: '2025-06-18' })).handle;
  const denied = await oldHandler(request('tasks/get', { taskId: 'op_' + '1'.repeat(24), _meta: EXT }));
  assert.equal(denied.error.code, -32021);
});

test('W07 tasks/cancel：只取消任务跟踪（后续 get 为 cancelled），底层执行不受影响；tasks/update 明确指引 resolve', async () => {
  const bridge = fakeBridge();
  const { handle } = await initHandler(bridge);
  const created = (await handle(request('tools/call', {
    name: 'zcode_task_submit', arguments: { session_id: 'sess_12345678', task_id:'TEST', ...brief }, _meta: META,
  }))).result;
  const cancel = (await handle(request('tasks/cancel', { taskId: created.taskId, _meta: META }))).result;
  assert.equal(cancel.resultType, 'complete');
  const after = (await handle(request('tasks/get', { taskId: created.taskId, _meta: META }))).result;
  assert.equal(after.status, 'cancelled');
  assert.equal(after.result, undefined, '取消无 result');
  assert.equal(bridge.calls.length, 1, '取消不重投');
  const update = await handle(request('tasks/update', { taskId: created.taskId, inputResponses: {}, _meta: META }));
  assert.match(update.error.message, /zcode_resolve_interaction/);
});

test('W07 未协商客户端零变化：2025-06-18 握手下带 _meta 的 tasked 请求退化为普通内联返回', async () => {
  const bridge = fakeBridge();
  const { handle } = await initHandler(bridge, { version: '2025-06-18' });
  const inline = (await handle(request('tools/call', {
    name: 'zcode_task_submit', arguments: { wait:false, session_id: 'sess_12345678', task_id:'TEST', ...brief }, _meta: META,
  }))).result;
  assert.equal(inline.resultType, undefined, 'pre-2026 握手忽略扩展（extension.py:282-296）');
  assert.equal(JSON.parse(inline.content[0].text).ok, true);
});

test('W08 终态通知：创建带 progressToken → 结算后收到 notifications/progress（progressToken 回带）；无 token 不发', async () => {
  for (const withToken of [true, false]) {
    process.env.ZCODE_TASKS_SWEEP_MS = '80';
    const bridge = fakeBridge();
    const notifications = [];
    const { handle } = await initHandler(bridge, { notifications });
    const meta = { [TASKS_EXTENSION_ID]: {}, ...(withToken ? { progressToken: 'pt-1' } : {}) };
    const created = (await handle(request('tools/call', {
      name: 'zcode_task_submit', arguments: { session_id: 'sess_12345678', task_id:'TEST', ...brief }, _meta: meta,
    }))).result;
    assert.equal(created.status, 'working');
    assert.equal(notifications.length, 0, '创建时无通知');
    bridge.markDone();
    await bridge.waitEngine.wait(bridge.settleReaders, created.taskId, { budgetMs: 2000 });
    // W08 推送路径：adapter 扫描器观察到终态即发（progressToken 存在时）
    await sleep(600);
    if (withToken) {
      assert.equal(notifications.length, 1, '终态通知恰好一条（扫描器推送）');
      assert.equal(notifications[0].method, 'notifications/progress');
      assert.equal(notifications[0].params.progressToken, 'pt-1');
      assert.match(notifications[0].params.message, /completed/);
    } else {
      assert.equal(notifications.length, 0, '无 progressToken 不发通知（客户端走 tasks/get）');
    }
  }
});

test('W08 stdio：真实管道上初始化宣告扩展 + tasked create 落 CreateTaskResult', async () => {
  const input = new PassThrough(); const output = new PassThrough();
  let text = '';
  output.on('data', chunk => { text += chunk; });
  const bridge = fakeBridge();
  startMcpServer({ input, output, bridge });
  input.write(JSON.stringify(request('initialize', { protocolVersion: TASKS_PROTOCOL_VERSION, capabilities: { extensions: EXT } })) + '\n');
  input.write(JSON.stringify(request('tools/call', {
    name: 'zcode_task_submit', arguments: { session_id: 'sess_12345678', task_id:'TEST', ...brief }, _meta: META,
  }, 'rpc-2')) + '\n');
  const deadline = Date.now() + 3000;
  let created = null;
  while (Date.now() < deadline) {
    const lines = text.trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } });
    const hit = lines.find(m => m.id === 'rpc-2' && m.result?.resultType === 'task');
    if (hit) { created = hit.result; break; }
    await sleep(40);
  }
  assert.ok(created, 'CreateTaskResult 出现在 stdout');
  assert.equal(created.status, 'working');
  input.end();
});
