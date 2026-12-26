// P5-setup-01：setup / doctor 的受控安装自检。全部使用临时 HOME，绝不写本机客户端配置。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/zcode-remote.mjs', import.meta.url));
const sourceDir = fileURLToPath(new URL('../skills/zcode-bridge', import.meta.url));

async function tmpHome() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-setup-'));
  return { home: dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
// Windows 上 os.homedir() 取 USERPROFILE 而非 HOME：一起覆盖，子进程才只读写临时目录。
const envOf = home => ({ ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), ZCODE_REMOTE_HOME: path.join(home, 'remote'),
  ZCODE_HUB_URL: '', ZCODE_HUB_TOKEN: '', ZCODE_TRANSPORT: '', ZCODE_WAIT_MAX_MS: '' });
const run = (home, args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: envOf(home), timeout: 15_000 });
const { codexCommand } = await import(new URL('../lib/integration/codex-plugin.mjs', import.meta.url));
const realCodex = Boolean(codexCommand()); // 真实 codex CLI 只在装了它的机器上跑插件用例
// 假的插件缓存（不调 codex）：<市场>/zcode-bridge/0.0.1，清单来自本工具生成的那份，图标/Skill/mcpServers 可选
const { codexPluginFiles } = await import(new URL('../lib/integration/codex-plugin.mjs', import.meta.url));
const pngBytes = () => fs.readFileSync(new URL('../assets/zcode-bridge-logo.png', import.meta.url));
function fakePlugin(home, { market, icon = true, mcp = false } = {}) {
  const dir = path.join(home, '.codex', 'plugins', 'cache', market, 'zcode-bridge', '0.0.1');
  const manifest = JSON.parse(codexPluginFiles({ sourceDir }).find(item => item.file === 'bridge/.codex-plugin/plugin.json').content);
  if (mcp) manifest.mcpServers = './.codex-mcp.json';
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  };
  write('.codex-plugin/plugin.json', JSON.stringify(manifest));
  if (icon) write('assets/zcode-bridge-logo.png', pngBytes());
  write('skills/zcode-bridge/SKILL.md', fs.readFileSync(path.join(sourceDir, 'SKILL.md')));
  return dir;
}
const legacyOf = home => {
  const legacy = path.join(home, '.codex', 'skills', 'zcode-bridge');
  fs.mkdirSync(legacy, { recursive: true });
  fs.copyFileSync(path.join(sourceDir, 'SKILL.md'), path.join(legacy, 'SKILL.md'));
  return legacy;
};
const output = result => {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
};

test('A01 临时目录预览不写盘；安装保留其他配置与注释、装 Skill；重复安装幂等', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  const file = path.join(home, '.claude.json');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ numStartups: 7,
    mcpServers: { notes: { command: 'uvx', args: ['notes'] }, zcode_bridge: { command: '/old/node', args: ['/old.mjs'], type: 'stdio' } } }, null, 2));
  const before = fs.readFileSync(file, 'utf8');

  const preview = output(run(home, ['setup', '--client', 'claude-code', '--transport', 'hub', '--dry-run']));
  assert.equal(preview.action, 'preview');
  assert.equal(preview.config.existed, true);
  assert.equal(preview.config.entry.command, process.execPath);
  assert.deepEqual(preview.config.entry.args.slice(0, 4), [bin, 'mcp', '--transport', 'hub']);
  assert.equal(fs.readFileSync(file, 'utf8'), before, '预览不改配置');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', 'zcode-bridge')), false, '预览不装 Skill');

  const applied = output(run(home, ['setup', '--client', 'claude-code', '--transport', 'hub']));
  assert.equal(applied.action, 'apply');
  assert.equal(applied.config.changed, true);
  assert.ok(applied.config.backup?.startsWith(file + '.bak-'));
  assert.equal(applied.skill.changed, true);
  const root = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(root.numStartups, 7);
  assert.deepEqual(root.mcpServers.notes, { command: 'uvx', args: ['notes'] });
  assert.equal(root.mcpServers.zcode_bridge.type, 'stdio');
  assert.equal(root.mcpServers.zcode_bridge.timeout, 10_860_000);
  const refs = fs.readdirSync(path.join(sourceDir, 'references')).filter(name => name.endsWith('.md'));
  for (const name of ['SKILL.md', ...refs.map(ref => path.join('references', ref))]) {
    assert.equal(fs.readFileSync(path.join(home, '.claude', 'skills', 'zcode-bridge', name), 'utf8'),
      fs.readFileSync(path.join(sourceDir, name), 'utf8'), name);
  }

  const written = fs.readFileSync(file, 'utf8');
  const backups = fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('.claude.json.bak-'));
  const again = output(run(home, ['setup', '--client', 'claude-code', '--transport', 'hub']));
  assert.equal(again.config.changed, false);
  assert.equal(again.config.backup, null);
  assert.equal(again.skill.changed, false);
  assert.equal(fs.readFileSync(file, 'utf8'), written);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('.claude.json.bak-')), backups, '幂等不产生新备份');
});

