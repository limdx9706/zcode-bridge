// 0.8.2 U4/U5 + 0.8.3 F1/F3/F4/F5/F6/F9：一键升级与兼容性行为测试（exec/fetch 全注入，不触真实服务器）。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { desktopCompatibility, compareVersions, updateStatus, SUPPORTED_DESKTOP } from '../lib/compat.mjs';
import { createHash } from 'node:crypto';
import { verifyTarget, collectUpgradeStatus, runUpgrade, localVersion, repoRoot, SYNC_ITEMS,
  sha256Fingerprint, sshPreflight } from '../lib/upgrade.mjs';
import { createBridge } from '../lib/bridge.mjs';
const require_localVersion = localVersion;

const okFetch = ({ hubVersion = '0.8.1', desktopVersion = '4.2.0', status }) => async url => {
  const p = String(url).replace(/^https?:\/\/[^/]+/, '');
  if (p === '/healthz') return { status: 200, json: async () => ({ ok: true }) };
  if (p === '/v1/admin/status') {
    return { status: 200, json: async () => ({ ok: true, hub: { version: hubVersion },
      targets: [{ upstream: desktopVersion ? { desktopAppVersion: desktopVersion } : {} }] }) };
  }
  throw new Error(`unexpected ${p}`);
};
const failFetch = async () => { throw new Error('fetch failed'); };
const HUB = { hubUrl: 'https://hub.example', adminToken: 'admin-token-1' };
/** R19-D：测试用 preflight 桩（离线——绝不起真实 ssh）。 */
const okPreflight = async () => sha256Fingerprint('admin-token-1');

test('U5 compat：supported / unverified / unsupported / unknown 与版本比较', () => {
  assert.deepEqual(SUPPORTED_DESKTOP, { '4.1': 'supported', '4.2': 'supported' });
  assert.equal(desktopCompatibility('4.1.2'), 'supported');
  assert.equal(desktopCompatibility('4.2.0'), 'supported');
  assert.equal(desktopCompatibility('4.3.0'), 'unverified', '主版本相同、minor 不在表 → unverified');
  assert.equal(desktopCompatibility('5.0.0'), 'unsupported', '主版本不同 → unsupported');
  assert.equal(desktopCompatibility(null), 'unknown', '从未连上 → unknown');
  assert.equal(compareVersions('0.8.2', '0.8.1'), 1);
  assert.equal(compareVersions('0.8.1', '0.8.10'), -1, '按数值比较（10 > 1）');
  assert.equal(compareVersions('0.8.2', '0.8.2'), 0);
  assert.deepEqual(updateStatus('0.8.2', '0.8.1'), { updateAvailable: true, updateAvailableReason: 'local-newer' });
  assert.deepEqual(updateStatus('0.8.1', '0.8.2'), { updateAvailable: true, updateAvailableReason: 'local-older' });
  assert.deepEqual(updateStatus('0.8.2', null), { updateAvailable: false, updateAvailableReason: 'hub-unreachable' });
});

test('F4：版本相等 → up-to-date；无法按 semver 比较的不同版本串 → local-different', () => {
  assert.deepEqual(updateStatus('0.8.3', '0.8.3'), { updateAvailable: false, updateAvailableReason: 'up-to-date' });
  assert.deepEqual(updateStatus('abc', '1.2.0'), { updateAvailable: true, updateAvailableReason: 'local-different' });
  assert.deepEqual(updateStatus('1.2.0', 'dev-20261209'), { updateAvailable: true, updateAvailableReason: 'local-different' });
});

