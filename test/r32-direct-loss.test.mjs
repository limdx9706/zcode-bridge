// R32 受控测试：进程内假连接 / 假订阅，不触桌面、不触 hub 常驻连接。
// 覆盖 docs/DIRECT-TERMINAL-R32-20261212.md 第七节前的十条验收要求。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge, createDirectWaitEngine, errorResult } from '../lib/bridge.mjs';
import { createExecutionWait } from '../lib/execution-wait.mjs';
import { createSessionService } from '../lib/session-service.mjs';

const sid = 'sess_r32aa001';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const throwCode = (code, message = code) => Object.assign(new Error(message), { code });
const rawRow = (id, role, text, { sourceCommandId = null, completed = 3 } = {}) => ({
  info: { id, role, time: { created: 1, completed },
    ...(sourceCommandId ? { metadata: { inputIntent: { sourceCommandId } } } : {}) },
  parts: [{ type: 'text', text }],
});
const terminalRows = inputId => [
  rawRow('old', 'assistant', '上一轮回复'),
  rawRow('u1', 'user', 'R32 任务', { sourceCommandId: inputId }),
  rawRow('a1', 'assistant', 'R32 任务已完成', { completed: 4 }),
];
const newHome = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r32-direct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const handleFields = (home, inputId) => ({
  session_id: sid, workspace: '/w', input_id: inputId, after_message_id: 'old', confirmed: true,
  target: 'dev-ref', target_snapshot: { transport: 'direct', account_id: 'acc', device_ref: 'dev-ref',
    device_mid: 'dev-m1', device_sid: 'dev-s1' },
});
/** 假 relay/environment：订阅投影来自 store；lose(reason) 模拟协议层 stop(reason) 的断线通知。 */
function fakeEnvironment({ running = true, phase = null } = {}) {
  const listeners = new Set();
  let loss = null;
  const snapshot = {
    control: { activeWorks: running ? [{ sourceCommandId: 'cmd-r32', startedAt: 1 }] : [],
      phase: phase ?? (running ? 'running' : 'completedSuccess'), lastError: null },
    pendingInteractions: [], meta: { title: 'R32 夹具' }, config: { mode: 'yolo' },
  };
  const subscribers = new Set();
  const store = { getState: () => ({ snapshot }), subscribe: callback => {
    subscribers.add(callback); return () => subscribers.delete(callback);
  } };
  const services = {
    zcodeAgentService: { ensureSessionReady: async () => {}, onAgentRuntimeExited: () => ({ dispose() {} }) },
    projectService: { readTree: async () => ({ tasks: [] }) },
  };
  const relay = { connected: true, services, state: {}, storage: {},
    acquireWorkspace: () => ({ layer: { acquire: () => ({ store }) }, release() {} }) };
  const environment = {
    services, contexts: [], state: {}, storage: {}, acquireWorkspace: relay.acquireWorkspace,
    clientMode: 'web-remote-replayable', relay,
    connectionLoss: () => loss,
    onConnectionLoss: listener => { if (loss) listener(loss); else listeners.add(listener); return () => listeners.delete(listener); },
  };
  const notify = () => { for (const callback of [...subscribers]) callback(); };
  const lose = reason => {
    relay.connected = false;
    loss = { reason, at: Date.now() };
    for (const listener of [...listeners]) listener(loss);
    notify();
  };
  return { environment, relay, snapshot, notify, lose };
}

/** createBridge 受控夹具：connect 每次新建一套 environment/relay/store；假 service 委托真实 service，
 *  因此 send 前/后的失败分类与句柄登记走生产代码，只把原生请求换成进程内函数。 */
