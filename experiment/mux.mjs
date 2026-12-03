#!/usr/bin/env node
// 阶段 2 可行性实验：一条上游终端连接上同时开两个"下游"（两个桥、两个 ChannelClient），
// 验证桌面端是否同时接受两个下游身份。
// 判定（全部通过才算可行）：
//   ① 两次 workspace-bridge-open 都成功（同一终端连接上开第二个桥）；
//   ② 两个 ChannelClient 各自完成 V4 握手；
//   ③ 两边并发各发一条 sendConversationCommandV4，都拿到 ACK；
//   ④ 两桥帧互不串扰（按 bridgeSessionId/bridgeGeneration/recoveryId 分发后各自的请求都得到响应）。
// 只对专门的测试会话各发一条一次性测试消息。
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

const { createAcknowledgedWebRemoteControlRelayProtocol: createAdapter, ChannelClient, ProxyChannel, ServiceChannels, ensureAgentV4ConnectionHandshake, getV4ClientId } = vendor;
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

// ── 底层连接（protocol.mjs 的握手序列，桥的部分自行控制） ──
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

log(`设备校验 + 申请终端票据 …`);
const devices = await http('/api/v1/remote/device');
const mine = (devices || []).filter(row => row?.device_sid === sid && row.device_mid === mid);
if (mine.length !== 1) throw new Error(`device-not-owned（${mine.length}）`);
if (mine[0].online !== true) throw new Error('device-offline');
const ticket = await http('/api/v1/remote/token', { role: 'terminal' });
if (!/^[A-Za-z0-9_-]{21}[AQgw]$/.test(ticket?.token) || !Number.isInteger(ticket.expires_in) || ticket.expires_in <= 0) throw new Error('invalid-ticket');

const socket = new WebSocket(new URL(`/api/v1/remote/ws2?token=${ticket.token}&mid=${mid}`, ORIGIN.replace('https:', 'wss:')));
// 先挂监听再等 open：auth_ack 可能在 open 事件之外随时到达。
const onceOpen = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('ws-timeout')), 20000);
  socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
  socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws-failed')); }, { once: true });
});
let authAcked = false;
socket.addEventListener('message', event => {
  let message;
  try { message = JSON.parse(String(event.data)); } catch { return; }
  if (message.type === 'auth_ack') { authAcked = true; log('auth_ack，pair_status =', message.pair_status); }
});
await onceOpen;
const send = message => socket.send(JSON.stringify({ ...message, client_ts: nowSec() }));
send({ type: 'auth_init', device_sid: sid, meta: { platform: 'web', version: 'mux-exp', name: 'ZCode Bridge Mux Experiment' } });
const app = payload => send({ type: 'data', payload });

const pending = new Map(); // requestId -> resolve（非 rpc 帧）
let heartbeat, watchdog;
const resetWatchdog = () => { clearTimeout(watchdog); watchdog = setTimeout(() => { log('心跳无 ACK，超时'); process.exit(6); }, 15000); };
heartbeat = setInterval(() => send({ type: 'pair_status_query' }), 4500);
resetWatchdog();

const bridges = new Map(); // bridgeSessionId -> { adapter, client, services, agent }
let earlyFrames = [];
let bootstrap = null;

const stop = async reason => {
  clearInterval(heartbeat); clearTimeout(watchdog);
  for (const row of bridges.values()) { try { row.client.dispose(); row.adapter.dispose(); } catch {} }
  try { socket.close(1000); } catch {}
  log(`连接关闭：${reason}`);
};