test('A01 无 --client 时列出候选客户端及是否已配置；非交互不等待输入', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(home, '.cursor', 'mcp.json'), '{}\n');
  const listed = output(run(home, ['setup']));
  assert.equal(listed.mode, 'list');
  assert.deepEqual(listed.clients.map(item => item.client),
    ['cursor', 'codex', 'claude-code', 'gemini-cli', 'opencode']);
  assert.equal(listed.clients[0].installed, true);
  assert.equal(listed.clients[0].file, path.join(home, '.cursor', 'mcp.json'));
  assert.match(listed.hint, /setup --client/);
});

test('A01 JSONC（注释/尾逗号）无法安全处理时明确拒绝，不另写一份被忽略的严格 JSON', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  const jsonc = path.join(home, '.config', 'opencode', 'opencode.jsonc');
  fs.mkdirSync(path.dirname(jsonc), { recursive: true });
  fs.writeFileSync(jsonc, '{\n  // 用户注释\n  "mcp": {},\n}\n');
  const result = run(home, ['setup', '--client', 'opencode']);
  assert.equal(result.status, 1);
  const error = JSON.parse(result.stderr);
  assert.equal(error.error, 'jsonc-unsupported');
  assert.match(error.message, /JSONC/);
  assert.match(error.message, /不自动改写/);
  assert.equal(fs.existsSync(path.join(home, '.config', 'opencode', 'opencode.json')), false);
  assert.equal(fs.readFileSync(jsonc, 'utf8').includes('用户注释'), true);
});

test('A02 doctor 在临时 HOME 完成真实握手，报告版本/指令/六工具/等待预算，未知能力标未知', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  assert.equal(run(home, ['setup', '--client', 'claude-code']).status, 0);
  const result = run(home, ['doctor', '--client', 'claude-code']);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  const check = report.checks[0];
  assert.equal(check.client, 'claude-code');
  assert.equal(check.config.ok, true);
  assert.deepEqual(check.config.differences, []);
  assert.equal(check.skill.ok, true);
  assert.equal(check.skill.files.length, 9, 'SKILL.md + 5 个 references + 3 个元数据/图标文件 全查');
  assert.ok(check.skill.files.every(item => item.status === 'ok'));
  assert.equal(check.mcp.ok, true);
  const pkgVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal(check.mcp.version, pkgVersion);
  assert.match(check.mcp.protocolVersion, /2026-07-28|2025-06-18/);
  assert.match(check.mcp.instructions, /ZCode implements/);
  assert.equal(check.mcp.toolCount, 5);
  for (const name of ['zcode_task_submit', 'zcode_task_inspect', 'zcode_task_review', 'zcode_resolve_interaction', 'zcode_stop_session']) {
    assert.ok(check.mcp.tools.includes(name), name);
  }
  assert.equal(check.mcp.waitBudgetMs, 10_800_000);
  assert.equal(check.mcp.waitBudgetSource, 'default');
  assert.ok(check.mcp.unknownCapabilities.includes('upstream-connection'));
  assert.equal(check.mcp.capabilities.tasks, true);
});

