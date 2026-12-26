#!/usr/bin/env node
// 常驻共享桥 hub：Codex 与手机复用同一远控连接；业务与 direct 模式共用。
import http from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createSessionService } from '../lib/session-service.mjs';
import { desktopCompatibility } from '../lib/compat.mjs';
import { summarizeMessage, publicSummary } from '../lib/terminal.mjs';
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
import { createPairingCodes } from './pairing-codes.mjs';
import { canonicalAccountId, deviceRefOf, normalizeAliasInput, resolveDisplayName,
  buildDeviceUniverse, resolveInUniverse, selectWindowForSession } from '../lib/device-directory.mjs';
import { createDeviceMetadata } from '../lib/device-metadata.mjs';

import { modelQuery, taskRoutes } from '../lib/collaboration/tools.mjs';
import {taskStore} from '../lib/collaboration/store.mjs';
import {handleTask,driveQueue} from '../lib/collaboration/service.mjs';
import {createTaskCollector} from './task-evidence.mjs';
import { clientCredentials } from './client-credentials.mjs';
const stores = new Map();
let onRunningTask = () => {};
function tasksFor({ref, target}) {
  if (!stores.has(ref)) stores.set(ref, taskStore(DATA_DIR, ['hub', ref, target.deviceMid, 'codex'], {
    onRunning: task => onRunningTask(ref, task),
  }));
  return stores.get(ref);
}
const VERSION = '0.18.8';
// R23：进程生命周期留痕。容器 restart 策略会自动拉起，退出原因不落日志就无从追查。
const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES)) {
  process.on(signal, () => {
    process.stderr.write(`[life] received ${signal} ${new Date().toISOString()}\n`);
    process.exit(code);
  });
}
process.on('exit', code => { process.stderr.write(`[life] exit code=${code} ${new Date().toISOString()}\n`); });
const DATA_DIR = process.env.ZCODE_HUB_DATA || '/data';
const PORT = Number(process.env.ZCODE_HUB_PORT) || 18790;
const ADMIN_TOKEN = process.env.ZCODE_HUB_ADMIN_TOKEN || '';
const CODEX_TOKEN = process.env.ZCODE_HUB_CODEX_TOKEN || '';
const PHONE_TOKEN = process.env.ZCODE_HUB_PHONE_TOKEN || '';
const pairingCodes = createPairingCodes();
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
const clients = clientCredentials(path.join(DATA_DIR, 'codex-clients.json'));
const targetStore = createTargetStore({
  file: path.join(DATA_DIR, 'targets.json'),
  legacyFile: path.join(DATA_DIR, 'credentials.json'),
});
// R20-A：设备别名元数据（按 canonical 账号+MID；重开窗口/换 SID 沿用，与 target ref 解耦）
const deviceMetadata = createDeviceMetadata({ file: path.join(DATA_DIR, 'device-metadata.json') });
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

// ---------- R20 设备目录（canonical 账号 + 别名 + 账号级发现） ----------
// 三层身份：canonical accountId → 物理设备 MID → 窗口 SID；路由目标仍是原 target ref。
// 别名/展示名永远不参与身份与路由（R20-A）。

/** 已登记目标官方链接里的 name 参数（展示名兜底链的一环；不参与身份）。 */
const linkNameParam = link => {
  try { return new URL(link).searchParams.get('name'); } catch { return null; }
};

/** 目标的 canonical 身份 + 别名 + 展示名（无探测的轻量回执——默认/显式 ref 请求零探测开销）。 */
const receiptForTarget = target => {
  const identity = canonicalAccountId({ provider: target.creds.provider, jwt: target.creds.jwt, legacyName: target.creds.name });
  let alias = null;
  try { alias = deviceMetadata.get(identity.accountId, target.deviceMid)?.alias ?? null; } catch { /* 元数据损坏：无别名 */ }
  const display = resolveDisplayName({ alias, originalName: null, savedLinkName: linkNameParam(target.creds.link), deviceMid: target.deviceMid });
  return {
    device_ref: deviceRefOf(identity.accountId, target.deviceMid),
    device_mid: target.deviceMid,
    device_sid: target.deviceSid,
    display_name: display.name,
    name_source: display.source,
    alias,
    account_id: identity.accountId,
  };
};

/**
 * 设备宇宙（R20-C）：已登记目标按 canonical 账号去重（每账号一份 jwt、探测一次，官方账号级
 * 语义），合并账号行 + 登记行 + 元数据行 + 已连上游的活窗口。探测失败保留登记行并标
 * discovery_status/discovery_error——失败不当「没有设备/已经离线」。
 * 返回 { universe, accounts }（accounts: Map(accountId → { creds, rows })，自动登记用）。
 */
const deviceUniverse = async () => {
  const groups = new Map(); // canonical accountId → { accountId, source, lead, targets, creds, rows }
  for (const target of targetStore.list()) {
    const identity = canonicalAccountId({ provider: target.creds.provider, jwt: target.creds.jwt, legacyName: target.creds.name });
    let account = groups.get(identity.accountId);
    if (!account) groups.set(identity.accountId, { accountId: identity.accountId, source: identity.source, lead: target, targets: [], creds: target.creds });
    account = groups.get(identity.accountId);
    account.targets.push(target);
  }
  const defaultRef = targetStore.defaultRef();
  const accounts = [...groups.values()];
  const probed = await Promise.all(accounts.map(async account => {
    // 生产：每账号一次账号级探测（官方语义）。夹具模式（ZCODE_RELAY_FIXTURE_ORIGIN）下每个目标
    // 各有自己的 relay 端点且只答自己的行——按目标逐个探测再合并，保持 DEV-04 行为。
    const probeOne = async (jwt, deps) => {
      try {
        const rows = await probeRelayDevices({ jwt }, deps ?? {});
        return { rows: Array.isArray(rows) ? rows : [], error: null };
      } catch (error) {
        return { rows: [], error: error?.code ?? 'device-probe-failed' };
      }
    };
    const attempts = process.env.ZCODE_RELAY_FIXTURE_ORIGIN
      ? account.targets.map(target => () => probeOne(target.creds.jwt, relayDepsFor(target)))
      : [() => probeOne(account.creds.jwt, relayDepsFor(account.lead))];
    const results = [];
    for (const attempt of attempts) results.push(await attempt());
    const okRows = results.flatMap(result => result.rows);
    const allFailed = results.every(result => result.error !== null);
    return { rows: okRows, error: allFailed ? (results[0]?.error ?? 'device-probe-failed') : null };
  }));
  // 已核实活窗口（直接证据，非未知推断）：该「账号+MID」上已连上游的登记 SID
  // （按 canonical 账号+MID 取——不同账号同 MID 的活连接不互相污染）
  const liveByAccountMid = new Map();
  for (const account of accounts) {
    for (const target of account.targets) {
      try {
        if (contexts.get(target.ref)?.up.connected) {
          const key = `${account.accountId}\u0000${target.deviceMid}`;
          liveByAccountMid.set(key, [...(liveByAccountMid.get(key) ?? []), target.deviceSid]);
        }
      } catch { /* 未装配目标 */ }
    }
  }
  const universe = buildDeviceUniverse({
    accounts: accounts.map((account, index) => ({
      accountId: account.accountId,
      accountSource: account.source,
      probe: probed[index],
      targets: account.targets.map(target => ({
        ref: target.ref, deviceMid: target.deviceMid, deviceSid: target.deviceSid,
        linkName: linkNameParam(target.creds.link), isDefault: target.ref === defaultRef,
      })),
    })),
    metadata: deviceMetadata,
    liveSidsOf: (accountId, mid) => liveByAccountMid.get(`${accountId}\u0000${mid}`) ?? [],
  });
  const accountIndex = new Map(accounts.map((account, index) => [account.accountId, { creds: account.creds, rows: probed[index].rows }]));
  return { universe, accounts: accountIndex };
};

/** 宇宙组 → 对外设备行（去掉内部字段；meta.name=display_name 兼容官方页面）。 */
const publicDeviceRow = (group, { isSelected = false } = {}) => {
  const targets = group._targets ?? [];
  const matched = targets[0] ?? null;
  let snap = null;
  try { snap = matched ? contexts.get(matched.ref)?.up.snapshot?.() ?? null : null; } catch { /* 未装配 */ }
  const savedAt = matched ? Math.floor((matched.creds?.savedAt ?? Date.now()) / 1000) : 0;
  const { _probeSids, _targets, _liveSids, ...row } = group;
  return {
    ...row,
    is_selected: isSelected,
    created_at: Number.isFinite(savedAt) ? savedAt : 0,
    meta: {
      name: group.display_name,
      ...(snap?.desktopAppVersion ? { version: snap.desktopAppVersion } : {}),
    },
    compatibility: desktopCompatibility(snap?.desktopAppVersion ?? null),
  };
};

