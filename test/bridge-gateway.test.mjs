// 桥接网关 v2 行为测试（RVT-01/02/03/07 的受控覆盖）：
// 页面 ChannelClient ↔ gateway(deferInit+activate) ↔ broker ↔ 上游 ChannelClient ↔ 假桌面 ChannelServer。
// 与 v1 的关键差异：
//   - 全部用真实 ChannelClient/ChannelServer/acknowledged adapter；无任何手工 connected 替身。
//   - 时序与官方页面一致：先建网关 → 页面收到 workspace-bridge-ready（测试里以 activate() 等价）
//     → 页面才建 ChannelClient；activate 前页面请求必须挂起（REV-03）。
//   - 订阅经 broker 合并：桌面只看到一条上游订阅；页面退订只减引用（REV-04）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Emitter } from '../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';
import {
  createAcknowledgedWebRemoteControlRelayProtocol,
  ChannelClient,
  ChannelServer,
  ProxyChannel,
  ServiceChannels,
} from '../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';
import { createBridgeGateway } from '../hub/bridge-gateway.mjs';
import { createSubscriptionBroker } from '../hub/subscription-broker.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function makeAdapter(wireTo, identity) {
  const adapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId: identity.bridgeSessionId,
    measureFrameBytes: payload => Buffer.byteLength(JSON.stringify({ type: 'data', payload })),
    ...(identity.bridgeGeneration === undefined ? {} : { bridgeGeneration: identity.bridgeGeneration }),
    ...(identity.recoveryId === undefined ? {} : { recoveryId: identity.recoveryId }),
    sendFrame: payload => wireTo(payload),
  });
  return adapter;
}

/** 假桌面：真实 ChannelServer + 服务面。记录上游侧调用事实（订阅/命令 clientId）。 */
function startFakeDesktop({ upstreamClientId }) {
  const facts = {
    received: [],
    subscribes: [], unsubscribes: [], resyncs: [],
    commandEnvelopes: [], queryCalls: [],
  };
  let wireToClient = null;
  let wireToDesktop = null;
  const uplinkId = randomUUID();
  const desktopAdapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId: uplinkId,
    measureFrameBytes: payload => Buffer.byteLength(JSON.stringify({ type: 'data', payload })),
    sendFrame: payload => wireToClient?.(payload),
  });
  const clientLinkAdapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId: uplinkId,
    measureFrameBytes: payload => Buffer.byteLength(JSON.stringify({ type: 'data', payload })),
    sendFrame: payload => wireToDesktop?.(payload),
  });
  wireToClient = payload => clientLinkAdapter.acceptPayload(payload);
  wireToDesktop = payload => desktopAdapter.acceptPayload(payload);
  const upstreamClient = new ChannelClient(clientLinkAdapter.protocol);
  const server = new ChannelServer(desktopAdapter.protocol, 'fake-desktop');
  const onDidPing = new Emitter();
  const conversationFrames = new Emitter();
  const frameListenArgs = [];
  let subCounter = 0;
  server.registerChannel(ServiceChannels.ZCodeAgent, ProxyChannel.fromService({
    async helloConversationV4() {
      return { protocolVersion: 3, clientMode: 'web-remote-replayable', connectionId: 'conn-desktop-1', capabilities: {} };
    },
    async initializeConversationV4(clientHello) {
      facts.commandEnvelopes.push({ kind: 'initialize', clientId: clientHello?.clientId });
      return undefined;
    },
    async subscribeConversationV4(params) {
      facts.subscribes.push(params);
      return { ack: { subscriptionId: `sub-up-${++subCounter}`, mode: 'snapshot', logEpoch: 'epoch-1' } };
    },
    async unsubscribeConversationV4(params) { facts.unsubscribes.push(params); },
    async resyncConversationV4(params) { facts.resyncs.push(params); return { ack: { subscriptionId: params.subscriptionId, mode: 'snapshot', logEpoch: 'epoch-2' } }; },
    async sendConversationCommandV4(params) {
      facts.commandEnvelopes.push(params.envelope);
      return { commandId: params.envelope?.commandId, status: 'accepted', revisionAtDecision: 1 };
    },
    async queryConversationCommandsV4(params) { facts.queryCalls.push(params); return { results: [] }; },
    async echo({ text }) { facts.received.push(text); return { said: text }; },
    async failAlways() { throw new Error('desktop exploded'); },
    onDidPing: onDidPing.event,
    // onDynamic* 是"方法带过滤参数返回 Event"签名（fromService 的 bl 分支：f.call(a, arg)），
    // 不是裸 event 属性；官方桌面按参数里的 workspaceKey 过滤（app.asar host _a(y)/Ie(y)）。
    onDynamicConversationFrame: arg => { frameListenArgs.push(arg); return conversationFrames.event; },
    async firePing({ n }) { onDidPing.fire({ n }); return { fired: n }; },
    async fireConversationFrame(wire) { conversationFrames.fire(wire); return { fired: true }; },
  }));
  facts.frameListenArgs = frameListenArgs;
  return { facts, upstreamClient, desktop: { fireConversationFrame: wire => conversationFrames.fire(wire) }, server };
}

