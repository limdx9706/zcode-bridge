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
import { createBridgeGateway, mapInvalidationReason } from '../hub/bridge-gateway.mjs';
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

/** 假桌面：真实 ChannelServer + 服务面。记录上游侧调用事实（订阅/命令 clientId）。
 *  behavior（可变，测试中途改）：subscribeDelayMs 首订延迟；resyncError 瞬态错误。
 *  订阅归属与真实桌面一致：resync 只认自己台账里的订阅（loseSubscription 模拟桌面侧丢失）。 */
function startFakeDesktop({ upstreamClientId, behavior = {} }) {
  const facts = {
    received: [],
    subscribes: [], unsubscribes: [], resyncs: [],
    commandEnvelopes: [], queryCalls: [],
    frameListenerDisposals: 0,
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
  const ownedSubs = new Set();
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
      if (behavior.subscribeDelayMs) await sleep(behavior.subscribeDelayMs);
      const subscriptionId = `sub-up-${++subCounter}`;
      ownedSubs.add(subscriptionId);
      return { ack: { subscriptionId, mode: 'snapshot', logEpoch: 'epoch-1' } };
    },
    async unsubscribeConversationV4(params) { facts.unsubscribes.push(params); ownedSubs.delete(params?.subscriptionId); },
    async resyncConversationV4(params) {
      facts.resyncs.push(params);
      if (behavior.resyncError) throw new Error(behavior.resyncError);
      if (!ownedSubs.has(params.subscriptionId)) {
        throw Object.assign(new Error('fault.subscription.notOwned'), { code: 'fault.subscription.notOwned' });
      }
      return { ack: { subscriptionId: params.subscriptionId, mode: 'snapshot', logEpoch: 'epoch-2' } };
    },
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
    onDynamicConversationFrame: arg => {
      frameListenArgs.push(arg);
      // 包一层记录监听释放（"帧源随订阅条目释放"的断言用）
      return listener => {
        const subscription = conversationFrames.event(listener);
        return { dispose() { facts.frameListenerDisposals += 1; subscription.dispose(); } };
      };
    },
    async firePing({ n }) { onDidPing.fire({ n }); return { fired: n }; },
    async fireConversationFrame(wire) { conversationFrames.fire(wire); return { fired: true }; },
  }));
  facts.frameListenArgs = frameListenArgs;
  return {
    facts, upstreamClient, server,
    desktop: {
      fireConversationFrame: wire => conversationFrames.fire(wire),
      loseSubscription: subscriptionId => ownedSubs.delete(subscriptionId),
    },
  };
}

