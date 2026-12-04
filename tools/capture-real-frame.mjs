// 真实快照帧捕获 v3：bootstrap → workspaceKey → bridge-open → ready → 官方握手 → 订阅 → 捕获首帧。
// 关键契约（vendor ry 类反证）：adapter.sendFrame 收到的已是完整 wire 帧
// （{zcode_type:'rpc-frame'|'rpc-frame-ack', bridgeSessionId, seq, dataBase64}），
// 必须原样透传给 ws2，不得再手包一层（v2 双重封装 = 网关收不到语义帧与 ack）。
import WebSocket from './ws-native.mjs';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const vendorPath = new URL('../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs', import.meta.url).href;
const {
  createAcknowledgedWebRemoteControlRelayProtocol,
  ChannelClient,
  ProxyChannel,
  ServiceChannels,
  createAgentConversationTransport,
  SessionDataLayer,
} = await import(vendorPath);

const RUN_ID = fs.readFileSync('.local/mobile-native/current-run-id.txt', 'utf8').trim();
const env = JSON.parse(fs.readFileSync(`.local/mobile-native/${RUN_ID}/candidate-hub/env.json`, 'utf8'));
const SESSION_ID = process.argv[2] ?? 'sess_04ee4bd2-3db0-4795-b916-fbda9da11f07';
const OUT = `.local/mobile-native/${RUN_ID}/real-frame-capture`;
fs.mkdirSync(OUT, { recursive: true });

const ticketRes = await fetch('http://127.0.0.1:18791/v1/ws-ticket', {
  headers: { authorization: `Bearer ${env.ZCODE_HUB_PHONE_TOKEN}` },
}).then(r => r.json());
if (!ticketRes.ok) { console.error('ticket 失败'); process.exit(1); }

const socket = new WebSocket(`ws://127.0.0.1:18791/ws2/terminal?token=${encodeURIComponent(ticketRes.token)}`);
let adapter = null;
let workspaceKey = null;
let firstFrame = null;
let finished = false;
const inboundLog = [];
let requestIdToKind = new Map();
const allMessages = [];
const sendPayload = payload => socket.send(JSON.stringify({ type: 'data', payload, client_ts: Math.floor(Date.now() / 1000) }));
const request = (payload, kind) => new Promise((resolve, reject) => {
  const requestId = randomUUID();
  const timer = setTimeout(() => { requestIdToKind.delete(requestId); reject(new Error('timeout ' + kind)); }, 15000);
  requestIdToKind.set(requestId, { kind, resolve, timer });
  sendPayload({ ...payload, requestId });
});

const done = (code, note) => {
  if (finished) return;
  finished = true;
  fs.writeFileSync(`${OUT}/capture-summary.json`, JSON.stringify({
    code, note, hasFrame: Boolean(firstFrame), workspaceKey, inboundLog, allMessages,
  }, null, 2));
  try { socket.close(); } catch { /* 已断 */ }
  setTimeout(() => process.exit(code), 300);
};

socket.addEventListener('open', () => {
  socket.send(JSON.stringify({ type: 'auth_init', device_sid: 'hub-local', client_ts: Math.floor(Date.now() / 1000) }));
});
socket.addEventListener('message', async event => {
  const message = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
  if (message.type === 'auth_ack') {
    if (message.pair_status !== 'matched') { done(2, 'pair waiting'); return; }
    try {
      const bootstrap = await request({ zcode_type: 'bootstrap-request', terminalClientSessionId: 'cap' }, 'bootstrap-response');
      workspaceKey = bootstrap.result?.workspaces?.[0]?.workspacePath;
      if (!workspaceKey) { done(6, 'bootstrap 无工作区'); return; }
      const ready = await request({
        zcode_type: 'workspace-bridge-open', terminalClientSessionId: 'cap',
        bridgeSessionId: randomUUID(), bridgeGeneration: 1, workspaceKey,
      }, 'workspace-bridge-ready');
      // adapter 产出完整 wire 帧（含 seq 管理），sendFrame 只透传
      adapter = createAcknowledgedWebRemoteControlRelayProtocol({
        bridgeSessionId: ready.bridgeSessionId,
        bridgeGeneration: ready.bridgeGeneration,
        recoveryId: ready.recoveryId,
        measureFrameBytes: p => Buffer.byteLength(JSON.stringify({ payload: p })),
        sendFrame: payload => { sendPayload(payload); },
      });
      const client = new ChannelClient(adapter.protocol);
      const agent = ProxyChannel.toService(client.getChannel(ServiceChannels.ZCodeAgent));
      // 与夹具测试同路径：官方 transport（内部自带握手/订阅/帧解析）+ SessionDataLayer
      const transport = createAgentConversationTransport(agent, { workspacePath: workspaceKey });
      // 真实帧信封基准：SessionDataLayer 消费的就是这个回调的参数
      transport.onFrame((frame, deliveryKind) => {
        fs.writeFileSync(`${OUT}/real-frame-envelope.json`,
          JSON.stringify({ deliveryKind, frame }, null, 2));
        if (frame?.payload?.kind === 'snapshot') console.error('信封已落盘 deliveryKind=' + deliveryKind);
      });
      const layer = new SessionDataLayer({ transport });
      const lease = layer.acquire(SESSION_ID);
      console.error('已 acquire ' + SESSION_ID + '，等 store live…');
      for (let i = 0; i < 200; i += 1) {
        await new Promise(r => setTimeout(r, 100));
        const st = lease.store.getState();
        if (st.status === 'live' && st.snapshot) {
          firstFrame = st.snapshot;
          fs.writeFileSync(`${OUT}/first-frame.json`, JSON.stringify({ storeState: { status: st.status }, snapshot: st.snapshot }, null, 2));
          console.error('已捕获真实快照 rows=' + (st.snapshot.rows?.window?.length ?? '?') + ' phase=' + st.snapshot.control?.phase);
          done(0, 'captured');
          return;
        }
        if (st.status === 'error') { done(9, 'store error: ' + (st.lastError ?? '')); return; }
      }
      done(5, 'store 20s 未 live');
    } catch (e) {
      done(3, 'transport/订阅失败: ' + (e?.stack || e?.message || e));
    }
    return;
  }
  if (message.type === 'data') {
    const payload = message.payload;
    const pendingReq = payload?.requestId ? requestIdToKind.get(payload.requestId) : null;
    if (pendingReq) {
      clearTimeout(pendingReq.timer);
      requestIdToKind.delete(payload.requestId);
      pendingReq.resolve(payload);
      return;
    }
    if (payload?.zcode_type && adapter) {
      if (inboundLog.length < 64) {
        const kind = payload.zcode_type;
        let inner = '';
        if (payload.dataBase64) {
          try {
            const decoded = JSON.parse(Buffer.from(payload.dataBase64, 'base64').toString('utf8'));
            inner = decoded?.topic ?? decoded?.kind ?? typeof decoded;
            if (!firstFrame && decoded?.topic?.startsWith('conversation/')) {
              firstFrame = decoded;
              fs.writeFileSync(`${OUT}/first-frame.json`, JSON.stringify(decoded, null, 2));
              console.error('已捕获会话帧 topic=' + decoded.topic);
            }
          } catch { inner = 'decode-fail'; }
        }
        inboundLog.push({ kind, inner });
      }
      adapter.acceptPayload(payload);
    }
  }
});
socket.addEventListener('close', () => { if (firstFrame) done(0, 'captured'); else done(4, 'socket closed before frame'); });
setTimeout(() => { if (firstFrame) done(0, 'captured'); else done(5, 'timeout'); }, 30000);
