// S1 行为测试（DEV-04/05/06/07）：目标注册表、作用域解析、租约台账、观察快照。
// 全部受控夹具（真实桌面单窗口能力边界外的多目标行为在此覆盖）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTargetRegistry, targetRefOf, resolveWorkspaceScope, RELEASED_LEASE_LIMIT } from '../hub/target-registry.mjs';
import { createObserver, assembleObserveReport } from '../hub/observe.mjs';
import { createSubscriptionBroker } from '../hub/subscription-broker.mjs';

const tick = async (ms = 5) => new Promise(r => setTimeout(r, ms));

test('DEV-04：注册表身份 = account::mid::sid，名称不参与身份；重复注册幂等', () => {
  const registry = createTargetRegistry();
  const ref1 = registry.register({ accountId: 'zai:jylbnq89', deviceMid: 'MID-A', deviceSid: 'SID-1', name: '名字甲' });
  const ref2 = registry.register({ accountId: 'zai:jylbnq89', deviceMid: 'MID-A', deviceSid: 'SID-2', name: '名字甲' });
  // 同 MID 两个 SID 是两个不同目标（同电脑多窗口不混为同一连接）
  assert.notEqual(ref1, ref2);
  // 名称相同的不同设备仍是不同目标
  const ref3 = registry.register({ accountId: 'zai:jylbnq89', deviceMid: 'MID-B', deviceSid: 'SID-3', name: '名字甲' });
  assert.notEqual(ref1, ref3);
  // 幂等：同身份再注册不新增
  const again = registry.register({ accountId: 'zai:jylbnq89', deviceMid: 'MID-A', deviceSid: 'SID-1', name: '改名' });
  assert.equal(again, ref1);
  assert.equal(registry.size(), 3);
  assert.equal(registry.get(ref1).name, '改名');
  // 首个目标成为默认（legacy 兼容）
  assert.equal(registry.defaultRef(), ref1);
});

test('DEV-04：显式 sid 未注册不得静默落到默认目标（INV-02 目标隔离）', () => {
  const registry = createTargetRegistry();
  registry.register({ accountId: 'a', deviceMid: 'M1', deviceSid: 'S1' });
  assert.equal(registry.resolveRef({ deviceSid: 'S1' }), targetRefOf({ accountId: 'a', deviceMid: 'M1', deviceSid: 'S1' }));
  assert.equal(registry.resolveRef({ deviceSid: '未知SID' }), null, '未知 sid 必须返回 null，不能落到默认');
  // 无 sid 的旧请求 → 默认目标
  assert.equal(registry.resolveRef({}), targetRefOf({ accountId: 'a', deviceMid: 'M1', deviceSid: 'S1' }));
});

test('DEV-06：租约台账——持有/释放/换代标记/有未释放租约时禁止注销', () => {
  const registry = createTargetRegistry();
  const ref = registry.register({ accountId: 'a', deviceMid: 'M1', deviceSid: 'S1' });
  const lease1 = registry.acquireLease(ref, 'bridge:term_1', { generation: 1 });
  const lease2 = registry.acquireLease(ref, 'codex-call', { generation: 1 });
  assert.equal(registry.outstandingLeases(ref).length, 2);
  lease1.release();
  assert.equal(registry.outstandingLeases(ref).length, 1);
  // 换代：旧代租约标记 stale（不删除——对账需要）
  registry.markGenerationChanged(ref, 2);
  const outstanding = registry.outstandingLeases(ref);
  assert.equal(outstanding[0].stale, true, '旧代未释放租约应标记 stale');
  // 有未释放租约（Codex 还在用）时禁止注销目标（INV-03：手机离开不销毁 Codex 资源）
  assert.throws(() => registry.unregister(ref), /target-has-outstanding-leases/);
  lease2.release();
  assert.equal(registry.unregister(ref), true);
});

test('DEV-06：已释放租约有界；活跃租约不受上限影响', () => {
  const registry = createTargetRegistry();
  const ref = registry.register({ accountId: 'a', deviceMid: 'M1', deviceSid: 'S1' });
  const live = registry.acquireLease(ref, 'codex-call', { generation: 2 });
  for (let i = 0; i < RELEASED_LEASE_LIMIT + 20; i += 1) {
    registry.acquireLease(ref, `bridge:p${i}`, { generation: 1 }).release();
  }
  const target = registry.get(ref);
  assert.equal(target.leases.size, RELEASED_LEASE_LIMIT + 1, '只保留最近的已释放项 + 活跃项');
  assert.equal(registry.outstandingLeases(ref).length, 1, '活跃租约仍可用');
  assert.ok([...target.leases.values()].some(l => l.holder === 'codex-call' && !l.releasedAt));
  live.release();
  assert.equal(registry.outstandingLeases(ref).length, 0);
});

test('DEV-05：作用域解析——三类身份互异；同路径不同身份不是同一工作区', () => {
  const local = resolveWorkspaceScope({ workspacePath: '/tmp/proj' });
  const byIdentity = resolveWorkspaceScope({ workspaceIdentity: 'ident-1' });
  const bySession = resolveWorkspaceScope({ remoteSessionId: 'sess-r-1' });
  assert.equal(local.kind, 'local');
  assert.equal(byIdentity.kind, 'remote');
  assert.equal(bySession.kind, 'remote');
  assert.notEqual(local.key, byIdentity.key);
  assert.notEqual(byIdentity.key, bySession.key);
  // 同一路径带 identity → remote 身份优先（路径相同不代表同一工作区）
  const mixed = resolveWorkspaceScope({ workspacePath: '/tmp/proj', workspaceIdentity: 'ident-1' });
  assert.equal(mixed.kind, 'remote');
  assert.equal(resolveWorkspaceScope({}), null);
  assert.equal(resolveWorkspaceScope({ workspacePath: '   ' }), null);
});

