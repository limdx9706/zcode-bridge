#!/usr/bin/env node
// ZCode 远控终端（命令行）。让本机或 Codex 以“官方远控终端”的身份读 ZCode 会话、往已有对话发消息。
// 凭据只从 ~/.ydt/zcode-remote/auth.json 读，绝不打印。
import fs from 'node:fs';
import { loadAuth, loadLink, localLink, authSummary, loadHub, saveHub, saveCodexToken } from '../lib/auth.mjs';
import { login } from '../lib/login.mjs';
import { lookupSession, latestSessionId } from '../lib/local.mjs';
import { withRelay, describeRelay, wake, history, listTasks, sendText, summarizeMessage, waitForReply } from '../lib/terminal.mjs';

const USAGE = `用法：
  zcode-remote login [--link <官方远控链接>] [--timeout <分钟>] [--push]
  zcode-remote status
  zcode-remote list [--workspace <路径>]
  zcode-remote history --session <sess_id> [--workspace <路径>] [--limit <条数>] [--full]
  zcode-remote send --session <sess_id> --text <内容|-> [--mode send|queue|guide] [--workspace <路径>] [--wait <秒>]
  zcode-remote pair --hub <https://hub地址>      （管理 token 从标准输入读）
  zcode-remote push                              （把本机凭据与远控链接推给 hub）
  zcode-remote phone-link                        （打印手机端私密登录链接，发去手机点开即用）`;

const HINTS = {
  'auth-required': '登录已失效，请先执行 zcode-remote login',
  'device-offline': 'ZCode 桌面端的 Web 远程控制不在线，请在桌面端打开远控对话框',
  'device-not-owned': '远控链接与当前登录账号不匹配，请重新复制桌面端的远控链接后 login',
  'terminal-replaced': '终端被另一个连接顶替（例如手机远控网页），请重试',
  'connection-timeout': '等待桌面端响应超时',
  'link-not-this-machine': '远控链接不是这台电脑的，请从本机 ZCode 桌面端重新复制',
};

function parseArgs(argv) {
  const flags = { boolean: new Set(['--full', '--help', '-h', '--json', '--push']), value: new Set(['--link', '--timeout', '--workspace', '--session', '--limit', '--text', '--mode', '--wait', '--port', '--chrome', '--hub']) };
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (flags.value.has(token)) {
      if (i + 1 >= argv.length) throw new Error(`缺少参数值：${token}`);
      out[token.slice(2)] = argv[i + 1];
      i += 1;
    } else if (flags.boolean.has(token)) {
      out[token.replace(/^--?/, '')] = true;
    } else if (token.startsWith('-') && token !== '-') {
      throw new Error(`未知选项：${token}`);
    } else {
      out._.push(token);
    }
  }
  return out;
}

const emit = value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const fail = (code, message) => {
  process.stderr.write(`${JSON.stringify({ ok: false, error: code, message, hint: HINTS[code] ?? null }, null, 2)}\n`);
  process.exitCode = 1;
};

/** 没给 --workspace 时，从本地会话库按 ID 查它属于哪个工作区。 */
function resolveWorkspace(args, sessionId) {
  if (args.workspace) return args.workspace;
  const found = lookupSession(sessionId);
  if (!found) throw Object.assign(new Error('session-not-found'), { code: 'session-not-found' });
  return found.directory;
}

const relayError = error => ({ code: error?.code || error?.reason || error?.message || 'unknown', message: error?.message || String(error) });

// ---------- 服务器 hub ----------
async function hubRequest(url, token, pathname, { method = 'GET', body, timeoutMs = 30_000 } = {}) {
  const response = await fetch(url + pathname, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(data.hint || data.message || data.error || `hub-http-${response.status}`), { code: data.error || 'hub-request-failed' });
  }
  return data;
}

/** 把本机的登录凭据和远控链接推给 hub。 */
async function pushToHub() {
  const hub = loadHub();
  const auth = loadAuth();
  const link = loadLink();
  if (!hub?.url || !hub?.adminToken) throw Object.assign(new Error('尚未配对 hub，请先执行 zcode-remote pair --hub <地址>'), { code: 'hub-not-paired' });
  if (!auth || !link) throw Object.assign(new Error('本机尚未登录或没有远控链接'), { code: 'auth-required' });
  return hubRequest(hub.url, hub.adminToken, '/v1/admin/credentials', {
    method: 'PUT',
    body: { jwt: auth.jwt, provider: auth.provider, name: auth.name, link },
  });
}