test('U4 目标校验：healthz / admin/status 任一不满足 → upgrade-incorrect-hub，不部署', async () => {
  const badHealth = async () => ({ status: 500, json: async () => ({ ok: false }) });
  await assert.rejects(verifyTarget({ ...HUB, fetcher: badHealth }),
    error => error.code === 'upgrade-incorrect-hub');
  const badAdmin = async url => String(url).endsWith('/healthz')
    ? { status: 200, json: async () => ({ ok: true }) }
    : { status: 401, json: async () => ({ ok: false, error: 'unauthorized' }) };
  await assert.rejects(verifyTarget({ ...HUB, fetcher: badAdmin }),
    error => error.code === 'upgrade-incorrect-hub');
  await assert.rejects(verifyTarget({ ...HUB, fetcher: failFetch }),
    error => error.code === 'upgrade-incorrect-hub');
  const ok = await verifyTarget({ ...HUB, fetcher: okFetch({ hubVersion: '0.8.1' }) });
  assert.deepEqual(ok, { hubVersion: '0.8.1', desktopVersion: '4.2.0' });
});

test('U5 --check：local/hub/desktop/兼容性/可部署性与 updateAvailableReason', async () => {
  const status = await collectUpgradeStatus({ ...HUB, localVersion: '0.8.2', fetcher: okFetch({ hubVersion: '0.8.1', desktopVersion: '4.1.2' }) });
  assert.equal(status.local, '0.8.2');
  assert.equal(status.hub, '0.8.1');
  assert.equal(status.desktop, '4.1.2');
  assert.equal(status.compatibility, 'supported');
  assert.equal(status.deployable, true, 'hub != local → 可部署');
  assert.equal(status.updateAvailableReason, 'local-newer');
  const older = await collectUpgradeStatus({ ...HUB, localVersion: '0.8.0', fetcher: okFetch({ hubVersion: '0.8.2' }) });
  assert.equal(older.updateAvailableReason, 'local-older', 'hub 比本地新 → 提示不要降级');
  const equal = await collectUpgradeStatus({ ...HUB, localVersion: '0.8.1', fetcher: okFetch({ hubVersion: '0.8.1' }) });
  assert.equal(equal.deployable, false, '版本一致 → already-up-to-date');
  assert.equal(equal.updateAvailableReason, 'up-to-date', 'F4：相等 → up-to-date');
});

test('F1/F6 deploy：rsync 源为仓库根绝对路径且 spawn 固定 cwd；四步含 release-cleanup', async () => {
  const calls = [];
  const exec = async (argv, timeoutMs, cwd) => {
    calls.push({ argv, timeoutMs, cwd });
    return { code: 0, stdout: '', stderr: '' };
  };
  // 部署后轮询：第一次仍是旧版本（重启中），第二次变新版本
  let poll = 0;
  const fetcher = async url => {
    const p = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (p === '/healthz') return { status: 200, json: async () => ({ ok: true }) };
    if (p === '/v1/admin/status') {
      poll += 1;
      const version = poll >= 2 ? '0.8.2' : '0.8.1';
      return { status: 200, json: async () => ({ ok: true, hub: { version },
        targets: [{ upstream: { desktopAppVersion: '4.2.0' } }] }) };
    }
    throw new Error(`unexpected ${p}`);
  };
  const out = await runUpgrade({ ...HUB, localVersion: '0.8.2', fetcher, exec, preflight: okPreflight, skipConfirm: true, timeoutSec: 30 });
  assert.equal(out.deployed, true);
  assert.equal(out.hub, '0.8.2');
  assert.equal(out.cleanup?.ok, true, 'F6：release-cleanup 已执行');
  assert.equal(out.steps.filter(s => s.ok).length, 5, 'preflight / rsync / deploy.sh / 健康检查 / release-cleanup 五步都成功');
  assert.equal(out.steps[0].name, 'preflight', 'R19-D：preflight 是第一步');
  const [rsyncCall, sshCall, cleanupCall] = calls;
  const rsyncArgv = rsyncCall.argv;
  assert.equal(rsyncArgv[0], 'rsync');
  assert.deepEqual(rsyncArgv.slice(1, 2), ['-az']);
  for (const item of SYNC_ITEMS) {
    const source = rsyncArgv.find(arg => arg.endsWith(`/${item}`));
    assert.ok(source, `同步清单含 ${item}`);
    assert.ok(path.isAbsolute(source), `F1：${item} 的源是绝对路径（${source}）`);
    assert.ok(source.startsWith(repoRoot), `F1：${item} 的源在仓库根下（${source}）`);
  }
  assert.deepEqual(rsyncArgv.slice(-1), ['tencent:/opt/zcode-bridge/']);
  assert.ok(rsyncArgv.includes('hub/codex-token'), '排除清单含 hub/codex-token（*.token 盖不住）');
  assert.equal(rsyncCall.cwd, repoRoot, 'F1：spawn 固定 cwd 为仓库根');
  assert.equal(sshCall.argv[0], 'ssh');
  assert.equal(sshCall.argv[1], 'tencent');
  assert.match(sshCall.argv[2], /cd '\/opt\/zcode-bridge' && bash deploy\/deploy\.sh/);
  assert.equal(cleanupCall.argv[1], 'tencent', 'F6：cleanup 走同一 ssh 主机');
  assert.match(cleanupCall.argv[2], /release-cleanup\.sh/);
});

