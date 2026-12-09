#!/usr/bin/env node
// 常驻共享桥 hub：Codex 与手机复用同一远控连接；业务与 direct 模式共用。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { createSessionService } from '../lib/session-service.mjs';
import { desktopCompatibility } from '../lib/compat.mjs';
import { summarizeMessage } from '../lib/terminal.mjs';
import { Upstream, PRIORITY } from './upstream.mjs';
import { validateTool } from '../lib/bridge.mjs';
import { attachWs2Service } from './ws2-service.mjs';
import { createSubscriptionBroker } from './subscription-broker.mjs';
import { createTargetRegistry } from './target-registry.mjs';
import { createObserver, assembleObserveReport } from './observe.mjs';
import { getV4ClientId } from '../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';
import { probeRelayDevices } from '../vendor/codex-mobile-bridge/zcode-official/protocol.mjs';
import { createTargetStore, validateCredentials } from './target-store.mjs';
import { createExecutionWait, isOperationId, waitMaxBudgetMs } from '../lib/execution-wait.mjs';
import { createHubWaitEngine } from './hub-wait-engine.mjs';

const VERSION = '0.8.4';
const DATA_DIR = process.env.ZCODE_HUB_DATA || '/data';
const PORT = Number(process.env.ZCODE_HUB_PORT) || 18790;
const ADMIN_TOKEN = process.env.ZCODE_HUB_ADMIN_TOKEN || '';
const CODEX_TOKEN = process.env.ZCODE_HUB_CODEX_TOKEN || '';
const PHONE_TOKEN = process.env.ZCODE_HUB_PHONE_TOKEN || '';
const WEB_DIR = process.env.ZCODE_HUB_WEB || path.join(path.dirname(fileURLToPath(import.meta.url)), 'web-dist');
const MAX_BODY = 256 * 1024;
const SESSION_ID = /^sess_[A-Za-z0-9-]{8,}$/;
const PROVIDERS = ['zai', 'zai_cn', 'bigmodel'];
const HINTS = {
  'device-offline': 'ZCode 桌面端的 Web 远程控制不在线，请在桌面端打开远控对话框',
  'device-not-owned': '远控链接已失效（桌面端重开过远控），请在 Mac 上用新链接执行 zcode-remote login --push',
  'terminal-replaced': '终端被另一个连接顶替（例如手机远控网页），请重试',
  'credentials-missing': '服务器上还没有智谱凭据或远控链接，请在 Mac 上执行 zcode-remote push',
};

if (ADMIN_TOKEN.length < 32 || CODEX_TOKEN.length < 32 || PHONE_TOKEN.length < 32) {
  console.error('ZCODE_HUB_ADMIN_TOKEN、ZCODE_HUB_CODEX_TOKEN 与 ZCODE_HUB_PHONE_TOKEN 必须至少 32 字符');
  process.exit(2);
}
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

// ---------- 目标配对存储（DEV-04）：多套配对，身份 account::设备MID::窗口SID ----------
// 展示名不参与身份；旧版单凭据 credentials.json 首次加载自动迁移为一个目标（默认）。
const targetStore = createTargetStore({
  file: path.join(DATA_DIR, 'targets.json'),
  legacyFile: path.join(DATA_DIR, 'credentials.json'),
});
const contexts = new Map(); // ref → { ref, target, up, broker }（每目标一条上游 + 一个 broker）
let ws2Service = null; // attachWs2Service 返回值；目标上游换代时回调终结该目标的桥

// 目标注册表（DEV-04）+ 观察环（DEV-07）。
const registry = createTargetRegistry();
const observer = createObserver({ ringMax: 512 });

const credsSummaryOf = target => ({
  present: true, provider: target.creds.provider, name: target.creds.name || null,
  savedAt: target.creds.savedAt || null, linkSaved: Boolean(target.creds.link),
});
const credsSummary = () => {
  const target = targetStore.get(targetStore.defaultRef());
  return target ? credsSummaryOf(target) : { present: false, linkSaved: false };
};

// 夹具依赖：把 vendor runtime 对 zcode.z.ai 的 HTTP/WS 请求改指本地夹具（仅路径保持官方形状）。
// ZCODE_RELAY_FIXTURE_ORIGIN 为默认；ZCODE_RELAY_FIXTURE_ORIGINS='{"<sid或mid>":"http://…"}' 可按目标指定（多设备夹具）。
const fixtureOrigins = () => {
  try { return JSON.parse(process.env.ZCODE_RELAY_FIXTURE_ORIGINS || '{}'); } catch { return {}; }
};
const makeRelayFixtureDeps = origin => ({
  fetcher: async (input, init) => {
    const url = typeof input === 'string' ? new URL(input) : input;
    return fetch(origin + url.pathname, init);
  },
  createSocket: url => {
    const parsed = new URL(url);
    return new WebSocket(origin.replace(/^http/, 'ws') + parsed.pathname + parsed.search);
  },
});
// 按设备的夹具源覆盖：启动时取自 ZCODE_RELAY_FIXTURE_ORIGINS；运行中可经
// PUT /v1/admin/fixture-origin 登记（仅夹具模式存在；生产无 ZCODE_RELAY_FIXTURE_ORIGIN 时该端点与映射均不存在）。
const fixtureOriginOverrides = new Map(Object.entries(fixtureOrigins()));
const relayDepsFor = target => {
  if (!process.env.ZCODE_RELAY_FIXTURE_ORIGIN) return null;
  const origin = fixtureOriginOverrides.get(target.deviceSid) ?? fixtureOriginOverrides.get(target.deviceMid)
    ?? process.env.ZCODE_RELAY_FIXTURE_ORIGIN;
  return makeRelayFixtureDeps(origin);
};

/**
 * 目标上下文（上游连接 + 该目标专属 broker）。ref 为空取默认目标。
 * 默认目标 = 首个登记的配对：Codex/旧 API 沿用它；手机在页面上选择设备不改变默认（DEV-04）。
 * 未登记的显式 ref 直接抛 target-not-found——绝不静默落到默认目标（目标隔离）。
 */