/** 一条完整的候选链路：桌面 + broker + 网关（deferInit）+ 页面（官方顺序：ready 后才建 client）。 */
async function startLink({ upstreamClientId = 'client-hub-under-test' } = {}) {
  const up = startFakeDesktop({ upstreamClientId });
  const lease = {
    valid: true,
    client: up.upstreamClient,
    workspacePath: '/tmp/proj',
    upstreamConnectionId: 'conn-desktop-1',
  };
  const broker = createSubscriptionBroker({
    getClient: () => (lease.valid ? up.upstreamClient : null),
    upstreamClientId,
  });
  const identity = { bridgeSessionId: randomUUID(), bridgeGeneration: 1, recoveryId: 'rec-' + randomUUID() };
  // 页面适配器先占位（与真实 ws2 相同：页面 sendFrame → 网关 acceptPayload）
  let gateway;
  const pageAdapter = makeAdapter(payload => gateway?.acceptPayload(payload), identity);
  const session = {
    tornDown: false,
    pushed: [],
    push(payload) { this.pushed.push(payload); return pageAdapter.acceptPayload(payload); },
    measureDataFrame(payload) { return Buffer.byteLength(JSON.stringify({ type: 'data', payload, server_ts: 1700000000 })); },
  };
  // 网关先建（deferInit：构造不发 Initialize）
  gateway = createBridgeGateway({
    bridgeSessionId: identity.bridgeSessionId,
    generation: identity.bridgeGeneration,
    recoveryId: identity.recoveryId,
    getLease: () => lease,
    broker,
    session,
    target: { workspacePath: '/tmp/proj' },
  });
  // ws2-service 顺序（内存等价）：ready 已交付 → 页面建好 adapter/ChannelClient（接收路径就绪）
  // → 才 activate 开闸发 Initialize。真实 ws2 里这是"页面处理 ready 的消息回合"先于 Initialize 帧。
  const pageClient = new ChannelClient(pageAdapter.protocol);
  gateway.activate();
  return { up, broker, gateway, lease, pageAdapter, pageClient, session, identity };
}

test('RVT-02（REV-03）：Initialize 只在 activate 后发出——activate 前页面请求挂起，activate 后可达', async () => {
  const up = startFakeDesktop({ upstreamClientId: 'client-hub-x' });
  const lease = { valid: true, client: up.upstreamClient, workspacePath: '/tmp/proj' };
  const broker = createSubscriptionBroker({ getClient: () => (lease.valid ? up.upstreamClient : null), upstreamClientId: 'client-hub-x' });
  const identity = { bridgeSessionId: randomUUID(), bridgeGeneration: 1, recoveryId: 'rec-' + randomUUID() };
  let gateway;
  const pageAdapter = makeAdapter(payload => gateway?.acceptPayload(payload), identity);
  const session = { tornDown: false, push: payload => pageAdapter.acceptPayload(payload), measureDataFrame() { return 10; } };
  gateway = createBridgeGateway({ bridgeSessionId: identity.bridgeSessionId, generation: identity.bridgeGeneration,
    recoveryId: identity.recoveryId, getLease: () => lease, broker, session, target: { workspacePath: '/tmp/proj' } });

  // 官方页面顺序：收到 ready 后建 ChannelClient——此刻网关尚未 activate
  const pageClient = new ChannelClient(pageAdapter.protocol);
  const agent = ProxyChannel.toService(pageClient.getChannel(ServiceChannels.ZCodeAgent));
  let settled = false;
  const pending = agent.echo({ text: 'before-activate' }).then(v => { settled = true; return v; }).catch(() => {});
  await sleep(120);
  assert.equal(settled, false, 'activate 前页面请求必须挂起（等待 Initialize），不能假完成');

  gateway.activate(); // ready 交付之后的显式激活
  const result = await Promise.race([pending, sleep(2000).then(() => { throw new Error('activate 后请求仍不可达'); })]);
  assert.deepEqual(result, { said: 'before-activate' });
});

