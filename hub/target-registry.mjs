// 目标注册表（DEV-04）+ 工作区作用域（DEV-05）+ 租约台账（DEV-06）。
// 身份规则：target ref = accountId::deviceMid::deviceSid；展示名称永不参与身份/查找。
// hub 当前真实上游只有一个桌面目标（ENV-02 单窗口）；注册表结构支持多目标，
// 多目标行为由受控夹具覆盖（真实桌面能力边界见台账 DEV-05 行）。
import crypto from 'node:crypto';

export const targetRefOf = ({ accountId, deviceMid, deviceSid }) =>
  `${accountId}::${deviceMid}::${deviceSid}`;

/** 工作区作用域解析（DEV-05）：本地路径 / workspaceIdentity / remoteSessionId 是三种不同身份；
 *  路径相同不代表同一工作区。generation 由桥会话另带。 */
export function resolveWorkspaceScope({ workspacePath, workspaceIdentity, remoteSessionId } = {}) {
  if (workspaceIdentity?.trim()) {
    return { kind: 'remote', key: `identity:${workspaceIdentity.trim()}`, workspaceIdentity: workspaceIdentity.trim() };
  }
  if (remoteSessionId?.trim()) {
    return { kind: 'remote', key: `session:${remoteSessionId.trim()}`, remoteSessionId: remoteSessionId.trim() };
  }
  if (typeof workspacePath === 'string' && workspacePath.trim()) {
    return { kind: 'local', key: `path:${workspacePath}`, workspacePath };
  }
  return null;
}

// 已释放的租约只保留一小段供观察/对账；活跃租约永不因上限被回收。
export const RELEASED_LEASE_LIMIT = 64;

export function createTargetRegistry({ now = Date.now } = {}) {
  /** ref -> {
   *    accountId, deviceMid, deviceSid, name, platform, registeredAt,
   *    live: {phase, generation, desktopAppVersion, workspacePath, error} | null,
   *    leases: Map<leaseId, {holder, takenAt, releasedAt|null, generation}>
   *  }
   */
  const targets = new Map();
  let defaultRef = null;

  const requireTarget = ref => {
    const target = targets.get(ref);
    if (!target) throw Object.assign(new Error(`target-not-registered: ${ref}`), { code: 'target-not-registered' });
    return target;
  };

  return {
    /** 注册/更新目标（幂等）。返回 ref。 */
    register({ accountId, deviceMid, deviceSid, name, platform, source = 'desktop' }) {
      if (!accountId || !deviceMid || !deviceSid) {
        throw Object.assign(new Error('target-identity-required'), { code: 'target-identity-required' });
      }
      const ref = targetRefOf({ accountId, deviceMid, deviceSid });
      const existing = targets.get(ref);
      if (existing) {
        existing.name = name ?? existing.name;
        existing.platform = platform ?? existing.platform;
        existing.source = source;
        return ref;
      }
      targets.set(ref, {
        ref, accountId, deviceMid, deviceSid,
        name: name ?? null, platform: platform ?? null, source,
        registeredAt: now(), live: null,
        leases: new Map(),
      });
      // 首个目标即默认（legacy API 兼容：不显式带目标的请求落到它）
      if (!defaultRef) defaultRef = ref;
      return ref;
    },

    unregister(ref) {
      const target = targets.get(ref);
      if (!target) return false;
      const outstanding = [...target.leases.values()].filter(l => !l.releasedAt);
      if (outstanding.length) {
        throw Object.assign(new Error('target-has-outstanding-leases'), {
          code: 'target-has-outstanding-leases', holders: outstanding.map(l => l.holder),
        });
      }
      targets.delete(ref);
      if (defaultRef === ref) defaultRef = targets.keys().next().value ?? null;
      return true;
    },

    get(ref) { return targets.get(ref) ?? null; },
    defaultRef() { return defaultRef; },
    /** 显式 ref 优先；否则按 sid/mid 查找（名称绝不参与）；否则默认目标。 */
    resolveRef({ ref, deviceSid, deviceMid } = {}) {
      if (ref && targets.has(ref)) return ref;
      if (deviceSid) {
        for (const target of targets.values()) {
          if (target.deviceSid === deviceSid && (!deviceMid || target.deviceMid === deviceMid)) return target.ref;
        }
        return null; // 显式 sid 未注册：不允许静默落到默认目标（目标隔离，INV-02）
      }
      return defaultRef;
    },
    /** 默认目标兼容（旧 API：无目标参数）——仅在没有显式 sid 时使用。 */
    requireDefault() { return requireTarget(defaultRef); },

    setLiveState(ref, live) { requireTarget(ref).live = live; },

    /** 租约台账（DEV-06）：持有者（bridge/codex-call/probe…）显式持有与释放。 */
    acquireLease(ref, holder, { generation = null } = {}) {
      const target = requireTarget(ref);
      const leaseId = crypto.randomUUID();
      target.leases.set(leaseId, { holder, generation, takenAt: now(), releasedAt: null });
      return {
        leaseId, ref, holder,
        release() {
          const entry = target.leases.get(leaseId);
          if (!entry || entry.releasedAt) return;
          entry.releasedAt = now();
          // 已释放的历史项有界；只淘汰最旧的已释放项，活跃租约不受影响。
          const released = [...target.leases.entries()].filter(([, l]) => l.releasedAt);
          for (const [oldId] of released.slice(0, Math.max(0, released.length - RELEASED_LEASE_LIMIT))) {
            target.leases.delete(oldId);
          }
        },
      };
    },

    /** 上游换代：该目标未释放租约全部标记失效（不删除记录——观察与对账需要） */
    markGenerationChanged(ref, generation) {
      const target = targets.get(ref);
      if (!target) return;
      for (const entry of target.leases.values()) {
        if (!entry.releasedAt && generation != null && entry.generation != null && entry.generation !== generation) {
          entry.stale = true;
        }
      }
    },

    outstandingLeases(ref) {
      const target = targets.get(ref);
      if (!target) return [];
      return [...target.leases.entries()]
        .filter(([, l]) => !l.releasedAt)
        .map(([leaseId, l]) => ({ leaseId, holder: l.holder, generation: l.generation, takenAt: l.takenAt, stale: Boolean(l.stale) }));
    },

    /** 观察快照（DEV-07）：live 由调用方注入；不含任何令牌/正文。 */
    snapshot() {
      return [...targets.values()].map(target => ({
        ref: target.ref,
        accountId: target.accountId,
        deviceMid: target.deviceMid,
        deviceSid: target.deviceSid,
        name: target.name,
        platform: target.platform,
        source: target.source,
        registeredAt: target.registeredAt,
        isDefault: target.ref === defaultRef,
        live: target.live,
        leases: {
          outstanding: target.leases ? this.outstandingLeases(target.ref).length : 0,
          total: target.leases ? target.leases.size : 0,
        },
      }));
    },

    size() { return targets.size; },
  };
}
