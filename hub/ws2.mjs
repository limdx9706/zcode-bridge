// ws2 下游端点：向候选手机页面提供官方 relay-v2 兼容的 WebSocket 服务端。
// 规范：官方 docs/web-remote-control/relay-v2-pairing.md（HTTP/WS 契约、心跳、KICKED 语义）。
// 本模块只做三件事：RFC6455 传输、ws2 配对状态机、payload 分发；业务全部回调给传入的 handlers。
// 帧校验按契约：只收 JSON 文本、单消息 ≤1MiB、时间戳为 Unix 秒。
// permessage-deflate（RFC 7692，2026-12-08）：rpc-frame 是 base64(JSON) 文本，可压缩 5～6 倍；hub 的出口带宽
// 有限（实测 ≈400KB/s），不压缩时一次导航 hub→页面 6.5MB、光传输就 16s。浏览器 WebSocket 自动协商，
// 官方中继同样协商压缩。两个方向都不做上下文接管（实测接管只再省 2%，却要每连接常驻压缩状态机）。
// 线上形态取业界通用写法（ws 库同款）：每条消息一个 deflate 流、以 Z_SYNC_FLUSH 收尾并去掉 4 字节尾——
// 实测 Node 内置 WebSocket 客户端对"带终块"或"保留尾"的帧会丢第二条消息，只有这一种形态三种参数组合全部正常。
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS2_MESSAGE = 1024 * 1024;
// REV-07/FIX-11：接收侧分片累计与解析缓冲、发送侧待写预算的硬边界。
const MAX_FRAGMENT_BYTES = 1024 * 1024;      // 单条消息分片累计上限（与消息上限一致）
const MAX_PARSE_BUFFER = 2 * 1024 * 1024;    // 无完整帧时解析缓冲上限
const SEND_BUFFER_SOFT_LIMIT = 4 * 1024 * 1024; // 单会话待发送预算（socket.bufSize + 队列）
const SEND_DRAIN_TIMEOUT_MS = 30_000;        // 背压无进展超时
const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_STALE_MS = 45_000;
// permessage-deflate：Z_SYNC_FLUSH 的 4 字节尾（RFC 7692 §7.2.1：发端可去掉、收端补回）
const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
const deflateEnabled = () => process.env.ZCODE_HUB_WS2_DEFLATE !== '0';
const deflateLevel = () => { const value = Number(process.env.ZCODE_HUB_WS2_DEFLATE_LEVEL); return Number.isInteger(value) && value >= 1 && value <= 9 ? value : 6; };
// 一次成型的 inflateRaw 要求流有终块：在消息末尾补一个"空的最终存储块"，同步刷新结尾（浏览器写法）与
// 自带终块的流（deflateRaw 输出）都能一次解完（终块之后的多余字节被 zlib 忽略）。
const DEFLATE_FINAL_BLOCK = Buffer.from([0x01, 0x00, 0x00, 0xff, 0xff]);
const stripTail = buffer => (buffer.length >= 4 && buffer.subarray(buffer.length - 4).equals(DEFLATE_TAIL)
  ? buffer.subarray(0, buffer.length - 4)
  : buffer);
const hasTail = buffer => buffer.length >= 4 && buffer.subarray(buffer.length - 4).equals(DEFLATE_TAIL);
/** 单条消息解压；解压输出超过单消息上限即抛错（压缩炸弹防护：maxOutputLength 在解压过程中生效）。 */
const inflateBounded = buffer => new Promise((resolve, reject) => {
  zlib.inflateRaw(buffer, { maxOutputLength: MAX_WS2_MESSAGE }, (error, output) => (error ? reject(error) : resolve(output)));
});