const contextFor = (ref = null) => {
  const target = ref ? targetStore.get(ref) : targetStore.get(targetStore.defaultRef());
  if (!target) {
    if (ref) throw Object.assign(new Error(`target-not-found: ${ref}`), { code: 'target-not-found' });
    throw Object.assign(new Error('credentials-missing'), { code: 'credentials-missing' });
  }
  const existing = contexts.get(target.ref);
  if (existing && !existing.up.closed) return existing;
  const entry = { ref: target.ref, target, up: null, broker: null };
  const upstream = new Upstream({
    // R-U1（0.8.2）：单轮建连的传输超时与外层预算都可配（受控测试用短值让 device-offline
    // 快速失败，从而可观察 reconnectAttempts 递增与退避计划）
    jwt: target.creds.jwt, link: target.creds.link,
    timeoutMs: Number(process.env.ZCODE_HUB_CONNECT_TIMEOUT_MS) > 0
      ? Number(process.env.ZCODE_HUB_CONNECT_TIMEOUT_MS) : 90_000,
    reconnectBudgetMs: Number(process.env.ZCODE_HUB_RECONNECT_BUDGET_MS) > 0
      ? Number(process.env.ZCODE_HUB_RECONNECT_BUDGET_MS) : 90_000,
    onGenerationChanged: () => {
      // 该目标上游换代：它的页面桥全部失效（页面走官方恢复），其 broker 托管订阅一并作废。
      entry.broker?.resetForGeneration();
      ws2Service?.onUpstreamGenerationChanged(target.ref);
      // 上游已恢复：把该目标的页面配对状态同步回 matched（页面立即重建桥，不等下一次心跳）。
      ws2Service?.syncPairStatus();
      observer.event('upstream-generation-changed', { target: target.ref, generation: upstream.generation ?? null });
    },
    // 上游被动断开（DEF-021）：瞬间作废该目标的页面桥与托管订阅，页面配对状态同步为 waiting。
    onLost: reason => {
      entry.broker?.resetForGeneration();
      ws2Service?.onUpstreamLost(target.ref);
      observer.event('upstream-lost', { target: target.ref, reason });
    },
    // R-U1（0.8.2）：后台重连不再以页面在线为前提——桌面端升级/重启后 hub 主动追连，
    // MCP/Codex 按请求访问的设备也能自动恢复。ZCODE_HUB_ALWAYS_RECONNECT=0 可关（回到旧行为）。
    keepReconnecting: () => Boolean(ws2Service?.hasSessions(target.ref)) || process.env.ZCODE_HUB_ALWAYS_RECONNECT !== '0',
    ...(relayDepsFor(target) ? { relayDeps: relayDepsFor(target) } : {}),
  });
  entry.up = upstream;
  const broker = createSubscriptionBroker({
    getClient: () => (entry.up && !entry.up.closed && entry.up.connected ? entry.up.getClient() : null),
    upstreamClientId: getV4ClientId(),
    // DEV-08/10：命令提交与手机网关共用同一优先级队列；交互回答的优先级继承由 broker 判定。
    // 页面命令是单条无状态 RPC，按并发形态派发（不再排在页面的读取后面）。
    enqueue: (task, { priority } = {}) => entry.up.call(priority ?? PRIORITY.PHONE, task, { concurrent: true, label: 'zcode-agent.sendConversationCommandV4' }),
  });
  entry.broker = broker;
  upstream.channelWrapper = broker.wrappedAgentChannel();
  // OBS-04：数据层（Codex attach 的会话 store）的订阅并入本目标的 broker——每层一个 owner，
  // 与页面共用同一条上游订阅（桌面 remember() 约束：同连接同主题的第二条订阅会顶掉第一条）。
  upstream.dataLayerChannelFor = ownerId => broker.wrappedAgentChannel(ownerId);
  upstream.dataLayerRelease = ownerId => broker.dropClient(ownerId);
  registry.register({
    accountId: target.accountId, deviceMid: target.deviceMid, deviceSid: target.deviceSid,
    name: target.creds.name || target.deviceSid, platform: process.platform, source: 'hub-target',
  });
  contexts.set(target.ref, entry);
  return entry;
};

/** 释放某目标的连接（删除配对时）。 */
const releaseContext = ref => {
  const entry = contexts.get(ref);
  if (!entry) return;
  contexts.delete(ref);
  entry.broker?.resetForGeneration();
  try { entry.up.close(); } catch { /* 已释放 */ }
  ws2Service?.onUpstreamGenerationChanged(ref);
};

// 连接快照驱动注册表 live 状态（轮询，不侵入 upstream 内部）。
const syncRegistryFromUpstream = () => {
  for (const entry of contexts.values()) {
    try {
      const snap = entry.up.snapshot();
      registry.setLiveState(entry.ref, {
        phase: snap.phase, generation: snap.generation,
        desktopAppVersion: snap.desktopAppVersion, workspacePath: snap.workspacePath,
        error: snap.error,
      });
      registry.markGenerationChanged(entry.ref, snap.generation);
    } catch { /* 该目标尚未连接 */ }
  }
};
const syncRegistryTimer = setInterval(syncRegistryFromUpstream, 5000);
syncRegistryTimer.unref?.();
observer.event('hub-started', { version: VERSION });

/**
 * 设备列表（官方 GET /api/v1/remote/device 形状）：账号级合并（2026-12-06 多设备修复）。
 * 官方语义是"账号下全部配对设备"——页面拿账号 jwt 同源问中继，任何已配对桌面自动可见。
 * 我们此前只列 target-store 登记目标，导致多设备账号只见到一台（生产实证：单登记、账号实有 6 行）。
 * 现为两路探测合并：
 * - 逐目标探测各自 relay（夹具语义：每目标 relay 只答自己的行，保 DEV-04 行为）；
 * - 另用默认目标 jwt 做一次账号级探测，补齐未登记的账号设备。
 * 结果按 mid 分组（官方 DeviceGroup：一台物理设备一组），组内在线行优先作 device_sid；
 * 名称优先级：登记目标名 > relay 行名 > mid 短码；探测失败按上游快照/离线回退。
 * 行形状是 hub 的合并行（每个在线窗口一条 connection），不是官方中继的逐连接记录：官方入口拿到
 * 逐连接记录后自己按 mid 分组、同一台电脑多窗口时弹连接选择层——页面端口（web/src/remote/ports.ts）
 * 负责把这里的合并行按 connections 展开回逐连接记录。CLI/MCP 的 device 参数按 mid 或 sid 都能选。
 */
const listDevices = async () => {
  const targets = targetStore.list();
  const probeRow = async (jwt, deps) => {
    try {
      const rows = await probeRelayDevices({ jwt }, deps ?? {});
      return Array.isArray(rows) ? rows : [];
    } catch { return []; }
  };
  const def = targetStore.get(targetStore.defaultRef());
  const [perTarget, accountRows] = await Promise.all([
    Promise.all(targets.map(async target => ({ target, rows: await probeRow(target.creds.jwt, relayDepsFor(target)) }))),
    def ? probeRow(def.creds.jwt, relayDepsFor(def)) : Promise.resolve([]),
  ]);
  const groups = new Map(); // mid -> { rows: Map<sid, row>, rowName, savedAt, targetRefs }
  const groupOf = mid => {
    let g = groups.get(mid);
    if (!g) { g = { rows: new Map(), rowName: null, savedAt: Number.POSITIVE_INFINITY, targetRefs: new Set() }; groups.set(mid, g); }
    return g;
  };
  for (const { target, rows } of perTarget) {
    const row = rows.find(item => item?.device_sid === target.deviceSid && item?.device_mid === target.deviceMid) ?? null;
    const g = groupOf(target.deviceMid);
    g.rows.set(target.deviceSid, row ?? { device_sid: target.deviceSid, device_mid: target.deviceMid, online: null });
    if (typeof row?.name === 'string' && row.name.trim()) g.rowName = g.rowName ?? row.name.trim();
    g.savedAt = Math.min(g.savedAt, Math.floor((target.creds.savedAt ?? Date.now()) / 1000));
    g.targetRefs.add(target.ref);
  }
  for (const row of accountRows) {
    if (!row?.device_sid || !row?.device_mid) continue;
    const g = groupOf(row.device_mid);
    if (!g.rows.has(row.device_sid)) g.rows.set(row.device_sid, row);
    if (!g.rowName && typeof row.name === 'string' && row.name.trim()) g.rowName = row.name.trim();
  }
  return [...groups.entries()].map(([mid, g]) => {
    const entries = [...g.rows.entries()];
    const onlineRows = entries.filter(([, row]) => row?.online === true);
    const picked = onlineRows[0]
      ?? entries.find(([sid]) => targets.some(t => t.deviceSid === sid))
      ?? entries[0];
    const [deviceSid, pickedRow] = picked;
    const matchedTarget = targets.find(t => t.deviceMid === mid && t.deviceSid === deviceSid)
      ?? targets.find(t => t.deviceMid === mid);
    const snap = matchedTarget ? contexts.get(matchedTarget.ref)?.up.snapshot?.() ?? null : null;
    // 在线状态以中继探测的明确答案为准（行里 online 为 true/false）；全部行都无结论（online=null，
    // 即探测失败）才回退到上游连接快照——仍连着的连接不能把中继已报离线的设备算作在线。
    const probedRows = entries.filter(([, row]) => typeof row?.online === 'boolean');
    const online = probedRows.length > 0 ? onlineRows.length > 0 : Boolean(snap?.connected);
    // 名称权威序（与旧实现一致）：relay 行名 > 登记目标名 > 组内任意行名 > mid 短码
    const fallbackName = `设备 ${String(mid).slice(0, 8)}`;
    const name = (typeof pickedRow?.name === 'string' && pickedRow.name.trim())
      || matchedTarget?.creds.name || g.rowName || fallbackName;
    return {
      device_sid: deviceSid,
      device_mid: mid,
      online,
      // 未带 device 参数时，Codex/旧 API 默认操作这台（targetStore 的默认目标）
      is_default: Boolean(matchedTarget && matchedTarget.ref === targetStore.defaultRef()),
      created_at: Number.isFinite(g.savedAt) ? g.savedAt : 0,
      meta: {
        name: name || fallbackName,
        ...(snap?.desktopAppVersion ? { version: snap.desktopAppVersion } : {}),
      },
      // F2：逐行兼容性（读 snap.desktopAppVersion——与 meta.version 同源）
      compatibility: desktopCompatibility(snap?.desktopAppVersion ?? null),
      connections: onlineRows.map(([sid]) => ({ device_sid: sid, terminal_sid: 'upstream', created_at: 0, meta: {} })),
    };
  }).sort((a, b) => Number(b.online) - Number(a.online) || a.created_at - b.created_at);
};

