// 0.8.2 U4/U5 + 0.8.3 F1/F3/F4/F5/F6/F9：一键升级 hub——目标校验（防部署到错误服务器）→
// 状态收集 → rsync 同步 → 服务器执行 deploy/deploy.sh → 健康检查 → release-cleanup。
// 逻辑与执行分离：exec/fetcher 可注入（CLI 注入真实进程执行；测试注入假执行器与假 fetch）。
// 同步清单与 docs/LOCAL-OPERATIONS.md 的命令一致。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { desktopCompatibility, updateStatus } from './compat.mjs';

/** 仓库根（F1：由模块自身位置推导，不依赖进程 cwd——MCP 进程的 cwd 是调用方工作区）。 */
export const repoRoot = path.resolve(fileURLToPath(new URL('../package.json', import.meta.url)), '..');

/** 升级同步范围（与 docs/LOCAL-OPERATIONS.md 相同；排除清单单独列出——`hub/*.token` 盖不住
 *  `hub/codex-token` / `hub/phone-token`，漏了会被 --delete 删掉）。 */
export const SYNC_ITEMS = ['lib', 'vendor', 'hub', 'deploy', 'bin', 'mcp', 'web', '.dockerignore', 'README.md'];
export const SYNC_EXCLUDES = ['hub/.env', 'hub/*.token', 'hub/codex-token', 'hub/phone-token', 'data/'];

/** 本地仓库版本（package.json；与 bin/hub 的 VERSION 常量由 version-consistency 测试锁定一致）。 */
export const localVersion = () =>
  JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const trimSlash = url => String(url ?? '').replace(/\/+$/, '');

/** 默认进程执行：argv 数组（不经 shell），timeoutMs 到点 SIGKILL；固定 cwd（F1）。 */
const runProcess = (argv, timeoutMs = 600_000, cwd = repoRoot) => new Promise((resolve, reject) => {
  const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], cwd });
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

/** R19-D：令牌 → SHA-256 指纹（与远端 `sha256sum` 的输出同口径：UTF-8 原文字节，不含换行）。 */
export const sha256Fingerprint = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');

/** R19-D：ssh 主机/remoteDir 参数防注入——argv 元素以 `-` 开头会被 ssh 当作选项，换行会拆命令。 */
const safeRemoteArg = (value, label) => {
  const v = String(value ?? '').trim();
  if (!v || v.startsWith('-') || /[\r\n]/.test(v)) {
    throw incorrectHub(`${label} 参数不合法（空、以 - 开头或含换行）`);
  }
  return v;
};

/** R19-D：只读 SSH preflight——把远端部署与已配对 hub 做可核验绑定：远端读部署目录里的
 *  管理令牌、只回传 SHA-256 指纹，本地与已配对 admin token 的指纹比较。令牌不回传明文、
 *  不进 argv（读取发生在远端 shell 里）。远端取值顺序：`hub/admin.token`（部署令牌文件）→
 *  `hub/.env` 的 ZCODE_HUB_ADMIN_TOKEN 行。任何失败（SSH 失败/退出非零/文件缺失/指纹不匹配）
 *  → upgrade-incorrect-hub，调用方零 rsync、零 deploy、零 cleanup。exec 可注入（离线测试）。 */
