// 登录：用专用 Chrome profile 打开官方远控链接，由用户完成登录；凭据在本进程内从页面读取并落盘，
// 然后关闭这个 Chrome（页面本身也是一个终端，开着会占用终端名额）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { httpJson, evaluate, closeBrowser } from './cdp.mjs';
import { PROVIDERS, ORIGIN, home, saveAuth, saveLink, authSummary, readBrowserLogin } from './auth.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export function defaultChrome({ platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  if (env.ZCODE_CHROME) return env.ZCODE_CHROME;
  const candidates = platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : platform === 'win32' ? [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean).map(root => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find(file => exists(file)) || candidates[0] || '';
}

async function portFree(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** 在所有 zcode.z.ai 页面里找登录态；找到返回 {jwt, provider, name}，否则 null。 */
async function captureLogin(port) {
  let targets;
  try {
    targets = await httpJson(port, '/json/list');
  } catch {
    return null; // Chrome 还没起来
  }
  const expression = `(${readBrowserLogin.toString()})(${JSON.stringify(PROVIDERS)})`;
  for (const target of targets) {
    if (target.type !== 'page' || !String(target.url || '').startsWith(ORIGIN + '/') || !target.webSocketDebuggerUrl) continue;
    let value;
    try {
      value = await evaluate(target.webSocketDebuggerUrl, expression);
    } catch {
      continue; // 页面正在跳转
    }
    if (value && typeof value.jwt === 'string' && value.jwt && PROVIDERS.includes(value.provider)) return value;
  }
  return null;
}

export async function login({ link, timeoutMs = 15 * 60_000, port = 9337, chrome = defaultChrome(), onTick = () => {} }) {
  if (!fs.existsSync(chrome)) throw Object.assign(new Error('chrome-not-found'), { code: 'chrome-not-found', chrome });
  saveLink(link);
  const profile = path.join(home(), 'chrome-profile');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  if (!(await portFree(port))) throw Object.assign(new Error(`port-in-use:${port}`), { code: 'port-in-use' });

  // 独立 profile + 仅回环的调试端口：不碰用户日常的 Chrome，也不把调试口暴露到局域网。
  const child = spawn(chrome, [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    link,
  ], { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', error => reject(Object.assign(new Error(`无法启动 Chrome：${error.message}`), { code: 'chrome-start-failed' })));
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  let lastUrl = '';
  try {
    while (Date.now() < deadline) {
      const login = await captureLogin(port);
      if (login) {
        saveAuth(login);
        return { ok: true, ...authSummary() };
      }
      try {
        const targets = await httpJson(port, '/json/list');
        const page = targets.find(target => target.type === 'page' && /^https:\/\//.test(String(target.url || '')));
        const url = page ? String(page.url).split('?')[0] : '';
        if (url && url !== lastUrl) {
          lastUrl = url;
          onTick({ url });
        }
      } catch {
        // Chrome 尚未就绪
      }
      await delay(1500);
    }
    throw Object.assign(new Error('login-timeout'), { code: 'login-timeout' });
  } finally {
    await closeBrowser(port).catch(() => {});
  }
}
