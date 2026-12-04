#!/usr/bin/env node
// 常驻共享桥 hub：Codex 与手机复用同一远控连接；业务与 direct 模式共用。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { createSessionService } from '../lib/session-service.mjs';
import { summarizeMessage } from '../lib/terminal.mjs';
import { Upstream } from './upstream.mjs';
import { validateTool } from '../lib/bridge.mjs';
import { attachWs2Service } from './ws2-service.mjs';
import { createSubscriptionBroker } from './subscription-broker.mjs';
import { createTargetRegistry, targetRefOf } from './target-registry.mjs';
import { createObserver, assembleObserveReport } from './observe.mjs';
import { getV4ClientId } from '../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';

const VERSION = '0.3.0';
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

// ---------- 常驻上游（阶段 2；FIX-06/07 起 broker 托管订阅与命令台账） ----------
let upstream = null;
let ws2Service = null; // attachWs2Service 返回值；upstream 建立后回调通知换代
// broker 在 hub 进程级单例：Codex 数据层（channelWrapper）与手机网关共用同一订阅事实。
const broker = createSubscriptionBroker({
  getClient: () => {
    const up = upstream;
    return up && !up.closed && up.connected ? up.getClient() : null;
  },
  upstreamClientId: getV4ClientId(),
  // DEV-08/10：命令提交与手机网关共用同一优先级队列；交互回答的优先级继承由 broker 判定
  enqueue: (task, { priority } = {}) => getUpstream().call(priority ?? 10, task),
});
// 目标注册表（DEV-04）+ 观察环（DEV-07）。真实桌面单窗口（ENV-02）→ 单一注册目标；
// 多目标行为由受控夹具覆盖（test/s1-registry-observe.test.mjs）。
const registry = createTargetRegistry();
const observer = createObserver({ ringMax: 512 });
const getUpstream = () => {
  const creds = needCreds();
  if (!upstream || upstream.closed) {
    upstream = new Upstream({
      jwt: creds.jwt, link: creds.link, timeoutMs: 90_000, reconnectBudgetMs: 90_000,
      onGenerationChanged: () => {
        // 上游换代：页面桥全部失效（页面走官方恢复），broker 托管订阅一并作废。
        broker.resetForGeneration();
        ws2Service?.onUpstreamGenerationChanged();
        observer.event('upstream-generation-changed', { generation: upstream?.generation ?? null });
      },
      channelWrapper: broker.wrappedAgentChannel(),
      // 受控夹具（DEV-17）：ZCODE_RELAY_FIXTURE_ORIGIN=http://127.0.0.1:PORT 时，
      // 上游连接改指本地夹具桌面（fetcher/createSocket 重写；生产不受影响）。
      ...(process.env.ZCODE_RELAY_FIXTURE_ORIGIN ? { relayDeps: makeRelayFixtureDeps(process.env.ZCODE_RELAY_FIXTURE_ORIGIN) } : {}),
    });
  }
  return upstream;
};
// 连接成功后的注册与观察（在 connect 的 onGenerationChanged 之外，这里用轮询快照简化：
// snapshot 驱动注册，避免侵入 upstream 内部）。
const syncRegistryFromUpstream = () => {
  try {
    const creds = loadCreds();
    if (!creds?.jwt) return null;
    const up = upstream;
    if (!up) return null;
    const snap = up.snapshot();
    const ref = targetRefOf({ accountId: `${creds.provider}:${creds.name ?? '-'}`, deviceMid: 'hub-local', deviceSid: 'hub-local' });
    registry.register({
      accountId: `${creds.provider}:${creds.name ?? '-'}`,
      deviceMid: 'hub-local', deviceSid: 'hub-local',
      name: '本机（经 hub）', platform: process.platform, source: 'hub-synthetic',
    });
    registry.setLiveState(ref, {
      phase: snap.phase, generation: snap.generation,
      desktopAppVersion: snap.desktopAppVersion, workspacePath: snap.workspacePath,
      error: snap.error,
    });
    registry.markGenerationChanged(ref, snap.generation);
    return ref;
  } catch { return null; }
};
const syncRegistryTimer = setInterval(syncRegistryFromUpstream, 5000);
syncRegistryTimer.unref?.();
observer.event('hub-started', { version: VERSION });
// 夹具依赖：把 vendor runtime 对 zcode.z.ai 的 HTTP/WS 请求改指本地夹具（仅路径保持官方形状）。
const makeRelayFixtureDeps = origin => ({
  fetcher: async (input, init) => {
    const url = typeof input === 'string' ? new URL(input) : input;
    const rewritten = origin + url.pathname;
    return fetch(rewritten, init);
  },
  createSocket: url => {
    const parsed = new URL(url);
    const wsUrl = origin.replace(/^http/, 'ws') + parsed.pathname + parsed.search;
    return new WebSocket(wsUrl);
  },
});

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