test('A02 doctor 识别配置偏差与损坏/缺失的 Skill 引用，逐项给出原因', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  assert.equal(run(home, ['setup', '--client', 'claude-code']).status, 0);
  const file = path.join(home, '.claude.json');
  const root = JSON.parse(fs.readFileSync(file, 'utf8'));
  root.mcpServers.zcode_bridge.args = ['/tmp/hijack.mjs', 'mcp'];
  fs.writeFileSync(file, JSON.stringify(root, null, 2));
  const ref = path.join(home, '.claude', 'skills', 'zcode-bridge', 'references', 'execution.md');
  fs.writeFileSync(ref, 'changed by user\n');
  fs.rmSync(path.join(home, '.claude', 'skills', 'zcode-bridge', 'references', 'review.md'));

  const result = run(home, ['doctor', '--client', 'claude-code']);
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  const check = report.checks[0];
  assert.equal(check.config.ok, false);
  assert.ok(check.config.differences.includes('args'));
  assert.deepEqual(check.config.actual.args, ['/tmp/hijack.mjs', 'mcp'], '偏差给出实际值，不猜测');
  assert.equal(check.skill.ok, false);
  assert.deepEqual(check.skill.mismatched, ['references/execution.md']);
  assert.deepEqual(check.skill.missing, ['references/review.md']);
  assert.equal(check.mcp.ok, true, '配置/Skill 偏差不影响自身握手检查');
});

test('A02 doctor 绝不执行配置里的命令：写有副作用的 command 不被触发，握手仍走自带 Bridge', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  assert.equal(run(home, ['setup', '--client', 'claude-code']).status, 0);
  const marker = path.join(home, 'EXECUTED');
  const file = path.join(home, '.claude.json');
  const root = JSON.parse(fs.readFileSync(file, 'utf8'));
  root.mcpServers.zcode_bridge.command = '/usr/bin/touch';
  root.mcpServers.zcode_bridge.args = [marker];
  fs.writeFileSync(file, JSON.stringify(root, null, 2));

  const result = run(home, ['doctor', '--client', 'claude-code']);
  assert.equal(result.status, 1, '配置偏差应报失败');
  const check = JSON.parse(result.stdout).checks[0];
  assert.equal(check.mcp.ok, true, '握手仍由自身 Bridge 完成');
  assert.equal(check.mcp.toolCount, 5);
  assert.equal(fs.existsSync(marker), false, '配置命令没有被运行');
});

test('A02 doctor 对 JSONC 配置给出未知能力原因，不崩溃也不改写', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  assert.equal(run(home, ['setup', '--client', 'opencode']).status, 0);
  const file = path.join(home, '.config', 'opencode', 'opencode.json');
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace('{\n', '{\n  // user note\n'));
  const before = fs.readFileSync(file, 'utf8');
  const result = run(home, ['doctor', '--client', 'opencode']);
  assert.equal(result.status, 1);
  const check = JSON.parse(result.stdout).checks[0];
  assert.equal(check.ok, false);
  assert.equal(check.config.ok, false);
  assert.equal(check.config.error.code, 'jsonc-unsupported');
  assert.equal(check.mcp.ok, true, '配置不可读也能验证自带 Bridge');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'doctor 只读');
});

test('A02 doctor 无客户端配置时明确报未安装，不扫描或启动任何外部命令', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  const result = run(home, ['doctor']);
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.error, 'no-client-installed');
  assert.deepEqual(report.checks, []);
});

