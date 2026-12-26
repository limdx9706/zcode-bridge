#!/usr/bin/env node
// 页面端到端时间线探针（性能验收）：真实浏览器经 hub 走「登录 → 设备列表 → 首页任务列表 → 打开会话」，
// 用 CDP 抓 ws2 双向帧并重组 rpc-frame，得到每个 RPC 的通道/方法/往返时延，外加 UI 里程碑与 /v1 HTTP 时延。
// 只读流程（不发消息；--send 才发一条）。证据落 .local/perf/（含会话结构，保持本地）。
//
// 用法：ZCODE_PHONE_TOKEN=… node tools/perf-timeline.mjs [--site <url>] [--device <名称正则>]
//        [--task <标题正则>] [--search <搜索文本> [--file <文件名>]] [--label before|after] [--send "<文本>"] [--settle-ms 1500]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const argv = process.argv.slice(2);
const argOf = (name, fallback = null) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback; };
const TOKEN = process.env.ZCODE_PHONE_TOKEN;
if (!TOKEN) { console.error('用法：ZCODE_PHONE_TOKEN=… node tools/perf-timeline.mjs [--site <url>] [--device <正则>] [--task <正则>] [--search <搜索文本> [--file <文件名>]] [--label <名>] [--send <文本>]'); process.exit(1); }
const SITE = argOf('--site', 'https://zcode-bridge.ldx9706.cloud').replace(/\/+$/, '');
const SITE_ORIGIN = new URL(SITE).origin;
const DEVICE_RX = argOf('--device');
const TASK_RX = argOf('--task');
const SEARCH = argOf('--search');
const FILE = argOf('--file');
if (FILE && !SEARCH) throw new Error('--file 需要配合 --search');
const LABEL = argOf('--label', 'run');
const SEND = argOf('--send');
if (SEND && (!DEVICE_RX || !(TASK_RX || SEARCH))) {
  console.error('发送测试消息需要 --device 和明确的会话选择条件 --task 或 --search');
  process.exit(2);
}
const SETTLE_MS = Number(argOf('--settle-ms', 1500));
const OUT_DIR = path.resolve('.local/perf');
fs.mkdirSync(OUT_DIR, { recursive: true });

// ---------- @zcode/rpc 线格式（packages/rpc/src/serialization.ts）的最小解码：只解头部 ----------
const TAG = { UNDEFINED: 0, STRING: 1, BUFFER: 2, VSBUFFER: 3, ARRAY: 4, OBJECT: 5, INT: 6 };
const REQUEST = { PROMISE: 100, PROMISE_CANCEL: 101, EVENT_LISTEN: 102, EVENT_DISPOSE: 103 };
const RESPONSE = { INITIALIZE: 200, OK: 201, ERROR: 202, ERROR_OBJ: 203, EVENT: 204, EVENT_ERROR: 205 };
function makeReader(buf) {
  let pos = 0;
  return {
    read(n) { const b = buf.subarray(pos, pos + n); pos += n; return b; },
    get pos() { return pos; },
    left() { return buf.length - pos; },
  };
}
function readVQL(r) {
  let value = 0;
  for (let shift = 0; ; shift += 7) {
    const byte = r.read(1)[0];
    value += (byte & 0x7f) * (2 ** shift);
    if (!(byte & 0x80)) return value;
  }
}
function readValue(r, { json = true } = {}) {
  const tag = r.read(1)[0];
  switch (tag) {
    case TAG.UNDEFINED: return undefined;
    case TAG.STRING: return r.read(readVQL(r)).toString('utf8');
    case TAG.BUFFER:
    case TAG.VSBUFFER: return r.read(readVQL(r));
    case TAG.ARRAY: {
      const n = readVQL(r);
      const out = [];
      for (let i = 0; i < n; i += 1) out.push(readValue(r));
      return out;
    }
    case TAG.OBJECT: {
      const body = r.read(readVQL(r));
      return json ? JSON.parse(body.toString('utf8')) : { __bytes: body.length };
    }
    case TAG.INT: return readVQL(r);
    default: throw new Error(`rpc 序列化标签未知：${tag}`);
  }
}
/** 请求实参摘要：只取标识类字段，不取消息正文。 */
function argSummary(arg) {
  if (!arg || typeof arg !== 'object') return arg ?? null;
  const envelope = arg.envelope && typeof arg.envelope === 'object' ? arg.envelope : null;
  return {
    ...(arg.sessionId ? { sessionId: String(arg.sessionId).slice(0, 40) } : {}),
    ...(typeof arg.workspacePath === 'string' ? { workspace: path.basename(arg.workspacePath) } : {}),
    ...(arg.topic ? { topic: String(arg.topic).slice(0, 60) } : {}),
    ...(envelope ? { command: envelope.type ?? null } : {}),
    ...(arg.kind ? { kind: arg.kind } : {}),
    keys: Object.keys(arg).slice(0, 12),
  };
}

