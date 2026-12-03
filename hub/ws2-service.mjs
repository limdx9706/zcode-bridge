// ws2 业务层：把候选手机页面的官方 payload 协议接到 hub 的唯一上游。
// payload schema 依据：packages/shared/src/web-remote-control.ts（官方 a4b44451）。
// DEV-03 切片范围：bootstrap / workspace-list / workspace-bridge-open / rpc-frame 直通；
// workspace-reconnect / platform-request / 视图状态推送按能力逐步补齐并如实报不支持。
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveWorkspaceScope } from './target-registry.mjs';
import { attachWs2 } from './ws2.mjs';
import { createBridgeGateway } from './bridge-gateway.mjs';

const log = (...parts) => process.stderr.write(`[ws2-svc] ${parts.join(' ')}\n`);
const TICKET_TTL_MS = 60_000;

/** 一次性 ws2 ticket：签发 60s、Upgrade 时原子消费（对齐官方 token 语义）。 */
export function createTicketStore() {
  const tickets = new Map();
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [token, entry] of tickets) if (entry.expiresAt <= now) tickets.delete(token);
  }, 30_000);
  sweeper.unref?.();
  return {
    issue() {
      const token = crypto.randomBytes(16).toString('base64url');
      tickets.set(token, { expiresAt: Date.now() + TICKET_TTL_MS });
      return { token, expires_in: Math.round(TICKET_TTL_MS / 1000) };
    },
    consume(token) {
      const entry = tickets.get(token);
      if (!entry || entry.expiresAt <= Date.now()) return false;
      tickets.delete(token);
      return true;
    },
    size() { return tickets.size; },
  };
}

/**
 * 挂载 ws2 业务端点。
 * deps:
 *   getUpstream(): { lease, desktopAppVersion, workspacePath, getClient } | null
 *     lease=上游 lease（.valid/.client，FIX-02）；workspacePath=桥绑定工作区（目标隔离权威事实）。
 *   broker:        订阅 broker（FIX-06/07）
 *   schedule(task): 统一调度入口（FIX-09，与 Codex 同一队列）
 */
export function attachWs2Service({ server, getUpstream, broker, schedule, registry = null, observer = null }) {
  const emit = (type, fields) => { try { observer?.event(type, fields); } catch { /* 观察不阻断业务 */ } };
  const tickets = createTicketStore();
  const bridges = new Map(); // terminalSid -> { gateway, workspacePath }
  const viewStates = new Map(); // terminalSid -> viewState（DEV-16 恢复用）

  const workspaceTarget = () => {
    const up = getUpstream();
    if (!up?.lease?.valid || !up.workspacePath) return [];
    return [{
      workspacePath: up.workspacePath,
      label: path.basename(up.workspacePath),
      kind: 'local',
      connectionState: 'connected',
    }];
  };

  const ws2 = attachWs2({
    server,
    path: '/ws2/terminal',
    takeTicket: url => tickets.consume(url.searchParams.get('token')),
    pairStatus: () => Boolean(getUpstream()?.lease?.valid),
    onPayload: (payload, session) => {
      const type = payload?.zcode_type;
      if (type === 'bootstrap-request') {
        const up = getUpstream();
        session.push({
          zcode_type: 'bootstrap-response',
          requestId: payload.requestId,
          success: true,
          result: {
            windowControlSessionId: 'hub-' + session.terminalSid.slice(0, 12),
            ...(up?.desktopAppVersion ? { desktopAppVersion: up.desktopAppVersion } : {}),
            workspaces: workspaceTarget(),
          },
        });
        return;
      }
      if (type === 'workspace-list-request') {
        session.push({ zcode_type: 'workspace-list-response', requestId: payload.requestId, success: true, result: { workspaces: workspaceTarget() } });
        return;
      }
      if (type === 'workspace-bridge-open') {
        const up = getUpstream();
        const requested = payload.workspaceKey;
        // DEV-05：请求作用域按官方三类身份解析；本地路径须与上游桥绑定工作区一致，
        // 远程 scope 桌面桥能力未开放（官方同等条件，能力边界记录在台账 DEV-05）。
        const scope = resolveWorkspaceScope({
          workspacePath: requested,
          workspaceIdentity: payload.workspaceIdentity,
          remoteSessionId: payload.remoteSessionId,
        });
        if (!up?.lease?.valid || !up.workspacePath || !scope || scope.kind !== 'local' || scope.key !== `path:${up.workspacePath}`) {
          const reason = !up?.lease?.valid
            ? 'workspace-closed'
            : (scope && scope.kind === 'remote' ? 'workspace-closed' : 'workspace-closed');
          emit('bridge-open-rejected', { terminalSid: session.terminalSid.slice(0, 12), reason: scope?.kind ?? 'no-scope', upstreamValid: Boolean(up?.lease?.valid) });
          session.push({ zcode_type: 'workspace-bridge-error', requestId: payload.requestId, bridgeSessionId: payload.bridgeSessionId, reason, error: 'workspace not bridgeable on this hub' });
          return;
        }
        // DEV-06：旧桥按官方语义被新开顶替（在途调用随旧 adapter 终结，页面走恢复）
        bridges.get(session.terminalSid)?.gateway.dispose('superseded-by-new-open');
        const gateway = createBridgeGateway({
          bridgeSessionId: payload.bridgeSessionId,
          generation: payload.bridgeGeneration ?? 1,
          ...(payload.recoveryId ? { recoveryId: payload.recoveryId } : {}),
          getLease: () => (up.lease?.valid ? up.lease : null),
          broker,
          ...(typeof schedule === 'function' ? { schedule } : {}),
          session,
          target: { workspacePath: up.workspacePath, ...(payload.taskId ? { taskId: payload.taskId } : {}) },
        });
        // DEV-06：桥持有注册表租约（holder=terminalSid），dispose 时释放
        const registryLease = registry
          ? registry.acquireLease(registry.resolveRef({ deviceSid: session.deviceSid }) ?? registry.defaultRef(), `bridge:${session.terminalSid.slice(0, 12)}`, { generation: payload.bridgeGeneration ?? 1 })
          : null;
        bridges.set(session.terminalSid, {
          gateway, workspacePath: up.workspacePath,
          registryLease,
          scope,
          openedAt: Date.now(),
        });
        emit('bridge-opened', { terminalSid: session.terminalSid.slice(0, 12), bridgeSessionId: gateway.bridgeSessionId.slice(0, 8), generation: payload.bridgeGeneration ?? 1, workspace: path.basename(up.workspacePath) });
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
        session.push({ zcode_type: 'platform-response', requestId: payload.requestId, method: payload.method, success: false, error: 'hub does not proxy platform methods yet' });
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
  }));

  return {
    tickets,
    ws2,
    bridgesSnapshot,
    /** 上游换代：所有桥失效并通知页面（页面走官方恢复重建） */
    onUpstreamGenerationChanged() {
      for (const [sid, entry] of bridges) {
        entry.gateway.dispose('terminal-owner-ended');
        entry.registryLease?.release();
        bridges.delete(sid);
        emit('bridge-disposed', { terminalSid: sid.slice(0, 12), reason: 'terminal-owner-ended' });
      }
    },
    bridges,
    viewStates,
  };
}
