#!/usr/bin/env node
// 阶段 2 可行性实验：一座桥上并发多个下游来源的请求，验证桌面端按请求 ID 正确路由、互不干扰。
// 判定（全部通过才算可行）：
//   ① 一座桥打开成功；
//   ② 同一桥上并发两个来源（Codex / 手机）的 sendConversationCommandV4，都拿到 accepted 的 ACK；
//   ③ 两个并发读会话都得到响应；
//   ④ 桌面端不把这座桥降级。
// 只对专门的测试会话各发一条一次性测试消息，标注来源。
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = process.cwd();
const imp = spec => import(pathToFileURL(path.join(ROOT, spec)).href);
const { loadAuth, loadLink } = await imp('lib/auth.mjs');
const { parseLink } = await imp('vendor/codex-mobile-bridge/zcode-official/link.cjs');
const vendor = await imp('vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs');
const { lookupSession } = await imp('lib/local.mjs');

const { createAcknowledgedWebRemoteControlRelayProtocol: createAdapter, ChannelClient, ProxyChannel, ServiceChannels, getV4ClientId } = vendor;
const ORIGIN = 'https://zcode.z.ai';
const MAX_BYTES = 1024 * 1024;
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
const log = (...parts) => process.stderr.write(parts.join(' ') + '\n');
const nowSec = () => Math.floor(Date.now() / 1000);

const TEST_SESSION = process.argv[2] || 'sess_f109b0fd-bd3b-4133-9f6a-d649ec6d1983';
const local = lookupSession(TEST_SESSION);
if (!local) throw new Error(`本地库找不到测试会话 ${TEST_SESSION}`);
const workspace = local.directory;

const auth = loadAuth();
const link = parseLink(loadLink());
const { sid, mid } = link;
const jwt = auth.jwt;
const terminalClientSessionId = randomUUID();