// ---------- 压缩/去重潜力（只在内存里算，不落盘） ----------
// permessage-deflate 两个口径：逐消息独立 deflate（无上下文接管）/ 同方向持续上下文（Z_SYNC_FLUSH 分帧）。
const mkCtx = () => { const state = { count: 0, pending: 0 }; state.z = zlib.createDeflateRaw({ level: 6 }); state.z.on('data', chunk => { state.count += chunk.length; }); return state; };
const deflateCtx = { 'page→hub': mkCtx(), 'hub→page': mkCtx() };
const volume = { 'page→hub': { messages: 0, raw: 0, solo: 0, ctx: 0 }, 'hub→page': { messages: 0, raw: 0, solo: 0, ctx: 0 } };
const bigHashes = new Map(); // sha1 -> {bytes, count}（>20KB 的消息：跨消息去重潜力）
const measureCompression = m => {
  const dir = m.dir; const v = volume[dir];
  v.messages += 1; v.raw += m.bytes;
  v.solo += m.bytes >= 512 ? zlib.deflateRawSync(m.bytesBuf, { level: 6 }).length : m.bytes;
  const ctx = deflateCtx[dir]; const before = ctx.count;
  ctx.pending += 1;
  ctx.z.write(m.bytesBuf);
  ctx.z.flush(zlib.constants.Z_SYNC_FLUSH, () => { v.ctx += ctx.count - before; ctx.pending -= 1; });
  if (m.bytes > 20 * 1024) {
    const key = crypto.createHash('sha1').update(m.bytesBuf).digest('hex');
    const row = bigHashes.get(key) ?? { bytes: m.bytes, count: 0 };
    row.count += 1; bigHashes.set(key, row);
  }
  m.bytesBuf = null;
};

// ---------- 采集 ----------
const origin = performance.now();
const now = () => Math.round(performance.now() - origin);
const milestones = [];
const mark = (name, extra = {}) => { const row = { name, t: now(), ...extra }; milestones.push(row); return row.t; };
const frames = [];        // 每条 ws2 帧的元数据（不含正文）
const messages = [];      // 重组后的 RPC 消息
const assembly = new Map(); // dir|bridge|messageSeq -> {chunks[], ...}
const rpcs = new Map();   // bridge|id -> 请求/响应配对
const wsOrder = new Map();
const http = [];          // 请求时延（/v1/* 与页面发出的其他接口）
const assets = [];        // 同源构建资源的实际传输量，按请求完成时间对应首屏和会话
const pendingHttp = new Map();
const handshakes = [];    // ws 握手响应头里的扩展协商结果