/** 与 hub 配对：管理 token 从标准输入进入（不放在参数里），验证后保存，并取回 Codex token。 */
async function pair(args) {
  if (!args.hub) throw Object.assign(new Error('请用 --hub 指定 hub 地址'), { code: 'hub-required' });
  const adminToken = fs.readFileSync(0, 'utf8').trim();
  if (adminToken.length < 32 || /\s/.test(adminToken)) throw Object.assign(new Error('标准输入里的管理 token 无效'), { code: 'invalid-admin-token' });
  const url = String(args.hub).replace(/\/$/, '');
  await hubRequest(url, adminToken, '/v1/admin/status');
  const { token } = await hubRequest(url, adminToken, '/v1/admin/codex-token');
  if (!token) throw Object.assign(new Error('hub 没有返回 Codex token'), { code: 'no-codex-token' });
  saveHub({ url, adminToken });
  saveCodexToken(token);
  return { url, codexTokenSaved: true };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const args = parseArgs(rest);

  if (command === 'login') {
    const link = args.link || loadLink();
    if (!link) throw Object.assign(new Error('请用 --link 提供本机 ZCode 桌面端的官方远控链接'), { code: 'link-required' });
    const result = await login({
      link: localLink(link).url,
      timeoutMs: (Number(args.timeout) || 15) * 60_000,
      port: Number(args.port) || 9337,
      chrome: args.chrome || undefined,
      onTick: ({ url }) => process.stderr.write(`登录进行中，当前页面：${url}\n`),
    });
    emit({ ok: true, command, ...result });
    if (args.push && loadHub()?.adminToken) {
      emit({ ok: true, command: 'push', ...(await pushToHub()) });
    }
    return;
  }

  if (command === 'pair') {
    emit({ ok: true, command, ...(await pair(args)) });
    return;
  }

  if (command === 'push') {
    emit({ ok: true, command, ...(await pushToHub()) });
    return;
  }

  if (command === 'phone-link') {
    const hub = loadHub();
    if (!hub?.url || !hub?.adminToken) throw Object.assign(new Error('尚未配对 hub，请先执行 zcode-remote pair --hub <地址>'), { code: 'hub-not-paired' });
    const { token } = await hubRequest(hub.url, hub.adminToken, '/v1/admin/phone-token');
    if (!token) throw Object.assign(new Error('hub 没有返回手机 token'), { code: 'no-phone-token' });
    // 令牌在 URL 片段里：不会发到服务器，不进 Nginx 日志与 Referer
    emit({ ok: true, command, link: `${hub.url}/#token=${token}`, note: '这条链接等同手机端凭据，只发给你自己的手机' });
    return;
  }

  if (command === 'status') {
    const auth = authSummary();
    const link = loadLink();
    if (!auth.loggedIn || !link) {
      emit({ ok: true, command, auth, link: link ? 'saved' : null });
      return;
    }
    await withRelay({ jwt: loadAuth().jwt, link }, async ({ relay }) => {
      emit({ ok: true, command, auth, relay: describeRelay(relay) });
    });
    return;
  }

  const auth = loadAuth();
  const link = loadLink();
  if (!auth || !link) throw Object.assign(new Error('尚未登录或未保存远控链接，请先执行 zcode-remote login'), { code: 'auth-required' });

  if (command === 'list') {
    await withRelay({ jwt: auth.jwt, link }, async ({ relay, environment }) => {
      const workspace = args.workspace || relay.bridge?.workspaceKey;
      const sessionId = latestSessionId(workspace);
      if (!sessionId) throw Object.assign(new Error('该工作区没有可用作锚点的会话'), { code: 'no-anchor-session' });
      const value = await listTasks(environment, { workspace, sessionId });
      emit({ ok: true, command, workspace, result: value });
    });
    return;
  }

  if (command === 'history') {
    if (!args.session) throw Object.assign(new Error('请用 --session 指定会话 ID'), { code: 'session-required' });
    const workspace = resolveWorkspace(args, args.session);
    await withRelay({ jwt: auth.jwt, link }, async ({ environment }) => {
      await wake(environment, { workspace, sessionId: args.session });
      const value = await history(environment, { workspace, sessionId: args.session });
      const messages = Array.isArray(value.messages) ? value.messages : [];
      const limit = Math.max(1, Number(args.limit) || 20);
      const picked = messages.slice(-limit);
      emit({
        ok: true,
        command,
        session: value.session ?? null,
        workspace,
        totalMessages: messages.length,
        returned: picked.length,
        messages: args.full ? picked : picked.map(summarizeMessage),
      });
    });
    return;
  }

  if (command === 'send') {
    if (!args.session || args.text === undefined) throw Object.assign(new Error('请用 --session 和 --text 指定目标与内容'), { code: 'arguments-required' });
    const text = args.text === '-' ? fs.readFileSync(0, 'utf8') : args.text;
    if (!text.trim()) throw Object.assign(new Error('消息内容为空'), { code: 'empty-text' });
    const mode = args.mode || 'send';
    const workspace = resolveWorkspace(args, args.session);
    const waitSec = Number(args.wait) || 0;
    await withRelay({ jwt: auth.jwt, link, timeoutMs: 90_000 }, async ({ environment }) => {
      await wake(environment, { workspace, sessionId: args.session });
      const ack = await sendText(environment, { workspace, sessionId: args.session, text, mode });
      const result = { ok: true, command, session: args.session, workspace, mode, ack };
      if (waitSec > 0) {
        result.reply = await waitForReply(environment, { workspace, sessionId: args.session }, waitSec);
      }
      emit(result);
    });
    return;
  }

  throw Object.assign(new Error(`未知命令：${command}`), { code: 'unknown-command' });
}

main().catch(error => {
  const info = relayError(error);
  fail(HINTS[info.code] ? info.code : (error.code || 'failed'), info.message);
});