function fixture(t, options = {}) {
  const home = newHome(t);
  const calls = { connect: 0, request: [], sent: [] };
  let bridge = null;
  let service = null;
  const config = {
    home: () => home, loadAuth: () => ({ jwt: 'jwt-fixture', expiresAt: Date.now() + 60_000 }),
    loadLink: () => null, authSummary: () => ({ loggedIn: true }),
    loadHub: () => null, loadCodexToken: () => null,
  };
  const env = { ZCODE_TRANSPORT: 'direct', ...(options.env ?? {}) };
  const defaultRequest = async (request_, environment) => {
    switch (request_.action) {
      case 'target': return { workspace: '/w' };
      case 'history': return { messages: (options.rows ?? (() => terminalRows('cmd-r32')))(calls) };
      case 'detail': return { snapshot: environment.__r32.connection.snapshot };
      case 'send': return { status: 'accepted', result: { inputId: request_.body?.id ?? 'cmd-r32' } };
      case 'attach': case 'detach': case 'access': case 'account': return { ok: true, models: [] };
      default: return { ok: true };
    }
  };
  const request = async (request_, environment) => {
    calls.request.push({ action: request_.action, n: environment.__r32.n });
    if (request_.action === 'send') calls.sent.push({ n: environment.__r32.n, id: request_.body?.id, text: request_.body?.text });
    if (options.request) {
      const handled = await options.request(request_, environment, calls);
      if (handled !== undefined) return handled;
    }
    return defaultRequest(request_, environment);
  };
  const proxy = {
    history: (...args) => service.history(...args),
    inspect: (...args) => service.inspect(...args),
    send: (...args) => service.send(...args),
    list: (...args) => service.list(...args),
    models: (...args) => service.models(...args),
  };
  bridge = createBridge({ transport: 'direct', env, config, service: proxy,
    deviceProbe: async () => [{ device_sid: 'dev-s1', device_mid: 'dev-m1', online: true, name: '夹具设备' }],
    connect: async (_, run) => {
      calls.connect += 1;
      const n = calls.connect;
      if (options.connectFail?.(n)) throw throwCode(options.connectFailCode ?? 'device-offline', '连接阶段断开');
      const connection = fakeEnvironment({ running: options.running !== false });
      connection.environment.__r32 = { n, connection };
      options.onConnect?.(connection, n, calls);
      return run({ environment: connection.environment, relay: connection.relay });
    },
  });
  service = createSessionService({ request, engine: bridge.waitEngine });
  return { bridge, calls, home, handle: inputId => bridge.waitEngine.register(handleFields(home, inputId)) };
}

test('R32-6-1 回合运行中连接被顶：3 秒内 unreachable，句柄带 connection_lost', async t => {
  const home = newHome(t);
  let reads = 0;
  const engine = createDirectWaitEngine({ serviceRef: () => ({
    history: async () => { reads += 1; return { ok: true, messages: [] }; },
    inspect: async () => ({ running: true, pending: [] }), respond: async () => ({ ok: true }),
  }), file: path.join(home, 'ops.json'), overrides: { load: () => [], persist: () => {}, feedChunkMs: 50 } });
  const handle = engine.register(handleFields(home, 'cmd-r32-1'));
  const connection = fakeEnvironment();
  setTimeout(() => connection.lose('socket-closed'), 10);
  const started = Date.now();
  const receipt = await engine.wait(connection.environment, handle.operation_id, { budgetMs: 5000, callerWait: true });
  assert.ok(Date.now() - started < 3000, '失联立即结算，不挂到预算耗尽');
  assert.equal(receipt.status, 'unknown');
  assert.equal(receipt.error, 'upstream-unreachable');
  assert.equal(receipt.connection_lost.reason, 'socket-closed');
  assert.equal(reads, 0, '失联后不再读取桌面');
});

test('R32-6-2 同一次 zcode_wait：非顶号断线重连后 completed，只见一次返回且 reconnects=1', async t => {
  const fx = fixture(t, { rows: calls => terminalRows(calls.sent.at(-1)?.id ?? 'cmd-r32'),
    onConnect: (connection, n) => {
      if (n === 1) setTimeout(() => connection.lose('socket-closed'), 20);
      else { connection.snapshot.control.activeWorks = []; connection.snapshot.control.phase = 'completedSuccess'; connection.notify(); }
    } });
  const handle = fx.handle('cmd-r32');
  const receipt = await fx.bridge.call('zcode_wait', { operation_id: handle.operation_id, timeout_ms: 15_000 });
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt).slice(0, 500));
  assert.equal(receipt.reconnects, 1);
  assert.equal(fx.calls.connect, 2);
  assert.equal(fx.bridge.waitEngine.get(handle.operation_id).connection_lost, undefined,
    '成功续等的句柄不带上次断线事实');
});