export const sshPreflight = async ({ ssh, remoteDir, adminToken, exec = runProcess } = {}) => {
  ssh = safeRemoteArg(ssh, 'ssh');
  remoteDir = safeRemoteArg(remoteDir, 'remote-dir');
  if (!adminToken) throw incorrectHub('未配对 hub（无管理令牌）：无法把远端部署与已配对 hub 绑定，拒绝 rsync');
  const script = `d=${shellQuote(remoteDir)}; if test -f "$d/hub/admin.token"; then tr -d '\\r\\n' < "$d/hub/admin.token" | sha256sum | cut -d' ' -f1;`
    + ` elif test -f "$d/hub/.env"; then sed -n 's/^ZCODE_HUB_ADMIN_TOKEN=//p' "$d/hub/.env" | head -n 1 | tr -d '\\r\\n' | sha256sum | cut -d' ' -f1;`
    + ` else echo MISSING; fi`;
  let out;
  try {
    out = await exec(['ssh', ssh, script], 30_000, repoRoot);
  } catch (error) {
    throw incorrectHub(`SSH preflight 失败（${error?.code === 'upgrade-timeout' ? '超时' : '连接失败'}）；`
      + `无法证明 ${ssh}:${remoteDir} 就是已配对 hub 的部署，拒绝 rsync`);
  }
  if (out.code !== 0) {
    throw incorrectHub(`SSH preflight 退出非零（${out.code}）；无法证明远端部署与已配对 hub 绑定，拒绝 rsync`);
  }
  const fingerprint = (out.stdout ?? '').split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? '';
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) {
    throw incorrectHub(`远端 ${remoteDir}/hub 缺少管理令牌文件（admin.token 或 .env 的 ZCODE_HUB_ADMIN_TOKEN）；`
      + '无法证明是已配对 hub 的部署，拒绝 rsync');
  }
  if (fingerprint !== sha256Fingerprint(adminToken)) {
    throw incorrectHub('远端管理令牌指纹与已配对 hub 不一致；目标不是这台 hub 的部署，拒绝 rsync');
  }
  return fingerprint;
};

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
    deployable: hubVersion !== localV, // hub != local 才部署；一致 = up-to-date（--force 可强制重部署，F5）
    ...updateStatus(localV, hubVersion),
  };
};

/** U4：执行升级。返回部署结果；失败以 code 区分（upgrade-incorrect-hub / upgrade-timeout /
 *  upgrade-remote-failed / upgrade-downgrade-refused）。exec 可注入（测试）。
 *  F3：降级必须显式 allowDowngrade（CLI --allow-downgrade；MCP deploy 永不传 true）——
 *  skipConfirm 只跳过交互确认，不放行降级。F5：版本一致时 force=true 可强制重部署。
 *  F9：dryRun=true 只做目标校验 + rsync -azn --itemize-changes 预览，不执行 deploy.sh。 */
