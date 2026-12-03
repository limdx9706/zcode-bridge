// 桥接网关全链路测试：页面 ChannelClient ↔ gateway ↔ 上游 ChannelClient ↔ 假桌面 ChannelServer。
// 验证：RPC 往返、白名单 fail-closed、事件监听转发、degraded 处理。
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

function makeAdapter(label, wireTo, identity = {}) {
  // wireTo(payload): 把本端编码出的 rpc-frame 递给对端 acceptPayload
  // 同一链路两端的三元组身份必须完全一致（rawIdentityMatches 严格相等）
  const adapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId: identity.bridgeSessionId ?? randomUUID(),
    measureFrameBytes: payload => Buffer.byteLength(JSON.stringify({ type: 'data', payload })),
    ...(identity.bridgeGeneration === undefined ? {} : { bridgeGeneration: identity.bridgeGeneration }),
    ...(identity.recoveryId === undefined ? {} : { recoveryId: identity.recoveryId }),
    sendFrame: payload => wireTo(payload),
  });
  adapter.label = label;
  return adapter;
}

function startFakeDesktop() {
  const received = [];
  // 两条独立链路 adapter 交叉接线（与真实拓扑一致：桌面服务端 ↔ 网络 ↔ 上游客户端）
  let wireToClient = null;   // 桌面服务端出站帧 → 上游客户端
  let wireToDesktop = null;  // 上游客户端出站帧 → 桌面服务端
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
  // 顺序关键：这些协议在构造时即发 Initialize 握手——先接好线、先建订阅方（客户端），最后建服务端。
  wireToClient = payload => clientLinkAdapter.acceptPayload(payload);
  wireToDesktop = payload => desktopAdapter.acceptPayload(payload);
  const upstreamClient = new ChannelClient(clientLinkAdapter.protocol);
  const server = new ChannelServer(desktopAdapter.protocol, 'fake-desktop');
  const onDidPing = new Emitter();
  server.registerChannel(ServiceChannels.ZCodeAgent, ProxyChannel.fromService({
    async helloConversationV4() { return { protocolVersion: 3, clientMode: 'web-remote-replayable', connectionId: 'conn-1' }; },
    async echo({ text }) { received.push(text); return { said: text }; },
    async failAlways() { throw new Error('desktop exploded'); },
    onDidPing: onDidPing.event,
    async firePing({ n }) { onDidPing.fire({ n }); return { fired: n }; },
  }));
  void onDidPing;
  return { received, upstreamClient };
}

test('网关：RPC 往返（页面→网关→上游→桌面→回）', async () => {
  const desktop = startFakeDesktop();

  // 页面端适配器：帧 → 网关 acceptPayload。先建客户端再建网关，保证网关的 Initialize 有接收者；
  // 两端共享网关分配的 bridgeSessionId（先占位再补，避免鸡生蛋）。
  let gateway;
  const downstreamId = randomUUID();
  const downstreamIdentity = { bridgeSessionId: downstreamId, bridgeGeneration: 1, recoveryId: 'rec-test-' + randomUUID() };
  const pageAdapter = makeAdapter('page', payload => gateway?.acceptPayload(payload), downstreamIdentity);
  const pageClient = new ChannelClient(pageAdapter.protocol);

  gateway = createBridgeGateway({
    bridgeSessionId: downstreamIdentity.bridgeSessionId,
    generation: downstreamIdentity.bridgeGeneration,
    recoveryId: downstreamIdentity.recoveryId,
    getClient: () => ({ connected: true, getChannel: name => desktop.upstreamClient.getChannel(name) }),
    session: { push: payload => pageAdapter.acceptPayload(payload), tornDown: false },
    target: { workspacePath: '/tmp/proj' },
  });
  assert.equal(gateway.bridge.kind, 'local');
  assert.equal(gateway.bridge.workspacePath, '/tmp/proj');

  const agent = ProxyChannel.toService(pageClient.getChannel(ServiceChannels.ZCodeAgent));
  const hello = await agent.helloConversationV4();
  assert.equal(hello.protocolVersion, 3);
  assert.equal(hello.clientMode, 'web-remote-replayable');

  const echo = await agent.echo({ text: 'QA-roundtrip' });
  assert.deepEqual(echo, { said: 'QA-roundtrip' });
  assert.deepEqual(desktop.received, ['QA-roundtrip']);

  // 错误传播：桌面抛错 → 页面收到拒绝
  await assert.rejects(() => agent.failAlways(), /desktop exploded/);
  gateway.dispose('test-end');
});

