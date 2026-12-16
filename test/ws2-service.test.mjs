// ws2-service 集成测试：ticket 消费、bootstrap 响应结构、桥开目标校验、ready→activate 时序。
// 上游形状 = server.mjs 的真实提供形状（lease + desktopAppVersion + workspacePath），不是旧 {connected}。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { attachWs2Service } from '../hub/ws2-service.mjs';
import { createSubscriptionBroker } from '../hub/subscription-broker.mjs';
import { createTargetRegistry } from '../hub/target-registry.mjs';
import { createWs2Client } from './helpers/ws2-client.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 上游上下文形状 = server.mjs 的真实提供形状（DEV-04 多目标）：每个目标各自
// { ref, lease, desktopAppVersion, workspacePath, getClient, broker, schedule }。
function startHub({ upstream, upstreams = null, registry = null, reconnectTimeoutMs = undefined }) {
  const server = http.createServer(() => {});
  let currentUpstream = upstream;
  const byRef = upstreams ?? {};
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const service = attachWs2Service({
        server,
        getUpstream: ref => (ref ? byRef[ref] ?? null : currentUpstream),
        ...(registry ? { registry } : {}),
        ...(reconnectTimeoutMs === undefined ? {} : { reconnectTimeoutMs }),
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
  // 同页只保留最后一次失效：之前几次开桥已正常顶替，不需要逐条补发旧 ID。
  assert.equal(degraded.payload.bridgeSessionId, bridgeTask);
  assert.equal(ws.messages.filter(m => m.payload?.zcode_type === 'bridge-degraded').length, 1);
  assert.equal(hub.service.bridges.size, 0);

  ws.close();
  closeHub(hub);
});

// 项目导航开桥的假上游：Project 通道按官方契约收 (command, [params])；prepare 可返回目录或抛错。
// 解析出的目录刻意与页面 workspaceKey / 上游窗口列表都不同，验证目录真的来自 prepareSession。
const projectUpstream = (prepare = async () => ({ workspacePath: '/tmp/prepared-draft-xyz', projectId: 'proj-1', additionalDirectories: [] })) => {
  const up = connectedUpstream('/tmp/proj-a');
  const calls = [];
  up.lease.client.getChannel = name => {
    if (name !== 'project') throw new Error(`unexpected channel in this test: ${name}`);
    return { call: async (command, args) => { calls.push({ command, args }); return prepare(args[0], calls.length); } };
  };
  up.projectCalls = calls;
  return up;
};

test('项目导航开桥：目录由目标 Project.prepareSession 解析，ready/桥绑定真实目录（inWindow 不再是前置）', async () => {
  const prepared = '/tmp/prepared-draft-xyz';
  const upstream = projectUpstream(async () => ({ workspacePath: prepared, projectId: 'proj-1', additionalDirectories: [] }));
  const hub = await startHub({ upstream });
  try {
    const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${hub.service.tickets.issue().token}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
    await ws.next(m => m.type === 'auth_ack');

    const bridgeId = crypto.randomUUID();
    ws.sendJson({ type: 'data', payload: {
      zcode_type: 'workspace-bridge-open', requestId: 'r-proj', bridgeSessionId: bridgeId,
      workspaceKey: 'project-navigation',
      project: { hostId: 'local', projectId: 'proj-1', draftId: 'draft-9', reuseDraft: false },
    } });
    const ready = await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === 'r-proj');
    assert.equal(ready.payload.bridgeSessionId, bridgeId);
    assert.equal(ready.payload.bridge.workspacePath, prepared, '桥绑定解析出的目录，而非页面 project-navigation');
    assert.equal(ready.payload.bridge.workspaceKey, prepared, 'ready.bridge 的 workspaceKey 与之一致');
    assert.equal(hub.service.bridges.get(hub.service.bridges.keys().next().value).workspacePath, prepared);
    assert.deepEqual(upstream.projectCalls, [{
      command: 'prepareSession',
      args: [{ hostId: 'local', projectId: 'proj-1', draftId: 'draft-9', reuseDraft: false }],
    }], '参数原样取 hostId/projectId/draftId/reuseDraft');

    // 不带 project 的普通开桥保持现状：仍走页面路径，不再调 prepareSession
    ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r-plain', bridgeSessionId: crypto.randomUUID(), workspaceKey: '/tmp/proj-a' } });
    const plain = await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === 'r-plain');
    assert.equal(plain.payload.bridge.workspacePath, '/tmp/proj-a');
    assert.equal(upstream.projectCalls.length, 1);
    ws.close();
  } finally { closeHub(hub); }
});