test('RVT-01（REV-02）：真实 ChannelClient + lease——RPC 往返全通（无任何手工 connected）', async () => {
  const link = await startLink();
  const agent = ProxyChannel.toService(link.pageClient.getChannel(ServiceChannels.ZCodeAgent));
  const echo = await agent.echo({ text: 'QA-roundtrip' });
  assert.deepEqual(echo, { said: 'QA-roundtrip' });
  assert.deepEqual(link.up.facts.received, ['QA-roundtrip']);
  await assert.rejects(() => agent.failAlways(), /desktop exploded/);
  link.gateway.dispose('test-end');
});

test('FIX-06（REV-04）：hello/initialize 在网关终结——页面拿到下游 connectionId，桌面不收页面 clientId', async () => {
  const link = await startLink();
  const agent = ProxyChannel.toService(link.pageClient.getChannel(ServiceChannels.ZCodeAgent));
  const hello = await agent.helloConversationV4();
  assert.equal(hello.protocolVersion, 3);
  assert.equal(hello.clientMode, 'web-remote-replayable');
  assert.match(hello.connectionId, /^page-/, '页面 connectionId 必须是网关分配的下游身份');
  assert.notEqual(hello.connectionId, 'conn-desktop-1', '绝不能把上游 connectionId 暴露给页面');

  await agent.initializeConversationV4({ kind: 'clientHello', protocolVersion: 3, clientId: 'client-page-A', clientKind: 'web', appVersion: 'test' });
  // 页面 clientId 没有出现在上游 initialize 里（桌面只认识 hub 自己的 clientId）
  const initToFesktop = link.up.facts.commandEnvelopes.filter(e => e.kind === 'initialize');
  assert.deepEqual(initToFesktop, [], 'initialize 不透传上游');
  // 换 clientId 再 initialize → clientChanged（与官方一致）
  await assert.rejects(
    () => agent.initializeConversationV4({ kind: 'clientHello', protocolVersion: 3, clientId: 'client-page-B', clientKind: 'web', appVersion: 'test' }),
    /fault\.connection\.clientChanged/,
  );
  link.gateway.dispose('test-end');
});

test('FIX-06（REV-04）：命令 envelope.clientId 被重写为上游绑定值（桌面不再收 clientMismatch）', async () => {
  const link = await startLink();
  const agent = ProxyChannel.toService(link.pageClient.getChannel(ServiceChannels.ZCodeAgent));
  const ack = await agent.sendConversationCommandV4({
    workspacePath: '/tmp/proj',
    envelope: { commandId: 'cmd-1', clientId: 'client-page-A', sessionId: 'sess_1', type: 'sendText', payload: { text: 'hi' }, issuedAt: 1 },
  });
  assert.equal(ack.status, 'accepted');
  const seen = link.up.facts.commandEnvelopes.filter(e => e?.commandId === 'cmd-1');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].clientId, 'client-hub-under-test', '上游只应看到 hub 自己的 clientId');

  // 本地对账：queryConversationCommandsV4 从台账回答，桌面 query 不被调用（单 workspace 绑定保护）
  const query = await agent.queryConversationCommandsV4({ commands: [{ sessionId: 'sess_1', commandId: 'cmd-1' }] });
  assert.equal(query.results[0].result.status, 'accepted');
  const unknown = await agent.queryConversationCommandsV4({ commands: [{ sessionId: 'sess_1', commandId: 'cmd-unknown' }] });
  assert.equal(unknown.results[0].result, 'unknown');
  assert.deepEqual(link.up.facts.queryCalls, [], '页面查询不得打到桌面（连接级 workspace 绑定）');
  link.gateway.dispose('test-end');
});

