// R20-A：设备身份与名称的共享算法——hub 与 direct 共用一份，网络/凭据获取由各自适配器注入。
// 三层身份：canonical accountId（账号命名空间）→ 物理设备 deviceMid → 窗口连接 deviceSid。
// 别名（alias）永远不参与身份、路由与句柄绑定；device_ref 是稳定公开标识。
import { createHash } from 'node:crypto';

/** 解码 JWT payload（只解码不验签，与官方网页一致）；解析不出返回 null。 */
const decodeJwtPayload = jwt => {
  try {
    const parts = String(jwt ?? '').split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { return null; }
};

/**
 * canonical accountId（R20-A）：provider + JWT 里的稳定账号字段。
 * 优先非空 user_id，其次非空 sub；仅接受非空字符串（trim 后）或安全整数，
 * 编码为 JSON 元组避免分隔符碰撞（账号字段里出现 `:` 也不歧义）。
 * 两个字段都不可用的旧凭据回退 legacy accountId（`provider:name`，与 target-store 同形），
 * 标 source='legacy'——不把不同未知账号按设备名合并。
 */
export function canonicalAccountId({ provider, jwt, legacyName = null } = {}) {
  const payload = decodeJwtPayload(jwt);
  const pick = value => {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (Number.isSafeInteger(value)) return value;
    return null;
  };
  const stable = payload ? (pick(payload.user_id) ?? pick(payload.sub)) : null;
  if (stable !== null) {
    return { accountId: JSON.stringify([String(provider ?? ''), stable]), source: 'canonical' };
  }
  return { accountId: `${provider ?? ''}:${legacyName ?? ''}`, source: 'legacy' };
}

/** 稳定公开 device_ref：`dev_` + SHA-256(JSON.stringify([accountId, deviceMid])) 完整十六进制。 */
export const deviceRefOf = (accountId, deviceMid) =>
  `dev_${createHash('sha256').update(JSON.stringify([accountId, deviceMid])).digest('hex')}`;

export const isDeviceRef = value => /^dev_[0-9a-f]{64}$/.test(String(value ?? ''));
/** 完整 MID/SID（真实标识是 UUID 形状；旧登记/夹具存在不透明串——查找按全等，名称/短码永不命中）。 */
export const isFullDeviceId = value =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value ?? '').trim());

/**
 * device 参数形状分类：device_ref（dev_+64hex）或其他非空标识（完整 MID/SID，按全等在宇宙中查找）。
 * 名称与短码不作为查找键——它们不会全等命中任何 MID/SID，查找结果为 device-not-found。
 */
export function parseDeviceIdentifier(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) return null;
  if (isDeviceRef(v)) return { kind: 'ref', value: v };
  return { kind: 'id', value: v };
}

// 名称输入（R20-A）：先拒绝原始输入里的控制字符（含换行、DEL、C1）与双向文字控制字符，
// 再 trim，按 Unicode 码点计数 1–64；允许中文、emoji、常见标点（emoji 的 ZWJ/ZWNJ 连接符不拒）。
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;
// 双向文字控制：U+061C ALM、U+200E/U+200F LRM/RLM、U+202A–E、U+2066–U+2069
const BIDI_CHARS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const ALIAS_MAX_CODEPOINTS = 64;

/**
 * 别名输入校验。返回 { alias: string|null }（trim 后空串 = 清除别名，显示原名）或
 * { error: 'invalid-arguments'|'invalid-characters', message }。不接受 null/非字符串。
 */