test('项目导航开桥拒绝：project+taskId / 远程 host / prepareSession 抛错均 workspace-bridge-error 且不建桥', async () => {
  let fail = null;
  const upstream = projectUpstream(async () => {
    if (fail) throw new Error(fail);
    return { workspacePath: '/tmp/prepared-draft-xyz', additionalDirectories: [] };
  });
  const hub = await startHub({ upstream });
  try {
    const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${hub.service.tickets.issue().token}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
    await ws.next(m => m.type === 'auth_ack');
    const reject = async (requestId, project, extra = {}) => {
      ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId, bridgeSessionId: crypto.randomUUID(), workspaceKey: 'project-navigation', project, ...extra } });
      const err = await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-error' && m.payload.requestId === requestId);
      assert.ok(err, `${requestId} 应收到 workspace-bridge-error`);
      assert.equal(hub.service.bridges.size, 0, `${requestId} 不得建桥`);
      return err.payload;
    };

    const conflict = await reject('r-conflict', { hostId: 'local', projectId: 'proj-1' }, { taskId: 'sess_task-1' });
    assert.equal(conflict.reason, 'unsupported-action');
    assert.match(conflict.error, /taskId/);

    const remote = await reject('r-remote', { hostId: 'ssh:host-9', projectId: 'proj-1' });
    assert.equal(remote.reason, 'unsupported-action');
    assert.match(remote.error, /ssh:host-9/);
    assert.equal(upstream.projectCalls.length, 0, '冲突与远程 host 都不得调用 prepareSession');

    fail = 'project.not-found';
    const thrown = await reject('r-throw', { projectId: 'proj-missing' });
    assert.equal(thrown.reason, 'unexpected-error');
    assert.match(thrown.error, /project.not-found/);
    assert.equal(upstream.projectCalls.length, 1);

    // 缺省 hostId 视为 local，正常解析
    fail = null;
    ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r-default-host', bridgeSessionId: crypto.randomUUID(), workspaceKey: 'project-navigation', project: { projectId: 'proj-1' } } });
    const ready = await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === 'r-default-host');
    assert.equal(ready.payload.bridge.workspacePath, '/tmp/prepared-draft-xyz');
    assert.equal(upstream.projectCalls.at(-1).args[0].hostId, 'local');
    assert.equal(hub.service.bridges.size, 1);
    ws.close();
  } finally { closeHub(hub); }
});

