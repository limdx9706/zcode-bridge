// ws2 内存边界行为测试（RVT-06，REV-07/FIX-11）：
//   - 分片累计在收包过程中受限（连续分片不能在拒绝前持续占内存）
//   - 声明长度超限的帧立即拒绝
//   - 发送有 4MiB 预算：慢读者的积压到达上限 → 会话断开（可观察），不无限增长
// 用原始 net socket 构造帧，精确控制分片与读取速度。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import { once } from 'node:events';
import { attachWs2 } from '../hub/ws2.mjs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function startServer({ pairStatus = () => true, onPayload } = {}) {
  const server = http.createServer(() => {});
  const closed = [];
  const ws2 = attachWs2({
    server,
    path: '/ws2/terminal',
    takeTicket: () => true,
    pairStatus,
    onPayload: (payload, session) => { onPayload?.(payload, session); },
    onClosed: (session, reason) => closed.push(reason),
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, ws2, port: server.address().port, closed }));
  });
}

/** 原始 WebSocket 客户端：可暂停读取（制造慢读者），可发任意帧。 */
async function rawWs(port, { autoRead = true } = {}) {
  const key = crypto.randomBytes(16).toString('base64');
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write(
    `GET /ws2/terminal?token=x HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  // 握手读：\r\n\r\n 之后的字节属于 WebSocket 流，必须保留进解析缓冲（TCP 会合包）。
  let header = Buffer.alloc(0);
  let buffer = Buffer.alloc(0);
  for (;;) {
    const [chunk] = await once(socket, 'data');
    header = Buffer.concat([header, chunk]);
    const idx = header.indexOf('\r\n\r\n');
    if (idx < 0) continue;
    const headText = header.subarray(0, idx).toString('latin1');
    buffer = Buffer.from(header.subarray(idx + 4));
    header = headText;
    break;
  }
  assert.ok(header.includes('101'), '应完成握手');
  if (!autoRead) socket.pause();

  const clientMaskFrame = (opcode, payload) => {
    const mask = crypto.randomBytes(4);
    const header1 = Buffer.from([0x80 | opcode]);
    let lenByte;
    let ext = Buffer.alloc(0);
    if (payload.length < 126) lenByte = 0x80 | payload.length;
    else if (payload.length < 65536) { lenByte = 0x80 | 126; ext = Buffer.alloc(2); ext.writeUInt16BE(payload.length, 0); }
    else { lenByte = 0x80 | 127; ext = Buffer.alloc(8); ext.writeBigUInt64BE(BigInt(payload.length), 0); }
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
    return Buffer.concat([header1, lenByte !== undefined ? Buffer.from([lenByte]) : Buffer.alloc(0), ext, mask, masked]);
  };

  const messages = [];
  const readLoop = () => {
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      const len0 = buffer[1] & 0x7f;
      let offset = 2;
      let length = len0;
      if (len0 === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (len0 === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      if (buffer.length < offset + length) return;
      const text = buffer.subarray(offset, offset + length).toString('utf8');
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x9 || opcode === 0xA) continue; // ping/pong
      try { messages.push(JSON.parse(text)); } catch { messages.push({ raw: text }); }
    }
  };
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]); readLoop();
  });
  socket.on('error', () => { /* 预期场景：服务端断开后残留写触发 EPIPE，吞掉即可 */ });

  return {
    socket,
    messages,
    sendFrame: (opcode, payload) => socket.write(clientMaskFrame(opcode, payload)),
    sendJson: obj => socket.write(clientMaskFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'))),
    /** 发送一个分片序列（FIN 由最后一片携带；长度按 126/127 扩展编码） */
    sendFragments: pieces => {
      pieces.forEach((piece, index) => {
        const opcode = index === 0 ? 0x1 : 0x0;
        const fin = index === pieces.length - 1 ? 0x80 : 0x00;
        const mask = crypto.randomBytes(4);
        const masked = Buffer.from(piece);
        for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
        let head;
        if (masked.length < 126) head = Buffer.from([fin | opcode, 0x80 | masked.length]);
        else if (masked.length < 65536) {
          head = Buffer.alloc(4); head[0] = fin | opcode; head[1] = 0x80 | 126; head.writeUInt16BE(masked.length, 2);
        } else {
          head = Buffer.alloc(10); head[0] = fin | opcode; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(masked.length), 2);
        }
        socket.write(Buffer.concat([head, mask, masked]));
      });
    },
    resume: () => socket.resume(),
    destroy: () => socket.destroy(),
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('RVT-06：声明长度超限（>1MiB）立即 1009，不等收完', async () => {
  const { server, port, closed } = await startServer();
  const ws = await rawWs(port);
  ws.sendJson({ type: 'auth_init', device_sid: 'd_b' });
  await sleep(100);

  // 声明 2MiB 长度的 127 格式帧（头之后不发 body 也必须被拒）
  const header = Buffer.alloc(10);
  header[0] = 0x81; header[1] = 127;
  header.writeBigUInt64BE(BigInt(2 * 1024 * 1024), 2);
  ws.socket.write(header);
  await sleep(400);
  assert.ok(closed.some(r => r.includes('1009')), '应立即 1009 关闭');
  ws.destroy();
  server.closeAllConnections?.();
  server.close();
});

test('RVT-06：连续分片累计 >1MiB 在收包过程中拒绝', async () => {
  const { server, port, closed } = await startServer();
  const ws = await rawWs(port);
  ws.sendJson({ type: 'auth_init', device_sid: 'd_f' });
  await sleep(100);

  const piece = Buffer.alloc(200 * 1024, 0x61); // 200KB × 8 = 1.6MB 分片累计
  const pieces = Array.from({ length: 8 }, () => piece);
  ws.sendFragments(pieces);
  await sleep(600);
  assert.ok(closed.some(r => r.includes('1009')), '分片累计超限应在收包过程中 1009');
  ws.destroy();
  server.closeAllConnections?.();
  server.close();
});

test('RVT-06：慢读者背压——服务端发送积压达预算 → 会话断开（有界、可观察）', async () => {
  const big = { zcode_type: 'rpc-frame', bridgeSessionId: 'bs', seq: 1, dataBase64: 'A'.repeat(700 * 1024) };
  let pushFn = null;
  const { server, port, closed } = await startServer({
    onPayload: (payload, session) => { pushFn = () => session.push(big); },
  });
  const ws = await rawWs(port, { autoRead: false }); // 客户端暂停读取：制造慢读者
  ws.sendJson({ type: 'auth_init', device_sid: 'd_slow' });
  // 暂停的 socket 也需要手动读出握手后的少量字节让 auth 走通：直接放行 1 秒再暂停
  ws.resume();
  await sleep(300);
  // 先发一条 data（触发 onPayload 捕获 session），再暂停制造背压
  ws.sendJson({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'warm' } });
  await sleep(200);
  ws.socket.pause();
  await sleep(50);

  assert.ok(pushFn, '服务端应已收到 data');
  // 持续推送大帧：socket 待写 + 队列超 4MiB 预算后必须断开
  let torn = false;
  for (let i = 0; i < 40 && !torn; i += 1) {
    pushFn?.();
    await sleep(30);
    torn = closed.length > 0;
  }
  assert.ok(torn, `发送预算超限应 teardown 会话（closed=${JSON.stringify(closed)}）`);
  assert.ok(closed.some(r => /overflow|drain timeout|socket/.test(r)), `关闭原因应可观察：${JSON.stringify(closed)}`);
  ws.destroy();
  server.closeAllConnections?.();
  server.close();
});

test('RVT-06：正常读者不受背压影响（预算内全量送达）', async () => {
  const frames = [];
  const { server, port } = await startServer({
    onPayload: (payload, session) => {
      for (let i = 0; i < 10; i += 1) session.push({ zcode_type: 'rpc-frame', bridgeSessionId: 'bs', seq: i, dataBase64: 'B'.repeat(64 * 1024) });
    },
  });
  const ws = await rawWs(port);
  ws.sendJson({ type: 'auth_init', device_sid: 'd_ok' });
  await sleep(100);
  ws.sendJson({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'x' } });
  await sleep(1500);
  const dataFrames = ws.messages.filter(m => m.type === 'data' && m.payload?.zcode_type === 'rpc-frame');
  assert.equal(dataFrames.length, 10, `正常读者应收满 10 帧，实得 ${dataFrames.length}`);
  ws.destroy();
  server.closeAllConnections?.();
  server.close();
});
