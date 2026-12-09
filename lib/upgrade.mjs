// 0.8.2 U4/U5：一键升级 hub——目标校验（防部署到错误服务器）→ 状态收集 → rsync 同步 →
// 服务器执行 deploy/deploy.sh → 健康检查。逻辑与执行分离：exec/fetcher 可注入（CLI 注入真实
// 进程执行；测试注入假执行器与假 fetch）。同步清单与 docs/LOCAL-OPERATIONS.md 的命令一致。
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { desktopCompatibility, updateStatus } from './compat.mjs';

/** 升级同步范围（与 docs/LOCAL-OPERATIONS.md 相同；排除清单单独列出——`hub/*.token` 盖不住
 *  `hub/codex-token` / `hub/phone-token`，漏了会被 --delete 删掉）。 */
export const SYNC_ITEMS = ['lib', 'vendor', 'hub', 'deploy', 'bin', 'mcp', 'web', '.dockerignore', 'README.md'];
export const SYNC_EXCLUDES = ['hub/.env', 'hub/*.token', 'hub/codex-token', 'hub/phone-token', 'data/'];

/** 本地仓库版本（package.json；与 bin/hub 的 VERSION 常量由 version-consistency 测试锁定一致）。 */
export const localVersion = () =>
  JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const trimSlash = url => String(url ?? '').replace(/\/+$/, '');

/** 默认进程执行：argv 数组（不经 shell），timeoutMs 到点 SIGKILL。 */
const runProcess = (argv, timeoutMs = 600_000) => new Promise((resolve, reject) => {
  const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    reject(Object.assign(new Error(`命令超时：${argv[0]}（${timeoutMs}ms）`), { code: 'upgrade-timeout' }));
  }, timeoutMs);
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  child.on('error', error => { clearTimeout(timer); reject(error); });
  child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
});

const incorrectHub = message =>
  Object.assign(new Error(message), { code: 'upgrade-incorrect-hub' });

/** U4 硬约束——目标校验：healthz 必须是本 hub（body.ok）且 admin/status 可读出字符串版本。
 *  任一不满足 → upgrade-incorrect-hub，绝不部署。 */