test('DEV-07：观察环有界 + 快照装配形状完整（无令牌/正文字段）', async () => {
  const observer = createObserver({ ringMax: 8 });
  for (let i = 0; i < 20; i += 1) observer.event('tick', { i });
  const stats = observer.stats();
  assert.equal(stats.ringSize, 8);
  assert.equal(stats.droppedOldest, 12);
  const tail = observer.tail(3);
  assert.equal(tail.length, 3);
  assert.equal(tail[2].i, 19, '保留最新事件');

  // 装配报告（受控 broker/registry）
  const registry = createTargetRegistry();
  const ref = registry.register({ accountId: 'a', deviceMid: 'M1', deviceSid: 'S1', name: 'n' });
  registry.setLiveState(ref, { phase: 'connected', generation: 1 });
  registry.acquireLease(ref, 'bridge:t1', { generation: 1 });
  const broker = createSubscriptionBroker({ getClient: () => null, upstreamClientId: 'client-x' });
  const report = assembleObserveReport({
    registry,
    upstreams: { snapshot: { phase: 'connected', generation: 1 } },
    broker,
    bridges: () => [{ terminalSid: 't1', degraded: false }],
    queueStats: { queued: 0, draining: false },
    observer,
  });
  assert.equal(report.targets.length, 1);
  assert.equal(report.targets[0].isDefault, true);
  assert.equal(report.targets[0].leases.outstanding, 1);
  assert.deepEqual(report.bridges, [{ terminalSid: 't1', degraded: false }]);
  assert.deepEqual(report.subscriptions, []);
  assert.ok(report.process.rssBytes > 0);
  assert.ok(Array.isArray(report.events));
  const serialized = JSON.stringify(report);
  assert.ok(!/token|jwt|authorization/i.test(serialized), '观察报告不得含令牌类字段');
});

test('DEV-06：broker 订阅引用计数快照可观察（页面退订只减引用）', async () => {
  // 假桌面：最小 subscribe ack
  const { ChannelClient, ChannelServer, ProxyChannel, ServiceChannels, createAcknowledgedWebRemoteControlRelayProtocol } =
    await import('../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs');
  const { randomUUID } = await import('node:crypto');
  let wireToClient = null;
  let wireToDesktop = null;
  const desktopAdapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId: randomUUID(),
    measureFrameBytes: p => Buffer.byteLength(JSON.stringify({ payload: p })),
    sendFrame: p => wireToClient?.(p),
  });
  const clientLinkAdapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId: desktopAdapter.getBridgeSessionId(),
    measureFrameBytes: p => Buffer.byteLength(JSON.stringify({ payload: p })),
    sendFrame: p => wireToDesktop?.(p),
  });
  wireToClient = p => clientLinkAdapter.acceptPayload(p);
  wireToDesktop = p => desktopAdapter.acceptPayload(p);
  const upstreamClient = new ChannelClient(clientLinkAdapter.protocol);
  const server = new ChannelServer(desktopAdapter.protocol, 'fake-desktop');
  server.registerChannel(ServiceChannels.ZCodeAgent, ProxyChannel.fromService({
    async helloConversationV4() { return { protocolVersion: 3, clientMode: 'web-remote-replayable', connectionId: 'conn-1', capabilities: {} }; },
    async initializeConversationV4() { return undefined; },
    async subscribeConversationV4() { return { ack: { subscriptionId: 'sub-1', mode: 'snapshot', logEpoch: 'e' } }; },
    async unsubscribeConversationV4() {},
    async resyncConversationV4() { return { ack: { subscriptionId: 'sub-1', mode: 'snapshot', logEpoch: 'e2' } }; },
  }));

  const broker = createSubscriptionBroker({ getClient: () => upstreamClient, upstreamClientId: 'client-hub' });
  const wsRef = { workspacePath: '/tmp/proj' };
  await broker.subscribe('conversation', { sessionId: 'sess_1' }, 'page-A', wsRef);
  await broker.subscribe('conversation', { sessionId: 'sess_1' }, 'page-B', wsRef);
  let snap = broker.observeSubscriptions();
  assert.equal(snap.length, 1);
  assert.deepEqual(snap[0].refs.sort(), ['page-A', 'page-B'], '同 topic 两页共享一条上游订阅');
  await broker.unsubscribe('conversation', { sessionId: 'sess_1' }, 'page-A');
  snap = broker.observeSubscriptions();
  assert.deepEqual(snap[0].refs, ['page-B'], '页面退订只减自己的引用（INV-03）');
  assert.equal(snap[0].upstreamSubscriptionId, 'sub-1', '上游订阅仍活着');
  await broker.unsubscribe('conversation', { sessionId: 'sess_1' }, 'page-B');
  assert.equal(broker.observeSubscriptions().length, 0, '引用归零才释放');
  assert.deepEqual(broker.observeFlows(), []);
  assert.equal(broker.observeLedgerStats().size, 0);
});