test('A03 OpenCode：真正写入 mcp.servers 的 local 条目、command 数组/环境/毫秒超时，装全部 Skill，幂等', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  const file = path.join(home, '.config', 'opencode', 'opencode.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ $schema: 'https://opencode.ai/config.json', theme: 'user-theme',
    mcp: { servers: { other: { type: 'remote', url: 'https://example.test' } } } }, null, 2));

  const preview = output(run(home, ['setup', '--client', 'opencode', '--dry-run']));
  assert.equal(preview.config.file, file);
  assert.deepEqual(preview.config.entry.command.slice(1, 5), [bin, 'mcp', '--transport', 'auto']);
  assert.equal(fs.readFileSync(file, 'utf8').includes('other'), true, '预览不改盘');

  const applied = output(run(home, ['setup', '--client', 'opencode']));
  assert.equal(applied.config.changed, true);
  assert.equal(applied.skill.supported, true);
  const root = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(root.$schema, 'https://opencode.ai/config.json');
  assert.equal(root.theme, 'user-theme');
  assert.deepEqual(root.mcp.servers.other, { type: 'remote', url: 'https://example.test' });
  const entry = root.mcp.servers.zcode_bridge;
  assert.equal(entry.type, 'local');
  assert.deepEqual(entry.command.slice(0, 5), [process.execPath, bin, 'mcp', '--transport', 'auto']);
  assert.deepEqual(entry.environment, { ZCODE_REMOTE_HOME: path.join(home, 'remote') });
  assert.equal(entry.timeout.execution, 10_860_000);
  assert.equal(entry.env, undefined, 'OpenCode 不写其他客户端的 env 字段');
  const skillDir = path.join(home, '.config', 'opencode', 'skills', 'zcode-bridge');
  const refs = fs.readdirSync(path.join(sourceDir, 'references')).filter(name => name.endsWith('.md'));
  for (const name of ['SKILL.md', ...refs.map(ref => path.join('references', ref))]) {
    assert.equal(fs.readFileSync(path.join(skillDir, name), 'utf8'), fs.readFileSync(path.join(sourceDir, name), 'utf8'), name);
  }
  const backups = fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('opencode.json.bak-'));
  const again = output(run(home, ['setup', '--client', 'opencode']));
  assert.equal(again.config.changed, false);
  assert.equal(again.skill.changed, false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('opencode.json.bak-')), backups);
});

test('A03 OpenCode 的 doctor 自检通过：配置比对、9 个 Skill 文件与真实握手全绿', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  assert.equal(run(home, ['setup', '--client', 'opencode']).status, 0);
  const result = run(home, ['doctor', '--client', 'opencode']);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const check = JSON.parse(result.stdout).checks[0];
  assert.equal(check.client, 'opencode');
  assert.equal(check.config.ok, true);
  assert.deepEqual(check.config.differences, []);
  assert.equal(check.config.actual.type, 'local');
  assert.equal(check.config.actual.timeout, 10_860_000);
  assert.equal(check.skill.files.length, 9);
  assert.equal(check.skill.ok, true);
  assert.equal(check.mcp.ok, true);
  assert.equal(check.mcp.toolCount, 5);
});

test('doctor 按相同的 profile/policy 比对安装参数，避免把正确安装误报为偏差', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  assert.equal(run(home, ['setup', '--client', 'claude-code', '--profile', 'full', '--policy', 'guided']).status, 0);
  const wrong = run(home, ['doctor', '--client', 'claude-code']);
  assert.equal(wrong.status, 1);
  assert.ok(JSON.parse(wrong.stdout).checks[0].config.differences.includes('args'));
  const right = run(home, ['doctor', '--client', 'claude-code', '--profile', 'full', '--policy', 'guided']);
  assert.equal(right.status, 0, `${right.stdout}\n${right.stderr}`);
  assert.deepEqual(JSON.parse(right.stdout).checks[0].config.differences, []);
});

test('A04 无元数据的旧 fixture：清单只含 SKILL.md(+references)，安装不报错、不凭空生成文件', async t => {
  const legacy = await mkdtemp(path.join(os.tmpdir(), 'zcode-legacy-skill-'));
  t.after(() => rm(legacy, { recursive: true, force: true }));
  fs.copyFileSync(path.join(sourceDir, 'SKILL.md'), path.join(legacy, 'SKILL.md'));
  const { skillFiles, installSkill } = await import(new URL('../lib/mcp-config.mjs', import.meta.url));
  assert.deepEqual(skillFiles(legacy), ['SKILL.md']);
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-legacy-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const installed = installSkill({ client: 'claude-code', sourceDir: legacy, homeDir: home });
  assert.equal(installed.changed, true);
  assert.deepEqual(fs.readdirSync(installed.dir), ['SKILL.md']);
});

const walk = dir => fs.readdirSync(dir, { recursive: true }).flatMap(name => {
  const full = path.join(dir, name);
  return fs.statSync(full).isDirectory() ? walk(full) : [full];
});
const PLUGIN_ID = 'zcode-bridge@zcode-bridge-local';