test('F3/F5：--yes 不放行降级（须 --allow-downgrade）；版本一致 --force 强制重部署', async () => {
  const execOk = async () => ({ code: 0, stdout: '', stderr: '' });
  // skipConfirm（等价旧 --yes 语义）不放行降级
  await assert.rejects(runUpgrade({ ...HUB, localVersion: '0.8.0',
    fetcher: okFetch({ hubVersion: '0.8.2' }), exec: execOk, skipConfirm: true }),
    error => error.code === 'upgrade-downgrade-refused', 'F3：skipConfirm 不放行降级');
  // 显式 allowDowngrade 才放行（真实执行 rsync+ssh；deploy.sh 后 hub 版本翻转供部署后校验）
  let calls = 0;
  let deployedNow = false;
  const downgradeFetcher = async url => {
    const p = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (p === '/healthz') return { status: 200, json: async () => ({ ok: true }) };
    if (p === '/v1/admin/status') {
      return { status: 200, json: async () => ({ ok: true, hub: { version: deployedNow ? '0.8.0' : '0.8.2' },
        targets: [{ upstream: { desktopAppVersion: '4.2.0' } }] }) };
    }
    throw new Error(`unexpected ${p}`);
  };
  const downgraded = await runUpgrade({ ...HUB, localVersion: '0.8.0',
    fetcher: downgradeFetcher,
    exec: async argv => { calls += 1;
      if (argv[0] === 'ssh' && /deploy\.sh/.test(argv[2] ?? '')) deployedNow = true;
      return { code: 0, stdout: '', stderr: '' }; },
    skipConfirm: true, allowDowngrade: true, preflight: okPreflight, timeoutSec: 30 });
  assert.equal(downgraded.deployed, true, 'F3：--allow-downgrade 放行降级部署');
  assert.ok(calls >= 2, `降级部署执行了 rsync+ssh（${calls} 次命令）`);
  // 版本一致：默认 already-up-to-date 零命令；force=true 强制重部署
  let execCalls = 0;
  const uptodate = await runUpgrade({ ...HUB, localVersion: '0.8.1',
    fetcher: okFetch({ hubVersion: '0.8.1' }), exec: async () => { execCalls += 1; return { code: 0, stdout: '', stderr: '' }; },
    skipConfirm: true });
  assert.equal(uptodate.alreadyUpToDate, true);
  assert.equal(uptodate.deployed, false);
  assert.equal(execCalls, 0, '无需部署时零命令执行');
  const forced = await runUpgrade({ ...HUB, localVersion: '0.8.1',
    fetcher: okFetch({ hubVersion: '0.8.1' }), exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    skipConfirm: true, force: true, preflight: okPreflight, timeoutSec: 30 });
  assert.equal(forced.deployed, true, 'F5：force 强制重部署');
});