/** 账号级设备行探测（默认目标 jwt）；探测失败按空列表处理。 */
const probeAccountRows = async () => {
  const def = targetStore.get(targetStore.defaultRef());
  if (!def) return [];
  try {
    const rows = await probeRelayDevices({ jwt: def.creds.jwt }, relayDepsFor(def) ?? {});
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
};

/**
 * 未登记设备的按需登记（官方语义：账号内已配对设备无需预登记）。
 * 校验：账号级探测必须含该 sid+mid（绝不给账号外设备建目标）；
 * 凭据复用默认目标 jwt + 官方形状合成 link。返回登记后的目标，不可登记返回 null。
 * rows：调用方已取得的账号行（避免同一请求内重复探测）。
 */
const autoRegisterDevice = async (sid, mid, rows = null) => {
  const def = targetStore.get(targetStore.defaultRef());
  if (!def || !sid || !mid) return null;
  const list = rows ?? await probeAccountRows();
  const row = list.find(item => item?.device_sid === sid && item?.device_mid === mid) ?? null;
  if (!row) return null;
  const name = (typeof row.name === 'string' && row.name.trim()) || `设备 ${String(mid).slice(0, 8)}`;
  const put = targetStore.put({
    jwt: def.creds.jwt, provider: def.creds.provider, name,
    link: `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(sid)}&mid=${encodeURIComponent(mid)}`,
  });
  observer.event('target-auto-registered', { ref: put.ref, deviceSid: sid, deviceMid: mid, source: 'account-device-list' });
  return targetStore.get(put.ref) ?? targetStore.findByDevice(sid, mid);
};

/**
 * 设备标识（device_mid 或 device_sid）→ 目标。目标身份是 账号::MID::窗口SID，桌面端重开远控会换 SID：
 * - 显式 SID 命中登记目标：窗口级身份，照用；未登记但账号行里有：登记它；
 * - 同 MID 的登记目标里有在线连接的：沿用；
 * - 否则查账号行的该 MID：在线行已登记则沿用、未登记（换了窗口）则登记；
 *   没有在线行时沿用最近登记的目标（可能离线，由上游连接如实报错）；
 * - 账号内查不到且无登记：null（调用方 404，绝不落默认）。
 */
const pickTarget = async device => {
  const registered = targetStore.list();
  const bySid = registered.find(target => target.deviceSid === device);
  if (bySid) return bySid;
  const sameMid = registered.filter(target => target.deviceMid === device);
  const latest = list => list.reduce((newest, target) => ((target.creds.savedAt ?? 0) > (newest.creds.savedAt ?? 0) ? target : newest), list[0]) ?? null;
  const connected = sameMid.find(target => contexts.get(target.ref)?.up.connected);
  if (connected) return connected;
  const rows = await probeAccountRows();
  const asSid = rows.find(item => item?.device_sid === device);
  if (asSid) return autoRegisterDevice(asSid.device_sid, asSid.device_mid, rows);
  const midRows = rows.filter(item => item?.device_mid === device);
  if (!midRows.length) return latest(sameMid);
  const online = midRows.filter(item => item.online === true);
  const hit = online.find(item => sameMid.some(target => target.deviceSid === item.device_sid));
  if (hit) return sameMid.find(target => target.deviceSid === hit.device_sid);
  if (online.length) return autoRegisterDevice(online[0].device_sid, online[0].device_mid, rows);
  return sameMid.length ? latest(sameMid) : autoRegisterDevice(midRows[0].device_sid, midRows[0].device_mid, rows);
};

/**
 * 业务请求的目标上下文：显式 ?target=<ref>（或 body.target）优先，其次 ?device=<device_mid|sid>
 * （pickTarget：已登记/在线行命中；账号内未登记走自动登记；账号外 404 不落默认），否则默认目标。
 */
const resolveContext = async (url, body = {}) => {
  const ref = url.searchParams.get('target') || body?.target || null;
  if (ref) return contextFor(ref);
  const raw = url.searchParams.get('device') ?? (typeof body?.device === 'string' ? body.device : null);
  const device = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  if (!device) return contextFor(null);
  const target = await pickTarget(device);
  if (!target) throw Object.assign(new Error(`device-not-found: ${device}`), { code: 'device-not-found' });
  return contextFor(target.ref);
};

// Codex 的调用走高优先级（数值小），手机的调用走默认。
const PRIORITY_CODEX = 0;
const PRIORITY_PHONE = 10;
const codexCall = (ctx, task) => ctx.up.call(PRIORITY_CODEX, task);
const phoneCall = (ctx, task) => ctx.up.call(PRIORITY_PHONE, task);
const callFor = (role, ctx) => (role === 'phone' ? phoneCall.bind(null, ctx) : codexCall.bind(null, ctx));

// ---------- 处理器：返回 [状态码, 响应体] ----------
const defaultInfo = () => {
  try { return contextFor().up.info; } catch (error) { return { connected: false, error: errorCode(error) }; }
};
const targetsSummary = () => targetStore.list().map(target => {
  // R-U2（0.8.2）：targets[].upstream 带可解释的重连状态（phase/desktop 版本/最近失败/退避计划）
  let upstream = null;
  try { upstream = contextFor(target.ref).up.snapshot(); } catch { /* 未装配目标：省略 upstream */ }
  return {
    ref: target.ref, deviceMid: target.deviceMid, deviceSid: target.deviceSid,
    provider: target.creds.provider, name: target.creds.name || null, isDefault: target.ref === targetStore.defaultRef(),
    ...(upstream ? { upstream: {
      phase: upstream.phase, connected: upstream.connected,
      desktopAppVersion: upstream.desktopAppVersion,
      lastError: upstream.lastError, lastLostReason: upstream.lastLostReason,
      lastLostAt: upstream.lastLostAt, reconnectAttempts: upstream.reconnectAttempts,
      nextRetryAt: upstream.nextRetryAt,
    } } : {}),
  };
});
/** 新工具/新路由能力（S5 起随版本对外声明；旧客户端可据此判断 hub 是否支持）。 */
/** wait（0.6.0）：POST /v1/operations/wait 的独立等待路由；旧客户端按 capabilities 判断。 */
const capabilities = () => ({ interactions: true, deviceSelection: true, stop: true, taskActions: true, wait: true });
/** 带 device 的请求：所选设备尚未连接时后台预热首连（不阻塞回执；结果由后续调用的快照反映）。 */
const warmUpstream = ctx => {
  const snap = ctx.up.snapshot();
  if (!snap.connected && !snap.connecting) void ctx.up.connect().catch(() => { /* 结果由快照反映 */ });
};
const handleStatus = (ctx = null) => [200, {
  ok: true, hub: { version: VERSION }, credentials: ctx ? credsSummaryOf(ctx.target) : credsSummary(), capabilities: capabilities(),
  ...(ctx ? { device: {
    ref: ctx.ref, deviceMid: ctx.target.deviceMid, deviceSid: ctx.target.deviceSid,
    isDefault: ctx.ref === targetStore.defaultRef(),
  } } : {}),
  upstream: ctx ? ctx.up.info : defaultInfo(),
}];

/** 上游未连时先连（admin 归档与 codex 归档共用同一语义）。 */
const ensureUpstream = async ctx => {
  if (ctx.up.connected) return true;
  try { await ctx.up.connect(); return true; } catch { return false; }
};

// OBS-03：桌面 Main 等 Renderer 执行动作的上限是 30s（官方 WEB_REMOTE_CONTROL_RENDERER_ACTION_TIMEOUT_MS）。
// 桌面繁忙时 Renderer 的回执晚于这个上限：Main 已回 success:false "…timed out"，而动作稍后仍会生效。
// 超时类失败不直接当失败回给调用方——按任务树读回对账（窗口内轮询），给出确定结论。
const envMs = (name, fallback) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback);
const ACTION_READBACK_WINDOW_MS = envMs('ZCODE_HUB_ACTION_READBACK_WINDOW_MS', 45_000);
const ACTION_READBACK_INTERVAL_MS = envMs('ZCODE_HUB_ACTION_READBACK_INTERVAL_MS', 3_000);
const isActionTimeout = error => /timed?\s*out|timeout/i.test(String(error ?? ''));
const ACTION_UNCONFIRMED_NOTE = '桌面繁忙：动作在回执上限内未确认，可能延迟生效。稍后用 read / list 读回确认；重试同一动作是幂等的。';

