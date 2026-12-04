// ws2 下游端点：向候选手机页面提供官方 relay-v2 兼容的 WebSocket 服务端。
// 规范：官方 docs/web-remote-control/relay-v2-pairing.md（HTTP/WS 契约、心跳、KICKED 语义）。
// 本模块只做三件事：RFC6455 传输、ws2 配对状态机、payload 分发；业务全部回调给传入的 handlers。
// 帧校验按契约：只收 JSON 文本、单消息 ≤1MiB、时间戳为 Unix 秒。
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS2_MESSAGE = 1024 * 1024;
// REV-07/FIX-11：接收侧分片累计与解析缓冲、发送侧待写预算的硬边界。
const MAX_FRAGMENT_BYTES = 1024 * 1024;      // 单条消息分片累计上限（与消息上限一致）
const MAX_PARSE_BUFFER = 2 * 1024 * 1024;    // 无完整帧时解析缓冲上限
const SEND_BUFFER_SOFT_LIMIT = 4 * 1024 * 1024; // 单会话待发送预算（socket.bufSize + 队列）
const SEND_DRAIN_TIMEOUT_MS = 30_000;        // 背压无进展超时
const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_STALE_MS = 45_000;

const log = (...parts) => process.stderr.write(`[ws2] ${parts.join(' ')}\n`);

// ---------- RFC6455 最小实现（文本帧 + ping/pong/close，无扩展压缩） ----------

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode; header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode; header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendClose(socket, code = 1000) {
  try {
    socket.write(encodeFrame(0x8, Buffer.from([code >> 8, code & 0xff])));
  } catch { /* 已断开 */ }
  // 服务端 close 后等客户端回帧或直接断；给个宽限避免半开
  setTimeout(() => socket.destroy(), 2000).unref?.();
}

/** 逐帧解析器：处理掩码、分片、控制帧；只放行文本数据。
 *  内存边界（REV-07）：声明长度超限立即拒绝；分片累计超限拒绝；解析缓冲超限拒绝。
 *  全部在收包过程中生效，不给"先收完再拒"留持续占内存的空间。 */
function createFrameParser({ onDataText, onPing, onPong, onClose }) {
  let buffer = Buffer.alloc(0);
  let fragments = null; // {chunks, bytes, opcode}
  const dropAndFail = (code, reason) => {
    buffer = Buffer.alloc(0);
    fragments = null;
    onClose(code, reason);
  };
  return function parse(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_PARSE_BUFFER) { dropAndFail(1009, 'parse buffer overflow'); return; }
    for (;;) {
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < offset + 2) return;
        length = buffer.readUInt16BE(offset); offset += 2;
      } else if (length === 127) {
        if (buffer.length < offset + 8) return;
        const big = buffer.readBigUInt64BE(offset); offset += 8;
        if (big > BigInt(MAX_WS2_MESSAGE)) { dropAndFail(1009, 'frame too large'); return; }
        length = Number(big);
      }
      // 契约：单消息 ≤1MiB；声明超限的帧直接拒绝（控制帧本就 ≤125B）
      if (length > MAX_WS2_MESSAGE) { dropAndFail(1009, 'frame too large'); return; }
      let mask = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        mask = buffer.subarray(offset, offset + 4); offset += 4;
      }
      if (buffer.length < offset + length) return;
      let payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      if (mask) {
        payload = Buffer.from(payload); // 解掩码需要副本
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      }
      if (opcode === 0x8) { // close
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        onClose(code, 'peer close');
        return;
      }
      if (opcode === 0x9) { onPing?.(payload); continue; }
      if (opcode === 0xA) { onPong?.(payload); continue; }
      if (opcode === 0x1 || opcode === 0x0) {
        if (opcode === 0x1) {
          if (fin) {
            onDataText(payload);
            continue;
          }
          fragments = { chunks: [payload], bytes: payload.length };
          if (fragments.bytes > MAX_FRAGMENT_BYTES) { dropAndFail(1009, 'fragment overflow'); return; }
          continue;
        }
        if (!fragments) { dropAndFail(1002, 'unexpected continuation'); return; }
        fragments.chunks.push(payload);
        fragments.bytes += payload.length;
        // 分片收包过程中即限制总量，不让无限分片在拒绝前持续占用内存
        if (fragments.bytes > MAX_FRAGMENT_BYTES) { dropAndFail(1009, 'fragment overflow'); return; }
        if (fin) {
          const whole = Buffer.concat(fragments.chunks);
          fragments = null;
          onDataText(whole);
        }
        continue;
      }
      dropAndFail(1002, `unsupported opcode ${opcode}`);
      return;
    }
  };
}

// ---------- ws2 会话 ----------

const nowSeconds = () => Math.floor(Date.now() / 1000);