test('项目导航开桥：连续切换只让最后一次解析落地', async () => {
  const deferred = [];
  const upstream = projectUpstream(async () => new Promise(resolve => deferred.push(resolve)));
  const hub = await startHub({ upstream });
  try {
    const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${hub.service.tickets.issue().token}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
    await ws.next(m => m.type === 'auth_ack');
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r-first', bridgeSessionId: first, workspaceKey: 'project-navigation', project: { projectId: 'p1' } } });
    ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r-second', bridgeSessionId: second, workspaceKey: 'project-navigation', project: { projectId: 'p2' } } });
    for (let i = 0; i < 50 && deferred.length < 2; i += 1) await sleep(10);
    assert.equal(deferred.length, 2, '两次开桥都发起了 prepareSession');
    // 后一次的解析先回来，前一次迟到不得覆盖
    deferred[1]({ workspacePath: '/tmp/second-draft', additionalDirectories: [] });
    deferred[0]({ workspacePath: '/tmp/first-draft', additionalDirectories: [] });
    const ready = await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === 'r-second');
    assert.equal(ready.payload.bridgeSessionId, second);
    assert.equal(ready.payload.bridge.workspacePath, '/tmp/second-draft');
    await sleep(50);
    assert.equal(hub.service.bridges.size, 1);
    assert.equal([...hub.service.bridges.values()][0].workspacePath, '/tmp/second-draft');
    assert.equal(ws.messages.filter(m => m.payload?.requestId === 'r-first' && m.payload?.zcode_type === 'workspace-bridge-ready').length, 0, '迟到的旧请求不交付 ready');
    ws.close();
  } finally { closeHub(hub); }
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

test('失效闩锁：丢一次后配对恢复补发旧桥 ID，重复触发有上限，新桥接管即清', async () => {
  const hub = await startHub({ upstream: connectedUpstream('/tmp/proj-a') });
  try {
    const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${hub.service.tickets.issue().token}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
    await ws.next(m => m.type === 'auth_ack');
    const oldBridge = crypto.randomUUID();
    ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r-old', bridgeSessionId: oldBridge, workspaceKey: '/tmp/proj-a' } });
    await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === 'r-old');

    hub.setUpstream(null);
    hub.service.onUpstreamLost();
    const first = await ws.next(m => m.payload?.zcode_type === 'bridge-degraded');
    assert.equal(first.payload.bridgeSessionId, oldBridge);
    assert.equal(first.payload.reason, 'terminal-owner-ended');
    const degraded = () => ws.messages.filter(m => m.payload?.zcode_type === 'bridge-degraded');
    await ws.next(m => m.type === 'pair_status_ack' && m.pair_status === 'waiting');
    assert.ok(ws.messages.findIndex(m => m.payload?.zcode_type === 'bridge-degraded') <
      ws.messages.findIndex(m => m.type === 'pair_status_ack' && m.pair_status === 'waiting'),
      '失效先于 waiting 到达');

    // 桌面回到线上：matched 之后的微任务补发同一个旧 ID，不因重复查询刷屏。
    hub.setUpstream(connectedUpstream('/tmp/proj-a'));
    hub.service.syncPairStatus();
    await ws.next(m => m.type === 'pair_status_ack' && m.pair_status === 'matched');
    await sleep(30);
    assert.equal(degraded().length, 2, '重新配对补发一次');
    assert.equal(degraded().at(-1).payload.bridgeSessionId, oldBridge);
    for (let i = 0; i < 3; i += 1) {
      ws.sendJson({ type: 'pair_status_query' });
      await sleep(20);
    }
    assert.equal(degraded().length, 3, '同一次失效最多三次通知');
    assert.equal(hub.service.invalidations.size, 1);

    // 新 identity 的 open 证明旧失效已被消费：闩锁清空，后续配对不再补发。
    const newBridge = crypto.randomUUID();
    ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r-new', bridgeSessionId: newBridge, workspaceKey: '/tmp/proj-a' } });
    await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === 'r-new');
    assert.equal(hub.service.invalidations.size, 0);
    ws.sendJson({ type: 'pair_status_query' });
    await sleep(30);
    assert.equal(degraded().length, 3, '新桥接管后不再补发旧失效');
    ws.close();
  } finally { closeHub(hub); }
});