test('B01 Codex：真实 CLI 新装本地插件（市场目录 + 登记 + 缓存），不建独立技能；重复 setup 与 mcp-config --apply 幂等；doctor 识别插件与图标；缺图重装修复',
  { skip: realCodex ? false : '本机没有 codex CLI' }, async t => {
    const { home, cleanup } = await tmpHome();
    t.after(cleanup);
    const codexHome = path.join(home, '.codex');
    const market = path.join(codexHome, 'zcode-bridge-market');
    const cache = path.join(codexHome, 'plugins', 'cache', 'zcode-bridge-local', 'zcode-bridge');

    const preview = output(run(home, ['setup', '--client', 'codex', '--dry-run']));
    assert.equal(preview.plugin.mode, 'plugin');
    assert.equal(preview.plugin.marketplace.status, 'absent');
    assert.equal(preview.plugin.changed, true);
    assert.deepEqual(fs.existsSync(market) || fs.existsSync(codexHome), false, '预览不写盘');

    const applied = output(run(home, ['setup', '--client', 'codex']));
    assert.equal(applied.plugin.ok, true);
    assert.equal(applied.plugin.marketplace.status, 'registered');
    assert.equal(applied.plugin.legacySkill.status, 'absent');
    const manifest = JSON.parse(fs.readFileSync(path.join(market, 'bridge/.codex-plugin/plugin.json'), 'utf8'));
    assert.equal(manifest.mcpServers, undefined, '本地插件不带 MCP（宿主 config.toml 已配）');
    assert.equal(manifest.interface.composerIcon, './assets/zcode-bridge-logo.png');
    assert.match(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), /\[plugins\."zcode-bridge@zcode-bridge-local"\]\nenabled = true/);
    const [version] = fs.readdirSync(cache);
    const installed = path.join(cache, version);
    const icon = path.join(installed, 'assets', 'zcode-bridge-logo.png');
    assert.ok(fs.readFileSync(icon).equals(fs.readFileSync(new URL('../assets/zcode-bridge-logo.png', import.meta.url))), '图标 PNG 原字节');
    for (const file of ['SKILL.md', ...fs.readdirSync(path.join(sourceDir, 'references')).map(name => `references/${name}`), 'agents/openai.yaml']) {
      assert.ok(fs.readFileSync(path.join(installed, 'skills', 'zcode-bridge', file)).equals(fs.readFileSync(path.join(sourceDir, file))), file);
    }
    assert.equal(fs.existsSync(path.join(codexHome, 'skills', 'zcode-bridge')), false, '不再装独立技能');

    const snapshot = walk(installed).map(file => [path.relative(installed, file), fs.readFileSync(file)]);
    const again = output(run(home, ['setup', '--client', 'codex']));
    assert.equal(again.config.changed, false);
    assert.equal(again.plugin.changed, false);
    assert.deepEqual(walk(installed).map(file => [path.relative(installed, file), fs.readFileSync(file)]), snapshot, '重复 setup 缓存无变化');
    const viaMcp = output(run(home, ['mcp-config', '--client', 'codex', '--transport', 'auto', '--apply']));
    assert.equal(viaMcp.changed, false);
    assert.equal(viaMcp.plugin.changed, false, 'mcp-config --apply 与 setup 共用同一安装');

    const healthy = output(run(home, ['doctor', '--client', 'codex']));
    const check = healthy.checks[0];
    assert.equal(check.ok, true);
    assert.equal(check.plugin.enabled, true);
    assert.equal(check.plugin.installedPath, installed);
    assert.equal(check.plugin.icon.status, 'ok');
    assert.equal(check.skill, undefined, 'Codex 不再按独立 Skill 核对');
    assert.equal(check.plugin.files.length, 9);

    fs.rmSync(icon);
    const broken = JSON.parse(run(home, ['doctor', '--client', 'codex']).stdout);
    assert.equal(broken.ok, false);
    assert.deepEqual(broken.checks[0].plugin.problems, ['icon-missing']);
    assert.equal(output(run(home, ['setup', '--client', 'codex'])).plugin.ok, true, '重跑 setup 按市场源刷新缓存');
    assert.equal(output(run(home, ['doctor', '--client', 'codex'])).checks[0].plugin.icon.status, 'ok');
  });