/**
 * 单个任务的官方 action 通道请求（DEF-018 / S4 共用）：
 * task-archive-request → task-archive-response / task-pin-request → task-pin-response。
 * 回执三态：success（桌面确认）/ 普通失败 / 超时类失败（带 wanted，由 runTaskActions 读回对账后定论）。
 */
const runTaskAction = async (ctx, { kind, taskId, workspacePath, value }) => {
  const field = kind === 'archive' ? 'archived' : 'pinned';
  let response;
  try {
    response = await ctx.up.appRequest({
      zcode_type: kind === 'archive' ? 'task-archive-request' : 'task-pin-request',
      taskId, workspacePath,
      [field]: value,
    }, kind === 'archive' ? 'task-archive-response' : 'task-pin-response');
  } catch (error) {
    response = { success: false, error: String(error?.message || error) };
  }
  if (response?.success === true) return { success: true, [field]: response[field] ?? value };
  const error = String(response?.error || `${kind} failed`).slice(0, 200);
  if (isActionTimeout(error)) return { success: false, error, wanted: { taskId, workspacePath, field, value } };
  return { success: false, error };
};

/** 逐条执行；超时类失败合并到一次读回对账（一批只需一个窗口，而不是每条各等一个窗口）。 */
const runTaskActions = async (ctx, role, items) => {
  const outcomes = [];
  for (const item of items) outcomes.push(await runTaskAction(ctx, item));
  const wanted = outcomes.filter(outcome => outcome.wanted).map(outcome => outcome.wanted);
  if (wanted.length === 0) return outcomes;
  // wanted 逐项标 confirmed；窗口内没等到目标状态的保持 success:false + unconfirmed
  const deadline = Date.now() + ACTION_READBACK_WINDOW_MS;
  for (;;) {
    try {
      const tree = await callFor(role, ctx)(environment => environment.services.projectService.readTree({}));
      const rows = Array.isArray(tree?.tasks) ? tree.tasks : [];
      for (const item of wanted) {
        const row = rows.find(candidate => candidate?.taskId === item.taskId && (!item.workspacePath || candidate.workspacePath === item.workspacePath));
        if (row && row[item.field] === item.value) item.confirmed = true;
      }
    } catch { /* 读回失败：窗口内重试，末次错误即下面的 unconfirmed */}
    if (wanted.every(item => item.confirmed) || Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, ACTION_READBACK_INTERVAL_MS));
  }
  return outcomes.map(({ wanted: wantedItem, ...outcome }) => (wantedItem?.confirmed
    ? { success: true, [wantedItem.field]: wantedItem.value, reconciled: 'readback' }
    : wantedItem ? { ...outcome, unconfirmed: true, note: ACTION_UNCONFIRMED_NOTE } : outcome));
};

/** 队列内读一次任务树，得到 taskId → workspacePath（归档/置顶路由的入参解析）。 */
const taskWorkspaces = async (ctx, role) => {
  const tree = await callFor(role, ctx)(environment => environment.services.projectService.readTree({}));
  return new Map((Array.isArray(tree?.tasks) ? tree.tasks : [])
    .filter(row => row?.taskId && row?.workspacePath && !row.deleted)
    .map(row => [row.taskId, row.workspacePath]));
};

const handleAdminStatus = async () => {  const base = { ok: true, hub: { version: VERSION }, credentials: credsSummary(), targets: targetsSummary(), defaultTarget: targetStore.defaultRef() };
  return [200, { ...base, upstream: defaultInfo() }];
};

const handlePutCredentials = body => {
  const { creds, error } = validateCredentials(body);
  if (error) return [400, { ok: false, error }];
  const { ref, defaultRef } = targetStore.put(creds);
  // 同一目标更新凭据：旧连接必须作废（jwt 已换），下次使用按新凭据重连
  releaseContext(ref);
  return [200, { ok: true, target: ref, defaultTarget: defaultRef, credentials: credsSummary(), targets: targetsSummary() }];
};
const handleDeleteTarget = url => {
  const ref = url.searchParams.get('target');
  if (!ref) return [400, { ok: false, error: 'target-required' }];
  if (!targetStore.get(ref)) return [404, { ok: false, error: 'target-not-found' }];
  releaseContext(ref);
  try { registry.unregister(ref); } catch { /* 仍有租约：注册表保留，配对已删除 */ }
  targetStore.remove(ref);
  return [200, { ok: true, defaultTarget: targetStore.defaultRef(), targets: targetsSummary() }];
};