test('F9 dry-run：目标校验 + rsync -azn --itemize-changes 预览，不执行 deploy.sh', async () => {
  const calls = [];
  const exec = async argv => { calls.push(argv); return { code: 0, stdout: 'f lib/foo.mjs\nf hub/server.mjs\n', stderr: '' }; };
  const out = await runUpgrade({ ...HUB, localVersion: '0.8.2',
    fetcher: okFetch({ hubVersion: '0.8.1' }), exec, preflight: okPreflight, skipConfirm: true, dryRun: true });
  assert.equal(out.action, 'dry-run');
  assert.equal(out.deployed, false);
  assert.deepEqual(out.changes, ['f lib/foo.mjs', 'f hub/server.mjs']);
  assert.match(out.message, /未执行部署/);
  assert.equal(calls.length, 1, '只有 rsync 预览一条命令');
  assert.equal(calls[0][1], '-azn', '预览用 -azn');
  assert.ok(calls[0].includes('--itemize-changes'));
  assert.equal(calls[0][0], 'rsync');
});

test('U4 deploy 远端失败 / 目标校验失败 / cleanup 不存在只标注', async () => {
  // 远端 deploy.sh 失败 → upgrade-remote-failed + steps
  const flakyExec = async argv => argv[0] === 'rsync'
    ? { code: 0, stdout: '', stderr: '' }
    : { code: 1, stdout: '', stderr: 'deploy boom' };
  await assert.rejects(runUpgrade({ ...HUB, localVersion: '0.8.2',
    fetcher: okFetch({ hubVersion: '0.8.1' }), exec: flakyExec, preflight: okPreflight,
    skipConfirm: true, timeoutSec: 30 }),
    error => error.code === 'upgrade-remote-failed');
  // 目标校验失败 → upgrade-incorrect-hub（rsync 都不会执行）
  let execCalls2 = 0;
  await assert.rejects(runUpgrade({ ...HUB, localVersion: '0.8.2', fetcher: failFetch,
    exec: async () => { execCalls2 += 1; return { code: 0, stdout: '', stderr: '' }; }, skipConfirm: true }),
    error => error.code === 'upgrade-incorrect-hub');
  assert.equal(execCalls2, 0, '目标校验失败时零命令执行');
  // F6：服务器没有 release-cleanup.sh → 部署成功，cleanup 标注 skipped，不回滚
  const cleanupExec = async argv => argv[0] === 'rsync' || (argv[0] === 'ssh' && /deploy\.sh/.test(argv[2] ?? ''))
    ? { code: 0, stdout: '', stderr: '' }
    : { code: 0, stdout: 'release-cleanup-not-found\n', stderr: '' };
  let deployedNow2 = false;
  const fetcher2 = async url => {
    const p = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (p === '/healthz') return { status: 200, json: async () => ({ ok: true }) };
    if (p === '/v1/admin/status') {
      return { status: 200, json: async () => ({ ok: true, hub: { version: deployedNow2 ? '0.8.3' : '0.8.2' },
        targets: [{ upstream: { desktopAppVersion: '4.2.0' } }] }) };
    }
    throw new Error(`unexpected ${p}`);
  };
  const out = await runUpgrade({ ...HUB, localVersion: '0.8.3', fetcher: fetcher2,
    exec: async argv => { if (argv[0] === 'ssh' && /deploy\.sh/.test(argv[2] ?? '')) deployedNow2 = true; return cleanupExec(argv); },
    preflight: okPreflight, skipConfirm: true, timeoutSec: 30 });
  assert.equal(out.deployed, true, 'cleanup 脚本不存在不回滚部署');
  assert.equal(out.cleanup?.skipped, true);
});

