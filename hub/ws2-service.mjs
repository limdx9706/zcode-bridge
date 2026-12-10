// ws2 业务层：把候选手机页面的官方 payload 协议接到 hub 的唯一上游。
// payload schema 依据：packages/shared/src/web-remote-control.ts（官方 a4b44451）。
// DEV-03 切片范围：bootstrap / workspace-list / workspace-bridge-open / rpc-frame 直通；
// platform-request 按官方 8 方法白名单转发桌面执行（DEV-11）；workspace-reconnect / 视图状态推送逐步补齐。
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveWorkspaceScope } from './target-registry.mjs';
import { attachWs2 } from './ws2.mjs';
import { createBridgeGateway } from './bridge-gateway.mjs';

const log = (...parts) => process.stderr.write(`[ws2-svc] ${parts.join(' ')}\n`);
const TICKET_TTL_MS = 60_000;

// 平台方法白名单（DEV-11）：与官方 WebRemoteControlPlatformMethodArgsMap 的键一一对应
// （packages/shared/src/web-remote-control.ts）。hub 不自行实现，只把白名单内的请求原样转发给
// 桌面执行并回传结果；白名单外一律拒绝——不向手机开放任意反射 RPC。
export const PLATFORM_METHODS = Object.freeze([
  'isDockerAvailable', 'listWSLDistros', 'listDockerContainers', 'listSSHConfigAliases',
  'createTempTextAttachment', 'loadMcpFromUserDirectory', 'saveMcpToUserDirectory', 'migrateLegacyCommonMcp',
]);
const PLATFORM_REQUEST_TIMEOUT_MS = 60_000;

/** 一次性 ws2 ticket：签发 60s、Upgrade 时原子消费（对齐官方 token 语义）。 */
export function createTicketStore() {
  const tickets = new Map();
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [token, entry] of tickets) if (entry.expiresAt <= now) tickets.delete(token);
  }, 30_000);
  sweeper.unref?.();
  return {
    /** 签发；ref = ticket 绑定的目标（DEV-04：页面选了哪台设备，连接就只走那台的上游）。 */
    issue(ref = null) {
      const token = crypto.randomBytes(16).toString('base64url');
      tickets.set(token, { expiresAt: Date.now() + TICKET_TTL_MS, ref });
      return { token, expires_in: Math.round(TICKET_TTL_MS / 1000), ref };
    },
    /** 消费并取出绑定目标；无效/过期返回 null。 */
    take(token) {
      const entry = tickets.get(token);
      if (!entry || entry.expiresAt <= Date.now()) return null;
      tickets.delete(token);
      return { ref: entry.ref ?? null };
    },
    consume(token) { return Boolean(this.take(token)); },
    size() { return tickets.size; },
  };
}

/**
 * 挂载 ws2 业务端点。
 * deps:
 *   getUpstream(ref): 该目标的 { ref, lease, desktopAppVersion, workspacePath, getClient, appRequest,
 *     broker, schedule(task) } | null —— ref 来自页面 ticket 绑定的目标（DEV-04）；null 取默认目标。
 *     lease=上游 lease（.valid/.client，FIX-02）；workspacePath=桥绑定工作区（目标隔离权威事实）。
 *   defaultRef(): 默认目标 ref——ticket 不带 ref 的页面连接跟随它（与 upstreamFor 的取法一致）。
 */