// ---------- 统一执行等待引擎（0.6.0，W01/W03/W05） ----------
// waiter 的读取走后台优先级 + 同 key 合并（DEV-09）：多个 waiter / 页面刷新共享一次上游读取，
// 不占调度独占位、不做 full 历史轮询。句柄落盘 DATA_DIR/operations.json——hub 重启后按原句柄续等
// （发送回执未确认的句柄载入为 unknown，绝不自动重发）。等待时机在 HTTP 处理层（队列外）。
const waitEngine = createExecutionWait({ file: path.join(DATA_DIR, 'operations.json') });
const hubEngine = createHubWaitEngine({
  waitEngine,
  // service 此时尚未定义：经闭包惰性引用（首次调用发生在初始化完成之后）
  service: { history: (env, args) => service.history(env, args), inspect: (env, args) => service.inspect(env, args) },
  getContextByRef: ref => contextFor(ref),
});
const service = createSessionService({ engine: hubEngine });
// P3 后台推进器：无调用方挂等也把 working 操作推进到终态并落盘（调用方断开重连秒回、
// tasks/get 与 GET /v1/operations/:id 直读缓存快照）；间隔 ZCODE_WAIT_SWEEP_MS（默认 5s）
hubEngine.startSweeper();
process.once('exit', () => hubEngine.stopSweeper());
const phoneReadCall = (ctx, key, task) => ctx.up.callRead(key, 20, task); // PRIORITY.PHONE_BACKGROUND（合并）
const listTask = query => async environment => [200, await service.list(environment, {
  workspace: query.get('workspace') || '', q: query.get('q') || '',
  limit: Math.min(200, Math.max(1, Number(query.get('limit')) || 50)),
})];
const handleListSessions = (query, role, ctx) => (role === 'phone'
  ? phoneReadCall(ctx, `sessions:${query.get('q') ?? ''}`, listTask(query)) // 后台级+合并（DEV-09）
  : codexCall(ctx, listTask(query)));

const handleHistory = (sessionId, body, role, ctx) => {
  const includeState = body?.include_state === true;
  const task = async environment => {
    const history = await service.history(environment, {
      session_id: sessionId, limit: Math.min(200, Math.max(1, Number(body?.limit) || 20)), full: body?.full === true,
    });
    if (!includeState) return [200, history];
    // 同一队列任务内附带权威状态（不二次入队）；状态不可得不影响历史读取
    let state;
    try { state = await service.state(environment, { session_id: sessionId }); }
    catch (error) { state = { ok: false, error: errorCode(error), message: String(error?.message || error).slice(0, 200) }; }
    return [200, { ...history, state }];
  };
  // 手机历史轮询：后台级 + 同会话合并（DEV-09）；Codex 保持前台优先
  return role === 'phone' ? phoneReadCall(ctx, `history:${sessionId}:${body?.full === true ? 'full' : 'brief'}:${includeState ? 'state' : ''}`, task) : codexCall(ctx, task);
};

const handleSend = (sessionId, body, role, ctx) => {
  const call = callFor(role, ctx);
  const text = String(body?.text ?? '');
  if (!text.trim() || text.length > 100000) return Promise.resolve([400, { ok: false, error: 'invalid-text' }]);
  const waitSeconds = Math.min(300, Math.max(0, Number(body?.wait_seconds ?? body?.waitSeconds) || 0));
  // FIX-09（INV-04）：提交是队列里的短任务；回复等待在队列外——0.6.0 起经统一等待引擎
  // （W03：轻量摘要读取 + 自适应退避 + 后台优先级合并；删除本函数里的 full-200 轮询副本）。
  // 每次受理都注册稳定句柄：wait=0 也可稍后 POST /v1/operations/wait 续等（W01）。
  return (async () => {
    const submitted = await call(environment => service.submitSend(environment, {
      session_id: sessionId, text, mode: ['send', 'queue', 'guide'].includes(body?.mode) ? body.mode : 'send',
      wait_seconds: 0, target: ctx.ref, // 句柄登记所属目标：续等时按原目标路由（设备/窗口隔离，W05）
    }));
    if (!submitted.ok) return [200, submitted];
    let reply = null;
    if (waitSeconds > 0) {
      const outcome = await hubEngine.wait(null, submitted.operation_id, { budgetMs: waitSeconds * 1000 });
      reply = outcome.status === 'completed' && outcome.result
        ? { status: 'replied', ...outcome.result }
        : { status: 'timeout', ...(outcome.wait_timed_out ? { waitedMs: outcome.elapsed_ms } : {}) };
    }
    return [200, { ok: true, session: submitted.session, mode: submitted.mode, ack: submitted.ack,
      reply, inputId: submitted.inputId, operation_id: submitted.operation_id }];
  })();
};

// 独立等待路由（W02 服务端面）：codex/phone 令牌皆可用；只读等待（不改协作模式、不创建模型回合）。
// HTTP 超时 = 等待预算 + 槽位余量；预算耗尽返回 ok:true + status=working + wait_timed_out=true（可续等）。
const handleOperationWait = async (body, abortSignal = null) => {
  const operationId = body?.operation_id;
  if (!isOperationId(operationId)) return [400, { ok: false, error: 'invalid-operation-id' }];
  // P1：等待上限与引擎/客户端校验同源（ZCODE_WAIT_MAX_MS，默认 3 小时）——单次等待可挂满长任务全程
  const timeoutMs = Math.min(Math.max(Number(body?.timeout_ms) > 0 ? Number(body.timeout_ms) : 45_000, 250), waitMaxBudgetMs());
  const entry = hubEngine.get(operationId);
  if (!entry) return [404, { ok: false, error: 'operation-unknown',
    message: '等待句柄不存在：句柄属于登记它的传输侧（hub 重启后可按落盘句柄续等；direct 句柄请走 direct）' }];
  // 读取按句柄登记的目标路由（entry.target，见 hubEngine.wait）；不依赖调用方传 device。
  // R5：调用方断开（res close 且未写完）→ abort 本次等待：引擎停止轮询不结算，底层执行不受影响。
  const outcome = await hubEngine.wait(null, operationId, { budgetMs: timeoutMs,
    requestedBudgetMs: Number(body?.timeout_ms) || null, signal: abortSignal });
  return [200, outcome];
};

// ---------- HTTP ----------
const errorCode = error => error?.code || error?.reason || error?.message || 'unknown';
const sameSecret = (given, expected) => given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
const roleFor = req => {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (token && sameSecret(token, ADMIN_TOKEN)) return 'admin';
  if (token && sameSecret(token, CODEX_TOKEN)) return 'codex';
  if (token && sameSecret(token, PHONE_TOKEN)) return 'phone';
  return null;
};
const readBody = req => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  req.on('data', chunk => {
    size += chunk.length;
    if (size > MAX_BODY) {
      reject(Object.assign(new Error('body-too-large'), { code: 'body-too-large' }));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (!chunks.length) return resolve({});
    try {
      resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch {
      reject(Object.assign(new Error('invalid-json'), { code: 'invalid-json' }));
    }
  });
  req.on('error', reject);
});
const send = (res, status, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store' });
  res.end(payload);
};
const httpError = error => {
  const code = errorCode(error);
  if (code === 'auth-required') {
    return [401, { ok: false, error: 'upstream-login-required', hint: '智谱登录已失效：在 Mac 上执行 zcode-remote login --push，然后重试' }];
  }
  if (HINTS[code]) return [409, { ok: false, error: code, hint: HINTS[code] }];
  if (/找不到唯一的本机会话/.test(String(error?.message || ''))) return [404, { ok: false, error: 'session-not-found' }];
  if (code === 'target-not-found') return [404, { ok: false, error: code, message: String(error?.message || '').slice(0, 200) }];
  if (code === 'device-not-found') return [404, { ok: false, error: code, message: String(error?.message || '').slice(0, 200) }];
  if (['invalid-json', 'body-too-large', 'invalid-arguments', 'model-not-found', 'invalid-effort'].includes(code)) return [400, { ok: false, error: code, message: error.message }];
  return [502, { ok: false, error: code, message: String(error?.message || error).slice(0, 300) }];
};