test('B02 Codex 旧独立技能迁移：安装失败原样保留；成功后移到 skills-backup 且内容完整；已有别的 local 市场时复用、不生成第二份',
  { skip: realCodex ? false : '本机没有 codex CLI' }, async t => {
    const { home, cleanup } = await tmpHome();
    t.after(cleanup);
    const codexHome = path.join(home, '.codex');
    const legacy = path.join(codexHome, 'skills', 'zcode-bridge');
    fs.mkdirSync(legacy, { recursive: true });
    for (const file of ['SKILL.md', 'agents/openai.yaml']) {
      fs.mkdirSync(path.dirname(path.join(legacy, file)), { recursive: true });
      fs.copyFileSync(path.join(sourceDir, file), path.join(legacy, file));
    }
    // 已登记的 local 市场指向一个没有清单的目录：plugin add 失败
    const other = path.join(home, 'other-market');
    fs.mkdirSync(other);
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'),
      `[marketplaces.zcode-bridge-local]\nsource_type = "local"\nsource = ${JSON.stringify(other)}\n`);
    const failed = JSON.parse(run(home, ['setup', '--client', 'codex']).stdout);
    assert.equal(failed.ok, false);
    assert.equal(failed.plugin.error, 'codex-failed');
    assert.equal(failed.plugin.legacySkill.status, 'kept');
    assert.equal(fs.existsSync(path.join(legacy, 'SKILL.md')), true, '失败不丢旧技能');
    assert.equal(fs.existsSync(path.join(codexHome, 'skills-backup')), false);
    assert.equal(JSON.parse(run(home, ['doctor', '--client', 'codex']).stdout).checks[0].plugin.problems.includes('legacy-skill'), true);

    // 那个目录成为有效市场后：复用它，不在 ~/.codex 下再生成一份，旧技能移走备份
    const { codexPluginFiles } = await import(new URL('../lib/integration/codex-plugin.mjs', import.meta.url));
    for (const item of codexPluginFiles({ sourceDir })) {
      const target = path.join(other, item.file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, item.content);
    }
    const applied = output(run(home, ['setup', '--client', 'codex']));
    assert.equal(applied.plugin.ok, true);
    assert.equal(applied.plugin.marketplace.status, 'foreign');
    assert.equal(fs.existsSync(path.join(codexHome, 'zcode-bridge-market')), false);
    assert.deepEqual(applied.plugin.files, []);
    assert.equal(fs.existsSync(legacy), false);
    const [backup] = fs.readdirSync(path.join(codexHome, 'skills-backup'));
    assert.ok(backup.startsWith('zcode-bridge-'));
    assert.ok(fs.readFileSync(path.join(codexHome, 'skills-backup', backup, 'agents', 'openai.yaml'))
      .equals(fs.readFileSync(path.join(sourceDir, 'agents', 'openai.yaml'))), '备份内容原字节');
    assert.equal(output(run(home, ['doctor', '--client', 'codex'])).ok, true);
  });