class Ws2Session {
  #queue = [];
  #queueBytes = 0;
  #drainTimer = null;
  constructor({ socket, terminalSid, handlers, ticket = null }) {
    this.socket = socket;
    this.terminalSid = terminalSid;
    this.ticket = ticket; // takeTicket 的返回值：{ ref } = 该连接绑定的目标
    this.handlers = handlers; // {getPairStatus, onPayload, onClosed}
    this.authenticated = false;
    this.lastSeen = Date.now();
    this.parser = createFrameParser({
      onDataText: text => this.#onText(text),
      onPing: payload => { try { socket.write(encodeFrame(0xA, payload)); } catch { /* 断开由 close 处理 */ } },
      onPong: () => {},
      onClose: (code, reason) => this.teardown(`socket-close ${code} ${reason}`),
    });
    socket.on('data', chunk => this.parser(chunk));
    socket.on('error', () => this.teardown('socket-error'));
    socket.on('close', () => this.teardown('socket-closed'));
    this.authTimer = setTimeout(() => {
      if (!this.authenticated) this.fail('AUTH_FAILED', 'auth timeout');
    }, AUTH_TIMEOUT_MS);
    this.authTimer.unref?.();
    this.staleTimer = setInterval(() => {
      if (Date.now() - this.lastSeen > HEARTBEAT_STALE_MS) this.fail('INTERNAL', 'heartbeat stale');
    }, 5000);
    this.staleTimer.unref?.();
    // 服务端级 RFC ping 保活（可选层，与业务心跳无关）
    this.pingTimer = setInterval(() => {
      try { socket.write(encodeFrame(0x9, Buffer.alloc(0))); } catch { /* 断开由 close 处理 */ }
    }, 30_000);
    this.pingTimer.unref?.();
  }