const service = createSessionService();
const phoneReadCall = (key, task) => getUpstream().callRead(key, 20, task); // PRIORITY.PHONE_BACKGROUND（合并）
const listTask = query => async environment => [200, await service.list(environment, {
  workspace: query.get('workspace') || '', q: query.get('q') || '',
  limit: Math.min(200, Math.max(1, Number(query.get('limit')) || 50)),
})];
const handleListSessions = (query, role) => (role === 'phone'
  ? phoneReadCall(`sessions:${query.get('q') ?? ''}`, listTask(query)) // 后台级+合并（DEV-09）
  : codexCall(listTask(query)));

const handleHistory = (sessionId, body, role) => {
  const task = async environment => [200, await service.history(environment, {
    session_id: sessionId, limit: Math.min(200, Math.max(1, Number(body?.limit) || 20)), full: body?.full === true,
  })];
  // 手机历史轮询：后台级 + 同会话合并（DEV-09）；Codex 保持前台优先
  return role === 'phone' ? phoneReadCall(`history:${sessionId}:${body?.full === true ? 'full' : 'brief'}`, task) : codexCall(task);
};

const handleSend = (sessionId, body, role) => {
  const text = String(body?.text ?? '');
  if (!text.trim() || text.length > 100000) return Promise.resolve([400, { ok: false, error: 'invalid-text' }]);
  const waitSeconds = Math.min(300, Math.max(0, Number(body?.wait_seconds ?? body?.waitSeconds) || 0));
  // FIX-09（INV-04）：提交是队列里的短任务；模型回复等待在队列外轮询——
  // 每次轮询是独立入队的短任务，Codex 请求可在轮询间隙插队，不占执行位。
  return (async () => {
    const submitted = await callFor(role)(environment => service.submitSend(environment, {
      session_id: sessionId, text, mode: ['send', 'queue', 'guide'].includes(body?.mode) ? body.mode : 'send',
      wait_seconds: waitSeconds,
    }));
    if (!submitted.ok) return [200, submitted];
    let reply = null;
    if (waitSeconds > 0) {
      const poll = () => callFor(role)(environment => service.history(environment, {
        session_id: sessionId, limit: 200, full: true,
      }));
      const deadline = Date.now() + waitSeconds * 1000;
      const started = Date.now();
      let lastStable = null;
      let sameCount = 0;
      const inputId = submitted.inputId;
      const afterMessageId = submitted.afterMessageId;
      reply = { status: 'timeout' };
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, Math.min(3000, Math.max(0, deadline - Date.now()))));
        let value;
        try {
          value = await poll(); // service.history 结果（每次轮询独立入队，不占执行位）
        } catch { continue; }
        // 复用 waitForReply 的对账规则（以 inputId 关联本次输入，边界之后才算本次回复）
        const messages = Array.isArray(value?.messages) ? value.messages : [];
        let raw = messages;
        if (inputId) {
          const userIndex = raw.findIndex(message => message.info?.role === 'user' &&
            [message.info?.metadata?.inputIntent?.sourceCommandId,
              message.info?.metadata?.conversationInputIntent?.sourceCommandId].includes(inputId));
          if (userIndex < 0) continue;
          const userId = raw[userIndex].info.messageId ?? raw[userIndex].info.id;
          const nextUser = raw.findIndex((message, index) => index > userIndex && message.info?.role === 'user');
          raw = raw.slice(userIndex + 1, nextUser < 0 ? undefined : nextUser)
            .filter(message => message.info?.parentMessageId === undefined || message.info.parentMessageId === userId);
        }
        const summarized = raw.map(summarizeMessage);
        const boundary = afterMessageId ? summarized.findIndex(message => message.id === afterMessageId) : -1;
        const fresh = boundary >= 0 ? summarized.slice(boundary + 1) : summarized;
        const last = fresh.at(-1) ?? null;
        const stamp = last && last.role === 'assistant' && last.text.trim() && last.completed ? `${last.id}:${last.text.length}` : null;
        sameCount = stamp && stamp === lastStable ? sameCount + 1 : 0;
        lastStable = stamp;
        if (sameCount >= 1) { reply = { status: 'replied', ...last }; break; }
      }
      if (reply.status === 'timeout') reply.waitedMs = Date.now() - started;
    }
    return [200, { ok: true, session: submitted.session, mode: submitted.mode, ack: submitted.ack, reply }];
  })();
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
      const up = upstream;
      return send(res, 200, assembleObserveReport({
        registry,
        upstreams: up ? { snapshot: up.snapshot(), info: up.info } : null,
        broker,
        bridges: () => ws2Service?.bridgesSnapshot?.() ?? [],
        queueStats: up?.queueStats?.() ?? { queued: 0, draining: false },
        observer,
      }));
    }
    if (route === 'PUT /v1/admin/credentials' && role === 'admin') return send(res, ...handlePutCredentials(body));
    if (route === 'GET /v1/admin/codex-token' && role === 'admin') return send(res, 200, { token: CODEX_TOKEN });
    if (route === 'GET /v1/admin/phone-token' && role === 'admin') return send(res, 200, { token: PHONE_TOKEN });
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
        const result = await phoneCall(async environment => {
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
    if (route === 'GET /v1/status') return send(res, ...handleStatus());
    if (route === 'GET /v1/ws-ticket') {
      const up = getUpstream();
      const snap = up.snapshot();
      if (!snap.connected && !snap.connecting) void up.connect().catch(() => { /* 连接失败由 pairStatus 反映 */ });
      return send(res, 200, { ok: true, ...ws2Service.tickets.issue(), upstreamConnected: snap.connected });
    }
    if (route === 'GET /v1/devices') {
      syncRegistryFromUpstream();
      // 手机入口 devices() 端口：hub 当前唯一受管目标（与 ws2/ticket 同一连接快照）。
      // 必须触发首连并等待（DEF-004）：devices 只读快照会让官方设备入口死锁——
      // 页面先看设备列表才走 ws-ticket，而 ws-ticket 之前无人触发 connect，列表永远为空。
      const up = getUpstream();
      let snap = up.snapshot();
      if (!snap.connected && !snap.connecting) void up.connect().catch(() => { /* 结果由快照反映 */ });
      const deadline = Date.now() + 20_000;
      while (!snap.connected && !up.closed && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 400));
        snap = up.snapshot();
        if (snap.connected) break;
        if (snap.error === 'auth-required') break; // 凭据问题等不到连接，直接回空列表
      }
      const device = {
        device_sid: 'hub-local',
        device_mid: 'hub-local',
        online: snap.connected,
        created_at: Math.floor(Date.now() / 1000),
        meta: { name: '本机（经 hub）', ...(snap.desktopAppVersion ? { version: snap.desktopAppVersion } : {}) },
        connections: snap.connected ? [{ device_sid: 'hub-local', terminal_sid: 'upstream', created_at: 0, meta: {} }] : [],
      };
      return send(res, 200, { ok: true, devices: snap.connected ? [device] : [], connected: snap.connected });
    }
    if (route === 'GET /v1/sessions') return send(res, ...(await handleListSessions(url.searchParams, role)));
    if (route === 'GET /v1/models') return send(res, 200, await callFor(role)(environment => service.models(environment)));
    if (route === 'POST /v1/sessions') {
      validateTool('zcode_create_session', body);
      if (!body.request_id) return send(res, 400, { ok: false, error: 'request-id-required' });
      return send(res, 200, await callFor(role)(environment => service.create(environment, body)));
    }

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

// ---------- ws2 下游端点（候选手机页面） ----------
// 消费同一连接快照；网关拿到的是 lease（FIX-02），通道对象按真实接口使用，不读 client.connected。
ws2Service = attachWs2Service({
  server,
  broker,
  schedule: task => getUpstream().call(10, task), // PRIORITY.PHONE
  getUpstream: () => {
    const up = upstream;
    if (!up || up.closed || !up.connected) return null;
    try {
      const lease = up.acquire();
      return {
        lease,
        generation: lease.generation,
        desktopAppVersion: up.state.desktopAppVersion,
        workspacePath: lease.workspacePath,
        getClient: () => (lease.valid ? lease.client : null),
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
});