export const runUpgrade = async ({
  hubUrl, adminToken, ssh = 'tencent', remoteDir = '/opt/zcode-bridge', timeoutSec = 900,
  skipConfirm = false, allowDowngrade = false, force = false, dryRun = false,
  localVersion: local = null, fetcher = globalThis.fetch,
  exec = runProcess, preflight = sshPreflight, confirm = null,
} = {}) => {
  const localV = local ?? localVersion();
  const before = await collectUpgradeStatus({ hubUrl, adminToken, localVersion: localV, fetcher });
  // R19-A：dry-run 独立于部署决策——版本相同/本地较旧（降级差异）也必须能只读预览；
  // 预览只做 rsync -azn，不执行 deploy.sh / cleanup，不部署。无需为预览使用 force。
  if (dryRun) {
    // R19-D：预览也是一次 rsync（--delete 语义）——先做只读 SSH preflight 绑定部署身份
    await preflight({ ssh, remoteDir, adminToken, exec });
    const remote = `${ssh}:${trimSlash(remoteDir)}/`;
    // F1：rsync 源一律是仓库根下的绝对路径，spawn 固定 cwd=repoRoot（不依赖进程 cwd）
    const sources = SYNC_ITEMS.map(item => path.join(repoRoot, item));
    const rsync = await exec(['rsync', '-azn', '--itemize-changes', '--delete',
      ...SYNC_EXCLUDES.flatMap(item => ['--exclude', item]),
      ...sources, remote], timeoutSec * 1000, repoRoot);
    if (rsync.code !== 0) {
      throw Object.assign(new Error(`rsync 预览失败：${rsync.stderr.slice(-200)}`),
        { code: 'upgrade-remote-failed', steps: [{ name: 'rsync-dry-run', ok: false, stderr: rsync.stderr.slice(-400) }] });
    }
    return { ok: true, action: 'dry-run', deployed: false, ...before,
      changes: rsync.stdout.split('\n').map(line => line.trimEnd()).filter(Boolean),
      message: `预览完成：${before.local} → ${remote}，共 ${rsync.stdout.split('\n').filter(Boolean).length} 项将变更；未执行部署` };
  }
  if (!before.deployable && !force) {
    return { ok: true, action: 'deploy', deployed: false, alreadyUpToDate: true, ...before,
      message: `hub 已是同一版本（${before.hub}），无需部署（版本相同但代码不同时用 --force 强制重部署）` };
  }
  if (before.updateAvailableReason === 'local-older' && !allowDowngrade) {
    throw Object.assign(
      new Error(`本地版本（${localV}）比 hub（${before.hub}）旧——部署会造成降级。先升级本地仓库后重试；确认要降级请显式 --allow-downgrade`),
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
  // R19-D：真实 rsync --delete 前的只读身份绑定（不匹配/远端缺失/SSH 失败 → 零 rsync 直接拒）
  try {
    await preflight({ ssh, remoteDir, adminToken, exec });
  } catch (error) {
    step('preflight', { ok: false, error: String(error?.message ?? error).slice(-200) });
    throw error;
  }
  step('preflight', { ok: true });
  // F1：rsync 源一律是仓库根下的绝对路径，spawn 固定 cwd=repoRoot（不依赖进程 cwd）
  const sources = SYNC_ITEMS.map(item => path.join(repoRoot, item));
  const rsyncArgv = ['rsync', '-az', '--itemize-changes', '--delete',
    ...SYNC_EXCLUDES.flatMap(item => ['--exclude', item]),
    ...sources, remote];
  const rsync = await exec(rsyncArgv, timeoutSec * 1000, repoRoot);
  if (rsync.code !== 0) {
    step('rsync', { ok: false, stderr: rsync.stderr.slice(-400) });
    throw Object.assign(new Error(`rsync 同步失败：${rsync.stderr.slice(-200)}`), { code: 'upgrade-remote-failed', steps });
  }
  step('rsync', { ok: true });
  const deploy = await exec(['ssh', ssh, `cd ${shellQuote(remoteDir)} && bash deploy/deploy.sh`], timeoutSec * 1000, repoRoot);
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
  // F6/R19-B：部署成功后执行服务器的 release-cleanup.sh（存在才执行）。清理环节的任何失败
  // （exec reject：启动失败/超时/SSH 中断；退出非零；脚本缺失）都不得把已成功的部署报告成
  // 部署失败——捕获并分别标注，部署结论保持 deployed:true，清理失败不重跑部署。
  let cleanup = null;
  let cleanupError = null;
  try {
    cleanup = await exec(['ssh', ssh,
      'if test -x /usr/local/bin/release-cleanup.sh; then sudo -n /usr/local/bin/release-cleanup.sh; else echo release-cleanup-not-found; fi'],
      timeoutSec * 1000, repoRoot);
  } catch (error) {
    cleanupError = error;
  }
  const cleanupSkipped = !cleanupError && (cleanup.stdout ?? '').includes('release-cleanup-not-found');
  const cleanupOk = !cleanupError && cleanup.code === 0 && !cleanupSkipped;
  const cleanupDetail = cleanupOk ? { ok: true }
    : cleanupError
      ? { ok: false, skipped: false, error: cleanupError.code === 'upgrade-timeout' ? 'cleanup-timeout'
        : String(cleanupError.message ?? 'cleanup-failed').slice(-200) }
      : { ok: false, skipped: cleanupSkipped, exitCode: cleanup.code,
        stderr: (cleanup.stderr || cleanup.stdout || '').slice(-200) };
  step('release-cleanup', cleanupDetail);
  return { ok: true, action: 'deploy', deployed: true, alreadyUpToDate: false,
    local: localV, hub: after.hubVersion, desktop: after.desktopVersion,
    compatibility: desktopCompatibility(after.desktopVersion),
    cleanup: { ok: cleanupOk, skipped: cleanupSkipped,
      ...(cleanupDetail.error ? { error: cleanupDetail.error } : {}),
      ...(cleanupDetail.exitCode !== undefined ? { exitCode: cleanupDetail.exitCode } : {}) },
    steps };
};