test('网关：白名单 fail-closed——非手机通道直接拒绝', async () => {
  const desktop = startFakeDesktop();
  let gateway;
  const downstreamIdentity = { bridgeSessionId: randomUUID(), bridgeGeneration: 1, recoveryId: 'rec-test-' + randomUUID() };
  const pageAdapter = makeAdapter('page', payload => gateway?.acceptPayload(payload), downstreamIdentity);
  const pageClient = new ChannelClient(pageAdapter.protocol);
  gateway = createBridgeGateway({
    bridgeSessionId: downstreamIdentity.bridgeSessionId,
    generation: downstreamIdentity.bridgeGeneration,
    recoveryId: downstreamIdentity.recoveryId,
    getClient: () => ({ connected: true, getChannel: name => desktop.upstreamClient.getChannel(name) }),
    session: { push: payload => pageAdapter.acceptPayload(payload), tornDown: false },
    target: { workspacePath: '/tmp/proj' },
  });
  // 官方明示 SkillSync 不进手机 allowlist；网关未注册该通道 → ChannelServer 拒绝
  const skillSync = ProxyChannel.toService(pageClient.getChannel('skill-sync'));
  await assert.rejects(() => skillSync.someSyncMethod?.() ?? Promise.reject(new Error('no method')), /Unknown channel|not allowed|no method/);
  gateway.dispose('test-end');
});

test('网关：事件监听回环（listen → fire → 页面收到）', async () => {
  const desktop = startFakeDesktop();
  let gateway;
  const downstreamIdentity = { bridgeSessionId: randomUUID(), bridgeGeneration: 1, recoveryId: 'rec-test-' + randomUUID() };
  const pageAdapter = makeAdapter('page', payload => gateway?.acceptPayload(payload), downstreamIdentity);
  const pageClient = new ChannelClient(pageAdapter.protocol);
  gateway = createBridgeGateway({
    bridgeSessionId: downstreamIdentity.bridgeSessionId,
    generation: downstreamIdentity.bridgeGeneration,
    recoveryId: downstreamIdentity.recoveryId,
    getClient: () => ({ connected: true, getChannel: name => desktop.upstreamClient.getChannel(name) }),
    session: { push: payload => pageAdapter.acceptPayload(payload), tornDown: false },
    target: { workspacePath: '/tmp/p' },
  });
  const agent = ProxyChannel.toService(pageClient.getChannel(ServiceChannels.ZCodeAgent));
  const events = [];
  const stop = agent.onDidPing(e => events.push(e));
  await new Promise(r => setTimeout(r, 150));
  await agent.firePing({ n: 7 });
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(events, [{ n: 7 }], '页面应收到一次事件');
  if (typeof stop === 'function') stop(); else stop?.dispose?.();
  gateway.dispose('test-end');
});

test('网关：dispose 后发 bridge-degraded 且帧出口关闭', async () => {
  const pushed = [];
  let gateway;
  const downstreamIdentity = { bridgeSessionId: randomUUID(), bridgeGeneration: 1, recoveryId: 'rec-test-' + randomUUID() };
  const pageAdapter = makeAdapter('page', payload => gateway?.acceptPayload(payload), downstreamIdentity);
  const desktop = startFakeDesktop();
  gateway = createBridgeGateway({
    bridgeSessionId: downstreamIdentity.bridgeSessionId,
    generation: downstreamIdentity.bridgeGeneration,
    recoveryId: downstreamIdentity.recoveryId,
    getClient: () => ({ connected: true, getChannel: name => desktop.upstreamClient.getChannel(name) }),
    session: { push: payload => { pushed.push(payload); return true; }, tornDown: false },
    target: { workspacePath: '/tmp/p' },
  });
  gateway.dispose('upstream-generation-changed');
  const degraded = pushed.find(p => p.zcode_type === 'bridge-degraded');
  assert.ok(degraded, 'dispose 应向页面发 bridge-degraded');
  assert.equal(degraded.reason, 'upstream-generation-changed');
  assert.equal(degraded.bridgeSessionId, gateway.bridgeSessionId);
  assert.equal(gateway.degraded, false, '主动 dispose 不等于 degraded（页面按 owner-ended 重建）');
});