// ---------- 手机端静态页面（阶段 2-2）：页面本身公开分发，凭据由用户在页面里填入、API 强制鉴权 ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
  '.mjs': 'text/javascript; charset=utf-8',
};
const serveStatic = (res, pathname) => {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.normalize(path.join(WEB_DIR, relative));
  if (!file.startsWith(path.normalize(WEB_DIR + path.sep))) return send(res, 403, { ok: false, error: 'forbidden' });
  let target = file;
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    // hash 路由之外的路径（如直接刷新 /assets 以外的深链）回退到入口页
    target = path.join(WEB_DIR, 'index.html');
    if (!fs.existsSync(target)) return send(res, 404, { ok: false, error: 'web-not-built' });
  }
  const body = fs.readFileSync(target);
  const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
  // vite 产物带内容哈希，可长缓存；index.html 不缓存
  const cache = target.endsWith('index.html') ? 'no-store' : 'public, max-age=31536000, immutable';
  res.writeHead(200, { 'content-type': type, 'content-length': body.length, 'cache-control': cache });
  res.end(body);
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://hub');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && !url.pathname.startsWith('/v1/')) return serveStatic(res, url.pathname);
    const role = roleFor(req);
    if (!role) return send(res, 401, { ok: false, error: 'unauthorized' });
    const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : {};

    if (route === 'GET /v1/admin/status' && role === 'admin') return send(res, ...(await handleAdminStatus()));
    if (route === 'GET /v1/admin/observe' && role === 'admin') {
      syncRegistryFromUpstream();
      const entries = [...contexts.values()];
      const primary = entries.find(entry => entry.ref === targetStore.defaultRef()) ?? entries[0] ?? null;
      // 队列观察：各目标各自一条上游队列；汇总 + 按目标分列
      const perTarget = Object.fromEntries(entries.map(entry => [entry.ref, entry.up.queueStats()]));
      const primaryEntry = entries.find(entry => entry.ref === targetStore.defaultRef()) ?? entries[0] ?? null;
      const merged = entries.reduce((acc, entry) => {
        const stats = entry.up.queueStats();
        acc.queued += stats.queued;
        acc.draining = acc.draining || stats.draining;
        for (const [kind, count] of Object.entries(stats.byPriority ?? {})) acc.byPriority[kind] = (acc.byPriority[kind] ?? 0) + count;
        return acc;
      }, { queued: 0, draining: false, byPriority: { codex: 0, phone: 0, phoneBackground: 0 }, maxQueue: 128 });
      return send(res, 200, assembleObserveReport({
        registry,
        upstreams: entries.map(entry => ({ target: entry.ref, snapshot: entry.up.snapshot(), info: entry.up.info })),
        broker: primary?.broker ?? null,
        bridges: () => ws2Service?.bridgesSnapshot?.() ?? [],
        // timing：默认目标上游的调度时延采样（waitedMs=hub 引入的排队等待；ranMs=上游往返）
        queueStats: { ...merged, byTarget: perTarget, timing: primaryEntry?.up.queueStats().timing ?? null },
        observer,
      }));
    }
    if (route === 'PUT /v1/admin/credentials' && role === 'admin') return send(res, ...handlePutCredentials(body));
    if (route === 'DELETE /v1/admin/credentials' && role === 'admin') return send(res, ...handleDeleteTarget(url));
    if (route === 'PUT /v1/admin/fixture-origin' && role === 'admin' && process.env.ZCODE_RELAY_FIXTURE_ORIGIN) {
      // 夹具专用：登记某设备（按 sid）的本地假桌面地址；只接受回环 http 源
      const { sid: fixtureSid, origin } = body || {};
      if (typeof fixtureSid !== 'string' || !fixtureSid || typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)) {
        return send(res, 400, { ok: false, error: 'invalid-fixture-origin' });
      }
      fixtureOriginOverrides.set(fixtureSid, origin);
      return send(res, 200, { ok: true });
    }
    if (route === 'GET /v1/admin/codex-token' && role === 'admin') return send(res, 200, { token: CODEX_TOKEN });
    if (route === 'GET /v1/admin/phone-token' && role === 'admin') return send(res, 200, { token: PHONE_TOKEN });
    if (route === 'POST /v1/admin/task-archive' && role === 'admin') {
      // 批量任务归档（DEF-018，2026-12-07）：经目标上游的官方 action 通道转发桌面
      // （task-archive-request → Renderer 执行 → task-archive-response），逐条回执。
      // 用途：清理历次测试会话；页面归档按钮走同一通道（ws2 action 透传）。
      const tasks = Array.isArray(body?.tasks) ? body.tasks : null;
      if (!tasks || tasks.length === 0 || tasks.length > 200) return send(res, 400, { ok: false, error: 'invalid-tasks' });
      let ctx;
      try { ctx = await resolveContext(url, body); } catch (error) { return send(res, 404, { ok: false, error: errorCode(error) }); }
      if (!(await ensureUpstream(ctx))) return send(res, 502, { ok: false, error: 'upstream-connect-failed' });
      // 合法条目经 runTaskActions：逐条执行，超时类失败合并到一次读回对账（OBS-03）；回执保持入参顺序
      const plan = tasks.map(item => {
        const taskId = typeof item?.taskId === 'string' ? item.taskId : null;
        const workspacePath = typeof item?.workspacePath === 'string' ? item.workspacePath : null;
        return (taskId && workspacePath)
          ? { taskId, request: { kind: 'archive', taskId, workspacePath, value: item?.archived === undefined ? true : Boolean(item.archived) } }
          : { taskId, invalid: true };
      });
      const outcomes = await runTaskActions(ctx, role, plan.filter(entry => entry.request).map(entry => entry.request));
      let next = 0;
      const results = plan.map(entry => (entry.invalid
        ? { taskId: entry.taskId, success: false, error: 'invalid-task' }
        : { taskId: entry.taskId, ...outcomes[next++] }));
      observer.event('task-archive-batch', { count: tasks.length, ok: results.filter(r => r.success).length });
      return send(res, 200, { ok: true, results });
    }
    if (route === 'POST /v1/sessions/archive') {
      // Codex 角色批量归档（S4）：一次 readTree 建 taskId→workspace 映射，逐条走官方 action 通道。
      const ids = Array.isArray(body?.session_ids) ? body.session_ids : null;
      if (!ids || ids.length === 0 || ids.length > 200 || ids.some(id => typeof id !== 'string' || !SESSION_ID.test(id))) {
        return send(res, 400, { ok: false, error: 'invalid-sessions' });
      }
      const ctx = await resolveContext(url, body);
      if (!(await ensureUpstream(ctx))) return send(res, 502, { ok: false, error: 'upstream-connect-failed' });
      const workspaces = await taskWorkspaces(ctx, role);
      const archived = body?.archived === undefined ? true : Boolean(body.archived);
      const plan = ids.map(sessionId => {
        const workspacePath = workspaces.get(sessionId) ?? null;
        return workspacePath
          ? { sessionId, request: { kind: 'archive', taskId: sessionId, workspacePath, value: archived } }
          : { sessionId, missing: true };
      });
      const outcomes = await runTaskActions(ctx, role, plan.filter(entry => entry.request).map(entry => entry.request));
      let next = 0;
      const results = plan.map(entry => (entry.missing
        ? { session_id: entry.sessionId, success: false, error: 'session-not-found' }
        : { session_id: entry.sessionId, ...outcomes[next++] }));
      observer.event('task-archive-request', { role, count: ids.length, ok: results.filter(r => r.success).length });
      return send(res, 200, { ok: results.every(result => result.success), results });
    }
    if (route === 'POST /v1/sessions/pin') {
      const sessionId = typeof body?.session_id === 'string' ? body.session_id : null;
      if (!sessionId || !SESSION_ID.test(sessionId)) return send(res, 400, { ok: false, error: 'invalid-session' });
      const ctx = await resolveContext(url, body);
      if (!(await ensureUpstream(ctx))) return send(res, 502, { ok: false, error: 'upstream-connect-failed' });
      const workspacePath = (await taskWorkspaces(ctx, role)).get(sessionId) ?? null;
      if (!workspacePath) return send(res, 404, { ok: false, error: 'session-not-found', session_id: sessionId });
      const pinned = body?.pinned === undefined ? true : Boolean(body.pinned);
      const [outcome] = await runTaskActions(ctx, role, [{ kind: 'pin', taskId: sessionId, workspacePath, value: pinned }]);
      observer.event('task-pin-request', { role, sessionId, ok: outcome.success });
      return send(res, 200, { ok: outcome.success, session_id: sessionId, ...outcome });
    }
    if (route === 'POST /v1/admin/probe' && role === 'admin') {
      // 原生服务探针（FIX-03）：探针经候选 hub 的同一受管上游执行 nativeRequest，
      // 不建立第二个桌面连接（direct 抢槽问题）。只读观察 + QA 目标清理。
      const body2 = body;
      const action = String(body2?.action || '');
      const allowed = new Set(['detail', 'attach', 'detach', 'respond', 'send', 'history', 'list', 'target', 'receipt', 'snooze-command']);
      if (!allowed.has(action)) return send(res, 400, { ok: false, error: 'probe-action-not-allowed' });
      const fields = body2?.fields && typeof body2.fields === 'object' ? body2.fields : {};
      const ttlMs = Math.min(120_000, Math.max(1_000, Number(body2?.ttl_ms) || 30_000));
      try {
        const result = await phoneCall(await resolveContext(url, body), async environment => {
          const { nativeRequest: request } = await import('../vendor/codex-mobile-bridge/renderer.mjs');
          if (action === 'snooze-command') {
            // snooze 是 sendConversationCommandV4 的命令类型（command.ts:342），不是服务方法。
            const agent = environment.services.zcodeAgentService;
            const hello = await agent.helloConversationV4();
            const clientId = getV4ClientId();
            return agent.sendConversationCommandV4({
              workspacePath: fields.workspace,
              envelope: { commandId: fields.body?.id ?? `probe-${Date.now()}`, clientId,
                sessionId: fields.sessionId, type: 'snoozeInteractionAutoResolution',
                payload: { interactionId: fields.interactionId }, issuedAt: Date.now() },
            });
          }
          return request({ action, expiresAt: Date.now() + ttlMs, ...fields }, environment);
        });
        return send(res, 200, { ok: true, result });
      } catch (error) {
        return send(res, 502, { ok: false, error: errorCode(error), message: String(error?.message || error).slice(0, 300) });
      }
    }
    if (route === 'GET /v1/status') {
      // 带 device 时返回所选设备上下文并预热首连（?target= 只查询，不触发连接）；不带时取默认目标上下文（无配对则维持无 device 的旧形状）
      const byDevice = url.searchParams.get('device');
      const explicit = byDevice || url.searchParams.get('target');
      let ctx = null;
      try { ctx = explicit ? await resolveContext(url) : contextFor(); } catch (error) { if (explicit) throw error; }
      if (byDevice && ctx) warmUpstream(ctx);
      return send(res, ...handleStatus(ctx));
    }
    if (route === 'GET /v1/ws-ticket') {
      // ticket 绑定目标（DEV-04）：页面带 sid/mid 则必须是已登记目标；不带则取默认目标。
      // 2026-12-06 多设备修复：未登记但属于账号的设备（中继账号列表可查到）按需自动登记——
      // 官方语义是账号内设备即连即用；账号外/探测不到的仍 404（INV-02：绝不落默认目标）。
      const sid = url.searchParams.get('sid');
      let target = sid
        ? targetStore.findByDevice(sid, url.searchParams.get('mid') ?? undefined)
        : targetStore.get(targetStore.defaultRef());
      if (!target && sid) target = await autoRegisterDevice(sid, url.searchParams.get('mid') ?? undefined);
      if (!target) return send(res, sid ? 404 : 409, { ok: false, error: sid ? 'target-not-found' : 'credentials-missing' });
      const ctx = contextFor(target.ref);
      const snap = ctx.up.snapshot();
      if (!snap.connected && !snap.connecting) void ctx.up.connect().catch(() => { /* 连接失败由 pairStatus 反映 */ });
      return send(res, 200, { ok: true, ...ws2Service.tickets.issue(target.ref), upstreamConnected: snap.connected });
    }
    if (route === 'GET /v1/devices') {
      syncRegistryFromUpstream();
      // ?device=<mid|sid>：先解析该设备（账号内未登记的按需登记；账号外 404），回执标注所选设备；列表仍是账号级
      let selected = null;
      if (url.searchParams.get('device')) {
        try {
          const ctx = await resolveContext(url);
          selected = { deviceMid: ctx.target.deviceMid, deviceSid: ctx.target.deviceSid, isDefault: ctx.ref === targetStore.defaultRef() };
          warmUpstream(ctx);
        } catch (error) { return send(res, 404, { ok: false, error: errorCode(error) }); }
      }
      // 手机入口 devices() 端口：逐目标探测 relay（权威在线状态与设备名），不为此建立 ws 连接。
      // 默认目标后台预热首连（Codex 通道与首次开桥时延），不阻塞响应——列表为空不再取决于是否已连上（DEF-004）。
      try {
        const primary = contextFor();
        const snap = primary.up.snapshot();
        if (!snap.connected && !snap.connecting) void primary.up.connect().catch(() => { /* 结果由快照反映 */ });
      } catch { /* 无配对：列表为空 */ }
      const devices = await listDevices();
      // F2：顶层 compatibility 取所选设备（device 参数命中的行），否则 is_default 行
      const pickedRow = devices.find(row => selected && row.device_mid === selected.deviceMid)
        ?? devices.find(row => row.is_default) ?? null;
      return send(res, 200, { ok: true, ...(selected ? { device: selected } : {}), devices,
        connected: devices.some(device => device.online),
        compatibility: pickedRow?.compatibility ?? 'unknown' });
    }
    if (route === 'GET /v1/sessions') return send(res, ...(await handleListSessions(url.searchParams, role, await resolveContext(url))));
    if (route === 'GET /v1/models') return send(res, 200, await callFor(role, await resolveContext(url))(environment => service.models(environment)));
    if (route === 'POST /v1/sessions') {
      validateTool('zcode_create_session', body);
      if (!body.request_id) return send(res, 400, { ok: false, error: 'request-id-required' });
      return send(res, 200, await callFor(role, await resolveContext(url, body))(environment => service.create(environment, body)));
    }

    if (req.method === 'GET' && route.startsWith('GET /v1/operations/')) {
      // 任务面状态读取（0.7.0，W07）：只读快照（不等待、不占执行位）；结果含 TTL 口径（R4 同源）
      const operationId = decodeURIComponent(route.slice('GET /v1/operations/'.length));
      if (!isOperationId(operationId)) return send(res, 400, { ok: false, error: 'invalid-operation-id' });
      const entry = hubEngine.get(operationId);
      if (!entry) return send(res, 404, { ok: false, error: 'operation-unknown' });
      return send(res, 200, { ok: true, operation_id: entry.operation_id, state: entry.state,
        result: entry.result_expired === true ? null : entry.result,
        result_expired: entry.result_expired === true || undefined,
        pending: entry.pending ?? null, last_error: entry.last_error ?? null,
        created_at: entry.created_at, confirmed: entry.confirmed,
        // R18-6：回合数（信息性）/ 出现过的后台工作 / 登记前已在运行的后台 / 等待后台态
        ...(entry.turns != null ? { turns: entry.turns } : {}),
        ...(Array.isArray(entry.backgroundHistory) && entry.backgroundHistory.length
          ? { background: entry.backgroundHistory } : {}),
        ...(Array.isArray(entry.preexisting_background) && entry.preexisting_background.length
          ? { preexisting_background: { count: entry.preexisting_background.length,
            titles: entry.preexisting_background.map(item => item.title ?? item.workId) } } : {}),
        ...(entry.state === 'working' && entry.waiting_on === 'background'
          ? { waiting_on: 'background', background: entry.background ?? [] } : {}) });
    }
    if (route === 'POST /v1/operations/wait') {
      // R5：连接断开即取消等待（引擎停止轮询、不结算；底层执行继续，可同句柄续等）
      const waitAbort = new AbortController();
      res.on('close', () => { if (!res.writableEnded) waitAbort.abort(); });
      // 显式 device 时先核对与句柄登记目标一致（设备/窗口隔离，W05）；不一致明确报错，不静默跨目标
      const opEntry = body?.operation_id && isOperationId(body.operation_id) ? hubEngine.get(body.operation_id) : null;
      if (opEntry && opEntry.target && (url.searchParams.get('device') || body?.device)) {
        try {
          const waitCtx = await resolveContext(url, body);
          if (waitCtx.ref !== opEntry.target) {
            return send(res, 409, { ok: false, error: 'operation-device-mismatch',
              message: 'operation_id 属于另一台设备：省略 device 参数（按句柄登记的目标等待）或传与 send 时一致的 device_mid' });
          }
        } catch (error) { return send(res, 404, { ok: false, error: errorCode(error) }); }
      }
      return send(res, ...(await handleOperationWait(body, waitAbort.signal)));
    }
    const match = route.match(/^POST \/v1\/sessions\/(sess_[A-Za-z0-9-]+)\/(history|send|state|interaction|stop)$/);
    if (match && SESSION_ID.test(match[1])) {
      const [, sessionId, action] = match;
      // 回答待处理交互：参数校验与 MCP 工具同一套；先校验再解析目标——无效请求不触发设备自动登记
      if (action === 'interaction') validateTool('zcode_resolve_interaction', { ...body, session_id: sessionId });
      const ctx = await resolveContext(url, body);
      if (action === 'state') {
        return send(res, 200, await callFor(role, ctx)(environment => service.state(environment, { session_id: sessionId })));
      }
      if (action === 'stop') {
        return send(res, 200, await callFor(role, ctx)(environment => service.stop(environment, { session_id: sessionId })));
      }
      if (action === 'interaction') {
        const result = await callFor(role, ctx)(environment => service.respond(environment, {
          session_id: sessionId, interaction_id: body.interaction_id,
          option_id: body.option_id, options: body.options, text: body.text, action: body.action,
        }));
        return send(res, 200, result);
      }
      const result = await (action === 'history' ? handleHistory(sessionId, body, role, ctx) : handleSend(sessionId, body, role, ctx));
      return send(res, ...result);
    }
    return send(res, 404, { ok: false, error: 'not-found' });
  } catch (error) {
    return send(res, ...httpError(error));
  }
});