test('RVT-03（REV-04）：两个下游订阅同一 topic → 桌面只见一条上游订阅；各自退订互不破坏', async () => {
  const shared = await startLink(); // 页面 A
  const lease = { valid: true, client: shared.up.upstreamClient, workspacePath: '/tmp/proj' };
  const identityB = { bridgeSessionId: randomUUID(), bridgeGeneration: 1, recoveryId: 'rec-' + randomUUID() };
  let gatewayB;
  const pageAdapterB = makeAdapter(payload => gatewayB?.acceptPayload(payload), identityB);
  const sessionB = { tornDown: false, push: payload => pageAdapterB.acceptPayload(payload), measureDataFrame() { return 10; } };
  gatewayB = createBridgeGateway({
    bridgeSessionId: identityB.bridgeSessionId, generation: identityB.bridgeGeneration, recoveryId: identityB.recoveryId,
    getLease: () => lease, broker: shared.broker,
    session: sessionB, target: { workspacePath: '/tmp/proj' },
  });
  // 与官方页面一致：ready 交付 → 页面建好 ChannelClient → 才 activate
  const pageClientB = new ChannelClient(pageAdapterB.protocol);
  gatewayB.activate();

  const agentA = ProxyChannel.toService(shared.pageClient.getChannel(ServiceChannels.ZCodeAgent));
  const agentB = ProxyChannel.toService(pageClientB.getChannel(ServiceChannels.ZCodeAgent));

  const ackA = await agentA.subscribeConversationV4({ sessionId: 'sess_1', connectionId: 'page-a', clientMode: 'web-remote-replayable' });
  assert.equal(shared.up.facts.subscribes.length, 1, '首订建立上游订阅');
  const ackB = await agentB.subscribeConversationV4({ sessionId: 'sess_1', connectionId: 'page-b', clientMode: 'web-remote-replayable' });
  assert.equal(shared.up.facts.subscribes.length, 1, '同 topic 第二订阅必须合并，桌面不再收到第二条');
  assert.equal(ackB.ack.subscriptionId, ackA.ack.subscriptionId, '共享订阅身份（同一上游 subId）');

  // 上游帧：两个页面都收到（同一 subId，原样广播）
  // 页面事件约定：svc.onDynamicX(arg) 返回 Event，再以 listener 订阅（toService 的 bl 分支）
  const seenA = [];
  const seenB = [];
  const stopA = agentA.onDynamicConversationFrame({})(wire => seenA.push(wire));
  const stopB = agentB.onDynamicConversationFrame({})(wire => seenB.push(wire));
  await sleep(80);
  const wire = {
    wireVersion: 1, kind: 'complete', deliveryKind: 'live', logicalFrameId: 'lf-1', logicalFrameOrdinal: 0,
    topic: 'conversation/sess_1', subscriptionId: ackA.ack.subscriptionId,
    frame: { topic: 'conversation/sess_1', subscriptionId: ackA.ack.subscriptionId, fromSeq: 0, toSeq: 1, sentAt: { seconds: 1, nanos: 0 }, payload: { kind: 'deltas', deltas: [] } },
  };
  shared.up.desktop.fireConversationFrame(wire);
  await sleep(150);
  assert.equal(seenA.length, 1, '页面 A 收到一次');
  assert.equal(seenB.length, 1, '页面 B 收到一次');
  assert.deepEqual(seenA[0], wire, '共享身份：帧原样（无需重写）');
  if (typeof stopA === 'function') stopA(); else stopA?.dispose?.();
  if (typeof stopB === 'function') stopB(); else stopB?.dispose?.();

  // 页面 A 退订：上游订阅保留（B 还在用；INV-03）
  await agentA.unsubscribeConversationV4({ subscriptionId: ackA.ack.subscriptionId });
  await sleep(50);
  assert.deepEqual(shared.up.facts.unsubscribes, [], 'B 仍在订阅，上游不得退订');
  // B 退订：引用归零 → 上游退订一次
  await agentB.unsubscribeConversationV4({ subscriptionId: ackB.ack.subscriptionId });
  await sleep(50);
  assert.equal(shared.up.facts.unsubscribes.length, 1, '引用归零才向上游退订');
  shared.gateway.dispose('test-end');
  gatewayB.dispose('test-end');
});