/** RFC 7692 协商：取客户端第一个 permessage-deflate 提议，生成响应头与本地参数；没提议或已关闭返回 null。 */
export function negotiatePerMessageDeflate(header, { enabled = deflateEnabled() } = {}) {
  if (!enabled) return null;
  const offer = String(header ?? '').split(',').map(part => part.trim()).find(part => part.split(';')[0].trim() === 'permessage-deflate');
  if (!offer) return null;
  const params = {};
  for (const raw of offer.split(';').slice(1)) {
    const [key, value] = raw.trim().split('=');
    params[key] = value === undefined ? true : Number(value);
  }
  const bits = (value, fallback) => (Number.isInteger(value) && value >= 8 && value <= 15 ? value : fallback);
  const serverWindowBits = bits(params.server_max_window_bits, 15);
  // 响应里不回显 client_max_window_bits：Chrome 要求该参数在响应中必须带值（裸参数直接握手失败），
  // 而我们的双向无接管实现不依赖它（客户端窗口取默认 15）；服务端窗口按客户端限制取值。
  const parts = ['permessage-deflate', 'server_no_context_takeover', 'client_no_context_takeover'];
  if (params.server_max_window_bits !== undefined) parts.push(`server_max_window_bits=${serverWindowBits}`);
  return { response: parts.join('; '), serverWindowBits };
}

const log = (...parts) => process.stderr.write(`[ws2] ${parts.join(' ')}\n`);

