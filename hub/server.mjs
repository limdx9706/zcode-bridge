#!/usr/bin/env node
// 服务器 hub（阶段 1）：替 Codex 持有智谱凭据，并按需充当官方远控终端。只用 Node 内置模块。
// 阶段 1 里每个请求连一次上游、做完即断，不长期占用终端名额（否则会把手机远控一直踢掉线）。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { summarizeMessage, waitForReply } from '../lib/terminal.mjs';
import { Upstream, callNative, resolveWorkspace, wakeSession } from './upstream.mjs';

const VERSION = '0.2.0';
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

// ---------- 凭据（只存文件、只给上游连接用，任何响应都不带 jwt） ----------
const CREDS = path.join(DATA_DIR, 'credentials.json');
const loadCreds = () => {
  try {
    return JSON.parse(fs.readFileSync(CREDS, 'utf8'));
  } catch {
    return null;
  }
};
const saveCreds = value => {
  const temporary = `${CREDS}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, CREDS);
};
const credsSummary = () => {
  const creds = loadCreds();
  return creds
    ? { present: true, provider: creds.provider, name: creds.name || null, savedAt: creds.savedAt || null, linkSaved: Boolean(creds.link) }
    : { present: false, linkSaved: false };
};
const needCreds = () => {
  const creds = loadCreds();
  if (!creds || !creds.jwt || !creds.link) throw Object.assign(new Error('credentials-missing'), { code: 'credentials-missing' });
  return creds;
};

// ---------- 常驻上游（阶段 2） ----------
let upstream = null;
const getUpstream = () => {
  const creds = needCreds();
  if (!upstream || upstream.closed) {
    upstream = new Upstream({ jwt: creds.jwt, link: creds.link, timeoutMs: 90_000, reconnectBudgetMs: 90_000 });
  }
  return upstream;
};
// Codex 的调用走高优先级（数值小），手机的调用走默认。
const PRIORITY_CODEX = 0;
const PRIORITY_PHONE = 10;
const codexCall = task => getUpstream().call(PRIORITY_CODEX, task);
const phoneCall = task => getUpstream().call(PRIORITY_PHONE, task);
const callFor = role => (role === 'phone' ? phoneCall : codexCall);

// ---------- 处理器：返回 [状态码, 响应体] ----------
const handleStatus = () => [200, { ok: true, hub: { version: VERSION }, credentials: credsSummary(), upstream: upstream?.info ?? { connected: false } }];

const handleAdminStatus = async () => {
  const base = { ok: true, hub: { version: VERSION }, credentials: credsSummary() };
  try {
    const info = upstream?.info ?? { connected: false };
    return [200, { ...base, upstream: info }];
  } catch (error) {
    return [200, { ...base, upstream: { connected: false, error: errorCode(error) } }];
  }
};

const handlePutCredentials = body => {
  const { jwt, provider, name, link } = body || {};
  if (typeof jwt !== 'string' || !jwt || jwt.length > 16384 || /\s/.test(jwt) || !PROVIDERS.includes(provider)) {
    return [400, { ok: false, error: 'invalid-credentials' }];
  }
  if (typeof link !== 'string' || !/^https:\/\/zcode\.z\.ai\/remote\/v4\?/.test(link)) return [400, { ok: false, error: 'invalid-link' }];
  saveCreds({ jwt, provider, name: String(name ?? ''), link, savedAt: Date.now() });
  return [200, { ok: true, credentials: credsSummary() }];
};

const handleListSessions = (query, role) => {
  const workspace = query.get('workspace') || '';
  const keyword = (query.get('q') || '').toLowerCase();
  const limit = Math.min(200, Math.max(1, Number(query.get('limit')) || 50));
  return callFor(role)(async environment => {
    const tree = await environment.services.projectService.readTree({});
    const tasks = tree.tasks
      .filter(row => !row.deleted && (!row.hostId || row.hostId === 'local')
        && (!workspace || row.workspacePath === workspace)
        && (!keyword || String(row.title || '').toLowerCase().includes(keyword)))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return [200, {
      ok: true,
      total: tasks.length,
      sessions: tasks.slice(0, limit).map(row => ({
        sessionId: row.taskId,
        title: row.title || '',
        workspacePath: row.workspacePath,
        archived: Boolean(row.archived),
        updatedAt: row.updatedAt || null,
      })),
    }];
  });
};

const handleHistory = (sessionId, body, role) => {
  const limit = Math.min(200, Math.max(1, Number(body?.limit) || 20));
  const full = body?.full === true;
  return callFor(role)(async environment => {
    const workspace = await resolveWorkspace(environment, sessionId);
    await wakeSession(environment, { workspace, sessionId });
    const value = await callNative(environment, 'history', { workspace, sessionId }, 30_000);
    const messages = Array.isArray(value.messages) ? value.messages : [];
    const picked = messages.slice(-limit);
    return [200, {
      ok: true,
      session: { sessionId, workspace, title: value.session?.title ?? null, status: value.session?.status ?? null },
      totalMessages: messages.length,
      messages: full ? picked : picked.map(summarizeMessage),
    }];
  });
};

const handleSend = (sessionId, body, role) => {
  const text = String(body?.text ?? '');
  const mode = ['send', 'queue', 'guide'].includes(body?.mode) ? body.mode : 'send';
  const waitSeconds = Math.min(300, Math.max(0, Number(body?.wait_seconds ?? body?.waitSeconds) || 0));
  if (!text.trim() || text.length > 100000) return Promise.resolve([400, { ok: false, error: 'invalid-text' }]);
  return callFor(role)(async environment => {
    const workspace = await resolveWorkspace(environment, sessionId);
    await wakeSession(environment, { workspace, sessionId });
    const ack = await sendTextOnBridge(environment, { workspace, sessionId, text, mode });
    const reply = waitSeconds > 0 ? await waitForReply(environment, { workspace, sessionId }, waitSeconds) : null;
    return [200, { ok: true, session: { sessionId, workspace }, mode, ack, reply }];
  });
};

// 在共享桥上发消息：attach → sendText → detach。
const sendTextOnBridge = async (environment, { workspace, sessionId, text, mode }) => {
  await callNative(environment, 'attach', { workspace, sessionId }, 60_000);
  try {
    return await callNative(environment, 'send', { workspace, sessionId, body: { id: randomUUID(), text, mode } });
  } finally {
    await callNative(environment, 'detach', { workspace, sessionId }, 5000).catch(() => {});
  }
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
  if (['invalid-json', 'body-too-large'].includes(code)) return [400, { ok: false, error: code }];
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
    if (route === 'PUT /v1/admin/credentials' && role === 'admin') return send(res, ...handlePutCredentials(body));
    if (route === 'GET /v1/admin/codex-token' && role === 'admin') return send(res, 200, { token: CODEX_TOKEN });
    if (route === 'GET /v1/admin/phone-token' && role === 'admin') return send(res, 200, { token: PHONE_TOKEN });
    if (route === 'GET /v1/status') return send(res, ...handleStatus());
    if (route === 'GET /v1/sessions') return send(res, ...(await handleListSessions(url.searchParams, role)));

    const match = route.match(/^POST \/v1\/sessions\/(sess_[A-Za-z0-9-]+)\/(history|send)$/);
    if (match && SESSION_ID.test(match[1])) {
      const [, sessionId, action] = match;
      const result = await (action === 'history' ? handleHistory(sessionId, body, role) : handleSend(sessionId, body, role));
      return send(res, ...result);
    }
    return send(res, 404, { ok: false, error: 'not-found' });
  } catch (error) {
    return send(res, ...httpError(error));
  }
});

server.requestTimeout = 0; // 长请求（等桌面端回复）由各自的超时控制
server.headersTimeout = 20_000;
server.listen(PORT, '0.0.0.0', () => {
  process.stderr.write(`zcode-bridge hub ${VERSION} listening on :${PORT}, data ${DATA_DIR}\n`);
});
