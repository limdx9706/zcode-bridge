// 受控桌面边界夹具（DEV-17 / 计划 4.4）：实现官方 relay-v2 桌面侧协议——
//   HTTP: GET /api/v1/remote/device、POST /api/v1/remote/token
//   WS:   /api/v1/remote/ws2（auth_init/auth_ack/pair_status/data + 桥 open/ready + rpc-frame 路由）
// 桥后面是真实 ChannelServer（deferInit）+ 可脚本化服务面。只替换"桌面/relay 边界"；
// 页面与 hub 代码全部真实（计划 4.4 约束）。结构对齐 hub/bridge-gateway.mjs 的官方时序。
import http from 'node:http';
import crypto from 'node:crypto';
import {
  ChannelServer,
  createAcknowledgedWebRemoteControlRelayProtocol,
} from '../../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';
import { attachWs2 } from '../../hub/ws2.mjs';

const makeTicket = () =>
  crypto.randomBytes(16).toString('base64url').slice(0, 21).replace(/[^A-Za-z0-9_-]/g, 'a') + 'A';

const path = await import('node:path');

/** 夹具桌面 platformHandlers（官方 webRemoteControlManager dependencies.platformHandlers 的替身）。 */
const defaultPlatformHandlers = {
  isDockerAvailable: async () => false,
  listWSLDistros: async () => [],
  listDockerContainers: async () => [],
  listSSHConfigAliases: async () => [],
  createTempTextAttachment: async ({ text, filename }) => ({
    filename: filename || 'attachment.txt', localPath: path.join('/tmp/fixture-attachments', filename || 'attachment.txt'),
    mimeType: 'text/plain', sizeBytes: Buffer.byteLength(text ?? ''),
  }),
  loadMcpFromUserDirectory: async () => ({ servers: [] }), // LoadCliMcpFromUserDirectoryResult（shared/src/mcp.ts:100）
  saveMcpToUserDirectory: async () => ({ success: true }),
  migrateLegacyCommonMcp: async () => ({ servers: {}, totalCount: 0, importedCount: 0, skippedCount: 0 }),
};