const onFrame = dir => event => {
  const text = event.response?.payloadData ?? '';
  const rec = { t: now(), dir, ws: wsOrder.get(event.requestId) ?? 0, op: event.response?.opcode, bytes: Buffer.byteLength(text) };
  frames.push(rec);
  if (rec.op !== 1) { rec.kind = 'binary'; return; }
  let msg;
  try { msg = JSON.parse(text); } catch { rec.kind = 'non-json'; return; }
  rec.kind = msg.type;
  const payload = msg.payload;
  if (msg.type !== 'data' || !payload || typeof payload !== 'object') return;
  rec.z = payload.zcode_type;
  if (payload.zcode_type !== 'rpc-frame') return;
  rec.seq = payload.seq; rec.mseq = payload.messageSeq; rec.fi = payload.fragmentIndex; rec.fc = payload.fragmentCount;
  const key = `${dir}|${payload.bridgeSessionId}|${payload.messageSeq}`;
  let m = assembly.get(key);
  if (!m) { m = { dir, bridge: payload.bridgeSessionId, mseq: payload.messageSeq, chunks: [], firstAt: rec.t, base64: 0 }; assembly.set(key, m); }
  m.chunks[payload.fragmentIndex] = payload.dataBase64;
  m.base64 += payload.dataBase64.length;
  if (payload.fragmentIndex !== payload.fragmentCount - 1) return;
  assembly.delete(key);
  m.lastAt = rec.t;
  m.fragments = payload.fragmentCount;
  const bytes = Buffer.from(m.chunks.join(''), 'base64');
  m.chunks = [];
  m.bytes = bytes.length;
  m.bytesBuf = bytes;
  try {
    const r = makeReader(bytes);
    const header = readValue(r);
    const type = header[0];
    const id = header[1];
    const rpcKey = `${m.bridge}|${id}`;
    if (type >= 100 && type < 200) {
      m.role = 'request';
      m.id = id; m.type = type; m.channel = header[2]; m.method = header[3];
      if (r.left() > 0 && r.left() < 256 * 1024) {
        try { m.arg = argSummary(readValue(r)); } catch { /* 实参不是可摘要对象：留空 */ }
      }
      rpcs.set(rpcKey, { id, bridge: m.bridge.slice(0, 15), channel: m.channel, method: m.method, type,
        arg: m.arg ?? null, firstAt: m.firstAt, sentAt: m.lastAt, reqBytes: m.bytes, events: 0, eventBytes: 0 });
    } else if (type >= 200) {
      m.role = 'response';
      m.id = id; m.type = type;
      const rpc = rpcs.get(rpcKey);
      if (rpc) {
        if (type === RESPONSE.EVENT) { rpc.events += 1; rpc.eventBytes += m.bytes; if (rpc.firstEventAt === undefined) rpc.firstEventAt = m.lastAt; rpc.lastEventAt = m.lastAt; }
        else { rpc.respAt = m.lastAt; rpc.respBytes = m.bytes; rpc.status = type === RESPONSE.OK ? 'ok' : (type === RESPONSE.ERROR || type === RESPONSE.ERROR_OBJ ? 'error' : `t${type}`); }
      }
    }
    m.rpcKey = rpcKey;
  } catch (error) {
    m.decodeError = String(error?.message ?? error).slice(0, 120);
  }
  measureCompression(m);
  messages.push({ t: m.lastAt, dir: m.dir, role: m.role, id: m.id, channel: m.channel, method: m.method, type: m.type,
    bytes: m.bytes, fragments: m.fragments, firstAt: m.firstAt });
};

