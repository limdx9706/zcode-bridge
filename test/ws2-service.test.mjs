// ws2-service 集成测试：ticket 消费、bootstrap 响应结构、桥开目标校验、ready→activate 时序。
// 上游形状 = server.mjs 的真实提供形状（lease + desktopAppVersion + workspacePath），不是旧 {connected}。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { attachWs2Service } from '../hub/ws2-service.mjs';
import { createSubscriptionBroker } from '../hub/subscription-broker.mjs';
import { createWs2Client } from './helpers/ws2-client.mjs';

// 上游上下文形状 = server.mjs 的真实提供形状（DEV-04 多目标）：每个目标各自
// { ref, lease, desktopAppVersion, workspacePath, getClient, broker, schedule }。
function startHub({ upstream, upstreams = null }) {
  const server = http.createServer(() => {});
  let currentUpstream = upstream;
  const byRef = upstreams ?? {};
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const service = attachWs2Service({
        server,
        getUpstream: ref => (ref ? byRef[ref] ?? null : currentUpstream),
      });
      resolve({ server, service, setUpstream: v => { currentUpstream = v; }, port: server.address().port, broker: upstream?.broker });
    });
  });
}

const connectedUpstream = (workspacePath = '/tmp/proj-a', ref = 'acct::mid::sid', workspaces = null, hubQueue = null) => {
  const lease = { valid: true, client: { getChannel: () => { throw new Error('no upstream channel in this test'); } } };
  const broker = createSubscriptionBroker({ getClient: () => lease.client, upstreamClientId: 'client-hub-ws2svc-test' });
  // workspaces = 该窗口上报的本地工作区（DEV-05）：缺省 = 桥工作区 + 同窗口的另一个项目
  return {
    ref, lease, broker, schedule: task => task(), desktopAppVersion: '4.1.2', workspacePath,
    workspaces: workspaces ?? [{ workspacePath, label: 'proj-a', kind: 'local' }, { workspacePath: '/tmp/proj-c', label: 'proj-c', kind: 'local' }],
    ...(hubQueue ? { hubQueue } : {}),
    getClient: () => lease.client,
  };
};

const closeHub = hub => {
  hub.service.ws2.closeAll('test-end');
  hub.server.closeAllConnections?.();
  hub.server.close();
};