test('B02 已启用其他市场（如官方市场）里的同名插件：不再注册第二份；缓存图标是仓库 PNG 才移走旧技能，缺图/字节不符则失败保留',
  async t => {
    const { home, cleanup } = await tmpHome();
    t.after(cleanup);
    const codexHome = path.join(home, '.codex');
    const cache = fakePlugin(home, { market: 'openai-example' });
    const legacy = legacyOf(home);
    const before = `[plugins."zcode-bridge@openai-example"]\nenabled = true\n`;
    fs.writeFileSync(path.join(codexHome, 'config.toml'), before);
    const preview = output(run(home, ['setup', '--client', 'codex', '--dry-run']));
    assert.equal(preview.plugin.changed, true, '待迁移旧技能');
    assert.equal(preview.plugin.legacySkill.present, true);
    const applied = JSON.parse(run(home, ['setup', '--client', 'codex']).stdout);
    assert.equal(applied.plugin.ok, true);
    assert.deepEqual(applied.plugin.enabledElsewhere, ['zcode-bridge@openai-example']);
    assert.equal(fs.existsSync(path.join(codexHome, 'zcode-bridge-market')), false, '不生成第二份');
    assert.equal(fs.existsSync(legacy), false);
    // 夹具缓存里只放了 SKILL.md：doctor 如实列出其余缺的文件，但插件身份与来源识别正确
    const check = JSON.parse(run(home, ['doctor', '--client', 'codex']).stdout).checks[0];
    assert.equal(check.plugin.installedPath, cache);
    assert.deepEqual(check.plugin.enabledElsewhere, ['zcode-bridge@openai-example']);
    assert.equal(check.plugin.problems.includes('legacy-skill'), false);
    assert.ok(check.plugin.problems.includes('references/review.md'));
    assert.equal(check.plugin.problems.includes('icon-missing'), false);

    for (const [mutate, error] of [[() => fs.writeFileSync(path.join(cache, 'assets', 'zcode-bridge-logo.png'), 'not a png'), 'icon-mismatch'],
      [() => fs.rmSync(path.join(cache, 'assets', 'zcode-bridge-logo.png')), 'icon-missing']]) {
      mutate();
      legacyOf(home);
      const kept = JSON.parse(run(home, ['setup', '--client', 'codex']).stdout);
      assert.equal(kept.plugin.ok, false);
      assert.equal(kept.plugin.error, error);
      assert.equal(kept.plugin.legacySkill.status, 'kept');
      assert.equal(fs.existsSync(path.join(legacy, 'SKILL.md')), true, `${error} 不丢旧技能`);
    }
  });

test('B04 同时启用多个 Bridge 插件：setup 与 mcp-config --apply 不注册、不写配置并报重复；doctor 报告重复', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  const codexHome = path.join(home, '.codex');
  fakePlugin(home, { market: 'openai-example' });
  fakePlugin(home, { market: 'zcode-bridge-local' });
  const legacy = legacyOf(home);
  const before = `[plugins."zcode-bridge@zcode-bridge-local"]\nenabled = true\n[plugins."zcode-bridge@openai-example"]\nenabled = true\n`;
  fs.writeFileSync(path.join(codexHome, 'config.toml'), before);
  const dry = output(run(home, ['setup', '--client', 'codex', '--dry-run']));
  assert.equal(dry.config.wouldWrite, false);
  assert.equal(dry.config.error, 'plugin-duplicate');
  const applied = JSON.parse(run(home, ['setup', '--client', 'codex']).stdout);
  assert.equal(applied.ok, false);
  assert.equal(applied.config.changed, false);
  assert.equal(applied.config.error, 'plugin-duplicate');
  assert.equal(applied.plugin.error, 'plugin-duplicate');
  assert.match(applied.plugin.message, /zcode-bridge@zcode-bridge-local、zcode-bridge@openai-example/);
  const viaMcp = run(home, ['mcp-config', '--client', 'codex', '--transport', 'auto', '--apply']);
  assert.equal(viaMcp.status, 1);
  assert.equal(JSON.parse(viaMcp.stdout).error, 'plugin-duplicate');
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), before, '配置原样');
  assert.equal(fs.existsSync(path.join(codexHome, 'zcode-bridge-market')), false, '不注册');
  assert.equal(fs.existsSync(legacy), true, '冲突未解决前不动旧技能');
  const check = JSON.parse(run(home, ['doctor', '--client', 'codex']).stdout).checks[0];
  assert.equal(check.ok, false);
  assert.deepEqual(check.plugin.plugins, ['zcode-bridge@zcode-bridge-local', 'zcode-bridge@openai-example']);
  assert.ok(check.plugin.problems.includes('duplicate-plugin'));
});