const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const report = { label: LABEL, site: SITE, startedAt: new Date().toISOString(), milestones, http, frames: null, rpcs: null, summary: null };
let page;
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 2 });
  page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.webSocketCreated', e => { wsOrder.set(e.requestId, wsOrder.size + 1); frames.push({ t: now(), kind: 'ws-open', ws: wsOrder.get(e.requestId) }); });
  cdp.on('Network.webSocketClosed', e => frames.push({ t: now(), kind: 'ws-close', ws: wsOrder.get(e.requestId) ?? 0 }));
  cdp.on('Network.webSocketHandshakeResponseReceived', event => {
    const headers = Object.fromEntries(Object.entries(event.response?.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
    handshakes.push({ t: now(), ws: wsOrder.get(event.requestId) ?? 0, status: event.response?.status ?? null, extensions: headers['sec-websocket-extensions'] ?? null });
  });
  cdp.on('Network.webSocketFrameSent', onFrame('page→hub'));
  cdp.on('Network.webSocketFrameReceived', onFrame('hub→page'));
  cdp.on('Network.requestWillBeSent', e => {
    const url = new URL(e.request.url);
    if (url.origin === SITE_ORIGIN && url.pathname.startsWith('/assets/')) {
      pendingHttp.set(e.requestId, { t: now(), asset: url.pathname.slice(8) });
      return;
    }
    if (!/\.(js|css|woff2?|png|svg|wasm|ttf|ico|webmanifest|map)$/.test(url.pathname) && !url.pathname.startsWith('/v1/assets/') && url.pathname.startsWith('/') && !url.pathname.includes(',') && !url.pathname.includes('%3c')) {
      pendingHttp.set(e.requestId, { t: now(), path: url.pathname, host: url.hostname });
    }
  });
  const finishRequest = e => {
    const row = pendingHttp.get(e.requestId);
    if (!row) return;
    pendingHttp.delete(e.requestId);
    const result = { ...row, ms: now() - row.t, failed: e.errorText };
    if (row.asset) assets.push({ ...result, bytes: e.encodedDataLength ?? 0 });
    else http.push(result);
  };
  cdp.on('Network.loadingFinished', finishRequest);
  cdp.on('Network.loadingFailed', finishRequest);
  page.on('pageerror', e => { (report.pageerrors ??= []).push(String(e).slice(0, 200)); });

  // 页面已可操作时再统计首批 RPC。工作区按需加载，首个请求可以晚于点击数秒。
  const settle = async (afterT, timeoutMs, what) => {
    const visible = now();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const calls = [...rpcs.values()].filter(r => r.sentAt >= afterT && r.type === REQUEST.PROMISE);
      const first = calls.reduce((t, r) => Math.min(t, r.sentAt), Infinity);
      if (!calls.length && now() >= visible + SETTLE_MS) return { what, rpcs: 0 };
      const burstEnd = first + 3000;
      const burst = calls.filter(r => r.sentAt <= burstEnd);
      const unanswered = burst.filter(r => r.respAt === undefined);
      if (now() >= burstEnd && !unanswered.length) return { what, rpcs: burst.length, firstRpcMs: first - afterT };
      if (Date.now() > deadline) return { what, timedOut: true, rpcs: burst.length, unanswered: unanswered.slice(0, 6).map(r => `${r.channel}.${r.method}`) };
      await page.waitForTimeout(100);
    }
  };

  // 1. 打开站点 → 登录门 → 设备列表
  mark('goto');
  await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input', { timeout: 20_000 });
  mark('登录门出现');
  await page.fill('input', TOKEN);
  await page.getByRole('button', { name: /连接/ }).click();
  await page.mouse.move(0, 0);
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 60_000 });
  mark('设备列表出现');
  await page.locator('body').getByText(/正在加载设备/).waitFor({ state: 'detached', timeout: 30_000 }).catch(() => {});
  const cards = page.getByRole('listitem').getByRole('button');
  const names = (await cards.allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim());
  report.deviceCards = names.map(t => t.slice(0, 40));
  const card = DEVICE_RX ? cards.filter({ hasText: new RegExp(DEVICE_RX) }) : cards.first();
  if (await card.count() !== 1) throw Error('请用 --device 唯一指定设备');
  report.pickedDevice = (await card.innerText()).replace(/\s+/g, ' ').trim().slice(0, 40);

  // 2. 选设备 → 首页任务列表 → 首轮加载落定
  const homeMark = mark('点击设备');
  await card.tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).first().waitFor({ timeout: 90_000 });
  mark('首页标题可见', { since: now() - homeMark });
  const taskRows = page.locator('[data-task-item-key]:visible');
  await taskRows.first().waitFor({ timeout: 90_000 });
  mark('首页首条任务可见', { since: now() - homeMark });
  report.homeSettle = await settle(homeMark, 90_000, 'home');
  mark('首页首轮加载落定', { since: now() - homeMark, ...report.homeSettle });
  await page.screenshot({ path: path.join(OUT_DIR, `${LABEL}-home.png`) });

  // 3. 打开会话 → 输入框 → 会话首轮加载落定
  let row = null;
  if (SEARCH) {
    await page.getByTestId('sidebar-search-open').tap();
    const dialog = page.getByRole('dialog');
    const input = dialog.locator('input').first();
    if (FILE) {
      const fileMark = mark('搜索文件');
      await input.fill('@' + FILE);
      await dialog.locator('[cmdk-item]').filter({ hasText: FILE }).first().waitFor({ timeout: 90_000 });
      mark('文件结果可见', { since: now() - fileMark });
    }
    mark('搜索会话');
    await input.fill(SEARCH);
    row = dialog.getByText(TASK_RX ? new RegExp(TASK_RX) : SEARCH);
  } else if (TASK_RX) {
    row = taskRows.filter({ hasText: new RegExp(TASK_RX) });
    for (let round = 0; round < 20 && !(await row.count()); round += 1) {
      const more = page.getByRole('button', { name: /显示更多/ }).first();
      if (!(await more.count())) break;
      await more.tap(); await page.mouse.move(0, 0); await page.waitForTimeout(250);
    }
  } else {
    row = taskRows.first();
  }
  if (!SEND) row = row.first();
  await row.waitFor({ timeout: 30_000 });
  report.openedRow = (await row.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 40);
  const sessionMark = mark('点击任务');
  await row.tap();
  await page.mouse.move(0, 0);
  await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 30_000 });
  const composer = page.locator('[data-mobile-page="chat"]').getByRole('textbox').first();
  await composer.waitFor({ timeout: 45_000 });
  mark('会话输入框可见', { since: now() - sessionMark });
  report.sessionSettle = await settle(sessionMark, 90_000, 'session');
  mark('会话首轮加载落定', { since: now() - sessionMark, ...report.sessionSettle });
  await page.screenshot({ path: path.join(OUT_DIR, `${LABEL}-session.png`) });

  // 4. 可选：发一条消息，量「发送 → 命令回执 / 首个流式帧」
  if (SEND) {
    const before = rpcs.size;
    const sendMark = mark('发送消息');
    await composer.fill(SEND);
    await page.getByRole('button', { name: /^发送$/ }).last().tap();
    await page.mouse.move(0, 0);
    const deadline = Date.now() + 120_000;
    let lastEventAt = sendMark;
    for (;;) {
      await page.waitForTimeout(200);
      for (const rpc of [...rpcs.values()].slice(before)) {
        if (rpc.method === 'sendConversationCommandV4' && rpc.respAt !== undefined && !report.sendAck) {
          report.sendAck = { ms: rpc.respAt - sendMark, status: rpc.status };
          mark('命令回执', { since: now() - sendMark });
        }
        if (rpc.firstEventAt !== undefined) {
          if (!report.firstStreamFrame) { report.firstStreamFrame = { ms: rpc.firstEventAt - sendMark }; mark('首个流式帧', { since: now() - sendMark }); }
          lastEventAt = Math.max(lastEventAt, rpc.lastEventAt ?? 0);
        }
      }
      if (now() - lastEventAt > 4000 || Date.now() > deadline) break;
    }
    mark('流式输出静默', { since: now() - sendMark });
    await page.screenshot({ path: path.join(OUT_DIR, `${LABEL}-after-send.png`) });
  }
  await page.waitForTimeout(300);
} catch (error) {
  report.error = String(error?.message ?? error).slice(0, 400);
  if (page) await page.screenshot({ path: path.join(OUT_DIR, `${LABEL}-error.png`) }).catch(() => {});
} finally {
  await browser.close().catch(() => {});
}