test('U6 zcode_hub_update（bridge 本地工具）：deploy 默认关闭（hub-deploy-not-allowed）；check 只读返回状态', async () => {
  const cfg = { loadHub: () => ({ url: 'https://hub.example', adminToken: 'admin-token-1' }),
    loadCodexToken: () => null, loadAuth: () => null, loadLink: () => null, authSummary: () => ({}) };
  const bridge = createBridge({ env: {}, config: cfg,
    fetcher: okFetch({ hubVersion: '0.8.1', desktopVersion: '4.1.2' }),
    connect: () => { throw Error('direct forbidden'); } });
  const denied = await bridge.call('zcode_hub_update', { action: 'deploy' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'hub-deploy-not-allowed');
  assert.match(denied.message, /ZCODE_ALLOW_HUB_DEPLOY=1/);
  const check = await bridge.call('zcode_hub_update', {});
  assert.equal(check.ok, true);
  assert.equal(check.action, 'check');
  assert.equal(check.hub, '0.8.1');
  assert.equal(check.local, require_localVersion(), 'local 版本读自本地 package.json');
  assert.equal(check.compatibility, 'supported');
  assert.equal(check.deployable, true);
  bridge.close();
});

test('F3/F9 MCP 面：deploy 永不放行降级（upgrade-downgrade-refused）；check dry_run 返回预览', async () => {
  const cfg = { loadHub: () => ({ url: 'https://hub.example', adminToken: 'admin-token-1' }),
    loadCodexToken: () => null, loadAuth: () => null, loadLink: () => null, authSummary: () => ({}) };
  // hub 比本地新（假 hub 版本与仓库版本无关，取 9.9.9）：MCP deploy 必须拒绝且不执行任何命令
  const bridge = createBridge({ env: { ZCODE_ALLOW_HUB_DEPLOY: '1' }, config: cfg,
    fetcher: okFetch({ hubVersion: '9.9.9' }),
    connect: () => { throw Error('direct forbidden'); } });
  const refused = await bridge.call('zcode_hub_update', { action: 'deploy' });
  assert.equal(refused.ok, false, `MCP deploy 降级被拒：${JSON.stringify(refused).slice(0, 200)}`);
  assert.equal(refused.error, 'upgrade-downgrade-refused');
  // check + dry_run：action 'dry-run' + changes 清单（check 不需要 ZCODE_ALLOW_HUB_DEPLOY）
  // upgradeExec 注入桩：离线测试不得发起真实 rsync/SSH（此前缺注入 → 真实 rsync 预览打生产）
  const dryExecCalls = [];
  const bridge2 = createBridge({ env: {}, config: cfg,
    fetcher: okFetch({ hubVersion: '0.8.1' }), upgradePreflight: okPreflight,
    upgradeExec: async (argv, timeoutMs, cwd) => {
      dryExecCalls.push({ argv, timeoutMs, cwd });
      return { code: 0, stdout: 'f hub/server.mjs\n', stderr: '' };
    },
    connect: () => { throw Error('direct forbidden'); } });
  const preview = await bridge2.call('zcode_hub_update', { dry_run: true });
  assert.equal(preview.ok, true, JSON.stringify(preview).slice(0, 200));
  assert.equal(preview.action, 'dry-run');
  assert.ok(Array.isArray(preview.changes), 'dry_run 返回将变更清单');
  assert.equal(dryExecCalls.length, 1, 'dry-run 恰好一次 rsync 预览（注入桩，零真实网络）');
  assert.ok(dryExecCalls[0].argv[0].endsWith('rsync') && dryExecCalls[0].argv.includes('-azn'), '预览是 rsync -azn 只读');
  bridge.close(); bridge2.close();
});

// R19-A（0.8.4）：dry-run 独立于部署决策——版本相等/本地较旧也能只读预览；不同 cwd；零写操作
test('R19-A：版本相等/本地较旧时 dry-run 仍返回预览（不走 already-up-to-date / 降级拒绝），零 deploy/cleanup', async () => {
  const calls = [];
  const exec = async (argv, _timeout, cwd) => {
    calls.push({ argv, cwd });
    return { code: 0, stdout: 'f hub/server.mjs\n', stderr: '' };
  };
  // 版本相等：不得返回 alreadyUpToDate，必须是 dry-run 预览
  const equal = await runUpgrade({ ...HUB, localVersion: '0.8.1',
    fetcher: okFetch({ hubVersion: '0.8.1' }), exec, preflight: okPreflight, skipConfirm: true, dryRun: true });
  assert.equal(equal.action, 'dry-run');
  assert.equal(equal.deployed, false);
  assert.equal(equal.alreadyUpToDate, undefined, '同版本也必须执行只读预览');
  assert.deepEqual(equal.changes, ['f hub/server.mjs']);
  // 本地较旧（降级差异）：允许预览，不触发 upgrade-downgrade-refused
  const older = await runUpgrade({ ...HUB, localVersion: '0.8.0',
    fetcher: okFetch({ hubVersion: '0.8.2' }), exec, preflight: okPreflight, skipConfirm: true, dryRun: true });
  assert.equal(older.action, 'dry-run');
  assert.equal(older.updateAvailableReason, 'local-older');
  // 不同 cwd：rsync 源为绝对路径且固定 cwd=repoRoot（与调用方进程 cwd 无关）
  assert.ok(calls.every(({ argv, cwd }) => argv[0] === 'rsync' && cwd === repoRoot));
  assert.ok(calls.every(({ argv }) => argv[1] === '-azn' && argv.includes('--itemize-changes')),
    '预览只用 -azn（只读）');
  // 零写操作：没有 deploy.sh、没有 cleanup（只有 rsync 预览这一类命令）
  assert.equal(calls.length, 2, `共两次调用（相等/降级各一次预览）：${calls.length}`);
});

// R19-B（0.8.4）：cleanup 异常不改变部署结论——exec rejects / 退出非零 / 脚本缺失 / 成功 四态
test('R19-B：cleanup exec reject / 退出非零 / 脚本缺失 / 成功——deployed 均为 true，cleanup 分别标注', async () => {
  const make = cleanupExec => async url => {
    const p = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (p === '/healthz') return { status: 200, json: async () => ({ ok: true }) };
    if (p === '/v1/admin/status') return { status: 200, json: async () => ({ ok: true,
      hub: { version: cleanupExec.localV }, targets: [{ upstream: { desktopAppVersion: '4.2.0' } }] }) };
    throw new Error(`unexpected ${p}`);
  };
  const run = async (cleanupBehavior) => {
    let deployedNow = false;
    const localV = '0.8.4';
    const exec = async argv => {
      if (argv[0] === 'rsync') return { code: 0, stdout: '', stderr: '' };
      if (/deploy\.sh/.test(argv[2] ?? '')) { deployedNow = true; return { code: 0, stdout: '', stderr: '' }; }
      return cleanupBehavior(exec);
    };
    const fetcher = async url => {
      const p = String(url).replace(/^https?:\/\/[^/]+/, '');
      if (p === '/healthz') return { status: 200, json: async () => ({ ok: true }) };
      if (p === '/v1/admin/status') return { status: 200, json: async () => ({ ok: true,
        hub: { version: deployedNow ? localV : '0.8.3' }, targets: [{ upstream: { desktopAppVersion: '4.2.0' } }] }) };
      throw new Error(`unexpected ${p}`);
    };
    return runUpgrade({ ...HUB, localVersion: localV, fetcher, exec,
      preflight: okPreflight, skipConfirm: true, timeoutSec: 30 });
  };
  // ① exec reject（SSH 中断/超时）：部署结论不变，cleanup.ok=false + error
  const rejected = await run(() => Promise.reject(Object.assign(new Error('ssh: connection reset'), { code: 'upgrade-timeout' })));
  assert.equal(rejected.deployed, true, 'exec reject 不得把成功部署报成失败');
  assert.equal(rejected.cleanup.ok, false);
  assert.equal(rejected.cleanup.error, 'cleanup-timeout');
  const rejectedPlain = await run(() => Promise.reject(new Error('spawn ENOENT')));
  assert.equal(rejectedPlain.deployed, true);
  assert.equal(rejectedPlain.cleanup.ok, false);
  assert.match(rejectedPlain.cleanup.error, /ENOENT/);
  // ② 退出非零：deployed:true，cleanup.ok=false + exitCode
  const nonzero = await run(() => ({ code: 3, stdout: '', stderr: 'cleanup boom' }));
  assert.equal(nonzero.deployed, true);
  assert.equal(nonzero.cleanup.ok, false);
  assert.equal(nonzero.cleanup.exitCode, 3);
  assert.equal(nonzero.cleanup.skipped, false);
  // ③ 脚本缺失：deployed:true，cleanup.skipped=true
  const missing = await run(() => ({ code: 0, stdout: 'release-cleanup-not-found\n', stderr: '' }));
  assert.equal(missing.deployed, true);
  assert.equal(missing.cleanup.skipped, true);
  assert.equal(missing.cleanup.ok, false);
  // ④ 成功：cleanup.ok=true
  const ok = await run(() => ({ code: 0, stdout: 'cleaned\n', stderr: '' }));
  assert.equal(ok.deployed, true);
  assert.equal(ok.cleanup.ok, true);
  assert.equal(ok.cleanup.skipped, false);
  // steps 里的清理环节不携带凭据
  for (const outcome of [rejected, nonzero, missing, ok]) {
    assert.ok(!JSON.stringify(outcome.steps).includes('admin-token-1'), 'steps 不携带凭据');
    assert.ok(!JSON.stringify(outcome.cleanup).includes('admin-token-1'), 'cleanup 不携带凭据');
  }
});

// R19-D（0.8.4）：SSH preflight——远端部署身份与已配对 hub 的令牌指纹绑定
test('R19-D/preflight 行：指纹匹配才放行；ssh 主机/remoteDir/令牌脚本形状正确，明文不进 argv', async () => {
  assert.equal(sha256Fingerprint('abc'), createHash('sha256').update('abc', 'utf8').digest('hex'));
  const token = 'tok-' + 'x'.repeat(36);
  const FP = sha256Fingerprint(token);
  const calls = [];
  const flipState = { deployed: false };
  const exec = async argv => {
    calls.push(argv);
    if (argv[0] === 'ssh' && /deploy\.sh/.test(argv[2] ?? '')) flipState.deployed = true;
    return { code: 0, stdout: `${FP}\n`, stderr: '' };
  };
  const fetcher = async url => {
    const p = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (p === '/healthz') return { status: 200, json: async () => ({ ok: true }) };
    if (p === '/v1/admin/status') return { status: 200, json: async () => ({ ok: true,
      hub: { version: flipState.deployed ? '0.8.4' : '0.8.3' },
      targets: [{ upstream: { desktopAppVersion: '4.2.0' } }] }) };
    throw new Error(`unexpected ${p}`);
  };
  const out = await runUpgrade({ hubUrl: 'https://hub.example', adminToken: token,
    localVersion: '0.8.4', fetcher,
    exec, preflight: sshPreflight, skipConfirm: true, timeoutSec: 30 });
  assert.equal(out.deployed, true, '指纹匹配 → 放行部署');
  const [preflightArgv, rsyncArgv] = calls;
  assert.equal(preflightArgv[0], 'ssh');
  assert.equal(preflightArgv[1], 'tencent');
  assert.match(preflightArgv[2], /hub\/admin\.token/, '远端读部署目录的令牌文件');
  assert.match(preflightArgv[2], /sha256sum/, '只回传指纹');
  assert.ok(!preflightArgv.join(' ').includes(token), '令牌明文不进 argv');
  assert.ok(!JSON.stringify(out.steps).includes(token), 'steps 不含令牌明文');
  assert.equal(rsyncArgv[0], 'rsync', 'preflight 在 rsync 之前');
  assert.equal(out.steps[0].name, 'preflight');
});

test('R19-D/拒绝路径：指纹不匹配 / 远端文件缺失 / SSH 失败 / 参数注入 → upgrade-incorrect-hub 且零 rsync', async () => {
  const run = async ({ stdout = '', reject = null, code = 0, ssh = 'tencent', remoteDir = '/opt/zcode-bridge', adminToken = 'admin-token-1' } = {}) => {
    const execCalls = [];
    const exec = async argv => {
      execCalls.push(argv);
      if (reject) return reject();
      return { code, stdout, stderr: '' };
    };
    const outcome = await runUpgrade({ hubUrl: 'https://hub.example', adminToken, ssh, remoteDir,
      localVersion: '0.8.4', fetcher: okFetch({ hubVersion: '0.8.3' }),
      exec, preflight: sshPreflight, skipConfirm: true, timeoutSec: 30 })
      .then(value => ({ value }), error => ({ error }));
    return { ...outcome, rsyncCalls: execCalls.filter(argv => argv[0] === 'rsync').length,
      execCalls: execCalls.length };
  };
  // 指纹不匹配（远端是另一台部署）
  const mismatch = await run({ stdout: `${'0'.repeat(64)}\n` });
  assert.equal(mismatch.error?.code, 'upgrade-incorrect-hub');
  assert.match(mismatch.error.message, /不一致/);
  assert.equal(mismatch.rsyncCalls, 0, '不匹配 → 零 rsync');
  // 远端文件缺失（MISSING）
  const missing = await run({ stdout: 'MISSING\n' });
  assert.equal(missing.error?.code, 'upgrade-incorrect-hub');
  assert.match(missing.error.message, /缺少管理令牌/);
  assert.equal(missing.rsyncCalls, 0);
  // SSH 退出非零
  const nonzero = await run({ code: 255, stdout: '' });
  assert.equal(nonzero.error?.code, 'upgrade-incorrect-hub');
  assert.equal(nonzero.rsyncCalls, 0);
  // exec reject（连接失败/超时）
  const rejected = await run({ reject: () => Promise.reject(Object.assign(new Error('timeout'), { code: 'upgrade-timeout' })) });
  assert.equal(rejected.error?.code, 'upgrade-incorrect-hub');
  assert.equal(rejected.rsyncCalls, 0);
  // 参数注入：ssh 主机以 - 开头 / remoteDir 含换行 → 零 exec 调用
  const injectHost = await run({ ssh: '-oProxyCommand=evil' });
  assert.equal(injectHost.error?.code, 'upgrade-incorrect-hub');
  assert.equal(injectHost.execCalls, 0, 'ssh 选项注入在 exec 之前被拒');
  const injectDir = await run({ remoteDir: '/opt/a\nrm -rf /' });
  assert.equal(injectDir.error?.code, 'upgrade-incorrect-hub');
  assert.equal(injectDir.execCalls, 0, 'remoteDir 换行注入在 exec 之前被拒');
  // 令牌缺失（本地未配对）→ 同样拒绝
  const noToken = await run({ adminToken: null });
  assert.equal(noToken.error?.code, 'upgrade-incorrect-hub');
  assert.equal(noToken.rsyncCalls, 0);
});

test('R19-D/.env 兜底：admin.token 缺失时读 .env 的 ZCODE_HUB_ADMIN_TOKEN（指纹一致即放行）', async () => {
  const token = 'env-' + 'y'.repeat(32);
  const FP = sha256Fingerprint(token);
  const scripts = [];
  const exec = async argv => {
    if (argv[0] === 'ssh') {
      scripts.push(argv[2]);
      // 模拟远端只有 .env：脚本里 admin.token 分支返回空 → 用 .env 分支的指纹
      return { code: 0, stdout: `${FP}\n`, stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const flipState = { deployed: false };
  const fetcher = async url => {
    const p = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (p === '/healthz') return { status: 200, json: async () => ({ ok: true }) };
    if (p === '/v1/admin/status') return { status: 200, json: async () => ({ ok: true,
      hub: { version: flipState.deployed ? '0.8.4' : '0.8.3' },
      targets: [{ upstream: { desktopAppVersion: '4.2.0' } }] }) };
    throw new Error(`unexpected ${p}`);
  };
  const exec2 = async argv => {
    if (argv[0] === 'ssh' && /deploy\.sh/.test(argv[2] ?? '')) flipState.deployed = true;
    return exec(argv);
  };
  const outcome = await runUpgrade({ hubUrl: 'https://hub.example', adminToken: token,
    localVersion: '0.8.4', fetcher,
    exec: exec2, preflight: sshPreflight, skipConfirm: true, timeoutSec: 30 })
    .then(value => value, error => ({ error }));
  assert.equal(outcome.deployed, true, '.env 兜底路径指纹一致 → 放行');
  assert.match(scripts[0], /ZCODE_HUB_ADMIN_TOKEN=/, '脚本包含 .env 分支');
});