test('R32-6-3 被顶号：结构化 unknown + terminal-replaced，不重连不反抢', async t => {
  const fx = fixture(t, { onConnect: connection => setTimeout(() => connection.lose('terminal-replaced'), 20) });
  const handle = fx.handle('cmd-r32');
  const receipt = await fx.bridge.call('zcode_wait', { operation_id: handle.operation_id, timeout_ms: 10_000 });
  assert.equal(receipt.status, 'unknown');
  assert.equal(receipt.error, 'terminal-replaced');
  assert.equal(receipt.connection_lost.reason, 'terminal-replaced');
  assert.equal(receipt.reconnects, 0);
  assert.match(receipt.hint, /只保留一个终端/);
  assert.equal(fx.calls.connect, 1, '顶号后立即返回，不重连');
});

test('R32-6-4 重连窗口内一直连不上：unknown + connection_lost，不伪造终态', async t => {
  const fx = fixture(t, { env: { ZCODE_DIRECT_RECONNECT_MS: '100' },
    connectFail: () => true, connectFailCode: 'socket-closed' });
  const handle = fx.handle('cmd-r32');
  const receipt = await fx.bridge.call('zcode_wait', { operation_id: handle.operation_id, timeout_ms: 10_000 });
  assert.equal(receipt.status, 'unknown', JSON.stringify(receipt));
  assert.equal(receipt.error, 'upstream-unreachable');
  assert.equal(receipt.connection_lost.reason, 'socket-closed');
  assert.match(receipt.message, /不要重新发送任务/);
  assert.equal(fx.bridge.waitEngine.get(handle.operation_id).state, 'working', '句柄保留，可同 ID 续等');
});

test('R32-6-5 连接阶段 device-offline 两次后成功：发送、等待、只读各自通过', async t => {
  const fx = fixture(t, { running: false, connectFail: n => n % 3 !== 0,
    rows: calls => terminalRows(calls.sent.at(-1)?.id ?? 'cmd-r32') });
  const send = await fx.bridge.call('zcode_send_message', { session_id: sid, text: 'R32-5', mode: 'send', wait_seconds: 0 });
  assert.equal(send.ok, true, JSON.stringify(send).slice(0, 400));
  assert.equal(fx.calls.connect, 3, '两次 device-offline 后第三次成功');
  const wait = await fx.bridge.call('zcode_wait', { operation_id: send.operation_id, timeout_ms: 10_000 });
  assert.equal(wait.status, 'completed', JSON.stringify(wait).slice(0, 400));
  assert.equal(fx.calls.connect, 6);
  const list = await fx.bridge.call('zcode_list_sessions');
  assert.equal(list.ok, true);
  assert.equal(fx.calls.connect, 9);
});

test('R32-6-6 send 之前非顶号断线：同一 command_id 重做，桌面只收到一条输入', async t => {
  const fx = fixture(t, { request: (request_, environment) => {
    if (request_.action === 'history' && environment.__r32.n === 1) throw throwCode('socket-closed');
  } });
  const receipt = await fx.bridge.call('zcode_send_message', { session_id: sid, text: 'R32-6', mode: 'send', wait_seconds: 0 });
  assert.equal(receipt.ok, true, JSON.stringify(receipt).slice(0, 400));
  assert.match(receipt.operation_id, /^op_/);
  assert.equal(fx.calls.sent.length, 1, '第一次断线发生在 send 之前，只投递一次');
});

