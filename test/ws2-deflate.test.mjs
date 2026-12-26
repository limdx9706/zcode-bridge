// ws2 permessage-deflate（RFC 7692）：协商、双向压缩帧、解压上限、未协商连接不受影响。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { attachWs2, negotiatePerMessageDeflate } from '../hub/ws2.mjs';

const TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

function startServer({ onPayload } = {}) {
  const server = http.createServer(() => {});
  const payloads = [];
  let ticket = crypto.randomBytes(16).toString('base64url');
  const ws2 = attachWs2({
    server,
    path: '/ws2/terminal',
    takeTicket: url => (url.searchParams.get('token') === ticket ? ((ticket = ''), true) : false),
    pairStatus: () => true,
    onPayload: (payload, session) => { payloads.push(payload); onPayload?.(payload, session); },
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, ws2, port: server.address().port, payloads, ticket: () => ticket }));
  });
}

/** 最小 RFC6455 客户端：能提议扩展、发压缩/未压缩的掩码文本帧（≤64KB）、读服务端帧。 */
function rawClient(port, { token, header }) {
  const socket = net.connect(port, '127.0.0.1');
  const key = crypto.randomBytes(16).toString('base64');
  const frames = [];
  let buffer = Buffer.alloc(0);
  let handshake = null;
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!handshake) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      handshake = buffer.subarray(0, end).toString('utf8');
      buffer = buffer.subarray(end + 4);
    }
    for (;;) {
      if (buffer.length < 2) return;
      const rsv1 = (buffer[0] & 0x40) !== 0;
      const opcode = buffer[0] & 0x0f;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      if (buffer.length < offset + length) return;
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x1) frames.push({ rsv1, payload: Buffer.from(payload) });
      else if (opcode === 0x8) frames.push({ close: true, code: payload.length >= 2 ? payload.readUInt16BE(0) : null });
    }
  });
  const writeFrame = (payload, { rsv1 = false } = {}) => {
    const mask = crypto.randomBytes(4);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
    let header;
    if (masked.length < 126) header = Buffer.from([0x80 | (rsv1 ? 0x40 : 0) | 0x1, 0x80 | masked.length]);
    else { header = Buffer.alloc(4); header[0] = 0x80 | (rsv1 ? 0x40 : 0) | 0x1; header[1] = 0x80 | 126; header.writeUInt16BE(masked.length, 2); }
    socket.write(Buffer.concat([header, mask, masked]));
  };
  const sendText = text => writeFrame(Buffer.from(text, 'utf8'));
  /** 按浏览器的方式压缩一条消息：独立 deflate 流 + Z_SYNC_FLUSH（尾部 00 00 ff ff），withTail=false 去掉尾。 */
  const sendCompressed = (text, { withTail = true } = {}) => new Promise((resolve, reject) => {
    const stream = zlib.createDeflateRaw({ level: 6 });
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.write(Buffer.from(text, 'utf8'));
    stream.flush(zlib.constants.Z_SYNC_FLUSH, error => {
      if (error) { reject(error); return; }
      const output = Buffer.concat(chunks);
      const body = withTail ? output : output.subarray(0, output.length - 4);
      writeFrame(body, { rsv1: true });
      resolve();
    });
  });
  const ready = new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.write(
        `GET /ws2/terminal?token=${token} HTTP/1.1\r\nHost: hub\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
        `Sec-WebSocket-Extensions: ${header ?? ''}\r\n\r\n`,
      );
      const wait = () => (handshake ? resolve() : setTimeout(wait, 10));
      wait();
    });
  });
  return { socket, frames, sendText, sendCompressed, ready, handshake: () => handshake };
}

const until = async (predicate, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  assert.ok(predicate(), '条件在时限内未满足');
};
// 服务端的压缩帧以 Z_SYNC_FLUSH 收尾且不带尾（业界通用形态）：解码时补尾 + 空的最终存储块
const FINAL_BLOCK = Buffer.from([0x01, 0x00, 0x00, 0xff, 0xff]);
const decode = frame => (frame.rsv1 ? zlib.inflateRawSync(Buffer.concat([frame.payload, TAIL, FINAL_BLOCK])) : frame.payload).toString('utf8');
const endsWithTail = payload => payload.length >= 4 && payload.subarray(payload.length - 4).equals(TAIL);
const OFFER = 'permessage-deflate; client_max_window_bits';

test('协商：Chrome 提议 → 双向不接管上下文；窗口位取值回显；关闭开关 / 无提议 → null', () => {
  const chrome = negotiatePerMessageDeflate(OFFER);
  assert.equal(chrome.response, 'permessage-deflate; server_no_context_takeover; client_no_context_takeover',
    '裸 client_max_window_bits 不得回显（Chrome 要求响应里该参数必须带值）');
  assert.equal(chrome.serverWindowBits, 15);
  const limited = negotiatePerMessageDeflate('permessage-deflate; client_max_window_bits=10; server_max_window_bits=12');
  assert.equal(limited.response, 'permessage-deflate; server_no_context_takeover; client_no_context_takeover; server_max_window_bits=12');
  assert.equal(limited.serverWindowBits, 12);
  assert.equal(negotiatePerMessageDeflate(undefined), null);
  assert.equal(negotiatePerMessageDeflate('x-webkit-deflate-frame'), null);
  assert.equal(negotiatePerMessageDeflate('permessage-deflate', { enabled: false }), null);
});

test('客户端 → 服务端：压缩帧可读（缺尾补尾 / 带尾均收），与未压缩消息按到达顺序处理', async () => {
  const { server, port, payloads, ticket } = await startServer();
  let client = null;
  try {
    client = rawClient(port, { token: ticket(), header: OFFER });
    await client.ready;
    assert.match(client.handshake(), /^HTTP\/1\.1 101/);
    assert.match(client.handshake(), /Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover$/im);
    await client.sendCompressed(JSON.stringify({ type: 'auth_init', device_sid: 'd_test123' }));
    await until(() => client.frames.length >= 1);
    assert.equal(JSON.parse(decode(client.frames[0])).type, 'auth_ack');

    const big = { type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'r1', note: 'x'.repeat(40000) } };
    await client.sendCompressed(JSON.stringify(big), { withTail: false });                         // 缺尾
    client.sendText(JSON.stringify({ type: 'data', payload: { zcode_type: 'workspace-list-request', requestId: 'r2' } }));
    await client.sendCompressed(JSON.stringify({ type: 'data', payload: { zcode_type: 'platform-request', requestId: 'r3', body: 'p'.repeat(9000) } })); // 带尾
    await until(() => payloads.length >= 3);
    assert.deepEqual(payloads.map(p => p.zcode_type), ['bootstrap-request', 'workspace-list-request', 'platform-request']);
    assert.equal(payloads[0].note.length, 40000);
    assert.equal(payloads[2].body.length, 9000);
  } finally {
    client?.socket.destroy();
    server.closeAllConnections?.();
    server.close();
  }
});

test('服务端 → 客户端：大消息为压缩帧（可解压回原文且显著变小），小消息可不压缩，推送顺序不变', async () => {
  let session = null;
  const { server, port, ticket } = await startServer({ onPayload: (_payload, s) => { session = s; } });
  let client = null;
  try {
    client = rawClient(port, { token: ticket(), header: OFFER });
    await client.ready;
    await client.sendCompressed(JSON.stringify({ type: 'auth_init', device_sid: 'd_test123' }));
    await until(() => client.frames.length >= 1);
    client.sendText(JSON.stringify({ type: 'data', payload: { n: 1 } }));
    await until(() => session !== null);

    const bigText = 'y'.repeat(60000);
    session.push({ zcode_type: 'frame-a', text: bigText });
    session.push({ zcode_type: 'frame-b', small: true });
    session.push({ zcode_type: 'frame-c', text: bigText });
    await until(() => client.frames.length >= 4);
    const body = frame => JSON.parse(decode(frame)).payload;
    assert.deepEqual(client.frames.slice(1).map(frame => body(frame).zcode_type), ['frame-a', 'frame-b', 'frame-c']);
    assert.equal(client.frames[1].rsv1, true, '大消息应压缩');
    assert.equal(client.frames[2].rsv1, false, '小型消息保序直发');
    assert.equal(endsWithTail(client.frames[1].payload), false, '线上形态：Z_SYNC_FLUSH 的 4 字节尾已去掉（带尾的帧会让 Node 内置 WebSocket 客户端丢下一条消息）');
    assert.ok(client.frames[1].payload.length < bigText.length / 20, `压缩后应显著变小（${client.frames[1].payload.length}B）`);
    assert.equal(body(client.frames[1]).text.length, 60000);
    assert.equal(body(client.frames[3]).text.length, 60000);
  } finally {
    client?.socket.destroy();
    server.closeAllConnections?.();
    server.close();
  }
});

test('解压上限：解压后超过单消息上限（1MiB）的压缩消息被拒绝，不进入业务层', async () => {
  const { server, port, payloads, ticket } = await startServer();
  let client = null;
  try {
    client = rawClient(port, { token: ticket(), header: OFFER });
    await client.ready;
    await client.sendCompressed(JSON.stringify({ type: 'auth_init', device_sid: 'd_test123' }));
    await until(() => client.frames.length >= 1);
    // 2MiB 的可压缩内容：压缩后只有约 2KB
    await client.sendCompressed(JSON.stringify({ type: 'data', payload: { zcode_type: 'x', pad: 'z'.repeat(2 * 1024 * 1024) } }));
    await until(() => client.frames.some(frame => frame.close));
    const error = client.frames.filter(frame => frame.payload).map(frame => decode(frame)).find(text => /"type":"error"/.test(text));
    assert.ok(error, '应收到 error 帧（close 之前）');
    assert.equal(JSON.parse(error).code, 'WRONG_PARAM');
    assert.ok(client.frames.findIndex(frame => frame.payload) < client.frames.findIndex(frame => frame.close), 'error 帧先于 close 帧');
    assert.equal(payloads.length, 0, '越界的解压消息不得进入业务层');
  } finally {
    client?.socket.destroy();
    server.closeAllConnections?.();
    server.close();
  }
});

test('未提议扩展的连接：握手不带 Sec-WebSocket-Extensions，帧不压缩（原行为）', async () => {
  const { server, port, ticket } = await startServer();
  let client = null;
  try {
    client = rawClient(port, { token: ticket(), header: '' });
    await client.ready;
    assert.doesNotMatch(client.handshake(), /sec-websocket-extensions/i);
    client.sendText(JSON.stringify({ type: 'auth_init', device_sid: 'd_test123' }));
    await until(() => client.frames.length >= 1);
    assert.equal(client.frames[0].rsv1, false);
    assert.equal(JSON.parse(client.frames[0].payload.toString('utf8')).type, 'auth_ack');
  } finally {
    client?.socket.destroy();
    server.closeAllConnections?.();
    server.close();
  }
});
