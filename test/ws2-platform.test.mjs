// ws2 平台方法代理（DEV-11）：页面 platform-request → hub → 桌面 platformHandlers → platform-response。
// hub 只做白名单校验与原样转发：白名单外拒绝、requestId 不出 hub、桌面失败如实回传、断线不跨代转发。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { attachWs2Service, PLATFORM_METHODS } from '../hub/ws2-service.mjs';
import { createSubscriptionBroker } from '../hub/subscription-broker.mjs';
import { createWs2Client } from './helpers/ws2-client.mjs';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

function startHub({ upstream }) {
  const server = http.createServer(() => {});
  let currentUpstream = upstream;
  const broker = createSubscriptionBroker({
    getClient: () => currentUpstream?.lease?.client ?? null,
    upstreamClientId: 'client-hub-platform-test',
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const service = attachWs2Service({ server, getUpstream: () => currentUpstream, broker });
      resolve({ server, service, setUpstream: value => { currentUpstream = value; }, port: server.address().port });
    });
  });
}
const closeHub = hub => {
  hub.service.ws2.closeAll('test-end');
  hub.server.closeAllConnections?.();
  hub.server.close();
};
const connectedUpstream = (appRequest) => ({
  lease: { valid: true, client: { getChannel: () => { throw new Error('no upstream channel in this test'); } } },
  desktopAppVersion: '4.1.2', workspacePath: '/tmp/proj-a',
  getClient() { return this.lease.client; }, appRequest,
});

async function openSession(hub) {
  const ticket = hub.service.tickets.issue();
  const ws = createWs2Client(`ws://127.0.0.1:${hub.port}/ws2/terminal?token=${ticket.token}`);
  await ws.open();
  ws.sendJson({ type: 'auth_init', device_sid: 'd_test' });
  await ws.next(m => m.type === 'auth_ack');
  return ws;
}
const platformReply = (ws, requestId) => ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'platform-response' && m.payload.requestId === requestId);

test('平台方法白名单 = 官方 WebRemoteControlPlatformMethodArgsMap 的 8 个键', () => {
  assert.deepEqual([...PLATFORM_METHODS], [
    'isDockerAvailable', 'listWSLDistros', 'listDockerContainers', 'listSSHConfigAliases',
    'createTempTextAttachment', 'loadMcpFromUserDirectory', 'saveMcpToUserDirectory', 'migrateLegacyCommonMcp',
  ]);
});

test('白名单外方法拒绝，且不触达上游', async () => {
  let touched = 0;
  const hub = await startHub({ upstream: connectedUpstream(async () => { touched += 1; return {}; }) });
  const ws = await openSession(hub);
  for (const method of ['eval', 'readFile', '__proto__', 'constructor', undefined]) {
    ws.sendJson({ type: 'data', payload: { zcode_type: 'platform-request', requestId: 'r-' + String(method), method, args: { x: 1 } } });
    const reply = await platformReply(ws, 'r-' + String(method));
    assert.equal(reply.payload.success, false);
    assert.match(reply.payload.error, /not allowed/);
  }
  assert.equal(touched, 0, '白名单外请求不得转发上游');
  ws.close();
  closeHub(hub);
});