test('R32-6-7 send 之后断线：send-unconfirmed + command_id，不自动重发', async t => {
  const fx = fixture(t, { request: (request_, environment) => {
    if (request_.action === 'send' && environment.__r32.n === 1) throw throwCode('socket-closed');
  } });
  const receipt = await fx.bridge.call('zcode_send_message', { session_id: sid, text: 'R32-7', mode: 'send', wait_seconds: 0 });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error, 'send-unconfirmed');
  assert.match(receipt.command_id, /^[0-9a-f-]{36}$/i);
  assert.match(receipt.message, /不要重发/);
  assert.equal(fx.calls.sent.length, 1, '请求已发出：不得自动重发');
  assert.equal(fx.calls.connect, 1, 'send-unconfirmed 不触发重连重做');
});

test('R32-6-8 零帧 60 秒保活：恰好一次读取；有帧时零读取', async t => {
  const run = async ({ home, silentForMs }) => {
    let reads = 0;
    const engine = createExecutionWait({ load: () => [], persist: () => {},
      silentProbeMs: 1000, feedChunkMs: 40, pollStartMs: 40, pollMaxMs: 40 });
    const handle = engine.register(handleFields(home, `cmd-probe-${silentForMs}`));
    const feed = { healthy: () => true, view: () => ({ running: true, pending: [] }),
      silentFor: () => silentForMs, loss: () => null,
      waitForChange: ({ timeoutMs = 40 } = {}) => sleep(Math.min(timeoutMs, 40)),
      status: () => ({ frames: 1 }), dispose() {} };
    await engine.wait({ readHistory: () => { reads += 1; return { ok: true, messages: [] }; },
      readState: () => ({ running: true }), feed: () => feed }, handle.operation_id,
    { budgetMs: 160, callerWait: true });
    return reads;
  };
  assert.equal(await run({ home: newHome(t), silentForMs: 100_000 }), 1, '零帧超阈值：恰好一次保活读取');
  assert.equal(await run({ home: newHome(t), silentForMs: 0 }), 0, '有帧：零读取');
});

test('R32-6-9 错误映射表驱动：裸连接码归一为带提示的回执', () => {
  const table = [
    ['socket-closed', 'upstream-unreachable', 'socket-closed'],
    ['channelclient disposed', 'upstream-unreachable', 'channelclient disposed'],
    ['heartbeat-timeout', 'upstream-unreachable', 'heartbeat-timeout'],
    ['device-offline', 'device-offline', undefined],
    ['terminal-replaced', 'terminal-replaced', undefined],
    ['state-unavailable', 'state-unavailable', undefined],
  ];
  for (const [raw, expectedCode, reason] of table) {
    const receipt = errorResult(Object.assign(new Error(raw), { code: raw }), 'direct');
    assert.equal(receipt.error, expectedCode, raw);
    assert.equal(receipt.reason, reason, raw);
    assert.ok(receipt.hint && receipt.hint.length > 8, `${raw} 必须带提示`);
    assert.equal(receipt.transport, 'direct');
  }
});

test('R32-6-10 hub 面回归：feed 没有 loss()/silentFor() 时行为与 0.11.5 一致（零保活读取）', async t => {
  const home = newHome(t);
  const engine = createExecutionWait({ load: () => [], persist: () => {},
    feedChunkMs: 30, pollStartMs: 30, pollMaxMs: 30 });
  const handle = engine.register(handleFields(home, 'cmd-hub'));
  let reads = 0;
  // hub feed 只有 healthy / view / waitForChange / status——没有 loss()/silentFor()
  const feed = { healthy: () => true, view: () => ({ running: true, pending: [] }),
    waitForChange: ({ timeoutMs = 30 } = {}) => sleep(Math.min(timeoutMs, 30)),
    status: () => ({ frames: 1 }), dispose() {} };
  const receipt = await engine.wait({ readHistory: () => { reads += 1; return { ok: true, messages: [] }; },
    readState: () => ({ running: true }), feed: () => feed }, handle.operation_id,
  { budgetMs: 160, callerWait: true });
  assert.equal(reads, 0, 'hub feed 无 silentFor()：不触发保活读取');
  assert.equal(receipt.connection_lost, undefined);
  assert.equal(receipt.status, 'working');
  assert.equal(receipt.wait_timed_out, true);
});