socket.addEventListener('message', event => {
  let message;
  try { message = JSON.parse(String(event.data)); } catch { return; }
  if (message.type === 'error') { log('relay error:', message.code); void stop('relay-error'); return; }
  if (message.type === 'auth_ack') { resetWatchdog(); if (message.pair_status === 'matched') void paired(); return; }
  if (message.type === 'pair_status_ack') { resetWatchdog(); if (message.pair_status === 'matched' && bootstrap === null) void paired(); return; }
  if (message.type !== 'data') return;
  const payload = message.payload;
  if (payload?.zcode_type === 'rpc-frame' || payload?.zcode_type === 'rpc-frame-ack') {
    const row = [...bridges.values()].find(row => row.bridge.bridgeSessionId === payload.bridgeSessionId);
    if (row) row.adapter.acceptPayload(payload);
    else { earlyFrames.push(payload); if (earlyFrames.length > 400) earlyFrames.shift(); }
    return;
  }
  const item = pending.get(payload?.requestId);
  if (!item) {
    if (payload?.zcode_type) log('未匹配的 payload：', payload.zcode_type, '| bridgeSessionId:', String(payload.bridgeSessionId ?? '').slice(0, 8), '|', JSON.stringify(payload).slice(0, 220));
    return;
  }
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
    bootstrap = first.result;
    const listed = await request({ zcode_type: 'workspace-list-request' }, 'workspace-list-response');
    if (listed.success !== true) throw new Error('invalid-workspaces');
    bootstrap = { ...bootstrap, workspaces: listed.result.workspaces };
    log(`bootstrap 完成：desktop=${bootstrap.desktopAppVersion}，workspaces=${bootstrap.workspaces.length}`);

    // ── 实验：同一终端连接上开两个桥 ──
    const names = (process.env.BRIDGES ?? 'AB').split('');
    for (const name of names) {
      const bridgeSessionId = randomUUID();
      const ready = await request({ zcode_type: 'workspace-bridge-open', terminalClientSessionId, bridgeSessionId, workspaceKey: workspace }, 'workspace-bridge-ready');
      const bridge = ready.bridge;
      if (ready.bridgeSessionId !== bridgeSessionId || bridge?.bridgeSessionId !== bridgeSessionId || bridge?.workspaceKey !== workspace) throw new Error(`桥 ${name} 的 ready 回执不符`);
      log(`桥 ${name} 已开：bridgeSessionId=${bridgeSessionId.slice(0, 8)}… keys=${Object.keys(bridge).join(',')}`);

      // 与原版 connectProtocol 一致：generation/recoveryId 原样透传（可能为 undefined，桌面端的帧同样不带这些键）。
      const adapter = createAdapter({ bridgeSessionId, bridgeGeneration: bridge.bridgeGeneration, recoveryId: bridge.recoveryId,
        measureFrameBytes: payload => Buffer.byteLength(JSON.stringify({ type: 'data', payload, client_ts: nowSec() })),
        sendFrame: app });
      const client = new ChannelClient(adapter.protocol);
      adapter.signal.addEventListener('abort', () => client.dispose(), { once: true });
      adapter.onDegraded(() => log(`桥 ${name} 降级：`, adapter.reasonCode ?? ''));
      // 先登记再握手：从适配器建好那一刻起，分发器就能把这条桥的帧实时喂进来，不丢帧。
      bridges.set(name, { name, bridge, adapter, client, services: null, agent: null });
      // 积压帧按 bridgeSessionId 分发给对应适配器；字段原样透传，归属判断交给适配器自己。
      for (const frame of earlyFrames.splice(0)) {
        const owner = [...bridges.values()].find(row => row.bridge.bridgeSessionId === frame.bridgeSessionId);
        owner?.adapter.acceptPayload(frame);
      }
      const services = Object.fromEntries(Object.entries({
        zcodeAgentService: ServiceChannels.ZCodeAgent, projectService: ServiceChannels.Project,
      }).map(([key, channel]) => [key, ProxyChannel.toService(client.getChannel(channel))]));
      const clientId = name === 'A' ? getV4ClientId() : 'client-' + randomUUID();
      // 与 ensureAgentV4ConnectionHandshake 相同的序列；clientId 按桥区分（同一 clientId 出现在两条桥上会被桌面端判为失效）。
      const helloRaw = await services.zcodeAgentService.helloConversationV4();
      const capabilities = { workspaceHookReviewUi: true };
      await services.zcodeAgentService.initializeConversationV4({ kind: 'clientHello', protocolVersion: 3, clientId, clientKind: 'web', appVersion: 'unknown', capabilities });
      const hello = { protocolVersion: helloRaw.protocolVersion, clientMode: helloRaw.clientMode, connectionId: helloRaw.connectionId };
      if (hello.protocolVersion !== 3 || hello.clientMode !== 'web-remote-replayable' || !identifier(hello.connectionId)) throw new Error(`桥 ${name} 握手不符`);
      log(`桥 ${name} V4 握手成功：connectionId=${hello.connectionId.slice(0, 8)}… clientId=${clientId}`);
      bridges.set(name, { name, bridge, adapter, client, services, agent: services.zcodeAgentService, clientId });
    }

    // ── 判定 ③④：两边并发各发一条命令，都拿到 ACK；先各读一次确认路由 ──
    for (const row of bridges.values()) {
      const list = await row.agent.readSession({ workspacePath: workspace, sessionId: TEST_SESSION, runtimePolicy: 'existing-only', messageLimit: 1 });
      log(`桥 ${row.name} 读会话 ok：status=${list?.session?.status ?? '?'}`);
    }

    const marker = `mux-exp-${Date.now()}`;
    const acks = await Promise.all([...bridges.values()].map(row => {
      const commandId = randomUUID();
      return row.agent.sendConversationCommandV4({ workspacePath: workspace,
        envelope: { commandId, clientId: row.clientId, sessionId: TEST_SESSION, type: 'sendText',
          payload: { text: `${marker} 桥 ${row.name}` }, issuedAt: Date.now() } })
        .then(ack => ({ name: row.name, commandId, ack }));
    }));
    for (const { name, ack } of acks) log(`桥 ${name} 的 sendText ACK：status=${ack.status} / ${ack.result?.delivery ?? ''}`);

    const okFlags = acks.every(row => row.ack?.status === 'accepted');
    log(okFlags ? '判定：两个下游同时被接受 —— 合流可行' : '判定：失败，见上方日志');
    await stop(okFlags ? 'experiment-ok' : 'experiment-failed');
    process.exit(okFlags ? 0 : 5);
  } catch (error) {
    log('实验失败：', error?.message ?? error);
    await stop('experiment-error');
    process.exit(4);
  }
}

// 两分钟兜底
setTimeout(() => { log('实验总超时'); void stop('timeout'); process.exit(7); }, 120_000).unref();