test('缺桥/晚帧不跨桥转发；失效只发给同目标同页面', async () => {
  const refA = 'acct::mid-a::sid-a';
  const refB = 'acct::mid-b::sid-b';
  const upA = connectedUpstream('/tmp/proj-a', refA);
  const upB = connectedUpstream('/tmp/proj-b', refB);
  const hub = await startHub({ upstream: upA, upstreams: { [refA]: upA, [refB]: upB } });
  try {
    const open = async (token, requestId, bridgeId, workspaceKey) => {
      const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${token}`);
      await ws.open();
      ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
      await ws.next(m => m.type === 'auth_ack');
      ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId, bridgeSessionId: bridgeId, workspaceKey } });
      await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === requestId);
      return ws;
    };
    const oldA = crypto.randomUUID();
    const pageA = await open(hub.service.tickets.issue(refA).token, 'a1', oldA, '/tmp/proj-a');
    const bridgeB = crypto.randomUUID();
    const pageB = await open(hub.service.tickets.issue(refB).token, 'b1', bridgeB, '/tmp/proj-b');
    const degradedBefore = pageB.messages.filter(m => m.payload?.zcode_type === 'bridge-degraded').length;

    hub.service.onUpstreamLost(refA);
    await pageA.next(m => m.payload?.zcode_type === 'bridge-degraded');
    await sleep(30);
    assert.equal(pageB.messages.filter(m => m.payload?.zcode_type === 'bridge-degraded').length, degradedBefore, '另一目标页面收不到失效');
    assert.equal(hub.service.bridges.size, 1, 'B 的桥继续可用');

    // 旧桥的晚帧发到 A：闩锁的 ID 不符时不给 B 任何信号，也不重建旧桥。
    pageA.sendJson({ type: 'data', payload: { zcode_type: 'rpc-frame', bridgeSessionId: oldA, seq: 1 } });
    await sleep(30);
    assert.equal(hub.service.bridges.size, 1);
    assert.equal([...hub.service.bridges.values()][0].gateway.bridgeSessionId, bridgeB);
    assert.equal(pageB.messages.filter(m => m.payload?.zcode_type === 'bridge-degraded').length, degradedBefore);
    pageA.close(); pageB.close();
  } finally { closeHub(hub); }
});

test('正常切换三次只留一份租约，关页归零且不推失效', async () => {
  const registry = createTargetRegistry();
  const ref = registry.register({ accountId: 'a', deviceMid: 'm', deviceSid: 's' });
  const hub = await startHub({ upstream: connectedUpstream('/tmp/proj-a', ref), registry });
  try {
    const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${hub.service.tickets.issue().token}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
    await ws.next(m => m.type === 'auth_ack');
    for (let i = 0; i < 3; i += 1) {
      ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: `sw-${i}`, bridgeSessionId: crypto.randomUUID(), workspaceKey: '/tmp/proj-a' } });
      await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === `sw-${i}`);
    }
    assert.equal(registry.outstandingLeases(ref).length, 1, '替换旧桥时释放旧租约');
    assert.equal(ws.messages.filter(m => m.payload?.zcode_type === 'bridge-degraded').length, 0, '正常切换不触发重连');
    ws.close();
    await sleep(50);
    assert.equal(registry.outstandingLeases(ref).length, 0, '关页租约归零');
  } finally { closeHub(hub); }
});

test('workspace-reconnect-request 经目标 appRequest 转发并逐个回执（含不支持/超时）', async () => {
  const seen = [];
  let mode = 'success';
  const upstream = connectedUpstream('/tmp/proj-a');
  upstream.appRequest = async (payload, responseType) => {
    seen.push({ payload, responseType });
    if (mode === 'fail') return { zcode_type: responseType, requestId: payload.requestId, workspaceKey: payload.workspaceKey, success: false, error: 'renderer refused' };
    if (mode === 'hang') return new Promise(() => {});
    return { zcode_type: responseType, requestId: payload.requestId, workspaceKey: payload.workspaceKey, success: true };
  };
  const hub = await startHub({ upstream, reconnectTimeoutMs: 80 });
  try {
    const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${hub.service.tickets.issue().token}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
    await ws.next(m => m.type === 'auth_ack');

    const request = (requestId, workspaceKey) => {
      ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-reconnect-request', requestId, workspaceKey } });
      return ws.next(m => m.payload?.zcode_type === 'workspace-reconnect-response' && m.payload.requestId === requestId);
    };
    const ok = await request('rc1', '/tmp/proj-a');
    assert.equal(ok.payload.success, true);
    assert.equal(ok.payload.workspaceKey, '/tmp/proj-a');
    assert.equal(seen[0].payload.zcode_type, 'workspace-reconnect-request');
    assert.equal(seen[0].responseType, 'workspace-reconnect-response');
    assert.notEqual(seen[0].payload.requestId, 'rc1', '页面 id 不出 hub');

    mode = 'fail';
    const failed = await request('rc2', '/tmp/proj-a');
    assert.equal(failed.payload.success, false);
    assert.match(failed.payload.error, /renderer refused/);
    const unbound = await request('rc3', '/tmp/not-bound');
    assert.equal(unbound.payload.success, false);
    assert.equal(unbound.payload.error, 'workspace-not-bound');
    assert.equal(seen.length, 2, '未绑定工作区不转发');

    hub.setUpstream(null);
    const offline = await request('rc4', '/tmp/proj-a');
    assert.equal(offline.payload.error, 'upstream-disconnected');
    hub.setUpstream(upstream);
    mode = 'hang';
    const timedOut = await request('rc5', '/tmp/proj-a');
    assert.equal(timedOut.payload.success, false);
    assert.match(timedOut.payload.error, /timeout/);
    ws.close();
  } finally { closeHub(hub); }
});