/** 一条完整的候选链路：桌面 + broker + 网关（deferInit）+ 页面（官方顺序：ready 后才建 client）。 */
async function startLink({ upstreamClientId = 'client-hub-under-test', behavior = {}, hubQueue = null, onDegraded = null } = {}) {
  const up = startFakeDesktop({ upstreamClientId, behavior });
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
    ...(hubQueue ? { hubQueue } : {}),
    ...(onDegraded ? { notifyDegraded: onDegraded } : {}),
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

test('R28-A：手机 V4 显式 queue 走目标绑定 hub，桌面收不到；sendText 全字段原样登记', async () => {
  const queued = [];
  let link = null;
  // 与真实 hubQueueFor 一致：受理即把同一 commandId 记入页面可见的对账台账。
  const hubQueue = {
    enqueue: async ({ session_id, args }) => {
      queued.push({ session_id, args });
      link.broker.recordCommand(args.envelope.commandId, session_id,
        { status: 'accepted', delivery: 'hub-deferred' }, args.envelope.clientId);
      return { status: 200, body: { ok: true, inputId: 'input-r28a', delivery: 'deferred' } };
    },
  };
  link = await startLink({ hubQueue });
  const agent = ProxyChannel.toService(link.pageClient.getChannel(ServiceChannels.ZCodeAgent));
  await agent.initializeConversationV4({ kind: 'clientHello', protocolVersion: 3, clientId: 'client-page-A', clientKind: 'web', appVersion: 'test' });
  const args = {
    workspacePath: '/tmp/proj',
    envelope: {
      commandId: '11111111-2222-4333-8444-555555555555', clientId: 'client-page-A', sessionId: 'sess_r28a',
      type: 'sendText', issuedAt: 1700000000,
      payload: {
        text: 'R28A_手机排队', requestedDelivery: 'queue',
        attachments: [{ id: 'att-1', name: 'a.txt', data: 'AAAA' }],
        context_refs: [{ id: 'ctx-1' }], modelSelection: { modelId: 'glm' },
      },
    },
  };
  const ack = await agent.sendConversationCommandV4(args);
  assert.equal(ack.status, 'accepted');
  assert.equal(ack.result.inputId, 'input-r28a');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].session_id, 'sess_r28a');
  assert.deepEqual(queued[0].args, args, 'attachments/context_refs/modelSelection 不得丢失');
  assert.deepEqual(link.up.facts.commandEnvelopes.filter(e => e?.commandId === args.envelope.commandId), [],
    '排队期间桌面不应收到该 sendText');
  const query = await agent.queryConversationCommandsV4({ commands: [{ sessionId: 'sess_r28a', commandId: args.envelope.commandId }] });
  assert.equal(query.results[0].result.status, 'accepted', '排队即应以原 commandId 登记，供页面对账');
  // send（即时）不经过 hub 队列，仍走原生 V4 命令
  const immediate = { ...args, envelope: { ...args.envelope, commandId: 'cmd-r28a-now', payload: { text: 'now', requestedDelivery: 'startNow' } } };
  assert.equal((await agent.sendConversationCommandV4(immediate)).status, 'accepted');
  assert.equal(queued.length, 1, '即时发送不能落 hub 队列');
  assert.equal(link.up.facts.commandEnvelopes.filter(e => e?.commandId === 'cmd-r28a-now').length, 1);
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

test('dispose：正常切换只清理；显式故障经通知路径发合法原因的 bridge-degraded', async () => {
  const notices = [];
  const link = await startLink({ onDegraded: fault => notices.push(fault) });
  const agent = ProxyChannel.toService(link.pageClient.getChannel(ServiceChannels.ZCodeAgent));
  await agent.echo({ text: 'warm' });
  link.session.pushed.length = 0;
  link.gateway.dispose('superseded-by-new-open');
  assert.equal(link.session.pushed.filter(p => p.zcode_type === 'bridge-degraded').length, 0, '正常切换不推失效');
  assert.deepEqual(notices, [], '正常切换不通知失效闩锁');
  assert.equal(link.gateway.degraded, false, '主动 dispose 不等于 degraded');

  // 队列超限路径历史上调用了未定义的 dispose；现在走同一通知函数。
  const faultLink = await startLink({ onDegraded: fault => notices.push(fault) });
  faultLink.gateway.dispose('buffer-overflow', { notify: true });
  const degraded = faultLink.session.pushed.find(p => p.zcode_type === 'bridge-degraded');
  assert.ok(degraded, '协议故障向页面发 bridge-degraded');
  assert.equal(degraded.reason, 'buffer-overflow');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].bridgeSessionId, faultLink.identity.bridgeSessionId);
});

test('协议 fault 只通知服务闩锁一次，不直接向页面刷重复失效', async () => {
  const notices = [];
  const link = await startLink({ onDegraded: fault => notices.push(fault) });
  link.session.pushed.length = 0;
  // 非法 RPC 帧由 vendored acknowledged adapter 自行判 fault；网关必须把它接到通知路径。
  link.gateway.acceptPayload({
    zcode_type: 'rpc-frame', bridgeSessionId: link.identity.bridgeSessionId,
    bridgeGeneration: link.identity.bridgeGeneration, recoveryId: link.identity.recoveryId,
  });
  await sleep(40);
  assert.equal(notices.length, 1, 'adapter fault 通知一次服务');
  assert.equal(notices[0].bridgeSessionId, link.identity.bridgeSessionId);
  assert.equal(link.session.pushed.filter(p => p.zcode_type === 'bridge-degraded').length, 0);
});