/**
 * 未登记设备的按需登记（官方语义：账号内已配对设备无需预登记）。
 * R20-A 修正：复制所属账号凭据的账号 name（设备名不再写进 creds.name 污染账号身份）。
 * 校验：该账号的账号级探测必须含该 sid+mid（绝不给账号外设备建目标）；不为 rename 建上游。
 * rows/creds：所属账号的探测行与凭据（缺省回落默认账号——ws-ticket 旧路径）。
 */
const autoRegisterDevice = async (sid, mid, rows = null, creds = null) => {
  const def = targetStore.get(targetStore.defaultRef());
  const source = creds ?? def?.creds ?? null;
  if (!source || !sid || !mid) return null;
  const list = rows ?? await probeRelayDevices({ jwt: source.jwt }, def ? relayDepsFor(def) ?? {} : {}).catch(() => []);
  const row = (Array.isArray(list) ? list : []).find(item => item?.device_sid === sid && item?.device_mid === mid) ?? null;
  if (!row) return null;
  const put = targetStore.put({
    jwt: source.jwt, provider: source.provider, name: String(source.name ?? ''),
    link: `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(sid)}&mid=${encodeURIComponent(mid)}`,
  });
  observer.event('target-auto-registered', { ref: put.ref, deviceSid: sid, deviceMid: mid, source: 'account-device-list' });
  return targetStore.get(put.ref) ?? targetStore.findByDevice(sid, mid);
};

/**
 * 设备标识 → 会话路由（R20-C）：解析（ref/MID/SID，歧义即拒）→ 窗口策略（显式 SID 精确；
 * 单在线窗口选它；多窗口 device-window-ambiguous；无窗口 device-offline）→ 窗口对应目标
 * （未登记的账号内设备走自动登记）。绝不任选窗口、绝不落默认设备。
 */
const routeDevice = async device => {
  const { universe, accounts } = await deviceUniverse();
  const { group, matched, sid } = resolveInUniverse({ universe, device });
  const windowSid = selectWindowForSession({ group, matched, sid: sid ?? null });
  let target = targetStore.findByDevice(windowSid, group.device_mid);
  if (!target) {
    const account = accounts.get(group.account_id);
    target = await autoRegisterDevice(windowSid, group.device_mid, account?.rows ?? null, account?.creds ?? null);
  }
  if (!target) throw Object.assign(new Error(`设备 ${group.display_name} 的窗口无法登记为路由目标`), { code: 'device-not-found' });
  return { target, group, matched, sid: windowSid };
};

/**
 * 业务请求的目标上下文：显式 ?target=<ref>（或 body.target）优先（窗口级精确绑定，既有语义）；
 * 其次 ?device=<标识>（R20-C 路由）；都没有 → 默认目标（默认 ref 仍在则按精确 ref，旧行为不变）。
 * ctx.deviceReceipt 附实际解析的设备身份（回执附带；未解析出设备的错误只带 requested_device）。
 */
const resolveContext = async (url, body = {}, preferred = null) => {
  const ref = url.searchParams.get('target') || body?.target || null;
  if (ref) {
    const ctx = contextFor(ref);
    ctx.deviceReceipt = receiptForTarget(ctx.target);
    return ctx;
  }
  const raw = url.searchParams.get('device') ?? (typeof body?.device === 'string' ? body.device : null);
  const device = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  if (!device) {
    const matches = preferred ? targetStore.list().filter(t => receiptForTarget(t).device_ref === preferred) : [];
    const target = preferred && (matches.length === 1 ? matches[0] : (await routeDevice(preferred)).target);
    const ctx = contextFor(target?.ref);
    ctx.deviceReceipt = receiptForTarget(ctx.target);
    return ctx;
  }
  const routed = await routeDevice(device);
  const ctx = contextFor(routed.target.ref);
  const { _probeSids, _targets, _liveSids, ...row } = routed.group;
  ctx.deviceReceipt = { ...row, device_sid: routed.sid, requested_device: device };
  return ctx;
};

/** 会话类回执附带实际设备（R20-C）；send/wait 等业务错误回执同样附带。 */
const withDeviceReceipt = (payload, ctx) => {
  if (!ctx?.deviceReceipt || !payload || typeof payload !== 'object') return payload;
  const { requested_device: _requested, ...device } = ctx.deviceReceipt;
  return { ...payload, device };
};

// Codex 的调用走高优先级（数值小），手机的调用走默认。
const PRIORITY_CODEX = 0;
const PRIORITY_PHONE = 10;
const codexCall = (ctx, task) => ctx.up.call(PRIORITY_CODEX, task);
const phoneCall = (ctx, task) => ctx.up.call(PRIORITY_PHONE, task);
const callFor = (role, ctx) => (role === 'phone' ? phoneCall.bind(null, ctx) : codexCall.bind(null, ctx));

// ---------- 处理器：返回 [状态码, 响应体] ----------
const defaultInfo = () => {
  try { return contextFor().up.snapshot(); } catch (error) { return { connected: false, phase: 'disconnected', status: 'offline', error: errorCode(error) }; }
};
const targetsSummary = () => targetStore.list().map(target => {
  // R-U2（0.8.2）：targets[].upstream 带可解释的重连状态（phase/desktop 版本/最近失败/退避计划）
  let upstream = null;
  try { upstream = contextFor(target.ref).up.snapshot(); } catch { /* 未装配目标：省略 upstream */ }
  return {
    ref: target.ref, deviceMid: target.deviceMid, deviceSid: target.deviceSid,
    provider: target.creds.provider, name: target.creds.name || null, isDefault: target.ref === targetStore.defaultRef(),
    ...(upstream ? { upstream: {
      status: upstream.status, phase: upstream.phase, connected: upstream.connected,
      desktopAppVersion: upstream.desktopAppVersion,
      lastError: upstream.lastError, lastLostReason: upstream.lastLostReason,
      lastLostAt: upstream.lastLostAt, reconnectAttempts: upstream.reconnectAttempts,
      nextRetryAt: upstream.nextRetryAt,
    } } : {}),
  };
});
/** 新工具/新路由能力（随版本对外声明；旧客户端可据此判断 hub 是否支持）。
 *  R20-G：deviceRoutingV2=设备标识解析/窗口歧义/实例选择语义；deviceRename=设备命名。
 *  旧 deviceSelection=true（0.4.0 的 ?device= MID/SID 参数）不能当成 V2 支持。 */