export function normalizeAliasInput(raw) {
  if (typeof raw !== 'string') {
    return { error: 'invalid-arguments', message: 'name 必须是字符串（空字符串表示清除别名）' };
  }
  if (CONTROL_CHARS.test(raw) || BIDI_CHARS.test(raw)) {
    return { error: 'invalid-characters', message: 'name 含控制字符或双向文字控制字符，已拒绝' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { alias: null };
  const points = [...trimmed];
  if (points.length > ALIAS_MAX_CODEPOINTS) {
    return { error: 'invalid-arguments', message: `name 超长：最多 ${ALIAS_MAX_CODEPOINTS} 个字符（按 Unicode 码点计数）` };
  }
  return { alias: trimmed };
}

/**
 * 名称显示顺序（R20-A）：非空 alias → relay 设备原名 → 已保存官方链接的 name 参数
 * （必须该 MID 对应——由调用方保证传入的是该 MID 链接的 name）→ `设备 <MID前8位>`。
 * 不回退 auth.name/creds.name（账号名不冒充设备名）。
 */
export function resolveDisplayName({ alias, originalName, savedLinkName, deviceMid } = {}) {
  if (typeof alias === 'string' && alias.trim()) return { name: alias, source: 'alias' };
  if (typeof originalName === 'string' && originalName.trim()) return { name: originalName, source: 'relay' };
  if (typeof savedLinkName === 'string' && savedLinkName.trim()) return { name: savedLinkName, source: 'saved-link' };
  return { name: `设备 ${String(deviceMid ?? '').slice(0, 8)}`, source: 'mid-short' };
}

/** 官方 relay 设备行规范化（只保留已知非敏感字段；探测失败/形状异常的行变 null 字段）。 */
export const normalizeProbeRow = row => ({
  device_sid: typeof row?.device_sid === 'string' && row.device_sid ? row.device_sid : null,
  device_mid: typeof row?.device_mid === 'string' && row.device_mid ? row.device_mid : null,
  name: typeof row?.name === 'string' && row.name.trim() ? row.name.trim() : null,
  online: typeof row?.online === 'boolean' ? row.online : null,
});

/**
 * 设备宇宙（R20-C/R20-D 共用）：把「每账号探测行 + 已登记目标 + 元数据」合并成以
 * (accountId, deviceMid) 为键的组——不同账号同 MID 不合并。输入 accounts：
 *   [{ accountId, accountSource, probe: { rows: [row], error: string|null },
 *      targets: [{ ref, deviceMid, deviceSid, linkName, isDefault }] }]
 * metadata：createDeviceMetadata 实例（可 null）。每组含在线证据、别名、展示名与 device_ref。
 * liveSidsOf：可选 (accountId, deviceMid) → [sid]（组内已核实活窗口，如 hub 已连上游的 SID）
 * ——按「账号+MID」取，避免同 MID 多账号互相污染；计入窗口候选，是直接证据而非未知状态的推断。
 */
export function buildDeviceUniverse({ accounts, metadata = null, liveSidsOf = null, now = Date.now } = {}) {
  const groups = new Map(); // `${accountId}\u0000${mid}` → group
  const groupOf = (accountId, mid) => {
    const key = `${accountId}\u0000${mid}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        account_id: accountId, account_identity_source: null, device_mid: mid,
        device_ref: deviceRefOf(accountId, mid),
        probeRows: [], probeError: null, probeSids: [], // 探测到的窗口（含离线证据行）
        targets: [],
        liveSids: new Set(liveSidsOf?.(accountId, mid) ?? []), // 已核实的活窗口（如已连上游，按账号+MID）
        originalName: null, linkName: null, metadataError: null,
      };
      groups.set(key, g);
    }
    return g;
  };
  for (const account of accounts ?? []) {
    const failedProbe = account.probe?.error != null;
    for (const raw of (failedProbe ? [] : account.probe?.rows ?? [])) {
      const row = normalizeProbeRow(raw);
      if (!row.device_sid || !row.device_mid) continue;
      const g = groupOf(account.accountId, row.device_mid);
      g.account_identity_source = account.accountSource ?? null;
      g.probeRows.push(row);
      if (!g.probeSids.includes(row.device_sid)) g.probeSids.push(row.device_sid);
      if (row.online === true && !g.originalName) g.originalName = row.name;
      if (!g.originalName && row.name) g.originalName = row.name;
    }
    if (failedProbe) {
      for (const target of account.targets ?? []) {
        const g = groupOf(account.accountId, target.deviceMid);
        g.account_identity_source = account.accountSource ?? null;
        g.probeError ??= String(account.probe.error);
      }
    }
    for (const target of account.targets ?? []) {
      const g = groupOf(account.accountId, target.deviceMid);
      g.account_identity_source = account.accountSource ?? null;
      g.targets.push(target);
      if (typeof target.linkName === 'string' && target.linkName.trim() && !g.linkName) g.linkName = target.linkName.trim();
    }
  }
  // 仅存在于元数据的设备（已核实归属、离线/未登记）：补组，方便 device_ref 解析与离线改名
  if (metadata) {
    let entries = [];
    try { entries = metadata.list?.() ?? []; } catch { /* 损坏文件：读取失败按无元数据处理 */ }
    for (const entry of entries) {
      const g = groupOf(entry.accountId, entry.deviceMid);
      g.account_identity_source ??= entry.accountIdentitySource ?? null;
    }
  }
  return [...groups.values()].map(g => {
    // 元数据别名（读取失败/损坏不阻塞列表——alias 置 null）
    let alias = null;
    let revision = 0;
    if (metadata) {
      try {
        const entry = metadata.get(g.account_id, g.device_mid);
        if (entry) { alias = entry.alias; revision = entry.revision ?? 0; }
      } catch (error) { g.metadataError = error?.code ?? 'metadata-corrupt'; }
    }
    const onlineSids = g.probeRows.filter(row => row.online === true).map(row => row.device_sid);
    const offlineKnown = g.probeRows.some(row => row.online === false);
    // 活连接是直接证据，但探测的明确「离线」答案优先于活连接（DEF-019：仍连着的上游
    // 不把中继已报离线的设备算作在线）。
    const offlineSids = new Set(g.probeRows.filter(row => row.online === false).map(row => row.device_sid));
    const liveSids = [...g.liveSids].filter(sid => !offlineSids.has(sid));
    const confirmedOnline = [...new Set([...onlineSids, ...liveSids])];
    const onlineState = confirmedOnline.length > 0 ? 'online'
      : g.probeError ? 'unknown' : offlineKnown ? 'offline' : 'unknown';
    const display = resolveDisplayName({ alias, originalName: g.originalName, savedLinkName: g.linkName, deviceMid: g.device_mid });
    return {
      account_id: g.account_id,
      account_identity_source: g.account_identity_source ?? 'legacy',
      device_mid: g.device_mid,
      device_ref: g.device_ref,
      device_sid: confirmedOnline[0] ?? g.targets[0]?.deviceSid ?? g.probeSids[0] ?? null,
      alias,
      revision,
      original_name: g.originalName,
      saved_link_name: g.linkName,
      display_name: display.name,
      name_source: display.source,
      online_state: onlineState,
      online: onlineState === 'online', // 老布尔字段兼容：仅探测/活连接确认的在线为 true（未知不冒充在线）
      is_default: g.targets.some(target => target.isDefault),
      connections: confirmedOnline.map(sid => ({ device_sid: sid })),
      discovery_status: g.probeError ? 'failed' : 'ok',
      ...(g.probeError ? { discovery_error: g.probeError } : {}),
      ...(g.metadataError ? { metadata_error: g.metadataError } : {}),
      _probeSids: g.probeSids,
      _targets: g.targets,
      _liveSids: confirmedOnline,
    };
  });
}

/**
 * 设备标识解析（R20-C）：device_ref / 完整 MID / 完整 SID → 宇宙中的唯一组。
 * 同一标识命中多个账号或 MID → device-ambiguous（带候选，让调用方指定完整目标），绝不任选；
 * 名称/短码不作为查找键；未知 device_ref 不回退按字符串当 MID 再猜。
 * 返回 { group, matched: 'ref'|'mid'|'sid' }；找不到抛 device-not-found，歧义抛 device-ambiguous。
 */
export function resolveInUniverse({ universe, device }) {
  const parsed = parseDeviceIdentifier(device);
  if (!parsed) {
    throw Object.assign(new Error('无法识别的设备标识：device 接受 device_ref、完整 device_mid 或完整 device_sid（用设备列表查看），不支持名称或短码'),
      { code: 'invalid-arguments' });
  }
  if (parsed.kind === 'ref') {
    const hits = universe.filter(group => group.device_ref === parsed.value);
    if (hits.length === 1) return { group: hits[0], matched: 'ref' };
    throw Object.assign(new Error(`device_ref 不在当前可访问设备中：${parsed.value.slice(0, 12)}…（用 zcode_task_inspect(view=devices) 重新获取）`),
      { code: 'device-not-found' });
  }
  const value = parsed.value;
  const byMid = universe.filter(group => group.device_mid === value);
  const bySid = universe.filter(group =>
    group._probeSids.includes(value) || group._targets.some(target => target.deviceSid === value) || group._liveSids.includes(value));
  const candidatesOf = group => ({
    device_ref: group.device_ref, device_mid: group.device_mid,
    device_sid: group.device_sid ?? value, display_name: group.display_name,
  });
  if (byMid.length + bySid.length > 1) {
    throw Object.assign(new Error(`设备标识命中多台设备（不同账号或同 SID 多设备）：请用候选里的完整 device_ref 指定目标`),
      { code: 'device-ambiguous', candidates: [...byMid, ...bySid].map(candidatesOf) });
  }
  if (byMid.length === 1) return { group: byMid[0], matched: 'mid' };
  if (bySid.length === 1) return { group: bySid[0], matched: 'sid', sid: value };
  throw Object.assign(new Error(`设备不在可访问账号内或未登记：${value}（用 zcode_task_inspect(view=devices) 核对）`),
    { code: 'device-not-found' });
}

/**
 * 会话操作的窗口选择（R20-C 窗口策略）：显式 SID 精确定位（离线/未知→device-offline）；
 * 按 MID/ref：恰好一个在线窗口→选它；多个→device-window-ambiguous（列候选，由 agent 显式选 SID）；
 * 没有在线窗口→device-offline。元数据/列表操作不走这里（不需要窗口）。
 */
export function selectWindowForSession({ group, matched, sid = null }) {
  const onlineSids = group._liveSids ?? [];
  if (matched === 'sid') {
    if (!onlineSids.includes(sid)) {
      throw Object.assign(new Error(`窗口 ${sid} 不在线（显式 SID 精确定位，不自动换窗口）`), { code: 'device-offline' });
    }
    return sid;
  }
  if (onlineSids.length === 1) return onlineSids[0];
  if (onlineSids.length === 0) {
    throw Object.assign(new Error('设备当前没有在线窗口（离线或未知状态，不据此发送）'), { code: 'device-offline' });
  }
  throw Object.assign(new Error(`设备 ${group.display_name}（${group.device_mid.slice(0, 8)}…）有多个在线窗口：请用完整 device_sid 显式选择`),
    { code: 'device-window-ambiguous', candidates: onlineSids.map(device_sid => ({ device_ref: group.device_ref, device_mid: group.device_mid, device_sid })) });
}
