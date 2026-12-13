// 凭据与配置的存取。目录 0700、文件 0600；JWT 只在这里落盘，任何命令都不把它打印出来。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseLink } from '../vendor/codex-mobile-bridge/zcode-official/link.cjs';

export const PROVIDERS = ['zai', 'zai_cn', 'bigmodel'];
export const ORIGIN = 'https://zcode.z.ai';

export function home() {
  const dir = process.env.ZCODE_REMOTE_HOME || path.join(os.homedir(), '.ydt', 'zcode-remote');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const authPath = () => path.join(home(), 'auth.json');
const configPath = () => path.join(home(), 'config.json');

function writePrivate(file, text) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    // On Windows mode 0600 does not restrict inherited NTFS ACLs. Create an
    // empty file first, restrict it, then write any credentials to it.
    fs.writeFileSync(temporary, '', { mode: 0o600, flag: 'wx' });
    if (process.platform === 'win32') {
      const identity = spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
      const sid = identity.status === 0 && identity.stdout.match(/S-1-(?:\d+-)+\d+/)?.[0];
      if (!sid) throw new Error('cannot-determine-windows-user');
      const acl = spawnSync('icacls.exe', [temporary, '/inheritance:r', '/grant:r', `*${sid}:(F)`], { encoding: 'utf8', windowsHide: true });
      if (acl.status !== 0) throw new Error('cannot-protect-credential-file');
    }
    fs.writeFileSync(temporary, text, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* no temporary file */ }
    throw error;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 解码 JWT 的过期时间（毫秒）；解析不出来返回 null。只解码、不验签，与官方网页一致。 */
export function jwtExpiry(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' && payload.exp > 0 ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function validJwt(jwt) {
  return typeof jwt === 'string' && jwt.length > 0 && jwt.length <= 16384 && !/\s/.test(jwt);
}

export function loadAuth() {
  const auth = readJson(authPath());
  if (!auth || !validJwt(auth.jwt) || !PROVIDERS.includes(auth.provider)) return null;
  return { ...auth, expiresAt: jwtExpiry(auth.jwt) };
}

export function saveAuth({ jwt, provider, name }) {
  if (!validJwt(jwt) || !PROVIDERS.includes(provider)) throw new Error('invalid-login');
  writePrivate(authPath(), JSON.stringify({ jwt, provider, name: String(name ?? ''), savedAt: Date.now(), expiresAt: jwtExpiry(jwt) }, null, 2));
}

/** 给外部看的摘要：绝不含 jwt。 */
export function authSummary() {
  const auth = loadAuth();
  if (!auth) return { loggedIn: false };
  return {
    loggedIn: true,
    provider: auth.provider,
    name: auth.name,
    savedAt: auth.savedAt ? new Date(auth.savedAt).toISOString() : null,
    expiresAt: auth.expiresAt ? new Date(auth.expiresAt).toISOString() : null,
    expired: auth.expiresAt !== null && Date.now() >= auth.expiresAt,
  };
}

/** 校验远控链接是本机 ZCode 的：origin/路径/参数由 parseLink 把关，mid 必须等于本机 deviceMid。 */
export function localLink(value) {
  const parsed = parseLink(value);
  let deviceMid;
  try {
    deviceMid = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.zcode', 'v2', 'telemetry-state.json'), 'utf8')).deviceMid;
  } catch {
    // 读不到本机 deviceMid 时交给调用方决定
  }
  if (deviceMid && deviceMid !== parsed.mid) throw new Error('link-not-this-machine');
  return parsed;
}

export function loadLink() {
  const config = readJson(configPath());
  return config?.link ? localLink(config.link).url : null;
}

export function saveLink(value) {
  const url = localLink(value).url;
  writePrivate(configPath(), JSON.stringify({ link: url }, null, 2));
  return url;
}

// ---------- 服务器 hub 的配对信息 ----------
const hubPath = () => path.join(home(), 'hub.json');
const codexTokenPath = () => path.join(home(), 'codex-token');

/** { url, adminToken }：Mac 向 hub 推送凭据、取 Codex token 时用。 */
export const loadHub = () => readJson(hubPath());
export function saveHub({ url, adminToken }) {
  writePrivate(hubPath(), JSON.stringify({ url: String(url).replace(/\/$/, ''), adminToken }, null, 2));
}
/** Pair a tool-only client without losing any existing same-Hub settings. */
export function saveHubAddress(url) {
  const previous = loadHub();
  if (!previous && fs.existsSync(hubPath())) throw Object.assign(new Error('现有 Hub 配置无法解析；不会覆盖'), { code: 'invalid-hub-config' });
  const normalized = String(url).replace(/\/$/, '');
  if (previous?.url && previous.url.replace(/\/$/, '') !== normalized) {
    throw Object.assign(new Error('已有不同 Hub 配置；请先使用单独的 ZCODE_REMOTE_HOME'), { code: 'different-hub-configured' });
  }
  writePrivate(hubPath(), JSON.stringify({ ...previous, url: normalized }, null, 2));
}

/** hub 签发给 Codex 的 token（给 MCP 工具用）。 */
export function saveCodexToken(token) {
  writePrivate(codexTokenPath(), token);
}
export function loadCodexToken() {
  try {
    return fs.readFileSync(codexTokenPath(), 'utf8').trim();
  } catch {
    return null;
  }
}

// 取自 try2love/codex-mobile-bridge 的 controller.cjs（AGPL-3.0），在官方页面内执行：
// 新的会话记录优先于旧键；不完整的新会话不能复活更早的账号。
export function readBrowserLogin(providers) {
  const primary = localStorage.getItem('oauth:browser_session');
  try {
    if (primary !== null) {
      const session = JSON.parse(primary), user = session?.userInfo;
      if (!providers.includes(session?.provider) || typeof session.revision !== 'string' || !session.revision.trim() ||
          typeof user?.id !== 'string' || !user.id.trim() || user.id === 'unknown') return null;
      return { jwt: session.zcodeJwtToken, provider: session.provider, name: user.displayName || user.username || user.name || '' };
    }
    const provider = localStorage.getItem('oauth:active_provider'), jwt = localStorage.getItem('zcodejwttoken');
    if (!jwt || !providers.includes(provider)) return null;
    const user = JSON.parse(localStorage.getItem('oauth:' + provider + ':user_info') || '{}');
    return { jwt, provider, name: user.name || user.displayName || '' };
  } catch { return null; }
}