// ---------- 汇总 ----------
for (const ctx of Object.values(deflateCtx)) { for (const deadline = Date.now() + 10_000; ctx.pending > 0 && Date.now() < deadline;) await new Promise(r => setTimeout(r, 20)); }
const big = [...bigHashes.values()];
report.volume = {
  byDirection: Object.fromEntries(Object.entries(volume).map(([dir, v]) => [dir, { messages: v.messages, rawKB: Math.round(v.raw / 1024), soloDeflateKB: Math.round(v.solo / 1024), ctxDeflateKB: Math.round(v.ctx / 1024),
    soloRatio: Number((v.raw / Math.max(1, v.solo)).toFixed(1)), ctxRatio: Number((v.raw / Math.max(1, v.ctx)).toFixed(1)) }])),
  bigMessages: { distinct: big.length, total: big.reduce((a, b) => a + b.count, 0), rawKB: Math.round(big.reduce((a, b) => a + b.bytes * b.count, 0) / 1024), distinctKB: Math.round(big.reduce((a, b) => a + b.bytes, 0) / 1024) },
};
const list = [...rpcs.values()].filter(r => r.channel !== undefined);
const answered = list.filter(r => r.respAt !== undefined).map(r => ({ ...r, latency: r.respAt - r.sentAt }));
const phaseOf = t => {
  const ms = milestones;
  const sessionClick = ms.find(m => m.name === '点击任务')?.t ?? Infinity;
  const sendAt = ms.find(m => m.name === '发送消息')?.t ?? Infinity;
  if (t >= sendAt) return 'send';
  if (t >= sessionClick) return 'session';
  if (t >= (ms.find(m => m.name === '搜索会话')?.t ?? Infinity)) return 'search';
  return t >= (ms.find(m => m.name === '搜索文件')?.t ?? Infinity) ? 'file' : 'home';
};
const stat = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return { n: sorted.length, sum, mean: Math.round(sum / sorted.length), p50: sorted[Math.floor(sorted.length * 0.5)], max: sorted.at(-1) };
};
const phases = {};
for (const phase of ['home', 'file', 'search', 'session', 'send']) {
  const rows = answered.filter(r => phaseOf(r.sentAt) === phase);
  if (!rows.length && phase !== 'home' && phase !== 'session') continue;
  const span = rows.length ? Math.max(...rows.map(r => r.respAt)) - Math.min(...rows.map(r => r.sentAt)) : 0;
  const byMethod = {};
  for (const r of rows) {
    const key = `${r.channel}.${r.method}`;
    (byMethod[key] ??= []).push(r.latency);
  }
  phases[phase] = {
    rpcCount: rows.length,
    spanMs: span,
    latency: stat(rows.map(r => r.latency)),
    // 串行度 = Σ往返时延 / 墙钟跨度。串行执行时两者接近（比值≈1）；完全并发时比值≈并发度
    serializationRatio: span > 0 ? Number((stat(rows.map(r => r.latency))?.sum / span).toFixed(2)) : null,
    events: list.filter(r => r.events > 0 && phaseOf(r.sentAt) === phase).reduce((a, r) => ({ frames: a.frames + r.events, bytes: a.bytes + r.eventBytes }), { frames: 0, bytes: 0 }),
    topSlow: [...rows].sort((a, b) => b.latency - a.latency).slice(0, 12).map(r => ({ rpc: `${r.channel}.${r.method}`, ms: r.latency, respBytes: r.respBytes ?? 0, ...r.arg?.command ? { command: r.arg.command } : {} })),
    byMethod: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, { n: v.length, ...stat(v) }])),
  };
}
const bytesBy = dir => frames.filter(f => f.dir === dir).reduce((a, f) => a + (f.bytes ?? 0), 0);
report.summary = {
  assets: {
    count: assets.length,
    bytes: assets.reduce((sum, a) => sum + a.bytes, 0),
    largest: [...assets].sort((a, b) => b.bytes - a.bytes).slice(0, 5),
    failed: assets.filter(a => a.failed),
  },
  milestones: milestones.map((m, i) => ({ name: m.name, atMs: m.t, sincePrevMs: m.t - (milestones[i - 1]?.t ?? m.t), ...(m.since !== undefined ? { sinceMarkMs: m.since } : {}) })),
  http: http.map(h => ({ path: h.path.replace(/\/sessions\/sess_[A-Za-z0-9-]+/, '/sessions/:id'), host: h.host, ms: h.ms, failed: h.failed })),
  frames: { total: frames.filter(f => f.kind && f.kind !== 'ws-open' && f.kind !== 'ws-close').length, pageToHubBytes: bytesBy('page→hub'), hubToPageBytes: bytesBy('hub→page') },
  messages: { total: messages.length, decodeErrors: messages.filter(m => m.decodeError).length },
  fileSearch: {
    queries: list.filter(r => r.channel === 'file' && r.method === 'searchWorkspaceFiles').length,
    indexReads: list.filter(r => r.channel === 'file' && /^listWorkspaceFiles(Length|Range)$/.test(r.method)).length,
  },
  phases,
  send: report.sendAck || report.firstStreamFrame ? { ack: report.sendAck ?? null, firstStreamFrame: report.firstStreamFrame ?? null } : null,
};
delete report.sendAck; delete report.firstStreamFrame;
report.handshakes = handshakes;
if (report.error || report.pageerrors?.length || (SEND && report.summary.send?.ack?.status !== 'ok') ||
    report.homeSettle?.timedOut || report.sessionSettle?.timedOut || (SEARCH && (handshakes.length !== 1 || report.summary.fileSearch.indexReads ||
    (FILE ? report.summary.fileSearch.queries < 1 : report.summary.fileSearch.queries > 0)))) {
  process.exitCode = 1;
}
report.frames = frames;
report.rpcs = list;
fs.writeFileSync(path.join(OUT_DIR, `${LABEL}.json`), JSON.stringify(report, null, 1));