server.requestTimeout = 0; // 长请求（等桌面端回复）由各自的超时控制
server.headersTimeout = 20_000;

// ---------- ws2 下游端点（候选手机页面） ----------
// 消费同一连接快照；网关拿到的是 lease（FIX-02），通道对象按真实接口使用，不读 client.connected。
ws2Service = attachWs2Service({
  server,
  registry,
  observer,
  defaultRef: () => targetStore.defaultRef(),
  // 页面连接按其 ticket 绑定的目标取上游（DEV-04）：lease=该目标上游的 lease（FIX-02）；
  // broker/schedule 也是该目标专属——订阅、命令台账与队列不跨目标。
  getUpstream: ref => {
    let ctx;
    try { ctx = contextFor(ref); } catch { return null; }
    const up = ctx.up;
    if (!up.connected) return null;
    try {
      const lease = up.acquire();
      return {
        ref: ctx.ref,
        lease,
        generation: lease.generation,
        desktopAppVersion: up.state.desktopAppVersion,
        workspacePath: lease.workspacePath,
        workspaces: up.workspaces, // 该窗口可开桥的本地工作区（DEV-05）
        getClient: () => (lease.valid ? lease.client : null),
        broker: ctx.broker,
        // 页面 RPC / 其他白名单通道：PRIORITY.PHONE，并发形态（无状态透传；见 upstream.mjs 文件头）
        schedule: (task, meta) => up.call(PRIORITY.PHONE, task, { concurrent: true, ...meta }),
        // 平台方法代理（DEV-11）：lease 失效即拒绝，不跨代转发
        appRequest: (payload, responseType) => (lease.valid
          ? up.appRequest(payload, responseType)
          : Promise.reject(Object.assign(new Error('upstream-disconnected'), { code: 'upstream-disconnected' }))),
      };
    } catch {
      return null;
    }
  },
});

server.listen(PORT, '0.0.0.0', () => {
  process.stderr.write(`zcode-bridge hub ${VERSION} listening on :${PORT}, data ${DATA_DIR}\n`);
  // F8（0.8.3）：常驻语义覆盖 hub 自身重启——启动后对全部已登记目标主动建连，
  // 不等第一个业务请求（此前 /v1/status 在首个请求前一直是 connected:false, error:null）。
  // ZCODE_HUB_ALWAYS_RECONNECT=0 时不做（回到按需连接）。
  if (process.env.ZCODE_HUB_ALWAYS_RECONNECT !== '0') {
    for (const target of targetStore.list()) {
      try { warmUpstream(contextFor(target.ref)); }
      catch (error) { process.stderr.write(`启动建连失败（${target.ref}）：${error?.message ?? error}\n`); }
    }
  }
});
