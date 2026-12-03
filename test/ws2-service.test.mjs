// ws2-service 集成测试：ticket 消费、bootstrap 响应结构、桥开目标校验、rpc-frame 直通。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { attachWs2Service } from '../hub/ws2-service.mjs';
import { createWs2Client } from './helpers/ws2-client.mjs';

function startHub({ upstream }) {
  const server = http.createServer(() => {});
  let currentUpstream = upstream;
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const service = attachWs2Service({ server, getUpstream: () => currentUpstream });
      resolve({ server, service, setUpstream: v => { currentUpstream = v; }, port: server.address().port });
    });
  });
}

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

test('ws2-service：桥开目标校验 + ready 结构 + 上游换代清理', async () => {
  const fakeClient = { connected: true, getChannel: () => { throw new Error('no upstream channel in this test'); } };
  const hub = await startHub({ upstream: { connected: true, desktopAppVersion: '4.1.2', workspacePath: '/tmp/proj-a', getClient: () => fakeClient } });
  const t = hub.service.tickets.issue();
  const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${t.token}`);
  await ws.open();
  ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
  const ack = await ws.next(m => m.type === 'auth_ack');
  assert.equal(ack.pair_status, 'matched');

  // bootstrap：单目标
  ws.sendJson({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'b2' } });
  const boot = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'bootstrap-response');
  assert.deepEqual(boot.payload.result.workspaces, [{ workspacePath: '/tmp/proj-a', label: 'proj-a', kind: 'local', connectionState: 'connected' }]);

  // 错误目标 → workspace-bridge-error
  ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r1', bridgeSessionId: 'bs-wrong', workspaceKey: '/tmp/other' } });
  const err = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-error');
  assert.equal(err.payload.reason, 'workspace-closed');

  // 正确目标 → ready，桥身份与请求一致
  const bridgeId = crypto.randomUUID();
  ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'r2', bridgeSessionId: bridgeId, workspaceKey: '/tmp/proj-a' } });
  const ready = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-ready');
  assert.equal(ready.payload.bridgeSessionId, bridgeId);
  assert.equal(ready.payload.bridge.kind, 'local');
  assert.equal(ready.payload.bridge.workspaceKey, '/tmp/proj-a');
  assert.ok(hub.service.bridges.size === 1);

  // 上游换代 → 桥全部清理（页面的 session 还开着，会收到 bridge-degraded）
  hub.setUpstream(null);
  hub.service.onUpstreamGenerationChanged();
  const degraded = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'bridge-degraded');
  assert.equal(degraded.payload.bridgeSessionId, bridgeId);
  assert.equal(hub.service.bridges.size, 0);

  ws.close();
  closeHub(hub);
});
