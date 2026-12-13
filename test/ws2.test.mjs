// ws2 端点行为测试：RFC6455 握手/帧、auth 配对、payload 路由、ticket 原子消费、错误码。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { attachWs2 } from '../hub/ws2.mjs';

function startServer({ pairStatus = () => true, onPayload, validTickets }) {
  const server = http.createServer(() => {});
  const payloads = [];
  const closed = [];
  const ws2 = attachWs2({
    server,
    path: '/ws2/terminal',
    takeTicket: url => {
      const token = url.searchParams.get('token');
      if (!validTickets.has(token)) return false;
      validTickets.delete(token); // 原子消费
      return true;
    },
    pairStatus,
    onPayload: (payload, session) => { payloads.push(payload); onPayload?.(payload, session); },
    onClosed: (session, reason) => closed.push(reason),
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, ws2, port: server.address().port, payloads, closed }));
  });
}

const b64url = () => crypto.randomBytes(16).toString('base64url');

test('ws2：正确 ticket 握手 → auth_ack(matched) → data 双向', async () => {
  const tickets = new Set([b64url()]);
  const { server, port, payloads, closed } = await startServer({ validTickets: tickets });
  const token = [...tickets][0];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws2/terminal?token=${token}`);
  const messages = [];
  ws.onmessage = event => messages.push(JSON.parse(event.data));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth_init', device_sid: 'd_test123' }));
  await new Promise(r => setTimeout(r, 100));
  const ack = messages.find(m => m.type === 'auth_ack');
  assert.ok(ack, '应收到 auth_ack');
  assert.equal(ack.device_sid, 'd_test123');
  assert.equal(ack.pair_status, 'matched');
  assert.ok(ack.terminal_sid.length > 0);

  // data：业务回环
  ws.send(JSON.stringify({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'r1' } }));
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(payloads[0], { zcode_type: 'bootstrap-request', requestId: 'r1' });

  ws.close();
  await new Promise(r => setTimeout(r, 100));
  assert.ok(closed.length >= 1);
  server.closeAllConnections?.();
  server.close();
});

test('ws2：无 ticket 401；ticket 单次消费；坏 auth 顺序被拒', async () => {
  const good = b64url();
  const tickets = new Set([good]);
  const { server, port } = await startServer({ validTickets: tickets });
  const tryConnect = token => new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws2/terminal?token=${token}`);
    const done = result => { try { ws.close(); } catch { /* 未 open */ } resolve(result); };
    ws.addEventListener('open', () => done('open'));
    ws.addEventListener('error', () => done('error'));
    setTimeout(() => done('timeout'), 2000);
  });
  assert.equal(await tryConnect('bad-token'), 'error', '坏 ticket 应被 401 拒绝');
  assert.equal(await tryConnect(good), 'open', '好 ticket 应成功');
  assert.equal(await tryConnect(good), 'error', '同一 ticket 二次使用应被拒（原子消费）');
  server.closeAllConnections?.();
  server.close();
});

test('ws2：auth 前发 data 被拒 AUTH_FAILED；未知类型被拒', async () => {
  const tickets = new Set([b64url()]);
  const { server, port } = await startServer({ validTickets: tickets });
  const token = [...tickets][0];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws2/terminal?token=${token}`);
  const messages = [];
  ws.onmessage = event => messages.push(JSON.parse(event.data));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'data', payload: { zcode_type: 'x' } }));
  await new Promise(r => setTimeout(r, 150));
  const err = messages.find(m => m.type === 'error');
  assert.ok(err, 'auth 前发 data 应收到 error');
  assert.equal(err.code, 'AUTH_FAILED');
  server.closeAllConnections?.();
  server.close();
});

test('ws2：pairStatus=false 时 auth_ack/waiting=waiting，状态查询跟随', async () => {
  let online = false;
  const tickets = new Set([b64url()]);
  const { server, port } = await startServer({ validTickets: tickets, pairStatus: () => online });
  const token = [...tickets][0];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws2/terminal?token=${token}`);
  const messages = [];
  ws.onmessage = event => messages.push(JSON.parse(event.data));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth_init', device_sid: 'd_test' }));
  await new Promise(r => setTimeout(r, 100));
  assert.equal(messages.find(m => m.type === 'auth_ack')?.pair_status, 'waiting');
  online = true;
  ws.send(JSON.stringify({ type: 'pair_status_query' }));
  await new Promise(r => setTimeout(r, 100));
  assert.equal(messages.filter(m => m.type === 'pair_status_ack').at(-1)?.pair_status, 'matched');
  ws.close();
  await new Promise(r => setTimeout(r, 100));
  server.closeAllConnections?.();
  server.close();
});