test('ws2-service：bootstrap 响应（upstream 未连接 → 空目标、waiting）', async () => {
  const hub = await startHub({ upstream: null });
  const ticket = hub.service.tickets.issue();
  assert.equal(ticket.expires_in, 60);

  const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${ticket.token}`);
  await ws.open();
  ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
  const ack = await ws.next(m => m.type === 'auth_ack');
  assert.equal(ack.pair_status, 'waiting');

  ws.sendJson({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'b1' } });
  const boot = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'bootstrap-response');
  assert.equal(boot.payload.requestId, 'b1');
  assert.equal(boot.payload.success, true);
  assert.deepEqual(boot.payload.result.workspaces, []);
  ws.close();
  closeHub(hub);
});

test('ws2-service：ticket 原子消费（重复 token 二连拒）', async () => {
  const hub = await startHub({ upstream: null });
  const t = hub.service.tickets.issue();
  const ws1 = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${t.token}`);
  await ws1.open();
  assert.equal(hub.service.tickets.size(), 0, 'ticket 已消费');
  const ws2 = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${t.token}`);
  await assert.rejects(() => Promise.race([ws2.open(), new Promise((_, rej) => setTimeout(() => rej(new Error('rejected')), 1500))]), /rejected/);
  ws1.close(); ws2.close();
  closeHub(hub);
});

test('ws2-service：桥开目标校验 + ready 结构 + 上游换代清理（lease 形状）', async () => {
  const hub = await startHub({ upstream: connectedUpstream('/tmp/proj-a') });
  const t = hub.service.tickets.issue();
  const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${t.token}`);
  await ws.open();
  ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
  const ack = await ws.next(m => m.type === 'auth_ack');
  assert.equal(ack.pair_status, 'matched');

  // bootstrap：列出该窗口上报的全部本地工作区（DEV-05 多工作区）
  ws.sendJson({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'b2' } });
  const boot = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'bootstrap-response');
  assert.deepEqual(boot.payload.result.workspaces, [
    { workspacePath: '/tmp/proj-a', label: 'proj-a', kind: 'local', connectionState: 'connected' },
    { workspacePath: '/tmp/proj-c', label: 'proj-c', kind: 'local', connectionState: 'connected' },
  ]);

  // 错误目标 → workspace-bridge-error（官方 FailureReason 枚举）
  ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r1', bridgeSessionId: 'bs-wrong', workspaceKey: '/tmp/other' } });
  const err = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-error');
  assert.equal(err.payload.reason, 'workspace-closed');

  // 正确目标 → ready（先 ready，网关 activate 在其后：页面对 ready 可见时 Initialize 才可能到）
  const bridgeId = crypto.randomUUID();
  ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r2', bridgeSessionId: bridgeId, workspaceKey: '/tmp/proj-a' } });
  const ready = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-ready');
  assert.equal(ready.payload.bridgeSessionId, bridgeId);
  assert.equal(ready.payload.bridge.kind, 'local');
  assert.equal(ready.payload.bridge.workspaceKey, '/tmp/proj-a');
  assert.ok(hub.service.bridges.size === 1);
  // activate 后的 Initialize（RPC 帧经 adapter 编码为 rpc-frame）应已随后下发
  const rpcFrame = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'rpc-frame', 2000);
  assert.ok(rpcFrame, 'activate 后应有 rpc-frame（Initialize）随 ready 之后到达');

  // 同一窗口的另一个本地工作区可直接开桥（官方：本地工作区共用窗口 host，无需重建上游）
  const bridgeC = crypto.randomUUID();
  ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r3', bridgeSessionId: bridgeC, workspaceKey: '/tmp/proj-c' } });
  const readyC = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === 'r3');
  assert.equal(readyC.payload.bridge.workspacePath, '/tmp/proj-c');
  assert.equal(hub.service.bridges.get(hub.service.bridges.keys().next().value).workspacePath, '/tmp/proj-c', '桥绑定到请求的工作区');
  // 远程 scope（workspaceIdentity）与同路径本地不是一回事：hub 未接通远程 host，按不可开桥拒绝
  ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r4', bridgeSessionId: crypto.randomUUID(), workspaceKey: '/tmp/proj-a', workspaceIdentity: 'ssh:remote-1' } });
  assert.equal((await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-error' && m.payload.requestId === 'r4')).payload.reason, 'workspace-closed');

  // DEF-017（2026-12-07）：带 taskId 的开桥=任务导航 intent——官方 buildWorkspaceBridge 走
  // prepareProjectWorkspace 按需挂载，不要求预在窗口列表（置顶定时任务行的工作区即不在
  // bootstrap 上报列表）
  const bridgeTask = crypto.randomUUID();
  ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r-task', bridgeSessionId: bridgeTask, workspaceKey: '/tmp/not-in-window', taskId: 'sess_task-1' } });
  const readyTask = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === 'r-task');
  assert.equal(readyTask.payload.bridge.workspacePath, '/tmp/not-in-window', '任务导航 intent 的工作区按需放行');
  assert.equal(readyTask.payload.bridgeSessionId, bridgeTask);
  // 无 intent 的裸路径不在窗口列表仍拒（官方同语义：目标工作区不在当前桌面窗口）
  ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r5', bridgeSessionId: crypto.randomUUID(), workspaceKey: '/tmp/also-not-listed' } });
  assert.equal((await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-error' && m.payload.requestId === 'r5')).payload.reason, 'workspace-closed');

  // 上游换代 → 桥全部清理 + broker 托管订阅作废（页面的 session 还开着，会收到 bridge-degraded）
  hub.setUpstream(null);
  hub.broker.resetForGeneration();
  hub.service.onUpstreamGenerationChanged();
  const degraded = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'bridge-degraded');
  assert.equal(degraded.payload.bridgeSessionId, bridgeId);
  assert.equal(hub.service.bridges.size, 0);

  ws.close();
  closeHub(hub);
});