/** wait（0.6.0）：POST /v1/operations/wait 的独立等待路由；旧客户端按 capabilities 判断。 */
const capabilities = () => ({ collaboration:true, interactions: true, deviceSelection: true, deviceRoutingV2: true,
  deviceRename: true, stop: true, taskActions: true, wait: true, deferredQueue: true,
  // R28-A/B：取消未派发的 hub 排队项；Goal 工具（clear 仍受原生服务能力门控）
  deferredQueueCancel: true, goals: true,
  // R29-2：显式接管为完全访问（yolo）；permission 审批可见可代答
  takeover: true, permissionInteractions: true,
  // R29-4：send-unconfirmed 对账（桌面命令台账直查 + 历史行/队列对账）
  reconcile: true,
});
/** 带 device 的请求：所选设备尚未连接时后台预热首连（不阻塞回执；结果由后续调用的快照反映）。 */
const warmUpstream = ctx => {
  const snap = ctx.up.snapshot();
  if (!snap.connected && !snap.connecting) void ctx.up.connect().catch(() => { /* 结果由快照反映 */ });
};
const handleStatus = (ctx = null, preferred = null) => [200, {
  ok: true, hub: { version: VERSION }, credentials: ctx ? credsSummaryOf(ctx.target) : credsSummary(), capabilities: capabilities(),
  ...(ctx ? { device: {
    ref: ctx.ref, deviceMid: ctx.target.deviceMid, deviceSid: ctx.target.deviceSid,
    isDefault: preferred ? receiptForTarget(ctx.target).device_ref === preferred : ctx.ref === targetStore.defaultRef(),
    // R20-C：实际所选设备的规范身份（selected；deviceReceipt 来自 ?device= 或默认目标）
    ...Object.fromEntries(Object.entries(ctx.deviceReceipt ?? {})
      .filter(([key]) => ['device_ref', 'device_mid', 'device_sid', 'display_name', 'name_source', 'alias', 'account_id'].includes(key))),
  } } : {}),
  // R29-5：status 如实反映上游三态（online / reconnecting / offline）——统一走 snapshot()，
  // 与 targets[].upstream、admin 观测同一事实源；reconnecting 带 reconnectAttempts/nextRetryAt 可解释
  upstream: ctx ? ctx.up.snapshot() : defaultInfo(),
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
let hubEngine; // onSettled 在 hubEngine 构造前可能触发（重启载入的终态句柄），惰性转发。
const waitEngine = createExecutionWait({ file: path.join(DATA_DIR, 'operations.json'),
  onSettled: (operationId, outcome) => hubEngine?.notifyTerminal(operationId, outcome) });
hubEngine = createHubWaitEngine({
  waitEngine,
  // service 此时尚未定义：经闭包惰性引用（首次调用发生在初始化完成之后）
  service: {
    history: (env, args) => service.history(env, args),
    inspect: (env, args) => service.inspect(env, args),
    // R29-2：句柄回合内的 permission 审批自动批准走 respond（与 zcode_resolve_interaction 同链）
    respond: (env, args) => service.respond(env, args),
  },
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
    const history = publicSummary(await service.history(environment, {
      session_id: sessionId, limit: Math.min(200, Math.max(1, Number(body?.limit) || 20)), full: body?.full === true,
    }));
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

const handleSend = (sessionId, body, role, ctx, managed=false) => {
  if(!managed&&role==='codex'){
    const blocked=tasksFor(ctx).guard(sessionId);
    if(blocked)return Promise.resolve([200,blocked]);
  }
  const call = callFor(role, ctx);
  const text = String(body?.text ?? '');
  if (!text.trim() || text.length > 100000) return Promise.resolve([400, { ok: false, error: 'invalid-text' }]);
  const waitSeconds = Math.min(300, Math.max(0, Number(body?.wait_seconds ?? body?.waitSeconds) || 0));
  // FIX-09（INV-04）：提交是队列里的短任务；回复等待在队列外——0.6.0 起经统一等待引擎
  // （W03：轻量摘要读取 + 自适应退避 + 后台优先级合并；删除本函数里的 full-200 轮询副本）。
  // 每次受理都注册稳定句柄：wait=0 也可稍后 POST /v1/operations/wait 续等（W01）。
  return (async () => {
    // R20-E：受理时把完整目标快照写入句柄（transport/account/device_ref/MID/SID；不含 JWT）——
    // 等待按句柄目标路由，不受调用方默认设备/后续切换影响。
    const receipt = ctx.deviceReceipt ?? receiptForTarget(ctx.target);
    const targetSnapshot = {
      transport: 'hub', account_id: receipt.account_id ?? null, device_ref: receipt.device_ref ?? null,
      device_mid: ctx.target.deviceMid, device_sid: ctx.target.deviceSid,
    };
    // R28-A：codex 与手机共用同一 hub deferred 派发器——桌面队列不持久化，且会话 Goal 记录未结束时
    // 桌面不自动发出排队输入。显式 queue、以及 auto 按会话交互行为解析出的 queue 都按 hub 队列受理；
    // guide 仍是回合内插话（steer），保持原生语义。
    const requestedMode = ['auto', 'send', 'queue', 'guide'].includes(body?.mode) ? body.mode : 'auto';
    if (requestedMode === 'queue' || body?.queue === true) return deferredSend(sessionId, text, ctx, targetSnapshot, {
      role, payload: body,
    });
    const submitted = await call(environment => service.submitSend(environment, {
      session_id: sessionId, text, mode: requestedMode,
      ...(managed?{expected_workspace:body.expected_workspace,command_id:body.command_id,goal:body.goal,model:body.model,effort:body.effort}:{}),
      wait_seconds: 0, target: ctx.ref, // 句柄登记所属目标：续等时按原目标路由（设备/窗口隔离，W05）
      target_snapshot: targetSnapshot,
      // R29-2：本任务回合里的工具审批默认自动批准；auto_approve=false 显式关闭（落 input_required 可见）
      auto_approve: body?.auto_approve !== false,
      // auto 落到排队时由 hub 扣住：submitSend 按发送前的同一份快照判定并以 held 回执，不向桌面发送
      hold_queued: true,
    }));
    if (submitted?.held) return registerDeferred(sessionId, text, ctx, targetSnapshot, submitted.routing, { role });
    if (!submitted.ok||submitted.waiting_compact) return [200, submitted];
    let reply = null;
    if (waitSeconds > 0) {
      const outcome = await hubEngine.wait(null, submitted.operation_id, { budgetMs: waitSeconds * 1000 });
      reply = outcome.status === 'completed' && outcome.result
        ? { status: 'replied', ...outcome.result }
        : { status: 'timeout', ...(outcome.wait_timed_out ? { waitedMs: outcome.elapsed_ms } : {}) };
    }
    return [200, withDeviceReceipt({ ok: true, session: submitted.session, mode: submitted.mode, ack: submitted.ack,
      reply, inputId: submitted.inputId, operation_id: submitted.operation_id,
      ...(submitted.routing !== undefined ? { routing: submitted.routing } : {}),
      delivery: submitted.delivery ?? null, ...(submitted.queue ? { queue: submitted.queue } : {}),
      ...(submitted.warning ? { warning: submitted.warning } : {}) }, ctx)];
  })();
};

// ---------- R25-D：hub 侧排队（codex 角色的 mode=queue，以及 auto 跟随路由落到 queue 的输入）----------
// 会话空闲 → 立即按 startNow 发出；忙（或读不到状态）→ 登记 deferred 句柄，派发器在空闲后发出。
// 句柄（含待发正文）随 operations.json 落盘，hub 重启后继续派发；同一 commandId 重试，桌面按 sourceCommandId 幂等。
const isIdleState = state => state?.ok === true && (state.activeWorks ?? []).length === 0
  && (state.pending ?? []).length === 0 && !(state.queue?.count > 0);
const deferredSend = async (sessionId, text, ctx, targetSnapshot, options = {}) => {
  const call = callFor(options.role === 'phone' ? 'phone' : 'codex', ctx);
  let idle = null;
  try {
    if (ctx.up.connected || (await ensureUpstream(ctx))) {
      idle = isIdleState(await call(environment => service.state(environment, { session_id: sessionId })));
    }
  } catch { idle = null; }
  if (idle === true) {
    const submitted = await call(environment => service.submitSend(environment, {
      session_id: sessionId, text, mode: 'send', wait_seconds: 0, target: ctx.ref, target_snapshot: targetSnapshot,
    }));
    if (submitted.ok) {
      return [200, withDeviceReceipt({ ok: true, session: submitted.session, mode: 'queue', ack: submitted.ack, reply: null,
        inputId: submitted.inputId, operation_id: submitted.operation_id, delivery: 'startNow' }, ctx)];
    }
    // 发不出且无法确认是否送达：不排队、不重发，交调用方核对
    if (!['send-not-accepted', 'upstream-reconnecting'].includes(submitted.error)) return [200, submitted];
  }
  return registerDeferred(sessionId, text, ctx, targetSnapshot, options.routing ?? null, options);
};
// 登记 deferred 句柄（含待发正文，随 operations.json 落盘）；派发器在会话空闲后按登记先后发出。
// routing：auto 跟随会话路由落到排队时附会话路由。
// R28-A：手机 V4 排队把完整 wire 参数（含附件）放 deferred_command；REST 排队保留原 body。
const registerDeferred = (sessionId, text, ctx, targetSnapshot, routing = null, options = {}) => {
  const commandId = options.command_id ?? randomUUID();
  const operation = waitEngine.register({ session_id: sessionId, input_id: commandId, mode: 'queue', delivery: 'deferred',
    confirmed: true, target: ctx.ref, target_snapshot: targetSnapshot, deferred_text: text,
    ...(options.deferred_command ? { deferred_command: options.deferred_command } : {}),
    ...(options.payload ? { deferred_payload: options.payload } : {}),
    ...(options.role ? { source_role: options.role } : {}) });
  // R29-6：排队位置登记即有值——按同会话未派发项的登记先后排位（与派发器同序），不等下一个派发 tick；
  // 排队回执（queue_position 与 queue_item.queue_position）和浮层首屏因此直接带位置。
  normalizeDeferredPositions();
  const registered = waitEngine.get(operation.operation_id);
  console.error(`[defer] op=${operation.operation_id} session=${sessionId} registered position=${registered.queue_position ?? '?'}`);
  return [200, withDeviceReceipt({ ok: true, session: { sessionId }, mode: 'queue', delivery: 'deferred', reply: null,
    inputId: commandId, operation_id: operation.operation_id, queue_position: registered.queue_position ?? null,
    ...(routing ? { routing } : {}),
    queue_item: queueItemOf(registered),
    message: '已由 hub 排队；会话空闲后自动发送，用 zcode_task_inspect(view=wait, operation_id) 等待；可在手机 Hub 队列取消未派发项' }, ctx)];
};
// R29-6：按会话重算未派发项的排队位置（登记/取消/派发归位后即时生效，序与 flushDeferred 的分组一致）。
const normalizeDeferredPositions = () => {
  const groups = new Map();
  for (const operationId of waitEngine.deferredOperationIds()) {
    const entry = waitEngine.get(operationId);
    if (!entry?.deferred_text) continue;
    if (!groups.has(entry.session_id)) groups.set(entry.session_id, []);
    groups.get(entry.session_id).push(entry);
  }
  for (const [, ops] of groups) ops.forEach((entry, index) => waitEngine.setDeferredPosition(entry.operation_id, index + 1));
};

// R28-A：只向手机展示排队所需的最小面——不回传完整 wire 参数/附件内容（可能含大 base64），
// 只给正文预览、附件数量与交互语义；状态由 wait 句柄自身给出，不是桌面队列的投影。
const queueItemOf = entry => {
  const envelope = entry?.deferred_command?.envelope;
  const payload = envelope?.payload ?? entry?.deferred_payload ?? {};
  const attachments = Array.isArray(payload.attachments) ? payload.attachments.length : 0;
  return {
    operation_id: entry.operation_id, session_id: entry.session_id, input_id: entry.input_id,
    state: entry.state, queue_position: entry.queue_position ?? null,
    created_at: entry.created_at ?? null, source: entry.source_role ?? 'codex',
    text: String(entry.deferred_text ?? '').slice(0, 200),
    attachments,
    ...(payload.requestedDelivery ? { requested_delivery: payload.requestedDelivery } : {}),
    ...(Array.isArray(payload.context_refs) ? { context_refs: payload.context_refs.length } : {}),
    ...(entry.cancel_reason ? { cancel_reason: entry.cancel_reason } : {}),
    // R29-0：失败项的可见原因（浮层「重新发送」的依据）
    ...(entry.state === 'failed' ? {
      failed_at: entry.failed_at ?? null,
      last_error: entry.last_error ? { code: entry.last_error.code ?? null, reason_code: entry.last_error.reason_code ?? null,
        message: String(entry.last_error.message ?? '').slice(0, 300) } : null,
    } : {}),
  };
};
// 按句柄登记时的目标（设备/窗口）与登记角色隔离；手机只能看到/取消自己目标、自己角色下的条目，
// admin 是唯一可跨角色查看/取消的令牌（仍受目标与会话隔离）。
// R29-0：列表同时返回未派发项与派发永久失败的项（浮层失败项 + 重新发送）。
const sameRole = (entry, role) => !role || role === 'admin' || (entry.source_role ?? 'codex') === role;
const hubQueueList = (ref, { session_id = null, role = null } = {}) => ({ ok: true, items: [
  ...waitEngine.deferredOperationIds(), ...waitEngine.failedDeferredOperationIds(),
].map(id => waitEngine.get(id))
  .filter(entry => entry && entry.target === ref && sameRole(entry, role)
    && (session_id === null || entry.session_id === session_id))
  .map(queueItemOf) });
const hubQueueCancel = (ref, { operation_id, session_id = null, reason = null, role = null } = {}) => {
  if (!isOperationId(operation_id)) return { ok: false, error: 'invalid-operation-id' };
  const entry = waitEngine.get(operation_id);
  if (!entry || entry.target !== ref) return { ok: false, error: 'operation-not-owned' };
  if (!sameRole(entry, role)) return { ok: false, error: 'role-mismatch',
    message: '该排队项由另一角色登记；请用登记时的角色令牌，或 admin 令牌取消' };
  if (session_id !== null && entry.session_id !== session_id) return { ok: false, error: 'session-mismatch' };
  const cancelled = waitEngine.cancelDeferred(operation_id, { reason });
  if (!cancelled) return { ok: false, error: 'operation-not-cancellable',
    state: entry.state ?? null, delivery: entry.delivery ?? null,
    message: '只有仍在 hub 队列、尚未派发的输入可取消；已派发的输入须在会话里处理' };
  void flushDeferred(); // 立即派发同会话剩余项
  normalizeDeferredPositions(); // R29-6：剩余项位置即时重排（flush 可能已在途，不依赖它的收尾）
  // R29-0：failed 项的取消 = 从浮层移除失败项（事实保持 failed，句柄终态不变）
  if (cancelled.state === 'failed') {
    return { ok: true, cancelled: true, dismissed: true, operation_id, state: 'failed' };
  }
  return { ok: true, cancelled: true, operation_id, state: 'cancelled', cancelled_at: cancelled.cancelled_at ?? null };
};
// R29-0：失败项重新入队（浮层「重新发送」）——同一 commandId 原样重发，桌面按 sourceCommandId 幂等。
const hubQueueResend = (ref, { operation_id, session_id = null, role = null } = {}) => {
  if (!isOperationId(operation_id)) return { ok: false, error: 'invalid-operation-id' };
  const entry = waitEngine.get(operation_id);
  if (!entry || entry.target !== ref) return { ok: false, error: 'operation-not-owned' };
  if (!sameRole(entry, role)) return { ok: false, error: 'role-mismatch',
    message: '该排队项由另一角色登记；请用登记时的角色令牌，或 admin 令牌重新发送' };
  if (session_id !== null && entry.session_id !== session_id) return { ok: false, error: 'session-mismatch' };
  const requeued = waitEngine.requeueDeferred(operation_id);
  if (!requeued) return { ok: false, error: 'operation-not-requeueable', state: entry.state ?? null,
    message: '只有派发永久失败的排队项可重新发送' };
  void flushDeferred();
  normalizeDeferredPositions(); // R29-6：重新入队的项位置即时生效（同取消，不依赖 flush 收尾）
  return { ok: true, operation_id, state: 'working', input_id: requeued.input_id,
    queue_position: waitEngine.get(operation_id)?.queue_position ?? null };
};
// WS2 网关用的目标绑定队列面：只暴露给该目标自己的页面桥，不跨设备/窗口。
const hubQueueFor = (ref, broker = null) => ({
  list: options => hubQueueList(ref, options),
  cancel: options => hubQueueCancel(ref, options),
  resend: options => hubQueueResend(ref, options),
  enqueue: async ({ session_id, args }) => {
    let ctx;
    try { ctx = contextFor(ref); } catch { return { ok: false, error: 'target-not-found' }; }
    const receipt = ctx.deviceReceipt ?? receiptForTarget(ctx.target);
    const targetSnapshot = { transport: 'hub', account_id: receipt.account_id ?? null,
      device_ref: receipt.device_ref ?? null, device_mid: ctx.target.deviceMid,
      device_sid: ctx.target.deviceSid };
    const text = String(args?.envelope?.payload?.text ?? '');
    const options = { command_id: args?.envelope?.commandId, deferred_command: args, role: 'phone' };
    const [status, body] = registerDeferred(session_id, text, ctx, targetSnapshot, null, options);
    // 与页面 queryConversationCommandsV4 对账：排队即已受理；派发ACK 回来后覆盖同一 commandId。
    broker?.recordCommand?.(options.command_id, session_id,
      { status: 'accepted', delivery: 'hub-deferred' }, args?.envelope?.clientId ?? null);
    return { status, body };
  },
});

// 派发器：同会话按登记先后发出，每条都等会话空闲（前台回合结束、无待回答、桌面队列为空）才开始发。
// 上次发送结果不明（连接处置）时，重试前先核对历史与桌面队列，已送达就归位，绝不重复执行。
// R29-0：瞬时失败（运行时未就绪/上游重连/超时/回执不明）按句柄预算退避重试；永久失败（参数无效、
// 会话不存在、被拒绝）落终态 failed 并保留完整命令——失败原因进页面命令台账，Hub 队列浮层保留失败项。
const TRANSIENT_DEFERRED_ERRORS = new Set(['send-not-accepted', 'upstream-reconnecting', 'send-unconfirmed',
  'upstream-no-ack', 'upstream-error', 'operation-timeout', 'state-unavailable',
  'awaiting-input', 'desktop-queue-pending']);
const transientDeferredError = sent => {
  const code = String(sent?.error ?? '');
  return TRANSIENT_DEFERRED_ERRORS.has(code) || /unavailable$/i.test(code) || /timeout$/i.test(code) || /^upstream/i.test(code);
};
const dispatchOutcome = promise => promise.then(ack => {
  const ok = ack?.status === 'accepted';
  return { ok, delivery: ack?.result?.input?.delivery ?? ack?.result?.delivery ?? 'startNow',
    inputId: ack?.result?.inputId ?? ack?.inputId ?? null,
    ...(ok ? {} : { error: String(ack?.reasonCode ?? ack?.message ?? `ack-${ack?.status ?? 'unknown'}`), message: ack?.message ?? null }) };
}).catch(error => ({ ok: false, error: errorCode(error) }));
let flushingDeferred = false;
const flushDeferred = async () => {
  if (flushingDeferred) return;
  flushingDeferred = true;
  try {
    const groups = new Map();
    for (const operationId of waitEngine.deferredOperationIds()) {
      const entry = waitEngine.get(operationId);
      if (!entry?.deferred_text) continue;
      if (!groups.has(entry.session_id)) groups.set(entry.session_id, []);
      groups.get(entry.session_id).push(entry);
    }
    for (const [sessionId, ops] of groups) {
      ops.forEach((entry, index) => waitEngine.setDeferredPosition(entry.operation_id, index + 1));
      const next = ops[0];
      if (Date.now() - (next.created_at ?? 0) >= waitMaxBudgetMs()) {
        waitEngine.markUntracked(next.operation_id, 'stale');
        continue;
      }
      // R29-0：退避未到的句柄本轮跳过（不占上游、不重读状态）
      if (!waitEngine.deferredRetryDue(next.operation_id)) continue;
      // 同会话更早的句柄还在等自己的回合、且没有 waiter 在驱动它（workingOperationIds 不含在驱动条目）：先等它结算
      const blocked = waitEngine.workingOperationIds().some(id => {
        const other = waitEngine.get(id);
        return other?.session_id === sessionId && (other.created_seq ?? 0) < (next.created_seq ?? 0);
      });
      if (blocked) continue;
      let ctx;
      try { ctx = contextFor(next.target); } catch { continue; }
      if (!(ctx.up.connected || (await ensureUpstream(ctx)))) continue;
      const call = callFor('codex', ctx);
      let state = null;
      if ((next._deferAttempts ?? 0) > 0) {
        // 对账（仅重试前），按权威度递减：
        // ① 桌面命令台账直查（clock 形态绕过 hub 本地台账）——回执在传输层丢失时这是唯一
        //    权威：受理过 → 直接归位不重发（input_id 改写为桌面登记的 inputId，等待按消息对
        //    账），杜绝重复执行；
        // ② 桌面队列里已有该 commandId 的条目 = 已受理待发；
        // ③ 会话消息流里已有该 commandId 的输入行（旧桌面兜底）。
        const receiptBroker = ctx.broker ?? null;
        const desktopReceipt = receiptBroker?.desktopCommandStatus
          ? await receiptBroker.desktopCommandStatus({
              workspacePath: next.deferred_command?.workspacePath ?? next.deferred_command?.envelope?.workspacePath ?? null,
              commands: [{ sessionId, commandId: next.input_id }],
            }).catch(() => null)
          : null;
        const desktopResult = desktopReceipt?.results?.[0]?.result;
        if (desktopResult && typeof desktopResult === 'object' && desktopResult.status === 'accepted') {
          try { receiptBroker?.recordCommand?.(next.input_id, sessionId, desktopResult,
            next.deferred_command?.envelope?.clientId ?? null); } catch { /* 台账尽力而为 */ }
          waitEngine.adoptDeferred(next.operation_id, { delivery: 'startNow',
            ...(desktopResult?.result?.inputId ? { input_id: desktopResult.result.inputId } : {}) });
          console.error(`[defer] op=${next.operation_id} reconciled-accepted`);
          continue;
        }
        const probe = await call(environment => service.state(environment, { session_id: sessionId })).catch(() => null);
        if (!probe) continue;
        state = probe;
        if ((state?.queue?.items ?? []).some(item => item?.sourceCommandId === next.input_id)) {
          waitEngine.adoptDeferred(next.operation_id, { delivery: 'queue' });
          console.error(`[defer] op=${next.operation_id} desktop-queued`);
          continue;
        }
        const history = await call(environment => service.history(environment, { session_id: sessionId, limit: 60 })).catch(() => null);
        if ((history?.messages ?? []).some(message => message?.sourceCommandId === next.input_id)) {
          waitEngine.adoptDeferred(next.operation_id, { delivery: 'startNow' });
          console.error(`[defer] op=${next.operation_id} already-delivered`);
          continue;
        }
      }
      if (!state) state = await call(environment => service.state(environment, { session_id: sessionId })).catch(() => null);
      if (!isIdleState(state)) continue;
      // R28-A：取消与派发在 await 处可交错——发送前重读，已取消/已归位的句柄绝不再送达。
      const fresh = waitEngine.get(next.operation_id);
      if (!fresh || fresh.state !== 'working' || fresh.delivery !== 'deferred' || !fresh.deferred_text) continue;
      waitEngine.noteDeferredAttempt(next.operation_id);
      // 桌面队列不持久化且 Goal 未完成时不会自动发出：派发时只把 requestedDelivery 改为 startNow，
      // 其余 payload（附件/上下文/modelSelection 等）逐字段原样保留，guide 的插话语义不受影响。
      const rawArgs = fresh.deferred_command ? {
        ...fresh.deferred_command,
        envelope: { ...fresh.deferred_command.envelope,
          payload: { ...fresh.deferred_command.envelope.payload, requestedDelivery: 'startNow' } },
      } : null;
      // 手机 V4 排队输入经目标自己的 broker 原样重发：broker 把 envelope.clientId 重写成上游连接的
      // 绑定值并记命令台账（桌面按连接校验 clientId，带着页面原 clientId 直接发命令会被拒收）。
      let dispatchBroker = null;
      if (rawArgs) { try { dispatchBroker = contextFor(fresh.target)?.broker ?? null; } catch { dispatchBroker = null; } }
      const ledgerBroker = dispatchBroker ?? ctx.broker ?? null;
      const ledgerSource = fresh.deferred_command?.envelope?.clientId ?? null;
      const sent = rawArgs
        ? dispatchBroker
          ? await dispatchOutcome(dispatchBroker.sendCommand(rawArgs))
          : await dispatchOutcome(call(environment => service.sendRawV4(environment, { args: rawArgs })))
        : await call(environment => service.submitSend(environment, {
          session_id: sessionId, text: fresh.deferred_text, mode: 'send', wait_seconds: 0,
          target: fresh.target, target_snapshot: fresh.target_snapshot,
          command_id: fresh.input_id, existing_operation_id: fresh.operation_id,
        })).then(result => ({ ...result, delivery: result.ok ? (result.delivery ?? 'startNow') : undefined,
          inputId: result.inputId ?? null,
          ...(result.ok ? {} : { error: result.error ?? 'send-not-accepted',
            reason_code: result.reason_code ?? result.ack?.reasonCode ?? null }) }))
          .catch(error => ({ ok: false, error: errorCode(error) }));
      if (sent?.ok && fresh.deferred_command) {
        // 与 submitSend 的归位同口径：input_id 改写为桌面回执的 inputId（等待引擎按
        // 消息级 sourceCommandId 对账；行级 sourceCommandId 仍是原 commandId 供页面核对）。
        waitEngine.adoptDeferred(fresh.operation_id, { delivery: sent.delivery ?? 'startNow',
          ...(sent.inputId ? { input_id: sent.inputId } : {}) });
        // 经 broker 派发时台账已由 broker 记下真实 ACK（含登记来源）；只有无 broker 的环境才在这里补记
        if (!dispatchBroker) {
          try { ledgerBroker?.recordCommand?.(fresh.input_id, sessionId,
            { status: 'accepted', delivery: sent.delivery ?? 'startNow', inputId: sent.inputId ?? null }, ledgerSource); }
          catch { /* 目标已移除：队列项仍已送达，不影响对账以外的流程 */ }
        }
      }
      if (sent?.ok) {
        console.error(`[defer] op=${next.operation_id} session=${sessionId} sent delivery=${sent.delivery ?? 'startNow'}`);
      } else if (transientDeferredError(sent)) {
        // R29-0：瞬时失败——句柄留在队列按退避重试；台账回到 pending（页面读到 unknown 直到结算）
        try { ledgerBroker?.recordCommand?.(fresh.input_id, sessionId, null, ledgerSource); } catch { /* 台账尽力而为 */ }
        console.error(`[defer] op=${next.operation_id} retry reason=${sent?.error} attempt=${fresh._deferAttempts ?? 1}`);
      } else {
        // R29-0：永久失败——终态 failed（完整命令保留，可重新发送）；原因写进页面命令台账与浮层失败项
        const reasonCode = String(sent?.reason_code || sent?.error || sent?.message || 'deferred-send-failed').slice(0, 120);
        waitEngine.failDeferred(fresh.operation_id,
          { code: 'deferred-send-failed', reason_code: reasonCode, message: String(sent?.message ?? reasonCode) });
        try { ledgerBroker?.recordCommand?.(fresh.input_id, sessionId,
          { status: 'failed', reasonCode, delivery: 'hub-deferred' }, ledgerSource); } catch { /* 台账尽力而为 */ }
        console.error(`[defer] op=${next.operation_id} failed reason=${reasonCode}`);
      }
    }
  } catch (error) {
    console.error('[defer] flush error', errorCode(error));
  } finally {
    flushingDeferred = false;
    normalizeDeferredPositions(); // R29-6：派发/归位后即时重算剩余位置（不等下一个 tick）
  }
};
const deferTimer = setInterval(() => { void flushDeferred(); }, envMs('ZCODE_HUB_DEFER_FLUSH_MS', 5000));
deferTimer.unref?.();
process.once('exit', () => clearInterval(deferTimer));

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
  const startedAt = Date.now();
  // 读取按句柄登记的目标路由（entry.target，见 hubEngine.wait）；不依赖调用方传 device。
  // R5：调用方断开（res close 且未写完）→ abort 本次等待：引擎停止轮询不结算，底层执行不受影响。
  const outcome = await hubEngine.wait(null, operationId, { budgetMs: timeoutMs,
    requestedBudgetMs: Number(body?.timeout_ms) || null, signal: abortSignal });
  // R21：等待路由的可追踪回执——终态、失联、超时片（R30：wait_timed_out 也记，E1 类
  // 「整片挂满预算返回 working」的事后对账依据）、或超出预算 2s 的等待才记日志，
  // 与 Nginx / MCP 侧按句柄对账。R31-2：运行时退出后的结算带 settle_path / partial 一起记。
  const elapsed = Date.now() - startedAt;
  if (outcome?.status !== 'working' || outcome?.checkpoint || outcome?.wait_timed_out === true
    || elapsed - timeoutMs > 2_000) {
    const settle = outcome?.settle_path ? ` settle_path=${outcome.settle_path}${outcome.result_partial === true ? ' partial=true' : ''}` : '';
    process.stderr.write(`[wait] op=${operationId} budget=${timeoutMs}ms status=${outcome?.status ?? 'none'} timed_out=${outcome?.wait_timed_out === true} elapsed=${elapsed}ms result_at=${hubEngine.get(operationId)?.result_at ?? '-'}${settle}\n`);
  }
  const target=entry.target&&targetStore.get(entry.target);
  return [200,target?tasksFor({target,ref:entry.target}).settle(operationId,hubEngine.get(operationId),outcome):outcome];
};

const taskServices=ctx=>({
        getRun:id=>hubEngine.get(id),
        send:async a=>(await handleSend(a.session_id,a,'codex',ctx,true))[1],
        compact:(t,id)=>codexCall(ctx,env=>service.compactTask(env,t,id)),
        inspect:id=>codexCall(ctx,env=>service.inspect(env,{session_id:id})),
        history:async (id,t)=>codexCall(ctx,env=>service.taskHistory(env,t))
      });

// 任务收尾跟随等待引擎的终态事件（前台等待与后台推进），不再定时读取整份任务历史。
const taskEvidence = createTaskCollector({
  entries: () => targetStore.list().map(target => ({ ref: target.ref })),
  storeFor: ref => {
    const target = targetStore.get(ref);
    return target ? tasksFor({ target, ref }) : null;
  },
  engine: hubEngine,
  services: ref => taskServices(contextFor(ref)),
  warn: code => process.stderr.write(`[task-evidence] ${code}\n`),
});
hubEngine.onTerminal(operationId => taskEvidence.onTerminal(operationId));
onRunningTask = (ref, task) => taskEvidence.onRunning(ref, task);
// 启动时一次性对账：仍在运行、执行却已结束且没有证据的记录。
void taskEvidence.reconcile();

// ---------- HTTP ----------
const errorCode = error => error?.code || error?.reason || error?.message || 'unknown';
const sameSecret = (given, expected) => given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
const roleFor = req => {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (token && sameSecret(token, ADMIN_TOKEN)) return 'admin';
  if (token && sameSecret(token, CODEX_TOKEN)) return 'codex';
  req.clientKey = token && clients.identify(token);
  if (req.clientKey) return 'codex';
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
  // R20：设备歧义/窗口歧义/乐观锁冲突 → 409（带候选/当前值）；锁忙 → 503；存储损坏/写失败 → 500
  if (['device-ambiguous', 'device-window-ambiguous', 'metadata-conflict'].includes(code)) {
    return [409, { ok: false, error: code, message: String(error?.message || '').slice(0, 300),
      ...(Array.isArray(error?.candidates) ? { candidates: error.candidates } : {}),
      ...(error?.current ? { current: error.current } : {}) }];
  }
  if (code === 'metadata-busy') return [503, { ok: false, error: code, message: String(error?.message || '').slice(0, 300) }];
  if (['metadata-corrupt', 'metadata-write-failed'].includes(code)) {
    return [500, { ok: false, error: code, message: String(error?.message || '').slice(0, 300) }];
  }
  if (['invalid-json', 'body-too-large', 'invalid-arguments', 'invalid-characters', 'model-not-found', 'invalid-effort'].includes(code)) return [400, { ok: false, error: code, message: error.message }];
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
    if (route === 'POST /v1/pair/redeem') {
      const body = await readBody(req);
      if (!pairingCodes.redeem(body.code)) return send(res, 401, { ok: false, error: 'pairing-code-invalid-or-expired' });
      return send(res, 200, { ok: true, token: clients.issue() });
    }
    const role = roleFor(req);
    if (!role) return send(res, 401, { ok: false, error: 'unauthorized' });
    const preferred = clients.device(req.clientKey);
    const requestContext = (url, body) => resolveContext(url, body, preferred);
    const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : {};

    if (route === 'POST /v1/admin/pair-code' && role === 'admin') {
      try { return send(res, 200, { ok: true, ...pairingCodes.issue() }); }
      catch { return send(res, 429, { ok: false, error: 'pairing-capacity' }); }
    }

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
        waitFeeds: hubEngine.feedObservations(), // R30-4：等待引擎的订阅观察者（在用计数/帧龄）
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
    if (route === 'GET /v1/admin/codex-token' && role === 'admin') return send(res, 200, { token: clients.issue() });
    if (route === 'GET /v1/admin/phone-token' && role === 'admin') return send(res, 200, { token: PHONE_TOKEN });
    if (route === 'POST /v1/admin/task-archive' && role === 'admin') {
      // 批量任务归档（DEF-018，2026-12-07）：经目标上游的官方 action 通道转发桌面
      // （task-archive-request → Renderer 执行 → task-archive-response），逐条回执。
      // 用途：清理历次测试会话；页面归档按钮走同一通道（ws2 action 透传）。
      const tasks = Array.isArray(body?.tasks) ? body.tasks : null;
      if (!tasks || tasks.length === 0 || tasks.length > 200) return send(res, 400, { ok: false, error: 'invalid-tasks' });
      let ctx;
      try { ctx = await requestContext(url, body); } catch (error) { return send(res, 404, { ok: false, error: errorCode(error) }); }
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
      const ctx = await requestContext(url, body);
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
      return send(res, 200, withDeviceReceipt({ ok: results.every(result => result.success), results }, ctx));
    }
    if (route === 'POST /v1/sessions/pin') {
      const sessionId = typeof body?.session_id === 'string' ? body.session_id : null;
      if (!sessionId || !SESSION_ID.test(sessionId)) return send(res, 400, { ok: false, error: 'invalid-session' });
      const ctx = await requestContext(url, body);
      if (!(await ensureUpstream(ctx))) return send(res, 502, { ok: false, error: 'upstream-connect-failed' });
      const workspacePath = (await taskWorkspaces(ctx, role)).get(sessionId) ?? null;
      if (!workspacePath) return send(res, 404, { ok: false, error: 'session-not-found', session_id: sessionId });
      const pinned = body?.pinned === undefined ? true : Boolean(body.pinned);
      const [outcome] = await runTaskActions(ctx, role, [{ kind: 'pin', taskId: sessionId, workspacePath, value: pinned }]);
      observer.event('task-pin-request', { role, sessionId, ok: outcome.success });
      return send(res, 200, withDeviceReceipt({ ok: outcome.success, session_id: sessionId, ...outcome }, ctx));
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
        const result = await phoneCall(await requestContext(url, body), async environment => {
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
    const taskName=Object.keys(taskRoutes).find(name=>route==='POST '+taskRoutes[name]);
    if(taskName){
      if(role!=='codex')return send(res,403,{ok:false,error:'forbidden'});
      validateTool(taskName,body);
      const explicit = body.device || url.searchParams.get('device') || url.searchParams.get('target');
      if (body.task_id && !explicit) {
        const matches = targetStore.list().filter(target => tasksFor({ref: target.ref, target}).has(body.task_id));
        if (matches.length > 1) return send(res, 409, {ok:false, error:'task-device-ambiguous',
          devices: matches.map(t => receiptForTarget(t).device_ref), next_action:'specify_device'});
        if (matches.length) url.searchParams.set('target', matches[0].ref);
      }
      const ctx=await requestContext(url,body);
      const result=await handleTask(tasksFor(ctx),taskName,{...body,device:ctx.deviceReceipt?.device_ref??ctx.ref},taskServices(ctx));
      if (taskName === 'zcode_task_submit' && explicit && !url.searchParams.has('inherited')) {
        try { clients.remember(req.clientKey, ctx.deviceReceipt.device_ref, result); }
        catch { result.preference_error = 'device-preference-save-failed'; }
      }
      return send(res,200,result);
    }
    if (route === 'GET /v1/status') {
      // 带 device 时返回所选设备上下文并预热首连（?target= 只查询，不触发连接）；不带时取默认目标上下文（无配对则维持无 device 的旧形状）
      const byDevice = url.searchParams.get('device');
      const explicit = byDevice || url.searchParams.get('target') || preferred;
      let ctx = null;
      try { ctx = explicit ? await requestContext(url) : contextFor(); } catch (error) { if (explicit) throw error; }
      if (byDevice && ctx) warmUpstream(ctx);
      return send(res, ...handleStatus(ctx, preferred));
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
      // 手机入口 devices() 端口：探测不建立 ws 连接；默认目标后台预热首连（不阻塞响应）。
      try {
        const primary = contextFor();
        const snap = primary.up.snapshot();
        if (!snap.connected && !snap.connecting) void primary.up.connect().catch(() => { /* 结果由快照反映 */ });
      } catch { /* 无配对：列表为空 */ }
      // R20-C：设备宇宙（canonical 账号各探测一次 + 登记行 + 元数据 + 活窗口）。
      // ?device=<标识>：解析并标 is_selected（解析失败 404/409；列表仍是账号级全量）。
      let selected = null;
      const rawDevice = (url.searchParams.get('device') ?? '').trim();
      const { universe } = await deviceUniverse();
      if (preferred) for (const group of universe) group.is_default = group.device_ref === preferred;
      if (rawDevice) {
        const { group } = resolveInUniverse({ universe, device: rawDevice }); // 歧义/未知 → 409/404
        selected = { deviceMid: group.device_mid, deviceSid: group.device_sid,
          isDefault: group.is_default, device_ref: group.device_ref, display_name: group.display_name,
          is_selected: true };
      }
      const devices = universe
        .map(group => publicDeviceRow(group, { isSelected: Boolean(selected && selected.device_ref === group.device_ref) }))
        .sort((a, b) => Number(b.online) - Number(a.online) || a.created_at - b.created_at);
      // F2：顶层 compatibility 取所选设备（device 参数命中的行），否则 is_default 行
      const pickedRow = devices.find(row => selected && row.device_mid === selected.deviceMid)
        ?? devices.find(row => row.is_default) ?? null;
      return send(res, 200, { ok: true, ...(selected ? { device: selected } : {}), devices,
        connected: devices.some(device => device.online),
        compatibility: pickedRow?.compatibility ?? 'unknown' });
    }
    if (route === 'POST /v1/devices/rename') {
      // R20-B：设备命名——codex/phone/admin 皆可（沿用 bearer 权限模型，不要求 admin token）。
      // 仅改元数据：不重新配对、不建 WS、不停止会话、不触发模型；离线已登记设备允许命名；
      // 仅账号发现未登记的设备经只读归属核实（宇宙含探测行）后可建元数据；探测失败不凭任意 MID 建记录。
      const target = typeof body?.device === 'string' ? body.device.trim() : '';
      if (!target) return send(res, 400, { ok: false, error: 'invalid-arguments', message: 'device 必填（device_ref / 完整 device_mid / 完整 device_sid）' });
      const check = normalizeAliasInput(body?.name);
      if (check.error) return send(res, 400, { ok: false, error: check.error, message: check.message });
      const { universe } = await deviceUniverse();
      const { group } = resolveInUniverse({ universe, device: target }); // device-ambiguous/device-not-found/invalid-arguments
      const outcome = await deviceMetadata.setAlias({
        accountId: group.account_id, deviceMid: group.device_mid, alias: check.alias,
        ...(body?.if_revision !== undefined ? { ifRevision: body.if_revision } : {}),
      });
      observer.event('device-rename', { deviceMid: group.device_mid, alias: check.alias === null ? '(clear)' : '(set)', revision: outcome.revision });
      return send(res, 200, { ok: true, scope: 'hub', device: {
        device_ref: group.device_ref, device_mid: group.device_mid, alias: outcome.alias,
        original_name: group.original_name, display_name: resolveDisplayName({
          alias: outcome.alias, originalName: group.original_name, savedLinkName: group.saved_link_name, deviceMid: group.device_mid,
        }).name,
        revision: outcome.revision, unchanged: outcome.unchanged === true,
      } });
    }
    if (route === 'GET /v1/devices/resolve') {
      // R20-C：只读解析（供 select 与发送前规范化）——不建立 WS、不做窗口唯一性要求。
      const rawDevice = (url.searchParams.get('device') ?? '').trim();
      if (!rawDevice) return send(res, 400, { ok: false, error: 'invalid-arguments', message: 'device 必填' });
      const { universe } = await deviceUniverse();
      const { group, matched, sid } = resolveInUniverse({ universe, device: rawDevice });
      const onlineSids = group.connections.map(connection => connection.device_sid);
      const selectedSid = matched === 'sid' ? sid : (onlineSids.length === 1 ? onlineSids[0] : null);
      return send(res, 200, { ok: true, device: publicDeviceRow(group), connections: group.connections, selected_sid: selectedSid });
    }
    if (route === 'GET /v1/sessions') {
      const listCtx = await requestContext(url);
      const listResult = await handleListSessions(url.searchParams, role, listCtx);
      listResult[1] = withDeviceReceipt(listResult[1], listCtx); // R20-C：回执附实际设备
      return send(res, ...listResult);
    }
    if (route === 'GET /v1/models') {
      const modelsCtx = await requestContext(url);
      const query = {};
      for (const key of modelQuery) {
        if (url.searchParams.has(key)) query[key] = key === 'limit' ? Number(url.searchParams.get(key)) : url.searchParams.get(key);
      }
      validateTool('zcode_list_models', query);
      const modelsBody = await callFor(role, modelsCtx)(environment => service.models(environment, query));
      return send(res, 200, withDeviceReceipt(modelsBody, modelsCtx));
    }
    if (route === 'POST /v1/sessions') {
      validateTool('zcode_create_session', body);
      if (!body.request_id) return send(res, 400, { ok: false, error: 'request-id-required' });
      const createCtx = await requestContext(url, body);
      const createBody = await callFor(role, createCtx)(environment => service.create(environment, body));
      return send(res, 200, withDeviceReceipt(createBody, createCtx));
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
        // R20-E：句柄的完整目标快照（设备身份；不含 JWT）——跨进程续等与设备核对同源
        ...(entry.target_snapshot ? { target_snapshot: entry.target_snapshot } : {}),
        // R18-6：回合数（信息性）/ 出现过的后台工作 / 登记前已在运行的后台 / 等待后台态
        ...(entry.turns != null ? { turns: entry.turns } : {}),
        ...(Array.isArray(entry.backgroundHistory) && entry.backgroundHistory.length
          ? { background: entry.backgroundHistory } : {}),
        ...(Array.isArray(entry.preexisting_background) && entry.preexisting_background.length
          ? { preexisting_background: { count: entry.preexisting_background.length,
            titles: entry.preexisting_background.map(item => item.title ?? item.workId) } } : {}),
        ...(entry.state === 'working' && entry.waiting_on === 'background'
          ? { waiting_on: 'background', background: entry.background ?? [] } : {}),
        // R25-B/D：排队等待态与 wait 回执同源（queue = 桌面队列；deferred = hub 队列）
        ...(entry.state === 'working' && entry.waiting_on === 'queue'
          ? { waiting_on: 'queue', queue: entry.queue ?? null,
            ...(entry._queueGoalStatus ? { goal: entry._queueGoalStatus } : {}) } : {}),
        ...(entry.state === 'working' && entry.waiting_on === 'deferred'
          ? { waiting_on: 'deferred', queue_position: entry.queue_position ?? null } : {}) });
    }
    // R28-A：Hub 队列（手机页/REST 兼容入口）——只读列表与取消未派发项；
    // 按句柄登记的目标与角色隔离；admin 可跨角色，其他角色只能操作自己登记的条目。
    if (route === 'GET /v1/hub-queue') {
      const ctx = await requestContext(url, body);
      return send(res, 200, withDeviceReceipt(hubQueueList(ctx.ref, {
        session_id: url.searchParams.get('session_id') || null, role,
      }), ctx));
    }
    if (route === 'POST /v1/hub-queue/cancel') {
      const ctx = await requestContext(url, body);
      const outcome = hubQueueCancel(ctx.ref, { operation_id: body?.operation_id,
        session_id: body?.session_id ?? null, reason: body?.reason ?? null, role });
      observer.event('deferred-cancel', { role, operation: body?.operation_id ?? null, ok: outcome.ok });
      return send(res, outcome.ok ? 200 : 409, withDeviceReceipt(outcome, ctx));
    }
    // R29-0：失败项重新发送（同一 commandId 原样重发；角色/目标/会话隔离与取消一致）
    if (route === 'POST /v1/hub-queue/resend') {
      const ctx = await requestContext(url, body);
      const outcome = hubQueueResend(ctx.ref, { operation_id: body?.operation_id,
        session_id: body?.session_id ?? null, role });
      observer.event('deferred-resend', { role, operation: body?.operation_id ?? null, ok: outcome.ok });
      return send(res, outcome.ok ? 200 : 409, withDeviceReceipt(outcome, ctx));
    }
    if (route === 'POST /v1/hub-queue/enqueue') {
      const sessionId = String(body?.session_id ?? '');
      if (!SESSION_ID.test(sessionId)) return send(res, 400, { ok: false, error: 'invalid-session-id' });
      const ctx = await requestContext(url, body);
      return send(res, ...(await handleSend(sessionId, { ...body, queue: true }, role, ctx)));
    }
    if (route === 'POST /v1/operations/wait') {
      // R5：连接断开即取消等待（引擎停止轮询、不结算；底层执行继续，可同句柄续等）
      const waitAbort = new AbortController();
      res.on('close', () => { if (!res.writableEnded) waitAbort.abort(); });
      // 显式 device 时先核对与句柄目标一致（R20-E：核对账号+物理设备；显式 SID 还须一致；
      // 兼容 legacy ref 不同不算 mismatch）。zcode_wait 不带 device 时完全按句柄目标——
      // 忽略调用方的环境默认/当前选择（不影响本次请求的解析）。
      const opEntry = body?.operation_id && isOperationId(body.operation_id) ? hubEngine.get(body.operation_id) : null;
      const explicitDevice = (url.searchParams.get('device') ?? (typeof body?.device === 'string' ? body.device : '')).trim();
      if (opEntry && opEntry.target && explicitDevice) {
        const snapshot = opEntry.target_snapshot;
        if (snapshot?.device_mid) {
          try {
            const { universe } = await deviceUniverse();
            const { group, matched, sid } = resolveInUniverse({ universe, device: explicitDevice });
            const sameDevice = group.account_id === snapshot.account_id && group.device_mid === snapshot.device_mid
              && (matched !== 'sid' || sid === snapshot.device_sid);
            if (!sameDevice) {
              return send(res, 409, { ok: false, error: 'operation-device-mismatch',
                message: 'operation_id 属于另一台设备：省略 device 参数（按句柄登记的目标等待）或传与 send 时一致的 device_mid' });
            }
          } catch (error) { return send(res, ...httpError(error)); }
        } else {
          // 旧句柄（无快照）：保留 target ref 精确比对
          try {
            const waitCtx = await requestContext(url, body);
            if (waitCtx.ref !== opEntry.target) {
              return send(res, 409, { ok: false, error: 'operation-device-mismatch',
                message: 'operation_id 属于另一台设备：省略 device 参数（按句柄登记的目标等待）或传与 send 时一致的 device_mid' });
            }
          } catch (error) { return send(res, 404, { ok: false, error: errorCode(error) }); }
        }
      }
      return send(res, ...(await handleOperationWait(body, waitAbort.signal)));
    }
    const match = route.match(/^POST \/v1\/sessions\/(sess_[A-Za-z0-9-]+)\/(history|send|state|interaction|stop|goal|takeover|reconcile)$/);
    if (match && SESSION_ID.test(match[1])) {
      const [, sessionId, action] = match;
      // 回答待处理交互：参数校验与 MCP 工具同一套；先校验再解析目标——无效请求不触发设备自动登记
      if (action === 'interaction') validateTool('zcode_resolve_interaction', { ...body, session_id: sessionId });
      const ctx = await requestContext(url, body);
      if (action === 'reconcile') {
        // R29-4：send-unconfirmed 对账。先查桌面命令台账（回执丢失时唯一权威：受理过=已受理），
        // 命中则把桌面登记的 inputId 交给服务登记等待句柄；未命中回落服务的只读对账
        // （历史行 / 桌面队列 / send-not-landed 三态）。参数与 MCP 工具同一套校验。
        validateTool('zcode_reconcile_send', { ...(body ?? {}), session_id: sessionId });
        const commandId = String(body?.command_id ?? '');
        const desktop = ctx.broker?.desktopCommandStatus
          ? await ctx.broker.desktopCommandStatus({ workspacePath: null,
              commands: [{ sessionId, commandId }] }).catch(() => null)
          : null;
        const desktopResult = desktop?.results?.[0]?.result;
        const receipt = await callFor(role, ctx)(environment => service.reconcileSend(environment, {
          session_id: sessionId, command_id: commandId,
          // 台账 accepted：无论桌面是否登记了 inputId 都按「已受理」对账（防重复发送是硬保证；
          // 没有 inputId 时等待退回 commandId，找不到行落边界未知，也不重发）
          ...(desktopResult?.status === 'accepted' ? { desktop_accepted: true,
            ...(desktopResult?.result?.inputId ? { desktop_input_id: String(desktopResult.result.inputId) } : {}) } : {}),
          target: ctx.ref }));
        const resolved=role==='codex'?tasksFor(ctx).reconcile({session_id:sessionId,command_id:commandId},receipt):receipt;
        return send(res, 200, withDeviceReceipt(resolved, ctx));
      }
      if (action === 'state') {
        return send(res, 200, withDeviceReceipt(await callFor(role, ctx)(environment => service.state(environment, { session_id: sessionId })), ctx));
      }
      if (action === 'stop') {
        return send(res, 200, withDeviceReceipt(await callFor(role, ctx)(environment => service.stop(environment, { session_id: sessionId })), ctx));
      }
      if (action === 'takeover') {
        // R29-2：显式接管为完全访问（yolo，switchCollaborationMode confirmed）；参数与 MCP 工具同一套校验
        validateTool('zcode_takeover_full_access', { ...(body ?? {}), session_id: sessionId });
        return send(res, 200, withDeviceReceipt(await callFor(role, ctx)(environment => service.takeover(environment, { session_id: sessionId })), ctx));
      }
      if (action === 'goal') {
        // R28-B：官方结构化 Goal 操作；参数与 MCP 工具同一套校验，get 只读。
        const { operation, ...goalArgs } = body ?? {};
        if (!['get', 'set', 'pause', 'resume', 'clear'].includes(operation))
          return send(res, 400, { ok: false, error: 'invalid-goal-operation' });
        // operation 是路由字段而非 MCP 工具参数：校验时去掉，避免“未知参数：operation”
        if (operation === 'set') validateTool('zcode_goal_set', { ...goalArgs, session_id: sessionId });
        if (['pause', 'resume', 'clear'].includes(operation))
          validateTool(`zcode_goal_${operation}`, { ...goalArgs, session_id: sessionId });
        if(role==='codex'&&['set','resume'].includes(operation)){
          const blocked=tasksFor(ctx).guard(sessionId);
          if(blocked)return send(res,200,blocked);
        }
        const result = operation === 'get'
          ? await callFor(role, ctx)(environment => service.goalGet(environment, { session_id: sessionId }))
          : await callFor(role, ctx)(environment => service.goalChange(environment, { session_id: sessionId,
            operation, objective: body.objective, replace: body.replace === true,
            expected_goal_id: body.expected_goal_id, revision: body.revision, log_epoch: body.log_epoch }));
        return send(res, 200, withDeviceReceipt(result, ctx));
      }
      if (action === 'interaction') {
        const result = await callFor(role, ctx)(environment => service.respond(environment, {
          session_id: sessionId, interaction_id: body.interaction_id,
          option_id: body.option_id, options: body.options, text: body.text, action: body.action,
        }));
        return send(res, 200, withDeviceReceipt(result, ctx));
      }
      const result = await (action === 'history' ? handleHistory(sessionId, body, role, ctx) : handleSend(sessionId, body, role, ctx));
      result[1] = withDeviceReceipt(result[1], ctx); // 含业务错误回执（ok:false）也附实际设备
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
        // R28-A：目标绑定的 Hub 队列面（与页面同一 lease/设备隔离，不跨窗口）
        hubQueue: hubQueueFor(ref, ctx.broker),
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
  // R21：事件循环停顿观测——上游心跳看门狗 15s；多台设备同时 heartbeat-timeout 说明循环卡住而非单设备掉线。
  const loopLag = monitorEventLoopDelay({ resolution: 50 });
  loopLag.enable();
  setInterval(() => {
    const maxMs = loopLag.max / 1e6;
    if (maxMs >= 1_000) process.stderr.write(`[loop] event-loop lag max=${Math.round(maxMs)}ms p99=${Math.round(loopLag.percentile(99) / 1e6)}ms (10s window)\n`);
    loopLag.reset();
  }, 10_000).unref();
  // F8（0.8.3）：常驻语义覆盖 hub 自身重启——启动后对全部已登记目标主动建连，
  // 不等第一个业务请求（此前 /v1/status 在首个请求前一直是 connected:false, error:null）。
  // ZCODE_HUB_ALWAYS_RECONNECT=0 时不做（回到按需连接）。
  if (process.env.ZCODE_HUB_ALWAYS_RECONNECT !== '0') {
    for (const target of targetStore.list()) {
      try {
        const ctx=contextFor(target.ref);
        warmUpstream(ctx);
        const store=tasksFor(ctx);
        for(const task of store.queued())
          driveQueue(store,task,async a=>(await handleSend(a.session_id,a,'codex',ctx,true))[1]);
      }
      catch (error) { process.stderr.write(`启动建连失败（${target.ref}）：${error?.message ?? error}\n`); }
    }
  }
});