const out = console.log;
out(`== perf-timeline [${LABEL}] ${report.startedAt} ==`);
if (report.error) out(`错误：${report.error}`);
out('  静态资源', assets.length, '个，传输', report.summary.assets.bytes, '字节，失败', report.summary.assets.failed.length, '个');
for (const m of report.summary.milestones) out(`  ${(m.atMs / 1000).toFixed(2).padStart(6)}s  +${String(m.sincePrevMs).padStart(5)}ms  ${m.name}${m.sinceMarkMs !== undefined ? `（自标记 ${m.sinceMarkMs}ms）` : ''}`);
out(`  ws 握手：${report.handshakes.map(h => `#${h.ws} ${h.status}${h.extensions ? ` 扩展=${h.extensions}` : ' 无压缩扩展'}`).join('；') || '（无）'}`);
for (const h of report.summary.http) out(`  HTTP ${h.host && h.host !== new URL(SITE).hostname ? `[${h.host}] ` : ''}${h.path} ${h.ms}ms${h.failed ? ` 失败:${h.failed}` : ''}`);
{ const v = report.volume; out(`  体量：hub→页面 ${v.byDirection['hub→page'].rawKB}KB（逐消息 deflate ${v.byDirection['hub→page'].soloDeflateKB}KB=${v.byDirection['hub→page'].soloRatio}x；上下文接管 ${v.byDirection['hub→page'].ctxDeflateKB}KB=${v.byDirection['hub→page'].ctxRatio}x）；页面→hub ${v.byDirection['page→hub'].rawKB}KB（${v.byDirection['page→hub'].soloDeflateKB}KB）`);
  out(`  大消息去重：>20KB 的消息 ${v.bigMessages.total} 条共 ${v.bigMessages.rawKB}KB，去重后 ${v.bigMessages.distinct} 条 ${v.bigMessages.distinctKB}KB`); }
out(`  帧：${report.summary.frames.total} 条；页面→hub ${(report.summary.frames.pageToHubBytes / 1024).toFixed(0)}KB，hub→页面 ${(report.summary.frames.hubToPageBytes / 1024).toFixed(0)}KB；消息 ${report.summary.messages.total} 条（解码失败 ${report.summary.messages.decodeErrors}）`);
for (const [phase, p] of Object.entries(phases)) {
  out(`  [${phase}] RPC ${p.rpcCount} 个；墙钟跨度 ${p.spanMs}ms；往返时延 均值 ${p.latency?.mean}ms / p50 ${p.latency?.p50}ms / 最大 ${p.latency?.max}ms / 合计 ${p.latency?.sum}ms；串行度 ${p.serializationRatio}；事件帧 ${p.events.frames} 条 ${(p.events.bytes / 1024).toFixed(0)}KB`);
  for (const row of p.topSlow.slice(0, 8)) out(`      ${String(row.ms).padStart(6)}ms  ${row.rpc}${row.command ? ` (${row.command})` : ''}  响应 ${(row.respBytes / 1024).toFixed(1)}KB`);
}
if (report.summary.send) out(`  发送：命令回执 ${report.summary.send.ack?.ms ?? '-'}ms（${report.summary.send.ack?.status ?? '-'}），首个流式帧 ${report.summary.send.firstStreamFrame?.ms ?? '-'}ms`);