test('失效原因码收口到官方枚举（shared/validation.ts:524）', () => {
  assert.equal(mapInvalidationReason('buffer-overflow'), 'buffer-overflow');
  assert.equal(mapInvalidationReason('remote.rpcFrame.replayBufferExceeded'), 'buffer-overflow');
  assert.equal(mapInvalidationReason('remote.rpcFrame.deliveryFailed'), 'buffer-timeout');
  assert.equal(mapInvalidationReason('remote.rpcFrame.futureAck'), 'rpc-frame-gap');
  assert.equal(mapInvalidationReason('remote.rpcFrame.sendFailed'), 'rpc-transport-fault');
  assert.equal(mapInvalidationReason('terminal-owner-ended'), 'terminal-owner-ended');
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

// ---------- DEF-015：页面断开清理、owner 身份、共享订阅的初始快照 ----------

/** 在同一 broker / 同一上游上再开一个页面（ready → 页面建 client → activate）。 */
async function openPage(link, { bridgeSessionId = randomUUID(), workspacePath = '/tmp/proj' } = {}) {
  const lease = { valid: true, client: link.up.upstreamClient, workspacePath };
  const identity = { bridgeSessionId, bridgeGeneration: 1, recoveryId: 'rec-' + randomUUID() };
  let gateway;
  const pageAdapter = makeAdapter(payload => gateway?.acceptPayload(payload), identity);
  const session = { tornDown: false, push: payload => pageAdapter.acceptPayload(payload), measureDataFrame() { return 10; } };
  gateway = createBridgeGateway({
    bridgeSessionId, generation: 1, recoveryId: identity.recoveryId,
    getLease: () => lease, broker: link.broker, session, target: { workspacePath },
  });
  const pageClient = new ChannelClient(pageAdapter.protocol);
  gateway.activate();
  return {
    gateway, identity, ownerId: `page-${bridgeSessionId}`,
    agent: ProxyChannel.toService(pageClient.getChannel(ServiceChannels.ZCodeAgent)),
  };
}
const subscribeSess1 = agent => agent.subscribeConversationV4({ workspacePath: '/tmp/proj', sessionId: 'sess_1' });
const resyncSess1 = (agent, subscriptionId) => agent.resyncConversationV4({ workspacePath: '/tmp/proj', subscriptionId });

test('DEF-015/DEF-009：页面断开即释放其订阅（上游退订、帧源放掉）；重连同会话按新订建立', async () => {
  const link = await startLink();
  const ackA = await subscribeSess1(ProxyChannel.toService(link.pageClient.getChannel(ServiceChannels.ZCodeAgent)));
  assert.equal(link.up.facts.subscribes.length, 1, '首订建立上游订阅');

  link.gateway.dispose('page-disconnected');
  // 记账同步完成：dispose 返回时条目已摘除（紧接着的重连订阅不会撞上已死页面的引用）
  assert.deepEqual(link.broker.observeSubscriptions(), [], 'broker 不残留已死页面的订阅条目');
  await sleep(80);
  assert.deepEqual(link.up.facts.unsubscribes.map(u => u.subscriptionId), [ackA.ack.subscriptionId], '引用归零 → 上游退订一次');
  assert.equal(link.up.facts.frameListenerDisposals, 1, '全部退订后上游帧监听随之释放');

  // 同一会话重进：新页面拿到新的上游订阅与首帧快照，不依赖强制快照
  const pageC = await openPage(link);
  const ackC = await subscribeSess1(pageC.agent);
  assert.equal(link.up.facts.subscribes.length, 2, '重进 = 新的上游订阅');
  assert.notEqual(ackC.ack.subscriptionId, ackA.ack.subscriptionId);
  assert.deepEqual(link.up.facts.resyncs, [], '没有共享订阅可加入，不触发强制快照');
  pageC.gateway.dispose('test-end');
  await sleep(50);
});

test('DEF-015：订阅 owner 取完整 bridgeSessionId——前 8 位相同的两个页面互不合并引用', async () => {
  const link = await startLink();
  // 截短身份（"bridge-"+首位十六进制字符）只有 16 种取值：这里让两个页面的 bridgeSessionId 前 8 位相同
  const pageA = await openPage(link, { bridgeSessionId: 'bridge-abcdef12-0001' });
  const pageB = await openPage(link, { bridgeSessionId: 'bridge-abcdef12-0002' });
  assert.notEqual(pageA.ownerId, pageB.ownerId);
  const ackA = await subscribeSess1(pageA.agent);
  const ackB = await subscribeSess1(pageB.agent);
  assert.equal(link.up.facts.subscribes.length, 1, '同 topic 合并为一条上游订阅');
  assert.equal(ackB.ack.subscriptionId, ackA.ack.subscriptionId);
  assert.deepEqual(link.broker.observeSubscriptions()[0].refs, [pageA.ownerId, pageB.ownerId], '两个页面各占一个引用');

  pageA.gateway.dispose('page-disconnected');
  await sleep(80);
  assert.deepEqual(link.up.facts.unsubscribes, [], 'A 断开不得退订 B 仍在用的订阅');
  assert.deepEqual(link.broker.observeSubscriptions()[0].refs, [pageB.ownerId]);
  pageB.gateway.dispose('page-disconnected');
  await sleep(80);
  assert.equal(link.up.facts.unsubscribes.length, 1, '最后一个页面断开才向上游退订');
});

test('DEF-015：共享订阅被上游判 notOwned → 条目作废、后来者按新订重建；原消费者 resync 如实得到 notOwned', async () => {
  const link = await startLink();
  const pageA = await openPage(link);
  const pageB = await openPage(link);
  const ackA = await subscribeSess1(pageA.agent);
  const ackB = await subscribeSess1(pageB.agent);
  assert.equal(ackB.ack.subscriptionId, ackA.ack.subscriptionId, 'B 经强制快照加入共享订阅');
  assert.equal(link.up.facts.resyncs.length, 1);

  // 桌面侧已不认这条订阅（订阅表换代/丢失）：此时 C 加入
  link.up.desktop.loseSubscription(ackA.ack.subscriptionId);
  const pageC = await openPage(link);
  const ackC = await subscribeSess1(pageC.agent);
  assert.equal(link.up.facts.subscribes.length, 2, '强制快照 notOwned → 按新订重建，桌面上多一条上游订阅');
  assert.notEqual(ackC.ack.subscriptionId, ackA.ack.subscriptionId, 'C 拿到新订阅（自带首帧快照）');
  assert.deepEqual(link.broker.observeSubscriptions().map(s => s.upstreamSubscriptionId), [ackC.ack.subscriptionId], '失效条目已作废');

  // 原消费者的 resync 如实抛 notOwned（官方 store 据此重新订阅，而不是等一帧不会来的快照）
  await assert.rejects(() => resyncSess1(pageA.agent, ackA.ack.subscriptionId), /fault\.subscription\.notOwned/);
  // 原消费者重新订阅：加入 C 的新订阅（强制快照成功），重建后稳定
  const ackA2 = await subscribeSess1(pageA.agent);
  assert.equal(ackA2.ack.subscriptionId, ackC.ack.subscriptionId);
  assert.equal(link.up.facts.subscribes.length, 2, '重建后不再互相作废');
  for (const page of [pageA, pageB, pageC]) page.gateway.dispose('test-end');
  await sleep(50);
});

test('DEF-015：强制快照的其他失败如实抛给调用方（不回成功 ack），共享条目保持；重试可成功', async () => {
  const behavior = {};
  const link = await startLink({ behavior });
  const pageA = await openPage(link);
  const ackA = await subscribeSess1(pageA.agent);
  behavior.resyncError = 'desktop exploded';

  await assert.rejects(() => resyncSess1(pageA.agent, ackA.ack.subscriptionId), /desktop exploded/, '既有消费者的 resync 失败必须抛出');
  const pageB = await openPage(link);
  await assert.rejects(() => subscribeSess1(pageB.agent), /desktop exploded/, '新消费者加入失败必须抛出');
  assert.deepEqual(link.broker.observeSubscriptions().map(s => s.refs), [[pageA.ownerId]], '失败的加入不留半加入引用，原订阅保持');

  behavior.resyncError = null;
  const ackB = await subscribeSess1(pageB.agent);
  assert.equal(ackB.ack.subscriptionId, ackA.ack.subscriptionId, '重试后加入共享订阅');
  pageA.gateway.dispose('test-end');
  pageB.gateway.dispose('test-end');
  await sleep(50);
});

test('DEF-015：同一 topic 的并发首订串行化——桌面只建一条上游订阅，后来者按共享加入', async () => {
  const link = await startLink({ behavior: { subscribeDelayMs: 60 } });
  const pageA = await openPage(link);
  const pageB = await openPage(link);
  const [ackA, ackB] = await Promise.all([subscribeSess1(pageA.agent), subscribeSess1(pageB.agent)]);
  assert.equal(link.up.facts.subscribes.length, 1, '桌面只收到一条上游订阅（同连接同 topic 的第二条会孤儿化第一条）');
  assert.equal(ackA.ack.subscriptionId, ackB.ack.subscriptionId);
  assert.deepEqual(link.broker.observeSubscriptions()[0].refs, [pageA.ownerId, pageB.ownerId]);
  assert.equal(link.up.facts.resyncs.length, 1, '后来者错过建立时的首帧：补一次强制快照');
  pageA.gateway.dispose('test-end');
  pageB.gateway.dispose('test-end');
  await sleep(50);
});

test('DEF-015：首订在途时页面断开——上游订阅建立后立即退订，不残留引用', async () => {
  const link = await startLink({ behavior: { subscribeDelayMs: 80 } });
  const pageA = await openPage(link);
  // 页面侧的调用在网关 dispose 后不会有响应（页面已不存在），不等待它，只看上游事实
  void subscribeSess1(pageA.agent).catch(() => null);
  await sleep(20); // 订阅请求已到 broker，首订在途
  pageA.gateway.dispose('page-disconnected');
  assert.deepEqual(link.broker.observeSubscriptions(), [], '在途条目随页面断开同步摘除');
  await sleep(200);
  assert.equal(link.up.facts.subscribes.length, 1);
  assert.deepEqual(link.up.facts.unsubscribes.map(u => u.subscriptionId), ['sub-up-1'], '无人认领的上游订阅立即退订');
  assert.deepEqual(link.broker.observeSubscriptions(), []);
});

test('DEF-015：上游断连窗口内的强制快照失败不抛给页面（桥即将降级重建，抛错只会把 store 推进错误态）', async () => {
  const behavior = { resyncError: 'upstream disconnected' };
  const link = await startLink({ behavior });
  const pageA = await openPage(link);
  const ackA = await subscribeSess1(pageA.agent);
  // 既有消费者的 resync：连接级失败按已排上处理（ack 照常返回，不进 error 态）
  const ack = await resyncSess1(pageA.agent, ackA.ack.subscriptionId);
  assert.equal(ack.ack.subscriptionId, ackA.ack.subscriptionId, '连接级失败不抛给页面');
  assert.equal(link.broker.observeSubscriptions().length, 1, '订阅条目保持（不是它的错）');
  // 新消费者加入：同样不抛
  const pageB = await openPage(link);
  const ackB = await subscribeSess1(pageB.agent);
  assert.equal(ackB.ack.subscriptionId, ackA.ack.subscriptionId);
  assert.deepEqual(link.broker.observeSubscriptions()[0].refs, [pageA.ownerId, pageB.ownerId]);
  // 订阅级故障仍然如实拒绝（notOwned → 作废重建）
  link.up.desktop.loseSubscription(ackA.ack.subscriptionId);
  behavior.resyncError = null;
  const pageC = await openPage(link);
  const ackC = await subscribeSess1(pageC.agent);
  assert.notEqual(ackC.ack.subscriptionId, ackA.ack.subscriptionId, 'notOwned 路径不受连接级容错影响');
  for (const page of [pageA, pageB, pageC]) page.gateway.dispose('test-end');
  await sleep(50);
});