const http = async (path, body) => {
  const response = await fetch(ORIGIN + path, { method: body ? 'POST' : 'GET', cache: 'no-store',
    headers: { authorization: `Bearer ${jwt}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  if (response.status === 401) throw new Error('auth-required');
  if (!response.ok) throw new Error('http-failed');
  const result = await response.json();
  if (result?.code !== 0) throw new Error('api-rejected');
  return result.data;
};

log('设备校验 + 申请终端票据 …');
const devices = await http('/api/v1/remote/device');
const mine = (devices || []).filter(row => row?.device_sid === sid && row.device_mid === mid);
if (mine.length !== 1) throw new Error(`device-not-owned（${mine.length}）`);
if (mine[0].online !== true) throw new Error('device-offline');
const ticket = await http('/api/v1/remote/token', { role: 'terminal' });
if (!/^[A-Za-z0-9_-]{21}[AQgw]$/.test(ticket?.token) || !Number.isInteger(ticket.expires_in) || ticket.expires_in <= 0) throw new Error('invalid-ticket');

const socket = new WebSocket(new URL(`/api/v1/remote/ws2?token=${ticket.token}&mid=${mid}`, ORIGIN.replace('https:', 'wss:')));
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('ws-timeout')), 20000);
  socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
  socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws-failed')); }, { once: true });
});
const send = message => socket.send(JSON.stringify({ ...message, client_ts: nowSec() }));
send({ type: 'auth_init', device_sid: sid, meta: { platform: 'web', version: 'mux-exp', name: 'ZCode Bridge Mux Experiment' } });
const app = payload => send({ type: 'data', payload });

const pending = new Map();
let heartbeat, watchdog;
const resetWatchdog = () => { clearTimeout(watchdog); watchdog = setTimeout(() => { log('心跳无 ACK，超时'); process.exit(6); }, 15000); };
heartbeat = setInterval(() => send({ type: 'pair_status_query' }), 4500);
resetWatchdog();

let adapter = null, client = null, agent = null, bridge = null, clientId = null;
let degraded = false;
const stop = async reason => {
  clearInterval(heartbeat); clearTimeout(watchdog);
  try { client?.dispose(); adapter?.dispose(); } catch {}
  try { socket.close(1000); } catch {}
  log(`连接关闭：${reason}`);
};

socket.addEventListener('message', event => {
  let message;
  try { message = JSON.parse(String(event.data)); } catch { return; }
  if (message.type === 'error') { log('relay error:', message.code); void stop('relay-error'); return; }
  if (message.type === 'auth_ack') { resetWatchdog(); if (message.pair_status === 'matched') void paired(); return; }
  if (message.type === 'pair_status_ack') { resetWatchdog(); if (message.pair_status === 'matched' && bridge === null) void paired(); return; }
  if (message.type !== 'data') return;
  const payload = message.payload;
  if (payload?.zcode_type === 'bridge-degraded') {
    // 桌面端在我连接建立时会先回收上一座桥（旧 owner 结束），那条降级不属于本实验。
    // 只响应本实验这座桥的降级。
    if (bridge && payload.bridgeSessionId === bridge.bridgeSessionId) {
      degraded = true;
      log('桌面端把本实验的桥降级：', JSON.stringify(payload));
      void stop('degraded');
    } else {
      log('（忽略）桌面端回收上一座桥：', payload.bridgeSessionId?.slice(0, 12), payload.reason);
    }
    return;
  }
  if (payload?.zcode_type === 'rpc-frame' || payload?.zcode_type === 'rpc-frame-ack') {
    if (adapter && payload.bridgeSessionId === bridge?.bridgeSessionId) adapter.acceptPayload(payload);
    return;
  }
  const item = pending.get(payload?.requestId);
  if (!item) return;
  pending.delete(payload.requestId); clearTimeout(item.timer);
  if (['app-error', 'workspace-bridge-error'].includes(payload.zcode_type)) item.reject(new Error(payload.zcode_type));
  else item.resolve(payload);
});

const request = (payload, responseType, timeoutMs = 30_000) => new Promise((resolve, reject) => {
  const requestId = randomUUID();
  const timer = setTimeout(() => { pending.delete(requestId); reject(new Error('request-timeout')); }, timeoutMs);
  pending.set(requestId, { resolve, reject, timer });
  app({ ...payload, requestId });
});

let pairedOnce = false;
async function paired() {
  if (pairedOnce) return;
  pairedOnce = true;
  try {
    const first = await request({ zcode_type: 'bootstrap-request', terminalClientSessionId }, 'bootstrap-response');
    if (first.success !== true) throw new Error('invalid-bootstrap');
    const bootstrap = first.result;
    log(`bootstrap 完成：desktop=${bootstrap.desktopAppVersion}`);

    // 打开一座桥
    const bridgeSessionId = randomUUID();
    const ready = await request({ zcode_type: 'workspace-bridge-open', terminalClientSessionId, bridgeSessionId, workspaceKey: workspace }, 'workspace-bridge-ready');
    bridge = ready.bridge;
    log(`桥已开：bridgeSessionId=${bridgeSessionId.slice(0, 8)}… terminalOwnerId=${String(bridge.terminalOwnerId ?? '').slice(0, 12)}…`);

    adapter = createAdapter({ bridgeSessionId, bridgeGeneration: bridge.bridgeGeneration, recoveryId: bridge.recoveryId,
      measureFrameBytes: payload => Buffer.byteLength(JSON.stringify({ type: 'data', payload, client_ts: nowSec() })),
      sendFrame: app });
    client = new ChannelClient(adapter.protocol);
    adapter.signal.addEventListener('abort', () => client.dispose(), { once: true });
    adapter.onDegraded(reason => { degraded = true; log('桥降级：', JSON.stringify(reason)); });
    clientId = getV4ClientId();
    const services = Object.fromEntries(Object.entries({
      zcodeAgentService: ServiceChannels.ZCodeAgent, projectService: ServiceChannels.Project,
    }).map(([key, channel]) => [key, ProxyChannel.toService(client.getChannel(channel))]));
    const helloRaw = await services.zcodeAgentService.helloConversationV4();
    await services.zcodeAgentService.initializeConversationV4({ kind: 'clientHello', protocolVersion: 3, clientId, clientKind: 'web', appVersion: 'unknown', capabilities: { workspaceHookReviewUi: true } });
    if (helloRaw.protocolVersion !== 3 || helloRaw.clientMode !== 'web-remote-replayable') throw new Error('握手不符');
    agent = services.zcodeAgentService;
    log('V4 握手成功');

    // ── 判定：同一桥上并发两个来源的请求 ──
    const marker = `mux-exp-${Date.now()}`;
    const [codexAck, phoneAck, codexRead, phoneRead] = await Promise.all([
      agent.sendConversationCommandV4({ workspacePath: workspace, envelope: { commandId: randomUUID(), clientId, sessionId: TEST_SESSION, type: 'sendText', payload: { text: `${marker} 来源=Codex` }, issuedAt: Date.now() } }),
      agent.sendConversationCommandV4({ workspacePath: workspace, envelope: { commandId: randomUUID(), clientId, sessionId: TEST_SESSION, type: 'sendText', payload: { text: `${marker} 来源=手机` }, issuedAt: Date.now() } }),
      agent.readSession({ workspacePath: workspace, sessionId: TEST_SESSION, runtimePolicy: 'existing-only', messageLimit: 1 }),
      agent.readSession({ workspacePath: workspace, sessionId: TEST_SESSION, runtimePolicy: 'existing-only', messageLimit: 1 }),
    ]);
    log(`Codex 的 sendText ACK：status=${codexAck.status} / ${codexAck.result?.delivery ?? ''}`);
    log(`手机的 sendText ACK：status=${phoneAck.status} / ${phoneAck.result?.delivery ?? ''}`);
    log(`Codex 的读会话 ok：status=${codexRead?.session?.status ?? '?'}`);
    log(`手机的读会话 ok：status=${phoneRead?.session?.status ?? '?'}`);

    await delay(2000); // 给桌面端一点时间，确认没有把桥降级
    const ok = !degraded && codexAck.status === 'accepted' && phoneAck.status === 'accepted';
    log(ok ? '判定：一座桥可承载多个下游来源 —— 合流可行' : '判定：失败，见上方日志');
    await stop(ok ? 'experiment-ok' : 'experiment-failed');
    process.exit(ok ? 0 : 5);
  } catch (error) {
    log('实验失败：', error?.message ?? error);
    await stop('experiment-error');
    process.exit(4);
  }
}

setTimeout(() => { log('实验总超时'); void stop('timeout'); process.exit(7); }, 120_000).unref();
