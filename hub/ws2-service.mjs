// ws2 业务层：把候选手机页面的官方 payload 协议接到 hub 的唯一上游。
// payload schema 依据：packages/shared/src/web-remote-control.ts（官方 a4b44451）。
// DEV-03 切片范围：bootstrap / workspace-list / workspace-bridge-open / rpc-frame 直通；
// platform-request 按官方 8 方法白名单转发桌面执行（DEV-11）；workspace-reconnect / 视图状态推送逐步补齐。
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveWorkspaceScope } from './target-registry.mjs';
import { attachWs2 } from './ws2.mjs';
import { createBridgeGateway, mapInvalidationReason } from './bridge-gateway.mjs';
import { ServiceChannels } from '../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';

const log = (...parts) => process.stderr.write(`[ws2-svc] ${parts.join(' ')}\n`);
const TICKET_TTL_MS = 60_000;
// 与 shared/WEB_REMOTE_CONTROL_WORKSPACE_RECONNECT_TIMEOUT_MS 一致；测试可注入短值。
const RECONNECT_TIMEOUT_MS = 120_000;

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
export function attachWs2Service({ server, getUpstream, registry = null, observer = null, defaultRef = null, reconnectTimeoutMs = RECONNECT_TIMEOUT_MS }) {
  const emit = (type, fields) => { try { observer?.event(type, fields); } catch { /* 观察不阻断业务 */ } };
  const tickets = createTicketStore();
  const bridges = new Map(); // terminalSid -> { gateway, workspacePath, session, registryLease }
  const viewStates = new Map(); // terminalSid -> viewState（DEV-16 恢复用）
  // 每个页面只保留最后一次失效（页面、目标、桥标识为键）。挂起时丢一次仍可在重新配对后补发；
  // 新桥 open 或关页即清。latch 不跨页面/目标，MCP 与其它手机不受影响。
  const invalidations = new Map(); // terminalSid -> { bridgeSessionId, generation, recoveryId, targetRef, reason, session, deliveries }
  // 项目导航开桥是异步解析目录：同页连续切换时只让最后一次请求落地。
  const projectOpenSeq = new Map(); // terminalSid -> 序号


  /** 页面连接绑定的目标上下文：ticket 带 ref 则取该目标，否则默认目标。 */
  const upstreamFor = session => getUpstream(session?.ticket?.ref ?? null);
  const boundTargetRef = session => session?.ticket?.ref ?? defaultRef?.() ?? null;
  // 最近一次告知页面的配对状态（auth_ack / pair_status_ack）。官方页面传输层：已配对后收到
  // waiting 进入非终态等待（保持心跳轻量查询），回到 matched 自动恢复——hub 据此同步上游断开/恢复。
  const lastPairStatus = new WeakMap();
  const pairStatusOf = session => (upstreamFor(session)?.lease?.valid ? 'matched' : 'waiting');

  const shortSid = sid => String(sid).slice(0, 12);
  const invalidationTrace = inv => ({
    terminalSid: shortSid(inv.session.terminalSid),
    bridge: inv.bridgeSessionId.slice(0, 8),
    generation: inv.generation,
    target: inv.targetRef,
    reason: inv.reason,
  });
  /** 同一次失效只留一条；重复 latch 只更新原因，不叠加通知。 */
  const latchInvalidation = (session, fault) => {
    if (!session || session.tornDown || !fault?.bridgeSessionId) return null;
    const sid = session.terminalSid;
    const prev = invalidations.get(sid);
    if (prev?.bridgeSessionId === fault.bridgeSessionId && prev.generation === fault.bridgeGeneration) {
      prev.reason = mapInvalidationReason(fault.reason ?? prev.reason);
      return prev;
    }
    const inv = {
      bridgeSessionId: fault.bridgeSessionId,
      generation: fault.bridgeGeneration ?? 1,
      recoveryId: fault.recoveryId ?? null,
      targetRef: boundTargetRef(session),
      reason: mapInvalidationReason(fault.reason),
      session,
      deliveries: 0,
      at: Date.now(),
    };
    invalidations.set(sid, inv);
    emit('bridge-invalidation-latched', invalidationTrace(inv));
    flushInvalidation(session);
    return inv;
  };
  /** 配对恢复/迟到帧可补发，但同一次失效最多三次；失败时留在闩锁里等下一次触发。 */
  const flushInvalidation = (session, { repeat = false } = {}) => {
    const inv = invalidations.get(session?.terminalSid);
    if (!inv || session.tornDown || inv.deliveries >= (repeat ? 3 : 1)) return false;
    const delivered = session.push({
      zcode_type: 'bridge-degraded',
      bridgeSessionId: inv.bridgeSessionId,
      bridgeGeneration: inv.generation,
      ...(inv.recoveryId ? { recoveryId: inv.recoveryId } : {}),
      reason: inv.reason,
    });
    if (delivered) {
      inv.deliveries += 1;
      emit('bridge-invalidation-sent', { ...invalidationTrace(inv), deliveries: inv.deliveries });
    }
    return Boolean(delivered);
  };
  const clearInvalidation = session => {
    if (!session) return;
    if (invalidations.delete(session.terminalSid))
      emit('bridge-invalidation-cleared', { terminalSid: shortSid(session.terminalSid) });
  };
  /** 桥被解约（换代/关页/正常切换）：gateway、broker 和租约都释放，不发失效。 */
  const releaseBridge = (sid, entry, reason) => {
    entry.gateway.dispose(reason);
    entry.registryLease?.release();
    bridges.delete(sid);
    emit('bridge-disposed', { terminalSid: shortSid(sid), reason, target: entry.targetRef });
  };
  /** 项目草稿/切项目的目录由目标上游的 Project 通道解析（官方 prepareProjectWorkspace 语义）：
   *  hub 不自己分配目录；调用只在该目标的有效 lease 内成立，断线即抛错拒绝。 */
  const prepareProjectWorkspace = async (up, project) => {
    const client = typeof up?.getClient === 'function' ? up.getClient() : null;
    if (!client || typeof client.getChannel !== 'function') throw new Error('upstream disconnected');
    const channel = client.getChannel(ServiceChannels.Project);
    if (!channel || typeof channel.call !== 'function') throw new Error('project channel unavailable');
    const params = {
      hostId: project.hostId ?? 'local',
      ...(project.projectId !== undefined ? { projectId: project.projectId } : {}),
      ...(project.draftId !== undefined ? { draftId: project.draftId } : {}),
      ...(project.reuseDraft !== undefined ? { reuseDraft: project.reuseDraft } : {}),
    };
    const result = await channel.call('prepareSession', [params]);
    const workspacePath = result?.workspacePath;
    if (typeof workspacePath !== 'string' || !workspacePath) throw new Error('project workspace path missing');
    return workspacePath;
  };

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
      // 配对 ack 由 ws2 在回调返回后同步发出；微任务在其后补发旧桥失效，顺序与桌面一致。
      if (status === 'matched') queueMicrotask(() => flushInvalidation(session, { repeat: true }));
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
            windowControlSessionId: 'hub-' + shortSid(session.terminalSid),
            ...(up?.desktopAppVersion ? { desktopAppVersion: up.desktopAppVersion } : {}),
            workspaces: workspaceTarget(session),
          },
        });
        // 恢复中的页面在 bootstrap 之后补收一次旧桥失效（同一闩锁去重）。
        queueMicrotask(() => flushInvalidation(session, { repeat: true }));
        return;
      }
      if (type === 'workspace-list-request') {
        session.push({ zcode_type: 'workspace-list-response', requestId: payload.requestId, success: true, result: { workspaces: workspaceTarget(session) } });
        return;
      }
      if (type === 'workspace-bridge-open') {
        const up = upstreamFor(session);
        const requested = payload.workspaceKey;
        const project = payload.project && typeof payload.project === 'object' ? payload.project : null;
        const rejectOpen = (scopeKind, failureReason, error) => {
          emit('bridge-open-rejected', {
            terminalSid: shortSid(session.terminalSid), reason: scopeKind, failureReason,
            workspace: typeof requested === 'string' ? path.basename(requested) : null,
            upstreamValid: Boolean(up?.lease?.valid),
          });
          session.push({ zcode_type: 'workspace-bridge-error', requestId: payload.requestId, bridgeSessionId: payload.bridgeSessionId, reason: failureReason, error });
        };
        // openBridge 只接收已解析好的真实目录；项目导航与任务导航共用同一段建桥/交付逻辑。
        const openBridge = (workspacePath, taskId) => {
          // DEV-06：正常切换只清理旧桥（gateway/broker/租约），不推失效、不踢当前 socket。
          const previous = bridges.get(session.terminalSid);
          if (previous) releaseBridge(session.terminalSid, previous, 'superseded-by-new-open');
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
            // 降级只通知闩锁：页面收到旧 ID 的失效后按新 identity 重开，晚到帧不跨桥转发。
            notifyDegraded: fault => {
              const current = bridges.get(session.terminalSid);
              if (current?.gateway !== gateway) return;
              latchInvalidation(session, fault);
              releaseBridge(session.terminalSid, current, fault.reason);
            },
            // 桥绑定到本次解析出的真实工作区（项目导航）或页面请求的工作区（任务导航）
            target: { workspacePath, ...(taskId ? { taskId } : {}) },
          });
          // DEV-06：桥持有注册表租约（holder=terminalSid），dispose 时释放
          const registryLease = registry
            ? registry.acquireLease(up.ref ?? registry.defaultRef(), `bridge:${session.terminalSid.slice(0, 12)}`, { generation: payload.bridgeGeneration ?? 1 })
            : null;
          bridges.set(session.terminalSid, {
            gateway, workspacePath, targetRef: up.ref ?? null,
            registryLease, session, scope: resolveWorkspaceScope({ workspacePath }),
            openedAt: Date.now(),
            firstBusinessAt: null,
          });
          clearInvalidation(session); // 新 identity 的 open 已证明页面消费了旧失效
          emit('bridge-opened', { terminalSid: shortSid(session.terminalSid), bridgeSessionId: gateway.bridgeSessionId.slice(0, 8), generation: payload.bridgeGeneration ?? 1, workspace: path.basename(workspacePath) });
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
          log(`bridge open for ${shortSid(session.terminalSid)} (${gateway.bridgeSessionId.slice(0, 8)}) -> ${path.basename(workspacePath)}`);
        };

        // 项目导航与任务导航互斥：官方 project-workspace-navigation 的 requestSchema 不允许二者同传。
        if (project && payload.taskId) {
          rejectOpen('project', 'unsupported-action', 'project and taskId cannot be combined in one bridge open');
          return;
        }
        // 新建草稿/切项目（web-remote-replayable）：目录仍由桥所属方（这里是 hub）向主机解析。
        // 页面 workspaceKey 只是当前项目路径或字面量 project-navigation，不能拿来绑定桥。
        // 远程主机尚未接通，按不支持处理；解析失败不建桥、不绑定旧路径。
        if (project) {
          const hostId = project.hostId ?? 'local';
          if (hostId !== 'local') {
            rejectOpen('project', 'unsupported-action', `remote project host ${hostId} is not supported on this hub`);
            return;
          }
          if (!up?.lease?.valid) {
            rejectOpen('project', 'workspace-closed', 'workspace not bridgeable on this hub');
            return;
          }
          const sid = session.terminalSid;
          const seq = (projectOpenSeq.get(sid) ?? 0) + 1;
          projectOpenSeq.set(sid, seq);
          prepareProjectWorkspace(up, project).then(workspacePath => {
            if (session.tornDown || projectOpenSeq.get(sid) !== seq || !up.lease?.valid) return;
            emit('bridge-project-resolved', { terminalSid: shortSid(sid), workspace: path.basename(workspacePath) });
            openBridge(workspacePath, null);
          }).catch(error => {
            if (session.tornDown || projectOpenSeq.get(sid) !== seq) return;
            rejectOpen('project', 'unexpected-error', `project workspace preparation failed: ${error?.message ?? String(error)}`);
          });
          return;
        }
        // DEV-05：请求作用域按官方三类身份解析。本地路径默认须在该窗口上报的本地工作区列表内；
        // 2026-12-07（DEF-017）：带 taskId/taskHostId 的开桥=任务导航 intent——官方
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
        const hasNavigationIntent = Boolean(payload.taskId || payload.taskHostId);
        if (!up?.lease?.valid || !scope || scope.kind !== 'local' || (!inWindow && !hasNavigationIntent)) {
          rejectOpen(scope?.kind ?? 'no-scope', 'workspace-closed', 'workspace not bridgeable on this hub');
          return;
        }
        openBridge(scope.workspacePath, payload.taskId);
        return;
      }
      if (type === 'rpc-frame' || type === 'rpc-frame-ack') {
        const entry = bridges.get(session.terminalSid);
        const lateFrame = payload.bridgeSessionId && entry?.gateway.bridgeSessionId !== payload.bridgeSessionId;
        if (!entry || entry.gateway.degraded || lateFrame) {
          // 缺桥/降级的晚帧不能跨桥转发；按已闩锁的旧桥标识给一次带 ID 的失败信号，
          // 同一次失效有投递上限，不会每条帧都刷一条通知。
          const inv = invalidations.get(session.terminalSid);
          if (inv && (!payload.bridgeSessionId || payload.bridgeSessionId === inv.bridgeSessionId)) {
            flushInvalidation(session, { repeat: true });
          }
          return;
        }
        if (!entry.firstBusinessAt) {
          entry.firstBusinessAt = Date.now();
          emit('bridge-first-frame', { terminalSid: shortSid(session.terminalSid), bridge: entry.gateway.bridgeSessionId.slice(0, 8), msSinceOpen: Date.now() - entry.openedAt });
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
        // 官方 workspace-reconnect-response（desktop webRemoteControlManager:1439）经该目标的
        // appRequest 转发；requestId/workspaceKey 回填页面 id，上游 id 不出 hub。
        const requestId = payload.requestId;
        const workspaceKey = payload.workspaceKey;
        const reply = fields => session.push({ zcode_type: 'workspace-reconnect-response', requestId, workspaceKey, ...fields });
        const up = upstreamFor(session);
        const bound = typeof workspaceKey === 'string' && availableWorkspaces(session).some(
          row => resolveWorkspaceScope({ workspacePath: row.workspacePath })?.workspacePath === workspaceKey,
        );
        if (!up?.lease?.valid || typeof up.appRequest !== 'function') {
          reply({ success: false, error: 'upstream-disconnected' });
          return;
        }
        if (!bound) {
          reply({ success: false, error: 'workspace-not-bound' });
          return;
        }
        const forwardId = 'wsreconn-' + crypto.randomUUID();
        let timer;
        emit('workspace-reconnect', { terminalSid: shortSid(session.terminalSid), workspace: path.basename(workspaceKey) });
        Promise.race([
          up.appRequest({ zcode_type: 'workspace-reconnect-request', requestId: forwardId, workspaceKey }, 'workspace-reconnect-response'),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error('workspace reconnect timeout'), { code: 'reconnect-timeout' })), reconnectTimeoutMs);
          }),
        ]).then(response => {
          if (response?.zcode_type !== 'workspace-reconnect-response' ||
              response.requestId !== forwardId || response.workspaceKey !== workspaceKey) {
            return { success: false, error: 'workspace-reconnect-response-mismatch' };
          }
          if (response.success !== true) return { success: false, error: String(response.error || 'workspace reconnect failed').slice(0, 300) };
          return { success: true };
        }, error => ({ success: false, error: String(error?.message || error).slice(0, 300) }))
          .then(reply)
          .finally(() => clearTimeout(timer));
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
      if (entry) releaseBridge(session.terminalSid, entry, 'page-disconnected');
      clearInvalidation(session);
      viewStates.delete(session.terminalSid);
      log(`session ${shortSid(session.terminalSid)} closed: ${reason}`);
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
    firstBusinessMs: entry.firstBusinessAt ? Date.now() - entry.firstBusinessAt : null,
  }));

  /** 上游换代：该目标的桥全部失效（页面走官方恢复重建）；不给 ref 则全部目标。 */
  const disposeBridges = (targetRef = null) => {
    for (const [sid, entry] of [...bridges]) {
      if (targetRef !== null && entry.targetRef !== targetRef) continue;
      releaseBridge(sid, entry, 'terminal-owner-ended');
      latchInvalidation(entry.session, {
        bridgeSessionId: entry.gateway.bridgeSessionId,
        bridgeGeneration: entry.gateway.bridge.bridgeGeneration,
        recoveryId: entry.gateway.bridge.recoveryId,
        reason: 'terminal-owner-ended',
      });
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
      // 配对恢复：先让 matched 到达，再在微任务里补发旧桥失效（页面据此只重建一次）。
      if (status === 'matched') queueMicrotask(() => flushInvalidation(session, { repeat: true }));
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
    invalidations,
  };
}
