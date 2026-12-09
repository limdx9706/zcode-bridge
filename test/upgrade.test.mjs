// 0.8.2 U4/U5：一键升级与兼容性行为测试（exec/fetch 全注入，不触真实服务器）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopCompatibility, compareVersions, updateStatus, SUPPORTED_DESKTOP } from '../lib/compat.mjs';
import { verifyTarget, collectUpgradeStatus, runUpgrade, localVersion } from '../lib/upgrade.mjs';
import { createBridge } from '../lib/bridge.mjs';
const require_localVersion = localVersion;

const okFetch = ({ hubVersion = '0.8.1', desktopVersion = '4.2.0', status }) => async url => {
  const path = String(url).replace(/^https?:\/\/[^/]+/, '');
  if (path === '/healthz') return { status: 200, json: async () => ({ ok: true }) };
  if (path === '/v1/admin/status') {
    return { status: 200, json: async () => ({ ok: true, hub: { version: hubVersion },
      targets: [{ upstream: desktopVersion ? { desktopAppVersion: desktopVersion } : {} }] }) };
  }
  throw new Error(`unexpected ${path}`);
};
const failFetch = async () => { throw new Error('fetch failed'); };
const HUB = { hubUrl: 'https://hub.example', adminToken: 'admin-token-1' };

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
});

test('U4 deploy：rsync+deploy.sh 成功 → 健康检查通过 → deployed:true；命令形状与同步清单一致', async () => {
  const calls = [];
  const exec = async argv => {
    calls.push(argv);
    return { code: 0, stdout: '', stderr: '' };
  };
  // 部署后轮询：第一次仍是旧版本（重启中），第二次变新版本
  let poll = 0;
  const fetcher = async url => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (path === '/healthz') return { status: 200, json: async () => ({ ok: true }) };
    if (path === '/v1/admin/status') {
      poll += 1;
      const version = poll >= 2 ? '0.8.2' : '0.8.1';
      return { status: 200, json: async () => ({ ok: true, hub: { version },
        targets: [{ upstream: { desktopAppVersion: '4.2.0' } }] }) };
    }
    throw new Error(`unexpected ${path}`);
  };
  const out = await runUpgrade({ ...HUB, localVersion: '0.8.2', fetcher, exec, skipConfirm: true, timeoutSec: 30 });
  assert.equal(out.deployed, true);
  assert.equal(out.hub, '0.8.2');
  assert.equal(out.steps.filter(s => s.ok).length, 3, 'rsync / deploy.sh / 健康检查三步都成功');
  const [rsyncArgv, sshArgv] = calls;
  assert.equal(rsyncArgv[0], 'rsync');
  assert.deepEqual(rsyncArgv.slice(1, 2), ['-az']);
  for (const item of ['lib', 'vendor', 'hub', 'deploy', 'bin', 'mcp', 'web', '.dockerignore', 'README.md']) {
    assert.ok(rsyncArgv.includes(item), `同步清单含 ${item}`);
  }
  assert.deepEqual(rsyncArgv.slice(-1), ['tencent:/opt/zcode-bridge/']);
  assert.ok(rsyncArgv.includes('hub/codex-token'), '排除清单含 hub/codex-token（*.token 盖不住）');
  assert.equal(sshArgv[0], 'ssh');
  assert.equal(sshArgv[1], 'tencent');
  assert.match(sshArgv[2], /cd \/opt\/zcode-bridge && bash deploy\/deploy\.sh/);
});

test('U4 deploy 防降级 / already-up-to-date / 远端失败 / 目标校验失败', async () => {
  // 本地比 hub 旧且未 skipConfirm → upgrade-downgrade-refused
  await assert.rejects(runUpgrade({ ...HUB, localVersion: '0.8.0',
    fetcher: okFetch({ hubVersion: '0.8.2' }), exec: async () => ({ code: 0, stdout: '', stderr: '' }) }),
    error => error.code === 'upgrade-downgrade-refused');
  // 版本一致 → already-up-to-date，不执行任何命令
  let execCalls = 0;
  const uptodate = await runUpgrade({ ...HUB, localVersion: '0.8.1',
    fetcher: okFetch({ hubVersion: '0.8.1' }), exec: async () => { execCalls += 1; return { code: 0, stdout: '', stderr: '' }; },
    skipConfirm: true });
  assert.equal(uptodate.alreadyUpToDate, true);
  assert.equal(uptodate.deployed, false);
  assert.equal(execCalls, 0, '无需部署时零命令执行');
  // 远端 deploy.sh 失败 → upgrade-remote-failed + steps
  const flakyExec = async argv => argv[0] === 'rsync'
    ? { code: 0, stdout: '', stderr: '' }
    : { code: 1, stdout: '', stderr: 'deploy boom' };
  await assert.rejects(runUpgrade({ ...HUB, localVersion: '0.8.2',
    fetcher: okFetch({ hubVersion: '0.8.1' }), exec: flakyExec, skipConfirm: true, timeoutSec: 30 }),
    error => error.code === 'upgrade-remote-failed');
  // 目标校验失败 → upgrade-incorrect-hub（rsync 都不会执行）
  let execCalls2 = 0;
  await assert.rejects(runUpgrade({ ...HUB, localVersion: '0.8.2', fetcher: failFetch,
    exec: async () => { execCalls2 += 1; return { code: 0, stdout: '', stderr: '' }; }, skipConfirm: true }),
    error => error.code === 'upgrade-incorrect-hub');
  assert.equal(execCalls2, 0, '目标校验失败时零命令执行');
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
