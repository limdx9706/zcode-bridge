// ws2 业务层：把候选手机页面的官方 payload 协议接到 hub 的唯一上游。
// payload schema 依据：packages/shared/src/web-remote-control.ts（官方 a4b44451）。
// DEV-03 切片范围：bootstrap / workspace-list / workspace-bridge-open / rpc-frame 直通；
// workspace-reconnect / platform-request / 视图状态推送按能力逐步补齐并如实报不支持。
import path from 'node:path';
import crypto from 'node:crypto';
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
export function attachWs2Service({ server, getUpstream, broker, schedule }) {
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
        if (!up?.lease?.valid || !up.workspacePath || requested !== up.workspacePath) {
          // 目标隔离：页面只能桥到上游实际绑定的工作区（reason 用官方 FailureReason 枚举）
          session.push({ zcode_type: 'workspace-bridge-error', requestId: payload.requestId, bridgeSessionId: payload.bridgeSessionId, reason: 'workspace-closed', error: 'workspace not bridgeable on this hub' });
          return;
        }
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
        bridges.set(session.terminalSid, { gateway, workspacePath: up.workspacePath });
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
        bridges.delete(session.terminalSid);
      }
      viewStates.delete(session.terminalSid);
      log(`session ${session.terminalSid.slice(0, 8)} closed: ${reason}`);
    },
  });

  return {
    tickets,
    ws2,
    /** 上游换代：所有桥失效并通知页面（页面走官方恢复重建） */
    onUpstreamGenerationChanged() {
      for (const [sid, entry] of bridges) {
        entry.gateway.dispose('terminal-owner-ended');
        bridges.delete(sid);
      }
    },
    bridges,
    viewStates,
  };
}