test('DEV-04：ticket 绑定目标——桥开在该目标的上游；另一目标换代不波及它', async () => {
  const targetA = connectedUpstream('/tmp/proj-a', 'acct::mid-a::sid-a');
  const targetB = connectedUpstream('/tmp/proj-b', 'acct::mid-b::sid-b');
  const hub = await startHub({ upstream: targetA, upstreams: { 'acct::mid-b::sid-b': targetB } });
  try {
    // 选了设备 B 的页面：ticket 带 B 的目标
    const ticketB = hub.service.tickets.issue('acct::mid-b::sid-b');
    assert.equal(ticketB.ref, 'acct::mid-b::sid-b');
    const pageB = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${ticketB.token}`);
    await pageB.open();
    pageB.sendJson({ type: 'auth_init', device_sid: 'sid-b' });
    assert.equal((await pageB.next(m => m.type === 'auth_ack')).pair_status, 'matched');
    pageB.sendJson({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'b-b' } });
    const bootB = await pageB.next(m => m.type === 'data' && m.payload?.zcode_type === 'bootstrap-response');
    assert.equal(bootB.payload.result.workspaces[0].workspacePath, '/tmp/proj-b', 'bootstrap 列出的是 B 的工作区');
    // B 上不能开 A 的工作区（目标隔离）
    pageB.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r-b1', bridgeSessionId: crypto.randomUUID(), workspaceKey: '/tmp/proj-a' } });
    const rejected = await pageB.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-error');
    assert.equal(rejected.payload.reason, 'workspace-closed');
    const bridgeB = crypto.randomUUID();
    pageB.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r-b2', bridgeSessionId: bridgeB, workspaceKey: '/tmp/proj-b' } });
    const readyB = await pageB.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-ready');
    assert.equal(readyB.payload.bridge.workspacePath, '/tmp/proj-b');

    // 默认目标（不带目标）的页面
    const pageA = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${hub.service.tickets.issue().token}`);
    await pageA.open();
    pageA.sendJson({ type: 'auth_init', device_sid: 'sid-a' });
    await pageA.next(m => m.type === 'auth_ack');
    const bridgeA = crypto.randomUUID();
    pageA.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r-a1', bridgeSessionId: bridgeA, workspaceKey: '/tmp/proj-a' } });
    await pageA.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-ready');
    assert.equal(hub.service.bridges.size, 2);

    // A 的上游换代：只有 A 的桥被终结，B 的桥继续存在
    hub.service.onUpstreamGenerationChanged('acct::mid-a::sid-a');
    const degradedA = await pageA.next(m => m.type === 'data' && m.payload?.zcode_type === 'bridge-degraded');
    assert.equal(degradedA.payload.bridgeSessionId, bridgeA);
    assert.equal(hub.service.bridges.size, 1, 'B 的桥不受 A 换代影响');
    assert.equal([...hub.service.bridges.values()][0].targetRef, 'acct::mid-b::sid-b');
    // 未绑定目标的 ticket 不落默认：桥开被拒
    const stray = hub.service.tickets.issue('acct::x::y');
    const pageX = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${stray.token}`);
    await pageX.open();
    pageX.sendJson({ type: 'auth_init', device_sid: 'y' });
    assert.equal((await pageX.next(m => m.type === 'auth_ack')).pair_status, 'waiting', '未知目标不得落到默认上游');
    pageB.close(); pageA.close(); pageX.close();
  } finally {
    closeHub(hub);
  }
});

test('DEF-018：task-archive-request 经上游 action 通道转发并回执（页面 requestId 不出 hub）', async () => {
  const seen = [];
  let failNext = false;
  const upstream = connectedUpstream();
  upstream.appRequest = async (payload, responseType) => {
    seen.push({ payload, responseType });
    if (failNext) return { zcode_type: responseType, requestId: payload.requestId, taskId: payload.taskId, success: false, error: 'renderer rejected' };
    return { zcode_type: responseType, requestId: payload.requestId, taskId: payload.taskId, success: true, archived: payload.archived ?? true };
  };
  const hub = await startHub({ upstream });
  try {
    const ticket = hub.service.tickets.issue();
    const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${ticket.token}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
    await ws.next(m => m.type === 'auth_ack');

    ws.sendJson({ type: 'data', payload: { zcode_type: 'task-archive-request', requestId: 'a1', taskId: 'sess_x', workspacePath: '/tmp/proj-a' } });
    const resp = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'task-archive-response');
    assert.equal(resp.payload.requestId, 'a1', '回执回填页面 requestId');
    assert.equal(resp.payload.taskId, 'sess_x');
    assert.equal(resp.payload.success, true);
    assert.equal(resp.payload.archived, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].payload.zcode_type, 'task-archive-request');
    assert.equal(seen[0].payload.requestId, undefined, '页面 requestId 不出 hub');
    assert.equal(seen[0].responseType, 'task-archive-response');

    // 桌面拒绝：success:false 原样回执（页面可提示）
    failNext = true;
    ws.sendJson({ type: 'data', payload: { zcode_type: 'task-archive-request', requestId: 'a2', taskId: 'sess_y', workspacePath: '/tmp/proj-a' } });
    const rejected = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'task-archive-response' && m.payload.requestId === 'a2');
    assert.equal(rejected.payload.success, false);
    assert.match(rejected.payload.error, /renderer rejected/);

    // 置顶请求走同一通道
    ws.sendJson({ type: 'data', payload: { zcode_type: 'task-pin-request', requestId: 'p1', taskId: 'sess_x', workspacePath: '/tmp/proj-a', pinned: true } });
    const pinned = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'task-pin-response');
    assert.equal(pinned.payload.requestId, 'p1');
    assert.equal(seen.at(-1).payload.zcode_type, 'task-pin-request');
    assert.equal(seen.at(-1).payload.pinned, true);
    ws.close();
  } finally {
    closeHub(hub);
  }
});

test('R28-A：手机 WS2 队列请求（列表/取消）经目标绑定 hubQueue，无队列面时明确不可用', async () => {
  const calls = [];
  const hubQueue = {
    list: args => { calls.push(['list', args]); return { ok: true, items: [{ operation_id: 'op_q', session_id: 'sess_x', state: 'working' }] }; },
    cancel: args => { calls.push(['cancel', args]); return { ok: true, cancelled: true, operation_id: args.operation_id }; },
  };
  const hub = await startHub({ upstream: connectedUpstream('/tmp/proj-a', 'acct::mid::sid', null, hubQueue) });
  try {
    const ticket = hub.service.tickets.issue();
    const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${ticket.token}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
    await ws.next(m => m.type === 'auth_ack');

    ws.sendJson({ type: 'data', payload: { zcode_type: 'hub-queue-list-request', requestId: 'q1', session_id: 'sess_x' } });
    const list = await ws.next(m => m.payload?.zcode_type === 'hub-queue-list-response' && m.payload.requestId === 'q1');
    assert.equal(list.payload.success, true);
    assert.equal(list.payload.items[0].operation_id, 'op_q');
    assert.deepEqual(calls[0], ['list', { session_id: 'sess_x', role: 'phone' }]);

    ws.sendJson({ type: 'data', payload: { zcode_type: 'hub-queue-cancel-request', requestId: 'q2', operation_id: 'op_q', session_id: 'sess_x' } });
    const cancel = await ws.next(m => m.payload?.zcode_type === 'hub-queue-cancel-response' && m.payload.requestId === 'q2');
    assert.equal(cancel.payload.success, true);
    assert.equal(cancel.payload.cancelled, true);
    assert.deepEqual(calls[1], ['cancel', { operation_id: 'op_q', session_id: 'sess_x', reason: null, role: 'phone' }]);
    ws.close();
  } finally { closeHub(hub); }

  const noQueue = await startHub({ upstream: connectedUpstream() });
  try {
    const ticket = noQueue.service.tickets.issue();
    const ws = createWs2Client(`ws://127.0.0.1:${noQueue.port}/ws2/terminal?token=${ticket.token}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
    await ws.next(m => m.type === 'auth_ack');
    ws.sendJson({ type: 'data', payload: { zcode_type: 'hub-queue-list-request', requestId: 'q3' } });
    const reply = await ws.next(m => m.payload?.zcode_type === 'hub-queue-list-response');
    assert.equal(reply.payload.success, false);
    assert.equal(reply.payload.error, 'hub-queue-unavailable');
    ws.close();
  } finally { closeHub(noQueue); }
});