// ---------- RFC6455 最小实现（文本帧 + ping/pong/close，无扩展压缩） ----------

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function encodeFrame(opcode, payload = Buffer.alloc(0), { rsv1 = false } = {}) {
  const length = payload.length;
  const flag = rsv1 ? 0x40 : 0x00; // RSV1：本条消息经 permessage-deflate 压缩（单帧消息即整条消息）
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | flag | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | flag | opcode; header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | flag | opcode; header[1] = 127;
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
      const rsv1 = (buffer[0] & 0x40) !== 0;
      if (buffer[0] & 0x30) { dropAndFail(1002, 'reserved bits rsv2/rsv3'); return; }
      // RSV1 只允许出现在数据消息的首帧（压缩标记）；控制帧与续帧带 RSV1 即协议错误
      if (rsv1 && (opcode === 0x0 || opcode >= 0x8)) { dropAndFail(1002, 'unexpected rsv1'); return; }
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
            onDataText(payload, rsv1);
            continue;
          }
          fragments = { chunks: [payload], bytes: payload.length, compressed: rsv1 };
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
          const compressed = fragments.compressed === true;
          fragments = null;
          onDataText(whole, compressed);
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
  constructor({ socket, terminalSid, handlers, ticket = null, compression = null }) {
    this.socket = socket;
    this.terminalSid = terminalSid;
    this.ticket = ticket; // takeTicket 的返回值：{ ref } = 该连接绑定的目标
    this.handlers = handlers; // {getPairStatus, onPayload, onClosed}
    this.authenticated = false;
    this.lastSeen = Date.now();
    // permessage-deflate（协商成功才有）：compression = { serverWindowBits }。
    // 两个方向各一条有序流水线：出站「压缩→写帧」、入站「解压→处理」都按到达顺序串行，
    // 压缩走 libuv 线程池（大帧不阻塞事件循环）。未协商时两条路径都是原来的同步实现。
    this.compression = compression;
    this.outbound = Promise.resolve();
    this.inbound = Promise.resolve();
    this.pipelineBytes = 0; // 已接收入压缩流水线、尚未写出的原始字节（计入发送预算）
    this.parser = createFrameParser({
      onDataText: (text, compressed) => this.#receive(text, compressed),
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

  /** 出站压缩：每条消息后重置上下文（不做接管），Z_SYNC_FLUSH 收尾并去掉 4 字节尾。压缩失败由调用方回退未压缩帧。 */
  #deflate(buffer) {
    const stream = (this.deflater ??= zlib.createDeflateRaw({ windowBits: this.compression.serverWindowBits, level: deflateLevel() }));
    return new Promise((resolve, reject) => {
      const chunks = [];
      const onData = chunk => chunks.push(chunk);
      stream.on('data', onData);
      stream.write(buffer);
      stream.flush(zlib.constants.Z_SYNC_FLUSH, error => {
        stream.off('data', onData);
        if (error) { reject(error); return; }
        try { stream.reset(); } catch { /* 下一条消息压缩失败时回退未压缩帧 */ }
        resolve(stripTail(Buffer.concat(chunks)));
      });
    });
  }

  /** 入站数据消息：压缩消息先解压再按序处理（未压缩消息走同一条流水线以保持先后）。 */
  #receive(buffer, compressed) {
    this.lastSeen = Date.now();
    if (this.tornDown) return;
    if (!compressed) {
      this.inbound = this.inbound.then(() => this.#onText(buffer), () => this.#onText(buffer));
      return;
    }
    if (!this.compression) { this.fail('WRONG_PARAM', 'unexpected rsv1'); return; }
    this.inbound = this.inbound.then(async () => {
      // 客户端按协商不做上下文接管：每条消息自带完整的 deflate 流。缺同步刷新尾先补尾（RFC 7692），
      // 再补空的最终存储块，让一次成型的 inflateRaw 能判定流结束。
      const input = Buffer.concat([hasTail(buffer) ? buffer : Buffer.concat([buffer, DEFLATE_TAIL]), DEFLATE_FINAL_BLOCK]);
      let inflated;
      try {
        inflated = await inflateBounded(input);
      } catch {
        this.fail('WRONG_PARAM', 'invalid compressed payload');
        return;
      }
      await this.#onText(inflated);
    }, () => {});
  }

  async #onText(buffer) {
    if (this.tornDown) return;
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

  /** compress=false：紧随 close 帧的控制类消息（error）不压缩——压缩消息 + 立即关闭时，
   *  Node 内置 WebSocket 客户端会丢掉这条消息（实测；未压缩则正常送达、干净关闭）。 */
  send(message, { compress = true } = {}) {
    const text = JSON.stringify({ ...message, server_ts: nowSeconds() });
    const buffer = Buffer.from(text, 'utf8');
    if (buffer.length > MAX_WS2_MESSAGE) { log('outbound frame too large, dropped'); return false; }
    if (!this.compression || !compress) return this.#write(encodeFrame(0x1, buffer));
    // 压缩出站：先按原始字节做预算判定（压缩只会更小），再排进有序流水线
    if (this.tornDown) return false;
    if ((this.socket.writableLength ?? 0) + this.#queueBytes + this.pipelineBytes + buffer.length > SEND_BUFFER_SOFT_LIMIT) {
      this.fail('INTERNAL', 'send buffer overflow');
      return false;
    }
    this.pipelineBytes += buffer.length;
    this.outbound = this.outbound.then(async () => {
      this.pipelineBytes -= buffer.length;
      if (this.tornDown) return;
      // Keep small control and acknowledgement messages in the same ordered
      // pipeline, without allocating a new deflater for each one.
      if (buffer.length < 256) return this.#write(encodeFrame(0x1, buffer));
      let compressed = null;
      try {
        compressed = await this.#deflate(buffer);
      } catch (error) {
        log(`压缩失败，改发未压缩帧: ${error?.message}`);
      }
      if (compressed && compressed.length < buffer.length) this.#write(encodeFrame(0x1, compressed, { rsv1: true }));
      else this.#write(encodeFrame(0x1, buffer)); // 压不动（或变大）：发未压缩消息，协议允许
    });
    return true;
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
    this.send({ type: 'error', code, message }, { compress: false });
    this.#closeSocket(code === 'AUTH_FAILED' ? 4001 : 4002, `fail ${code} ${message}`.trim());
  }

  closeSocket(code = 1000, reason = '') {
    this.#closeSocket(code, `close ${code} ${reason}`);
  }

  /** 发 close 帧并终结会话。压缩出站是异步流水线：先让已接收的消息（如 error 帧）写出，再发 close 帧；至多等 1s。 */
  #closeSocket(code, teardownReason) {
    const finish = () => {
      if (this.tornDown) return;
      sendClose(this.socket, code);
      this.teardown(teardownReason);
    };
    if (!this.compression) { finish(); return; } // 未协商：出站是同步写出的，原行为
    const timer = setTimeout(finish, 1000);
    timer.unref?.();
    Promise.race([this.outbound, new Promise(resolve => setTimeout(resolve, 900))]).then(() => { clearTimeout(timer); finish(); }, () => { clearTimeout(timer); finish(); });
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
    this.pipelineBytes = 0;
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
    // permessage-deflate：客户端提议才协商（ZCODE_HUB_WS2_DEFLATE=0 关闭）
    const negotiation = negotiatePerMessageDeflate(req.headers['sec-websocket-extensions']);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
      (negotiation ? `Sec-WebSocket-Extensions: ${negotiation.response}\r\n` : '') +
      '\r\n',
    );
    const terminalSid = 'term_' + crypto.randomUUID();
    const session = new Ws2Session({
      socket,
      terminalSid,
      ticket,
      ...(negotiation ? { compression: { serverWindowBits: negotiation.serverWindowBits } } : {}),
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