  #onText(buffer) {
    this.lastSeen = Date.now();
    if (buffer.length > MAX_WS2_MESSAGE) { this.fail('WRONG_PARAM', 'message too large'); return; }
    let message;
    try { message = JSON.parse(buffer.toString('utf8')); } catch { this.fail('WRONG_PARAM', 'invalid json'); return; }
    if (!message || typeof message !== 'object') { this.fail('WRONG_PARAM', 'invalid message'); return; }
    switch (message.type) {
      case 'auth_init': {
        if (this.authenticated) { this.fail('WRONG_PARAM', 'duplicate auth'); return; }
        const sid = message.device_sid;
        if (typeof sid !== 'string' || !sid.trim() || Buffer.byteLength(sid) > 128) { this.fail('WRONG_PARAM', 'bad device_sid'); return; }
        // ticket 已在 Upgrade 前原子消费，不重复校验
        this.authenticated = true;
        clearTimeout(this.authTimer);
        this.deviceSid = sid;
        this.send({ type: 'auth_ack', device_sid: sid, terminal_sid: this.terminalSid, pair_status: this.handlers.getPairStatus(), server_ts: nowSeconds() });
        return;
      }
      case 'pair_status_query': {
        if (!this.authenticated) { this.fail('AUTH_FAILED', 'query before auth'); return; }
        this.send({ type: 'pair_status_ack', terminal_sid: this.terminalSid, pair_status: this.handlers.getPairStatus(), server_ts: nowSeconds() });
        return;
      }
      case 'data': {
        if (!this.authenticated) { this.fail('AUTH_FAILED', 'data before auth'); return; }
        const payload = message.payload;
        if (!payload || typeof payload !== 'object') { this.fail('WRONG_PARAM', 'bad payload'); return; }
        if (typeof message.client_ts === 'number' && (!Number.isInteger(message.client_ts) || message.client_ts > 253402300799)) { this.fail('WRONG_PARAM', 'bad client_ts'); return; }
        this.handlers.onPayload(payload, this);
        return;
      }
      default:
        this.fail('WRONG_PARAM', `unknown type ${message.type}`);
    }
  }

  send(message) {
    const text = JSON.stringify({ ...message, server_ts: nowSeconds() });
    if (Buffer.byteLength(text) > MAX_WS2_MESSAGE) { log('outbound frame too large, dropped'); return false; }
    return this.#write(encodeFrame(0x1, Buffer.from(text, 'utf8')));
  }

  /** 最终序列化字节计量（REV-07 尾）：与 send 同一形状（含 server_ts），网关计量用它。 */
  measureDataFrame(payload) {
    return Buffer.byteLength(JSON.stringify({ type: 'data', payload, server_ts: nowSeconds() }));
  }

  /**
   * 带背压边界的写出（REV-07/FIX-11）：
   *   - 预算 = socket 待写字节 + 本地队列 ≤ 4MiB；超限判定为页面不可读 → 断开（可观察、有界），
   *     页面重连后走快照恢复，不静默丢交互决定或命令结果；
   *   - socket.write 返回 false 时挂起等 'drain'；30s 无进展按背压超时断开；
   *   - 队列保序；慢手机的积压不会在共享 hub 进程里无限增长。
   */
  #write(frame) {
    if (this.tornDown || this.socket.destroyed || this.socket.writableEnded) return false;
    const pending = (this.socket.writableLength ?? 0) + this.#queueBytes;
    if (pending + frame.length > SEND_BUFFER_SOFT_LIMIT) {
      this.fail('INTERNAL', 'send buffer overflow');
      return false;
    }
    if (this.#drainTimer) {
      this.#queue.push(frame);
      this.#queueBytes += frame.length;
      return true;
    }
    try {
      if (this.socket.write(frame)) return true;
    } catch {
      this.teardown('socket-write-failed');
      return false;
    }
    this.#armDrain();
    return true;
  }

  #armDrain() {
    if (this.#drainTimer || this.tornDown) return;
    this.#drainTimer = setTimeout(() => {
      this.fail('INTERNAL', 'send drain timeout');
    }, SEND_DRAIN_TIMEOUT_MS);
    this.#drainTimer.unref?.();
    const onDrain = () => {
      if (!this.#drainTimer) return;
      clearTimeout(this.#drainTimer);
      this.#drainTimer = null;
      while (this.#queue.length && !this.tornDown) {
        const next = this.#queue.shift();
        this.#queueBytes -= next.length;
        let ok;
        try { ok = this.socket.write(next); } catch { this.teardown('socket-write-failed'); return; }
        if (!ok) { this.#armDrain(); return; }
      }
    };
    this.socket.once('drain', onDrain);
  }

  sendPayload(payload) {
    return this.send({ type: 'data', payload });
  }

  /** 业务层事件（如 workspace-list-updated / rpc-frame）走这里。 */
  push(payload) {
    return this.sendPayload(payload);
  }

  fail(code, message) {
    this.send({ type: 'error', code, message });
    this.closeSocket(code === 'AUTH_FAILED' ? 4001 : 4002, message);
    this.teardown(`fail ${code}`);
  }

  closeSocket(code = 1000, reason = '') {
    sendClose(this.socket, code);
    this.teardown(`close ${code} ${reason}`);
  }

  teardown(reason) {
    if (this.tornDown) return;
    this.tornDown = true;
    clearTimeout(this.authTimer);
    clearInterval(this.staleTimer);
    clearInterval(this.pingTimer);
    if (this.#drainTimer) { clearTimeout(this.#drainTimer); this.#drainTimer = null; }
    this.#queue.length = 0;
    this.#queueBytes = 0;
    try { this.socket.destroy(); } catch { /* 已断开 */ }
    log(`session ${this.terminalSid.slice(0, 8)} teardown: ${reason}`);
    this.handlers.onClosed?.(reason);
  }
}

// ---------- 对外入口 ----------

/**
 * 挂载 ws2 端点。
 * options:
 *   server        http.Server
 *   path          匹配的 upgrade 路径（默认 /ws2/terminal）
 *   takeTicket(query) -> truthy   校验并消费一次性 ticket（Upgrade 前调用）；返回值挂在 session.ticket
 *                                 （ws2-service 用它携带 ticket 绑定的目标 ref，DEV-04）
 *   pairStatus(session) -> boolean
 *   onPayload(payload, session)    业务分发
 *   onClosed(session, reason)
 */
export function attachWs2(options) {
  const { server, path = '/ws2/terminal', takeTicket, pairStatus, onPayload, onClosed } = options;
  const sessions = new Set();
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://hub');
    if (url.pathname !== path) { socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return;
    }
    const ticket = takeTicket(url);
    if (!ticket) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
    }
    // 拒绝压缩扩展（契约未含；保持帧语义简单）
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
      '\r\n',
    );
    const terminalSid = 'term_' + crypto.randomUUID();
    const session = new Ws2Session({
      socket,
      terminalSid,
      ticket,
      handlers: {
        getPairStatus: () => (pairStatus(session) ? 'matched' : 'waiting'),
        onPayload: (payload, s) => onPayload(payload, s),
        onClosed: reason => { sessions.delete(session); onClosed?.(session, reason); },
      },
    });
    if (head?.length) session.parser(head);
    sessions.add(session);
    log(`new session ${terminalSid.slice(0, 8)} from ${req.socket?.remoteAddress ?? '?'}`);
  });
  return {
    sessions,
    broadcast: payload => { for (const s of sessions) if (s.authenticated) s.push(payload); },
    closeAll: reason => { for (const s of [...sessions]) s.closeSocket(1001, reason); },
  };
}