test('B05 已启用的 Bridge 插件自带 MCP：setup 与 mcp-config --apply 写配置前拦下，说明由插件管理，不报配置成功', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  const codexHome = path.join(home, '.codex');
  fakePlugin(home, { market: 'openai-example', mcp: true });
  const before = `[plugins."zcode-bridge@openai-example"]\nenabled = true\n`;
  fs.writeFileSync(path.join(codexHome, 'config.toml'), before);
  const dry = output(run(home, ['setup', '--client', 'codex', '--dry-run']));
  assert.equal(dry.config.wouldWrite, false);
  assert.equal(dry.config.managedBy, 'zcode-bridge@openai-example');
  const applied = JSON.parse(run(home, ['setup', '--client', 'codex']).stdout);
  assert.equal(applied.ok, false);
  assert.equal(applied.config.ok, false);
  assert.equal(applied.config.changed, false);
  assert.equal(applied.config.error, 'mcp-managed-by-plugin');
  assert.equal(applied.plugin.error, 'mcp-managed-by-plugin');
  const viaMcp = run(home, ['mcp-config', '--client', 'codex', '--transport', 'auto', '--apply']);
  assert.equal(viaMcp.status, 1);
  assert.equal(JSON.parse(viaMcp.stdout).managedBy, 'zcode-bridge@openai-example');
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), before, '不写第二份 MCP');
  const check = JSON.parse(run(home, ['doctor', '--client', 'codex']).stdout).checks[0];
  assert.ok(check.plugin.problems.includes('bundled-mcp'));
  assert.match(check.plugin.hint, /由插件 zcode-bridge@openai-example 提供/);
});

test('B06 mcp-config --apply：OpenCode 只写配置、不装 Skill；Claude Code 仍随配置装 Skill', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  const opencode = output(run(home, ['mcp-config', '--client', 'opencode', '--transport', 'auto', '--apply']));
  assert.equal(opencode.skill, null);
  assert.equal(fs.existsSync(path.join(home, '.config', 'opencode', 'skills', 'zcode-bridge')), false);
  const claude = output(run(home, ['mcp-config', '--client', 'claude-code', '--transport', 'auto', '--apply']));
  assert.equal(claude.skill.ok, true);
});

test('B03 安装步骤调用真实子命令（市场绝对目录、插件全名），子进程带隔离 HOME/CODEX_HOME；找不到 codex 时明确报错且不丢旧技能', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-codex-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { installCodexPlugin, previewCodexPlugin } = await import(new URL('../lib/integration/codex-plugin.mjs', import.meta.url));
  const legacy = path.join(home, '.codex', 'skills', 'zcode-bridge');
  fs.mkdirSync(legacy, { recursive: true });
  fs.copyFileSync(path.join(sourceDir, 'SKILL.md'), path.join(legacy, 'SKILL.md'));
  const calls = [];
  const spawnImpl = (command, args, options) => { calls.push({ command, args, home: options.env.HOME, codexHome: options.env.CODEX_HOME }); return { status: 1, stderr: 'Error: boom' }; };
  // 假 CLI：PATH 与 ChatGPT 自带路径都没有 codex 的环境（发布 CI）也能走到子命令断言
  const failed = installCodexPlugin({ sourceDir, homeDir: home, spawnImpl, commandOverride: 'codex' });
  assert.equal(failed.ok, false);
  assert.match(failed.step, /^plugin marketplace add /);
  assert.match(failed.message, /boom/);
  assert.deepEqual(calls[0].args.slice(0, 3), ['plugin', 'marketplace', 'add']);
  assert.equal(calls[0].args[3], path.join(home, '.codex', 'zcode-bridge-market'), '绝对目录');
  assert.deepEqual([calls[0].home, calls[0].codexHome], [home, path.join(home, '.codex')]);
  assert.equal(fs.readFileSync(path.join(legacy, 'SKILL.md'), 'utf8'), fs.readFileSync(path.join(sourceDir, 'SKILL.md'), 'utf8'), '失败保留旧技能');
  const absent = installCodexPlugin({ sourceDir, homeDir: home, spawnImpl, commandOverride: null });
  assert.equal(absent.ok, false);
  assert.equal(absent.error, 'codex-not-found');
  assert.equal(calls.length, 1, '找不到 codex 时不启动子进程');
  assert.equal(previewCodexPlugin({ sourceDir, homeDir: home }).legacySkill.present, true, '找不到 codex 不丢旧技能');
  const missing = installCodexPlugin({ sourceDir, homeDir: home, spawnImpl: () => ({ error: new Error('ENOENT'), status: null }), commandOverride: 'codex' });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /ENOENT/);
  assert.equal(previewCodexPlugin({ sourceDir, homeDir: home }).legacySkill.present, true);
});