test('白名单内原样转发：args 透传、页面 requestId 不出 hub、结果回传', async () => {
  const calls = [];
  const hub = await startHub({ upstream: connectedUpstream(async (payload, responseType) => {
    calls.push({ payload, responseType });
    return { zcode_type: 'platform-response', requestId: 'upstream-generated-id', method: payload.method, success: true, result: { servers: [{ name: 'fixture-mcp' }] } };
  }) });
  const ws = await openSession(hub);
  ws.sendJson({ type: 'data', payload: { zcode_type: 'platform-request', requestId: 'page-req-1', method: 'loadMcpFromUserDirectory', args: { workspacePath: '/tmp/proj-a' } } });
  const reply = await platformReply(ws, 'page-req-1');
  assert.equal(reply.payload.success, true);
  assert.equal(reply.payload.method, 'loadMcpFromUserDirectory');
  assert.deepEqual(reply.payload.result, { servers: [{ name: 'fixture-mcp' }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].responseType, 'platform-response');
  assert.deepEqual(calls[0].payload, { zcode_type: 'platform-request', method: 'loadMcpFromUserDirectory', args: { workspacePath: '/tmp/proj-a' } },
    '转发体不含页面 requestId');
  ws.close();
  closeHub(hub);
});

test('桌面执行失败 / 桌面回 success:false / 上游断线 / 响应方法不符：均如实回传失败', async () => {
  const hub = await startHub({ upstream: connectedUpstream(async payload => {
    if (payload.method === 'listDockerContainers') throw new Error('docker socket unavailable');
    if (payload.method === 'saveMcpToUserDirectory') return { zcode_type: 'platform-response', requestId: 'u', method: payload.method, success: false, error: 'mcp.json 只读' };
    if (payload.method === 'listWSLDistros') return { zcode_type: 'platform-response', requestId: 'u', method: 'isDockerAvailable', success: true, result: true };
    return { zcode_type: 'platform-response', requestId: 'u', method: payload.method, success: true, result: null };
  }) });
  const ws = await openSession(hub);
  const ask = async (requestId, method) => {
    ws.sendJson({ type: 'data', payload: { zcode_type: 'platform-request', requestId, method } });
    return (await platformReply(ws, requestId)).payload;
  };
  assert.deepEqual(await ask('a', 'listDockerContainers'), { zcode_type: 'platform-response', requestId: 'a', method: 'listDockerContainers', success: false, error: 'docker socket unavailable' });
  assert.deepEqual(await ask('b', 'saveMcpToUserDirectory'), { zcode_type: 'platform-response', requestId: 'b', method: 'saveMcpToUserDirectory', success: false, error: 'mcp.json 只读' });
  assert.equal((await ask('c', 'listWSLDistros')).success, false, '响应方法不符不得当成功');
  hub.setUpstream(null);
  const offline = await ask('d', 'listSSHConfigAliases');
  assert.equal(offline.success, false);
  assert.match(offline.error, /upstream disconnected/);
  ws.close();
  closeHub(hub);
});

test('受控栈端到端：页面请求经真实 hub 转发到夹具桌面 platformHandlers 并回传', async () => {
  const stack = await startControlledStack({});
  try {
    const res = await fetch(stack.baseUrl + '/v1/ws-ticket', { headers: { authorization: `Bearer ${stack.tokens.phone}` } }).then(r => r.json());
    const ws = createWs2Client(`ws://127.0.0.1:${new URL(stack.baseUrl).port}/ws2/terminal?token=${encodeURIComponent(res.token)}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'phone-test' });
    await ws.next(m => m.type === 'auth_ack');
    ws.sendJson({ type: 'data', payload: { zcode_type: 'platform-request', requestId: 'p1', method: 'listDockerContainers', args: undefined } });
    const reply = await platformReply(ws, 'p1');
    assert.equal(reply.payload.success, true);
    assert.deepEqual(reply.payload.result, []);
    ws.sendJson({ type: 'data', payload: { zcode_type: 'platform-request', requestId: 'p2', method: 'createTempTextAttachment', args: { text: 'QA 附件内容', filename: 'qa.txt' } } });
    const attachment = await platformReply(ws, 'p2');
    assert.equal(attachment.payload.success, true);
    assert.equal(attachment.payload.result.mimeType, 'text/plain');
    assert.equal(attachment.payload.result.sizeBytes, Buffer.byteLength('QA 附件内容'));
    assert.deepEqual(stack.relay.state.platformRequests.map(r => r.method), ['listDockerContainers', 'createTempTextAttachment']);
    ws.close();
  } finally {
    await stack.stop();
  }
});
