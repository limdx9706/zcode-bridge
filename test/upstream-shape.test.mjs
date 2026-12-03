// RVT-01（REV-01/02 静态面）：真实 Upstream 类的对象形状——连接快照、lease 有效性、
// ChannelClient 无 connected 属性的事实。不经网络；relay 用 createRelay 返回形状的手工替身
// （relay 是我们自己的类型，带 connected getter/client/dispose——不是给 ChannelClient 加属性）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Upstream } from '../hub/upstream.mjs';
import { ChannelClient } from '../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';

function makeUpstream() {
  return new Upstream({ jwt: 'x'.repeat(40), link: 'https://zcode.z.ai/remote/v4?sid=s&mid=m' });
}

function attachRelay(up, { connected, connectionId = 'conn-upstream' }) {
  // createRelay 返回形状：{connected getter, client, bridge, ownerEpoch, dispose}
  const client = new ChannelClient({ onMessage: () => ({ dispose() {} }), send() {} });
  up.relay = {
    connected,
    client,
    bridge: { workspaceKey: '/tmp/ws-a' },
    ownerEpoch: `win-1:${connectionId}`,
    dispose() {},
  };
  up.environment = { services: {}, clientMode: 'web-remote-replayable' };
  up.generation = 1;
}

test('REV-01：Upstream.connected 是真实 getter，未连接/已连接/断开三态正确', () => {
  const up = makeUpstream();
  assert.equal(up.connected, false, '未连接时 up.connected 必须是 false（v1 是 undefined）');
  assert.equal(up.snapshot().phase, 'disconnected');
  assert.equal(up.snapshot().connected, false);

  attachRelay(up, { connected: true });
  assert.equal(up.connected, true);
  assert.equal(up.snapshot().phase, 'connected');
  assert.equal(up.snapshot().workspacePath, '/tmp/ws-a');
  assert.equal(up.snapshot().upstreamConnectionId, 'conn-upstream');

  // 桌面断开（relay.connected getter 翻 false）：快照立即失真
  attachRelay(up, { connected: false });
  assert.equal(up.connected, false);
  assert.equal(up.snapshot().workspacePath, null);
});

test('REV-01：设备/ticket 消费方使用的 info() 里 connected 来自 getter 而非旧 state', () => {
  const up = makeUpstream();
  attachRelay(up, { connected: true });
  up.state = { connected: false, connecting: false, desktopAppVersion: '4.1.2', bridgeWorkspace: null, error: null };
  // 旧 state 字段被意外置 false 时，getter 仍以 relay 事实为准（单一事实源）
  assert.equal(up.info.connected, true);
});

test('REV-02：ChannelClient 没有 connected 属性——网关绝不读它', () => {
  const up = makeUpstream();
  attachRelay(up, { connected: true });
  const client = up.getClient();
  assert.ok(client instanceof ChannelClient);
  assert.equal('connected' in client, false, '官方 ChannelClient 无 connected 属性（静态事实）');
  assert.equal(client.connected, undefined);
});

test('FIX-02：lease——有效期内 valid，换代/断线/release 后失真；不读 client.connected', () => {
  const up = makeUpstream();
  attachRelay(up, { connected: true });
  const lease = up.acquire();
  assert.equal(lease.valid, true);
  assert.equal(lease.workspacePath, '/tmp/ws-a');
  assert.equal(lease.upstreamConnectionId, 'conn-upstream');
  assert.ok(lease.client instanceof ChannelClient);

  // 换代：新连接建立后旧 lease 立即失真
  const oldRelay = up.relay;
  attachRelay(up, { connected: true });
  up.generation = 2;
  assert.equal(lease.valid, false, '换代后旧 lease 必须失效');

  // 断线失真
  const lease2 = up.acquire();
  assert.equal(lease2.valid, true);
  up.relay = { ...oldRelay, connected: false, client: oldRelay.client, dispose() {} };
  assert.equal(lease2.valid, false, 'relay 断开后 lease 失真（不看 client.connected）');

  // release
  attachRelay(up, { connected: true }); // 恢复连接再取新 lease
  const lease3 = up.acquire();
  lease3.release();
  assert.equal(lease3.valid, false);
});

test('FIX-02：未连接时 acquire 抛 upstream-disconnected', () => {
  const up = makeUpstream();
  assert.throws(() => up.acquire(), /upstream-disconnected/);
});