export const verifyTarget = async ({ hubUrl, adminToken, fetcher = globalThis.fetch }) => {
  const base = trimSlash(hubUrl);
  let health = null;
  try {
    health = await fetcher(`${base}/healthz`, { signal: AbortSignal.timeout(10_000) })
      .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
  } catch { health = null; }
  if (!health || health.status !== 200 || health.body?.ok !== true) {
    throw incorrectHub(`GET ${base}/healthz 未通过（${health ? `HTTP ${health.status}` : '不可达'}）；目标不是这台 hub，拒绝部署`);
  }
  let admin = null;
  try {
    admin = await fetcher(`${base}/v1/admin/status`, {
      headers: { authorization: `Bearer ${adminToken}` }, signal: AbortSignal.timeout(10_000),
    }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
  } catch { admin = null; }
  if (!admin || admin.status !== 200 || admin.body?.ok !== true || typeof admin.body?.hub?.version !== 'string') {
    throw incorrectHub(`GET ${base}/v1/admin/status 未通过（admin token 或 hub 响应无效）；目标不是这台 hub，拒绝部署`);
  }
  return { hubVersion: admin.body.hub.version, desktopVersion:
    (Array.isArray(admin.body.targets) ? admin.body.targets : [])
      .map(t => t?.upstream?.desktopAppVersion).find(Boolean) ?? null };
};

/** U5：升级状态收集（--check 的全部输出）。 */
export const collectUpgradeStatus = async ({ hubUrl, adminToken, localVersion: local = null, fetcher } = {}) => {
  const localV = local ?? localVersion();
  const { hubVersion, desktopVersion } = await verifyTarget({ hubUrl, adminToken, fetcher });
  return {
    local: localV,
    hub: hubVersion,
    desktop: desktopVersion,
    compatibility: desktopCompatibility(desktopVersion),
    deployable: hubVersion !== localV, // U4：hub 版本 != 本地版本才部署；一致 = already-up-to-date
    ...updateStatus(localV, hubVersion),
  };
};

/** U4：执行升级。返回部署结果；失败以 code 区分（upgrade-incorrect-hub / upgrade-timeout /
 *  upgrade-remote-failed / upgrade-downgrade-refused）。exec 可注入（测试）。 */
export const runUpgrade = async ({
  hubUrl, adminToken, ssh = 'tencent', remoteDir = '/opt/zcode-bridge', timeoutSec = 900,
  skipConfirm = false, localVersion: local = null, fetcher = globalThis.fetch,
  exec = runProcess, confirm = null,
} = {}) => {
  const localV = local ?? localVersion();
  const before = await collectUpgradeStatus({ hubUrl, adminToken, localVersion: localV, fetcher });
  if (!before.deployable) {
    return { ok: true, action: 'deploy', deployed: false, alreadyUpToDate: true, ...before,
      message: `hub 已是同一版本（${before.hub}），无需部署` };
  }
  if (before.updateAvailableReason === 'local-older' && !skipConfirm) {
    throw Object.assign(
      new Error(`本地版本（${localV}）比 hub（${before.hub}）旧——部署会造成降级。先升级本地仓库后重试；确认要降级请显式 skipConfirm`),
      { code: 'upgrade-downgrade-refused' });
  }
  if (!skipConfirm && confirm) {
    const answer = await confirm(before);
    if (answer !== true) {
      return { ok: true, action: 'deploy', deployed: false, cancelled: true, ...before, message: '已取消（未获确认）' };
    }
  }
  const remote = `${ssh}:${trimSlash(remoteDir)}/`; // 尾斜杠：同步目录内容到远端目录内
  const steps = [];
  const step = (name, detail) => { steps.push({ name, ...detail }); };
  const rsync = await exec(['rsync', '-az', '--delete',
    ...SYNC_EXCLUDES.flatMap(item => ['--exclude', item]),
    ...SYNC_ITEMS, remote], timeoutSec * 1000);
  if (rsync.code !== 0) {
    step('rsync', { ok: false, stderr: rsync.stderr.slice(-400) });
    throw Object.assign(new Error(`rsync 同步失败：${rsync.stderr.slice(-200)}`), { code: 'upgrade-remote-failed', steps });
  }
  step('rsync', { ok: true });
  const deploy = await exec(['ssh', ssh, `cd ${remoteDir} && bash deploy/deploy.sh`], timeoutSec * 1000);
  if (deploy.code !== 0) {
    step('deploy.sh', { ok: false, stderr: deploy.stderr.slice(-400) });
    throw Object.assign(new Error(`deploy/deploy.sh 失败：${deploy.stderr.slice(-200)}`), { code: 'upgrade-remote-failed', steps });
  }
  step('deploy.sh', { ok: true });
  // 部署后校验：hub 版本必须等于本地版本（部署完成前可能还在重启，轮询几次）
  let after = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 2000 : 3000));
    try {
      after = await verifyTarget({ hubUrl, adminToken, fetcher });
      if (after.hubVersion === localV) break;
    } catch { /* 部署收尾中，继续轮询 */ }
  }
  if (!after || after.hubVersion !== localV) {
    step('healthz', { ok: false, hubVersion: after?.hubVersion ?? null });
    throw Object.assign(new Error(`部署后校验失败：hub 版本（${after?.hubVersion ?? 'unknown'}）!= 本地（${localV}）`),
      { code: 'upgrade-remote-failed', steps });
  }
  step('healthz', { ok: true, hubVersion: after.hubVersion });
  return { ok: true, action: 'deploy', deployed: true, alreadyUpToDate: false,
    local: localV, hub: after.hubVersion, desktop: after.desktopVersion,
    compatibility: desktopCompatibility(after.desktopVersion),
    steps };
};