export function createFakeDesktopRelay({
  sid = 'fixture-sid-1', mid = 'fixture-mid-1', name = '夹具桌面',
  workspacePath = '/tmp/fixture-workspace',
  /** 该窗口可开桥的本地工作区（bootstrap/workspace-list 上报；缺省=桥工作区 + 项目 B 的工作区） */
  workspaces = null,
  online = true,
  /** 平台方法处理器（可覆盖/删除以模拟桌面不支持）；缺省给"无相关能力"的空结果 */
  platformHandlers = {},
  /** 返回 { channelName → {call, listen} } 的服务面（真实 ChannelServer 语义） */
  channelsFactory = () => ({}),
  bootstrapExtras = {},
  /** 账号级设备列表扩展行（官方语义：relay 返回账号下全部配对设备，不止本机） */
  extraDeviceRows = [],
  log = () => {},
} = {}) {
  const tickets = new Set();
  let deviceOnline = online;
  // 官方 desktop 对本地工作区：attachWorkspaceHost 挂的是窗口共享 host（不看 workspacePath），
  // 桥的工作区只影响客户端导航绑定——所以夹具的桥不限定工作区，窗口内任何已列出的本地工作区都可开桥。
  const workspaceList = () => (workspaces ?? [
    { workspacePath, label: '夹具工作区' },
    { workspacePath: '/tmp/fixture-project-b', label: 'fixture-project-b' },
  ]).map(row => ({ ...row, kind: 'local', connectionState: 'connected' }));
  let currentBridge = null;
  const state = {
    bridgesOpened: 0, bridgeDisposes: [],
    subscribes: [], unsubscribes: [], resyncs: [], commands: [], received: [],
    frameListenArgs: [], // onDynamic* 监听参数（DEF-006 wire 契约观测）
    kicked: false,
    deviceLookups: 0,
    deviceHidden: false,
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname === '/api/v1/remote/device' && req.method === 'GET') {
      state.deviceLookups += 1; // R-U3：hub 发起的设备探测计数（waitForDevice 轮询/首连）
      res.writeHead(200, { 'content-type': 'application/json' });
      // R-U3：deviceHidden=true 时隐藏本设备 → 上游握手 matches.length!==1 → device-not-owned（不可重试）
      const rows = state.deviceHidden ? [] : [{ device_sid: sid, device_mid: mid, online: deviceOnline, name }, ...extraDeviceRows];
      res.end(JSON.stringify({ code: 0, data: rows }));
      return;
    }
    if (url.pathname === '/api/v1/remote/token' && req.method === 'POST') {
      const token = makeTicket();
      tickets.add(token);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { token, expires_in: 60 } }));
      return;
    }
    res.writeHead(404); res.end('{"code":-1}');
  });

  const ws2 = attachWs2({
    server,
    path: '/api/v1/remote/ws2',
    takeTicket: url => {
      const token = url.searchParams.get('token');
      if (!tickets.delete(token)) return false;
      return url.searchParams.get('mid') === mid;
    },
    pairStatus: () => (deviceOnline && !state.kicked ? 'matched' : 'waiting'),
    onPayload: (payload, session) => {
      const type = payload?.zcode_type;
      if (type === 'bootstrap-request') {
        session.push({
          zcode_type: 'bootstrap-response', requestId: payload.requestId, success: true,
          result: {
            windowControlSessionId: 'fixture-window-1',
            ...bootstrapExtras,
            workspaces: deviceOnline ? workspaceList() : [],
          },
        });
        return;
      }
      if (type === 'workspace-list-request') {
        session.push({
          zcode_type: 'workspace-list-response', requestId: payload.requestId, success: true,
          result: { workspaces: deviceOnline ? workspaceList() : [] },
        });
        return;
      }
      if (type === 'workspace-bridge-open') {
        state.bridgesOpened += 1;
        currentBridge?.dispose('superseded-by-new-open');
        const bridgeSessionId = payload.bridgeSessionId;
        const bridgeGeneration = payload.bridgeGeneration ?? 1;
        const recoveryId = payload.recoveryId ?? 'rec-fixture-' + crypto.randomUUID().slice(0, 8);
        // 桥绑定到请求的工作区（官方语义：bridge.workspaceKey === 请求的 workspaceKey）；
        // 上游连接按 bootstrap 列表第一个本地工作区请求，页面按所选工作区请求——两者都成立。
        const requestedWorkspace = typeof payload.workspaceKey === 'string' && payload.workspaceKey
          ? payload.workspaceKey
          : workspacePath;
        let readyDelivered = false;
        let disposed = false;
        const desktopAdapter = createAcknowledgedWebRemoteControlRelayProtocol({
          bridgeSessionId, bridgeGeneration, recoveryId,
          measureFrameBytes: p => Buffer.byteLength(JSON.stringify({ type: 'data', payload: p })),
          sendFrame: p => {
            // 官方同款闸门：ready 交付前出站帧挂起重放（REV-03 时序）
            if (disposed || !readyDelivered || session.tornDown) return false;
            return session.push(p);
          },
        });
        desktopAdapter.onDegraded(fault => log(`fixture bridge degraded: ${fault?.reasonCode}`));
        const bridgeServer = new ChannelServer(desktopAdapter.protocol, 'fixture-desktop', 1000, true);
        const handlers = channelsFactory({ state, sid, mid, workspacePath, pushToTerminal: p => session.push(p) });
        for (const [channelName, handler] of Object.entries(handlers ?? {})) {
          bridgeServer.registerChannel(channelName, handler);
        }
        session.push({
          zcode_type: 'workspace-bridge-ready',
          requestId: payload.requestId,
          bridgeSessionId, bridgeGeneration, recoveryId,
          bridge: { bridgeSessionId, bridgeGeneration, recoveryId, kind: 'local', workspaceKey: requestedWorkspace, workspacePath: requestedWorkspace, terminalOwnerId: 'fixture' },
        });
        readyDelivered = true;
        try { desktopAdapter.flushPendingFrames(); } catch { /* 无积压 */ }
        bridgeServer.ready();
        currentBridge = {
          accept: p => { try { desktopAdapter.acceptPayload(p); } catch { /* 换代/降级 */ } },
          dispose(reason) {
            if (disposed) return;
            disposed = true;
            state.bridgeDisposes.push(reason);
            try {
              session.push({ zcode_type: 'bridge-degraded', bridgeSessionId, bridgeGeneration, recoveryId, reason: reason === 'kick' ? 'source-session-replaced' : 'terminal-owner-ended' });
            } catch { /* 终端已断 */ }
            try { desktopAdapter.dispose(); } catch { /* 已释放 */ }
            try { bridgeServer.dispose(); } catch { /* 已释放 */ }
            log(`fixture bridge disposed: ${reason}`);
          },
        };
        return;
      }
      if (type === 'platform-request') {
        // 官方桌面行为（webRemoteControlManager.ts respondToPlatformRequest）：执行→success+result / 失败→success:false+error
        const { requestId, method, args } = payload;
        state.platformRequests = state.platformRequests ?? [];
        state.platformRequests.push({ method, args });
        const handler = platformHandlers[method] ?? defaultPlatformHandlers[method];
        Promise.resolve().then(() => {
          if (!handler) throw new Error(`platform method not available in fixture: ${String(method)}`);
          return handler(args);
        }).then(
          result => session.push({ zcode_type: 'platform-response', requestId, method, success: true, result }),
          error => session.push({ zcode_type: 'platform-response', requestId, method, success: false, error: String(error?.message || error) }),
        );
        return;
      }
      if (type === 'task-archive-request' || type === 'task-pin-request') {
        // 官方桌面 action 通道（webRemoteControlActionRequests.ts respondToActionRequest）：
        // Renderer 执行后回 {zcode_type: '<kind>-response', requestId, taskId, success, archived/pinned}。
        const { requestId, taskId } = payload;
        const kind = type === 'task-archive-request' ? 'archive' : 'pin';
        state.actionRequests = state.actionRequests ?? [];
        state.actionRequests.push({ kind, taskId, workspacePath: payload.workspacePath, value: kind === 'archive' ? (payload.archived ?? true) : payload.pinned });
        if (typeof state.actionHandler === 'function') {
          // 用例自定义应答（OBS-03：桌面繁忙时 Main 的 30s 上限先到、动作稍后才生效）
          Promise.resolve(state.actionHandler({ kind, taskId, workspacePath: payload.workspacePath, value: kind === 'archive' ? (payload.archived ?? true) : payload.pinned }))
            .then(fields => session.push({ zcode_type: type.replace('-request', '-response'), requestId, taskId, ...fields }));
          return;
        }
        session.push({
          zcode_type: type.replace('-request', '-response'), requestId, taskId, success: true,
          ...(kind === 'archive' ? { archived: payload.archived ?? true } : { pinned: payload.pinned }),
        });
        return;
      }
      if (type === 'rpc-frame' || type === 'rpc-frame-ack') {
        currentBridge?.accept?.(payload);
      }
    },
    onClosed: () => {},
  });

  return {
    server, ws2, state,
    async listen() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      return { port, httpOrigin: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/api/v1/remote/ws2` };
    },
    close() { try { server.close(); } catch { /* 已关 */ } },
    setOnline(value) { deviceOnline = value; },
    setHidden(value) { state.deviceHidden = Boolean(value); },
    // R29-5：模拟上游静默断开——不发自定义 close 帧，直接毁 socket（生产等价于 TCP 中断/NAT 回收）
    dropUpstreams() { for (const session of ws2.sessions) { try { session.socket?.destroy(); } catch { /* 已毁 */ } } },
    kick() {
      state.kicked = true;
      for (const session of ws2.sessions) {
        session.send({ type: 'error', code: 'KICKED', message: 'fixture kick' });
      }
      currentBridge?.dispose('kick');
    },
  };
}
