#!/usr/bin/env node
// 服务器 hub（阶段 1）：替 Codex 持有智谱凭据，并按需充当官方远控终端。只用 Node 内置模块。
// 阶段 1 里每个请求连一次上游、做完即断，不长期占用终端名额（否则会把手机远控一直踢掉线）。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { withRelay, describeRelay, wake, history, sendText, summarizeMessage, waitForReply } from '../lib/terminal.mjs';
import { nativeRequest } from '../vendor/codex-mobile-bridge/renderer.mjs';

const VERSION = '0.1.0';
const DATA_DIR = process.env.ZCODE_HUB_DATA || '/data';
const PORT = Number(process.env.ZCODE_HUB_PORT) || 18790;
const ADMIN_TOKEN = process.env.ZCODE_HUB_ADMIN_TOKEN || '';
const CODEX_TOKEN = process.env.ZCODE_HUB_CODEX_TOKEN || '';
const MAX_BODY = 256 * 1024;
const SESSION_ID = /^sess_[A-Za-z0-9-]{8,}$/;
const PROVIDERS = ['zai', 'zai_cn', 'bigmodel'];
const HINTS = {
  'device-offline': 'ZCode 桌面端的 Web 远程控制不在线，请在桌面端打开远控对话框',
  'device-not-owned': '远控链接已失效（桌面端重开过远控），请在 Mac 上用新链接执行 zcode-remote login --push',
  'terminal-replaced': '终端被另一个连接顶替（例如手机远控网页），请重试',
  'credentials-missing': '服务器上还没有智谱凭据或远控链接，请在 Mac 上执行 zcode-remote push',
};

if (ADMIN_TOKEN.length < 32 || CODEX_TOKEN.length < 32) {
  console.error('ZCODE_HUB_ADMIN_TOKEN 与 ZCODE_HUB_CODEX_TOKEN 必须至少 32 字符');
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

// ---------- 队列：终端名额只有一个，所有上游操作串行；priority 数值小的先执行 ----------
const waiting = [];
let sequence = 0;
let draining = false;
function enqueue(priority, task) {
  return new Promise((resolve, reject) => {
    waiting.push({ priority, seq: sequence++, task, resolve, reject });
    waiting.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    void drain();
  });
}
async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (waiting.length) {
      const job = waiting.shift();
      try {
        job.resolve(await job.task());
      } catch (error) {
        job.reject(error);
      }
    }
  } finally {
    draining = false;
  }
}

// ---------- 上游 ----------
// waitForDevice：桌面端偶尔会在 relay 上短暂显示离线，等它回来（上限即连接超时）。
// terminal-replaced：手机网页被踢后 2–5 秒会自动重连并顶掉本终端，遇到就重试一次。
const upstream = async (run, { timeoutMs = 90_000 } = {}) => {
  const creds = needCreds();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withRelay({ jwt: creds.jwt, link: creds.link, timeoutMs, waitForDevice: true }, run);
    } catch (error) {
      if (attempt >= 1 || error?.reason !== 'terminal-replaced') throw error;
      await new Promise(resolve => setTimeout(resolve, 6000));
    }
  }
};
const call = (environment, action, fields, ttlMs = 20_000) =>
  nativeRequest({ action, expiresAt: Date.now() + ttlMs, ...fields }, environment);
const resolveWorkspace = async (environment, sessionId) => (await call(environment, 'target', { sessionId })).workspace;

// ---------- 处理器：返回 [状态码, 响应体] ----------
const handleStatus = () => [200, { ok: true, hub: { version: VERSION }, credentials: credsSummary() }];

const handleAdminStatus = async () => {
  const base = { ok: true, hub: { version: VERSION }, credentials: credsSummary() };
  try {
    const relay = await upstream(({ relay: current }) => describeRelay(current));
    return [200, { ...base, upstream: { connected: true, ...relay } }];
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

const handleListSessions = query => {
  const workspace = query.get('workspace') || '';
  const keyword = (query.get('q') || '').toLowerCase();
  const limit = Math.min(200, Math.max(1, Number(query.get('limit')) || 50));
  return upstream(async ({ environment }) => {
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

const handleHistory = (sessionId, body) => {
  const limit = Math.min(200, Math.max(1, Number(body?.limit) || 20));
  const full = body?.full === true;
  return upstream(async ({ environment }) => {
    const workspace = await resolveWorkspace(environment, sessionId);
    await wake(environment, { workspace, sessionId });
    const value = await history(environment, { workspace, sessionId });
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

const handleSend = (sessionId, body) => {
  const text = String(body?.text ?? '');
  const mode = ['send', 'queue', 'guide'].includes(body?.mode) ? body.mode : 'send';
  const waitSeconds = Math.min(300, Math.max(0, Number(body?.wait_seconds ?? body?.waitSeconds) || 0));
  if (!text.trim() || text.length > 100000) return Promise.resolve([400, { ok: false, error: 'invalid-text' }]);
  return upstream(async ({ environment }) => {
    const workspace = await resolveWorkspace(environment, sessionId);
    await wake(environment, { workspace, sessionId });
    const ack = await sendText(environment, { workspace, sessionId, text, mode });
    const reply = waitSeconds > 0 ? await waitForReply(environment, { workspace, sessionId }, waitSeconds) : null;
    return [200, { ok: true, session: { sessionId, workspace }, mode, ack, reply }];
  }, { timeoutMs: 120_000 });
};

// ---------- HTTP ----------
const errorCode = error => error?.code || error?.reason || error?.message || 'unknown';
const sameSecret = (given, expected) => given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
const roleFor = req => {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (token && sameSecret(token, ADMIN_TOKEN)) return 'admin';
  if (token && sameSecret(token, CODEX_TOKEN)) return 'codex';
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

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://hub');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /healthz') return send(res, 200, { ok: true });
    const role = roleFor(req);
    if (!role) return send(res, 401, { ok: false, error: 'unauthorized' });
    const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : {};

    if (route === 'GET /v1/admin/status' && role === 'admin') return send(res, ...(await handleAdminStatus()));
    if (route === 'PUT /v1/admin/credentials' && role === 'admin') return send(res, ...handlePutCredentials(body));
    if (route === 'GET /v1/admin/codex-token' && role === 'admin') return send(res, 200, { token: CODEX_TOKEN });
    if (route === 'GET /v1/status') return send(res, ...handleStatus());
    if (route === 'GET /v1/sessions') return send(res, ...(await enqueue(1, () => handleListSessions(url.searchParams))));

    const match = route.match(/^POST \/v1\/sessions\/(sess_[A-Za-z0-9-]+)\/(history|send)$/);
    if (match && SESSION_ID.test(match[1])) {
      const [, sessionId, action] = match;
      const result = await enqueue(1, () => (action === 'history' ? handleHistory(sessionId, body) : handleSend(sessionId, body)));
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