test('RVT-07（REV-08）：gen-ui 只放行 listState；其他方法 feature_disabled；白名单外通道拒绝', async () => {
  const link = await startLink();
  const genUi = ProxyChannel.toService(link.pageClient.getChannel('gen-ui'));
  // 假桌面提供 listState
  link.up.server.registerChannel('gen-ui', ProxyChannel.fromService({
    async listState() { return []; },
  }));
  const rows = await genUi.listState({ kind: 'task' });
  assert.deepEqual(rows, [], '发送前 listState 可用（官方 SessionPane 依赖）');
  await assert.rejects(() => genUi.setState({ target: {}, state: {} }), /feature_disabled|not allowed|Unknown|no method|Cannot|not a function/, '非白名单方法必须被拒');

  const highspeed = ProxyChannel.toService(link.pageClient.getChannel(ServiceChannels.HighspeedCard));
  link.up.server.registerChannel(ServiceChannels.HighspeedCard, ProxyChannel.fromService({
    async getSnapshot() { return { cards: [] }; },
  }));
  await highspeed.getSnapshot({});

  // 白名单外通道：显式 feature_disabled（对齐官方 exposure policy 的不暴露语义）。
  // 不再依赖 ChannelServer 的 "Unknown channel"（那会向 stderr 刷日志且原因不可断言）。
  const skillSync = ProxyChannel.toService(link.pageClient.getChannel('skill-sync'));
  await assert.rejects(
    () => skillSync.anything({ x: 1 }),
    error => error?.kind === 'feature_disabled' && error?.name === 'FeatureDisabled'
      && /skill-sync\.anything is not exposed to mobile/.test(error.message),
    '白名单外通道必须以明确的 feature_disabled 拒绝',
  );
  link.gateway.dispose('test-end');
});

test('FIX-02（REV-02）：lease 失真后通道调用按断线拒绝', async () => {
  const link = await startLink();
  const agent = ProxyChannel.toService(link.pageClient.getChannel(ServiceChannels.ZCodeAgent));
  await agent.echo({ text: 'ok' });
  link.lease.valid = false; // 上游换代/断线
  await assert.rejects(() => agent.echo({ text: 'after-invalid' }), /upstream disconnected/);
});

test('dispose：bridge-degraded 通知页面且帧出口关闭（保持 v1 行为）', async () => {
  const link = await startLink();
  const agent = ProxyChannel.toService(link.pageClient.getChannel(ServiceChannels.ZCodeAgent));
  await agent.echo({ text: 'warm' });
  link.session.pushed.length = 0;
  link.gateway.dispose('upstream-generation-changed');
  const degraded = link.session.pushed.find(p => p.zcode_type === 'bridge-degraded');
  assert.ok(degraded, 'dispose 应向页面发 bridge-degraded');
  assert.equal(degraded.reason, 'upstream-generation-changed');
  assert.equal(link.gateway.degraded, false, '主动 dispose 不等于 degraded');
});

test('DEF-006：broker 的 onDynamic* 监听参数必须带工作区过滤（桌面按 workspaceKey 路由帧）', async () => {
  const link = await startLink();
  const agent = ProxyChannel.toService(link.pageClient.getChannel(ServiceChannels.ZCodeAgent));
  await agent.subscribeConversationV4({ workspacePath: '/tmp/proj', sessionId: 'sess_x' });
  await sleep(50);
  assert.equal(link.up.facts.frameListenArgs.length >= 1, true, '必须注册过 onDynamicConversationFrame 监听');
  const arg = link.up.facts.frameListenArgs[0];
  assert.equal(arg?.workspacePath, '/tmp/proj', '监听参数必须带 workspacePath（否则桌面不推帧）');
  link.gateway.dispose('test-end');
});