export function attachWs2Service({ server, getUpstream, registry = null, observer = null, defaultRef = null }) {
  const emit = (type, fields) => { try { observer?.event(type, fields); } catch { /* 观察不阻断业务 */ } };
  const tickets = createTicketStore();
  const bridges = new Map(); // terminalSid -> { gateway, workspacePath }
  const viewStates = new Map(); // terminalSid -> viewState（DEV-16 恢复用）

  /** 页面连接绑定的目标上下文：ticket 带 ref 则取该目标，否则默认目标。 */
  const upstreamFor = session => getUpstream(session?.ticket?.ref ?? null);
  const boundTargetRef = session => session?.ticket?.ref ?? defaultRef?.() ?? null;
  // 最近一次告知页面的配对状态（auth_ack / pair_status_ack）。官方页面传输层：已配对后收到
  // waiting 进入非终态等待（保持心跳轻量查询），回到 matched 自动恢复——hub 据此同步上游断开/恢复。
  const lastPairStatus = new WeakMap();
  const pairStatusOf = session => (upstreamFor(session)?.lease?.valid ? 'matched' : 'waiting');

  // 可开桥的工作区 = 上游窗口上报的本地工作区（DEV-05）。官方桌面挂接本地工作区时用的是窗口共享 host
  // （webRemoteControlSharedHostAttachments.ts attachLocalHost，不看 workspacePath），agent 方法带显式
  // workspacePath 路由——所以同一座上游桥可服务窗口内全部本地工作区，不需要为切换工作区重建上游。
  const availableWorkspaces = (session = null) => (upstreamFor(session)?.workspaces ?? []);
  const workspaceTarget = (session = null) => availableWorkspaces(session).map(row => ({
    workspacePath: row.workspacePath,
    label: path.basename(row.workspacePath),
    kind: 'local',
    connectionState: 'connected',
  }));

  const ws2 = attachWs2({
    server,
    path: '/ws2/terminal',
    takeTicket: url => {
      const ticket = tickets.take(url.searchParams.get('token'));
      return ticket ? { ref: ticket.ref } : false; // 真值挂在 session.ticket（hub/ws2.mjs）
    },
    pairStatus: session => {
      const status = pairStatusOf(session);
      lastPairStatus.set(session, status);
      return status === 'matched';
    },
    onPayload: (payload, session) => {
      const type = payload?.zcode_type;
      if (type === 'bootstrap-request') {
        const up = upstreamFor(session);
        session.push({
          zcode_type: 'bootstrap-response',
          requestId: payload.requestId,
          success: true,
          result: {
            windowControlSessionId: 'hub-' + session.terminalSid.slice(0, 12),
            ...(up?.desktopAppVersion ? { desktopAppVersion: up.desktopAppVersion } : {}),
            workspaces: workspaceTarget(session),
          },
        });
        return;
      }
      if (type === 'workspace-list-request') {
        session.push({ zcode_type: 'workspace-list-response', requestId: payload.requestId, success: true, result: { workspaces: workspaceTarget(session) } });
        return;
      }
      if (type === 'workspace-bridge-open') {
        const up = upstreamFor(session);
        const requested = payload.workspaceKey;
        // DEV-05：请求作用域按官方三类身份解析。本地路径默认须在该窗口上报的本地工作区列表内；
        // 2026-12-07（DEF-017）：带 taskId/taskHostId/project 的开桥=任务导航 intent——官方
        // webRemoteControlManager.buildWorkspaceBridge 对这类请求走 prepareProjectWorkspace
        // 按需挂载工作区，不要求预在列表（置顶定时任务行的工作区即不在上报列表）。
        // 无 intent 的裸路径仍按官方语义拒绝（"目标工作区不在当前桌面窗口"）；
        // 远程 scope（workspaceIdentity / remoteSessionId）需要桌面挂接远程会话 host，hub 尚未接通，按不可开桥拒绝。
        const scope = resolveWorkspaceScope({
          workspacePath: requested,
          workspaceIdentity: payload.workspaceIdentity,
          remoteSessionId: payload.remoteSessionId,
        });
        const inWindow = scope?.kind === 'local' && availableWorkspaces(session).some(row => row.workspacePath === scope.workspacePath);
        const hasNavigationIntent = Boolean(payload.taskId || payload.taskHostId || payload.project);
        if (!up?.lease?.valid || !scope || scope.kind !== 'local' || (!inWindow && !hasNavigationIntent)) {
          emit('bridge-open-rejected', { terminalSid: session.terminalSid.slice(0, 12), reason: scope?.kind ?? 'no-scope', workspace: typeof requested === 'string' ? path.basename(requested) : null, upstreamValid: Boolean(up?.lease?.valid) });
          session.push({ zcode_type: 'workspace-bridge-error', requestId: payload.requestId, bridgeSessionId: payload.bridgeSessionId, reason: 'workspace-closed', error: 'workspace not bridgeable on this hub' });
          return;
        }
        // DEV-06：旧桥按官方语义被新开顶替（在途调用随旧 adapter 终结，页面走恢复）
        bridges.get(session.terminalSid)?.gateway.dispose('superseded-by-new-open');
        const gateway = createBridgeGateway({
          bridgeSessionId: payload.bridgeSessionId,
          generation: payload.bridgeGeneration ?? 1,
          ...(payload.recoveryId ? { recoveryId: payload.recoveryId } : {}),
          getLease: () => (up.lease?.valid ? up.lease : null),
          broker: up.broker, // 每个目标各自的 broker（订阅/命令台账不跨目标）
          // R28-A：Hub 队列按页面 ticket 绑定的目标注入；排队输入不静默回退桌面队列
          ...(up.hubQueue ? { hubQueue: up.hubQueue } : {}),
          ...(typeof up.schedule === 'function' ? { schedule: up.schedule } : {}),
          session,
          // 桥绑定到页面请求的工作区（窗口内任一本地工作区）；上游仍是该目标唯一的那条连接
          target: { workspacePath: scope.workspacePath, ...(payload.taskId ? { taskId: payload.taskId } : {}) },
        });
        // DEV-06：桥持有注册表租约（holder=terminalSid），dispose 时释放
        const registryLease = registry
          ? registry.acquireLease(up.ref ?? registry.defaultRef(), `bridge:${session.terminalSid.slice(0, 12)}`, { generation: payload.bridgeGeneration ?? 1 })
          : null;
        bridges.set(session.terminalSid, {
          gateway, workspacePath: scope.workspacePath, targetRef: up.ref ?? null,
          registryLease,
          scope,
          openedAt: Date.now(),
        });
        emit('bridge-opened', { terminalSid: session.terminalSid.slice(0, 12), bridgeSessionId: gateway.bridgeSessionId.slice(0, 8), generation: payload.bridgeGeneration ?? 1, workspace: path.basename(scope.workspacePath) });
        // 时序关键（REV-03/FIX-10）：先交付 ready（页面据此创建 adapter/ChannelClient 与
        // pendingRelayProtocol），再 activate() 发 Initialize——不用固定 sleep。
        session.push({
          zcode_type: 'workspace-bridge-ready',
          requestId: payload.requestId,
          bridgeSessionId: gateway.bridgeSessionId,
          bridgeGeneration: gateway.bridge.bridgeGeneration,
          recoveryId: gateway.bridge.recoveryId,
          bridge: gateway.bridge,
        });
        gateway.activate();
        log(`bridge open for ${session.terminalSid.slice(0, 8)} -> ${up.workspacePath}`);
        return;
      }
      if (type === 'rpc-frame' || type === 'rpc-frame-ack') {
        const entry = bridges.get(session.terminalSid);
        if (!entry || entry.gateway.degraded) {
          // 无桥时的帧：官方协议按 bridgeSessionId 幂等消费，缺桥即丢弃（页面会走恢复）
          return;
        }
        entry.gateway.acceptPayload(payload);
        return;
      }
      if (type === 'mobile-view-state-update') {
        viewStates.set(session.terminalSid, payload.viewState ?? null);
        return;
      }
      if (type === 'mobile-task-view-update' || type === 'telemetry-report' || type === 'mobile-diagnostic') {
        return; // 记录型/遥测：DEV-07 观察性接入，当前只收不放
      }
      if (type === 'workspace-reconnect-request') {
        session.push({ zcode_type: 'workspace-reconnect-response', requestId: payload.requestId, workspaceKey: payload.workspaceKey, success: false, error: 'hub reconnect pending DEV-16' });
        return;
      }
      if (type === 'platform-request') {
        // 平台方法代理（DEV-11）：白名单内原样转发桌面（桌面 platformHandlers 执行），回传结果。
        // requestId 在 hub 侧重新关联：页面的 id 不出 hub，桌面的 id 不进页面。
        const requestId = payload.requestId;
        const method = payload.method;
        const reply = fields => session.push({ zcode_type: 'platform-response', requestId, method, ...fields });
        if (typeof requestId !== 'string' || !requestId || !PLATFORM_METHODS.includes(method)) {
          reply({ success: false, error: `platform method not allowed: ${String(method)}` });
          return;
        }
        const up = upstreamFor(session);
        if (!up?.lease?.valid || typeof up.appRequest !== 'function') {
          reply({ success: false, error: 'upstream disconnected' });
          return;
        }
        emit('platform-request', { method: String(method), terminalSid: session.terminalSid.slice(0, 12) });
        let timer;
        Promise.race([
          up.appRequest({ zcode_type: 'platform-request', method, args: payload.args }, 'platform-response'),
          new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('platform request timeout'), { code: 'platform-timeout' })), PLATFORM_REQUEST_TIMEOUT_MS); }),
        ]).then(response => {
          // 注意：不能在此抛错——同一个 then() 的第二参不接第一参抛出的异常（会成为未处理拒绝）。
          if (response?.zcode_type !== 'platform-response' || response.method !== method) {
            return { success: false, error: 'platform response mismatch' };
          }
          if (response.success !== true) return { success: false, error: String(response.error || 'platform request failed').slice(0, 300) };
          return { success: true, result: response.result };
        }, error => ({ success: false, error: String(error?.message || error).slice(0, 300) }))
          .then(reply)
          .finally(() => clearTimeout(timer));
        return;
      }
      if (type === 'task-archive-request' || type === 'task-pin-request' || type === 'workspace-create-request') {
        // 官方 action 通道（DEF-018，2026-12-07）：页面归档/置顶/建工作区请求原样转发桌面，
        // 由桌面 Renderer 执行后回 '<kind>-response'（webRemoteControlActionRequests.ts 语义）。
        // 旧实现落在 unrouted 被静默丢弃——页面归档按钮无响应、hub 无法批量归档测试会话。
        // requestId 不出 hub：转发时摘掉页面 id（protocol 生成上游 id），响应回填页面 id。
        const requestId = payload.requestId;
        const responseType = type.replace('-request', '-response');
        const reply = fields => session.push({ zcode_type: responseType, requestId, ...(payload.taskId ? { taskId: payload.taskId } : {}), ...fields });
        const up = upstreamFor(session);
        if (!up?.lease?.valid || typeof up.appRequest !== 'function') {
          reply({ success: false, error: 'upstream disconnected' });
          return;
        }
        const { requestId: _drop, ...forward } = payload;
        emit('action-request', { type, terminalSid: session.terminalSid.slice(0, 12) });
        let actionTimer;
        Promise.race([
          up.appRequest(forward, responseType),
          new Promise((_, reject) => { actionTimer = setTimeout(() => reject(Object.assign(new Error('action request timeout'), { code: 'action-timeout' })), PLATFORM_REQUEST_TIMEOUT_MS); }),
        ]).then(response => {
          if (response?.zcode_type !== responseType) return { success: false, error: 'action response mismatch' };
          if (response.success !== true) return { success: false, error: String(response.error || 'action failed').slice(0, 300) };
          const { zcode_type: _t, requestId: _r, taskId: _task, ...rest } = response;
          return { success: true, ...rest };
        }, error => ({ success: false, error: String(error?.message || error).slice(0, 300) }))
          .then(reply)
          .finally(() => clearTimeout(actionTimer));
        return;
      }
      if (type === 'hub-queue-list-request' || type === 'hub-queue-cancel-request' || type === 'hub-queue-resend-request') {
        // R28-A：手机页面查询/取消 Hub 队列项（不是桌面队列的编辑/立即发送能力）。
        // R29-0：resend = 重新发送派发永久失败的排队项（同一 commandId，桌面按 sourceCommandId 幂等）。
        const requestId = payload.requestId;
        const reply = fields => session.push({ zcode_type: type.replace('-request', '-response'), requestId, ...fields });
        const up = upstreamFor(session);
        if (!up?.hubQueue) {
          reply({ success: false, error: 'hub-queue-unavailable',
            message: '当前目标没有可用的 Hub 队列：排队输入未受理，不会回退到桌面队列' });
          return;
        }
        // 手机桥只操作 phone 角色登记的排队项；其他角色的项需用原角色或 admin 令牌处理。
        const outcome = type === 'hub-queue-list-request'
          ? up.hubQueue.list({ session_id: payload.session_id ?? null, role: 'phone' })
          : type === 'hub-queue-cancel-request'
            ? up.hubQueue.cancel({ operation_id: payload.operation_id, session_id: payload.session_id ?? null,
              reason: payload.reason ?? null, role: 'phone' })
            : up.hubQueue.resend({ operation_id: payload.operation_id, session_id: payload.session_id ?? null, role: 'phone' });
        emit('hub-queue', { type, terminalSid: session.terminalSid.slice(0, 12), ok: outcome.ok !== false });
        reply({ success: outcome.ok !== false, ...outcome });
        return;
      }
      if (type === 'mobile-task-view-request') {
        session.push({ zcode_type: 'mobile-task-view-update', epoch: payload.epoch, seq: 0, bridgeSessionId: bridges.get(session.terminalSid)?.gateway.bridgeSessionId ?? 'none', view: null });
        return;
      }
      log(`unrouted payload type: ${type}`);
    },
    onClosed: (session, reason) => {
      const entry = bridges.get(session.terminalSid);
      if (entry) {
        entry.gateway.dispose('page-disconnected');
        entry.registryLease?.release();
        bridges.delete(session.terminalSid);
        emit('bridge-disposed', { terminalSid: session.terminalSid.slice(0, 12), reason: 'page-disconnected' });
      }
      viewStates.delete(session.terminalSid);
      log(`session ${session.terminalSid.slice(0, 8)} closed: ${reason}`);
    },
  });

  const bridgesSnapshot = () => [...bridges.entries()].map(([sid, entry]) => ({
    terminalSid: sid.slice(0, 12),
    bridgeSessionId: entry.gateway.bridgeSessionId.slice(0, 8),
    generation: entry.gateway.bridge.bridgeGeneration,
    degraded: entry.gateway.degraded,
    scope: entry.scope?.key ?? null,
    openedAt: entry.openedAt,
    leaseHolder: entry.registryLease ? `bridge:${sid.slice(0, 12)}` : null,
    target: entry.targetRef,
  }));

  /** 上游换代：该目标的桥全部失效（页面走官方恢复重建）；不给 ref 则全部目标。 */
  const disposeBridges = (targetRef = null) => {
    for (const [sid, entry] of bridges) {
      if (targetRef !== null && entry.targetRef !== targetRef) continue;
      entry.gateway.dispose('terminal-owner-ended');
      entry.registryLease?.release();
      bridges.delete(sid);
      emit('bridge-disposed', { terminalSid: sid.slice(0, 12), reason: 'terminal-owner-ended', target: entry.targetRef });
    }
  };

  /** 把各页面连接的配对状态与上游现状对齐：只给状态有变的连接发 pair_status_ack。
   *  页面据此进入 waiting（非终态：保持心跳、不进失败页）或回到 matched 并重建桥。 */
  const syncPairStatus = () => {
    for (const session of ws2.sessions) {
      if (!session.authenticated) continue;
      const status = pairStatusOf(session);
      if (lastPairStatus.get(session) === status) continue;
      lastPairStatus.set(session, status);
      session.send({ type: 'pair_status_ack', terminal_sid: session.terminalSid, pair_status: status });
    }
  };

  /** 是否有已认证的页面连接绑定在该目标上（后台重连的"有人在等"判据）。 */
  const hasSessions = targetRef => {
    for (const session of ws2.sessions) {
      if (session.authenticated && boundTargetRef(session) === targetRef) return true;
    }
    return false;
  };

  return {
    tickets,
    ws2,
    bridgesSnapshot,
    onUpstreamGenerationChanged: disposeBridges,
    /** 上游被动断开（DEF-021）。顺序关键：先终结桥——bridge-degraded 必须在页面仍处于 paired 时送达
     *  （waiting 态的页面传输层会丢弃应用帧），页面才会把桥标记失效并进入官方恢复；随后同步配对状态为
     *  waiting，页面的恢复走"重连 socket → 等设备回到 matched"的非终态路径，不消耗桥重建重试预算。 */
    onUpstreamLost(targetRef = null) {
      disposeBridges(targetRef);
      syncPairStatus();
    },
    syncPairStatus,
    hasSessions,
    bridges,
    viewStates,
  };
}
