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
const envOf = home => ({ ...process.env, HOME: home, ZCODE_REMOTE_HOME: path.join(home, 'remote'),
  ZCODE_HUB_URL: '', ZCODE_HUB_TOKEN: '', ZCODE_TRANSPORT: '', ZCODE_WAIT_MAX_MS: '' });
const run = (home, args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: envOf(home), timeout: 15_000 });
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

test('A04 旧版安装（无元数据/图标）补齐三文件且 PNG 原字节一致；重复安装无变化；无元数据的旧 fixture 仍可安装', async t => {
  const { home, cleanup } = await tmpHome();
  t.after(cleanup);
  const skillDir = path.join(home, '.codex', 'skills', 'zcode-bridge');
  const assets = ['agents/openai.yaml', 'assets/zcode-bridge-small.svg', 'assets/zcode-bridge.png'];
  // 旧版安装形态：只有 SKILL.md + references
  fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
  for (const name of fs.readdirSync(path.join(sourceDir, 'references'))) {
    fs.copyFileSync(path.join(sourceDir, 'references', name), path.join(skillDir, 'references', name));
  }
  fs.copyFileSync(path.join(sourceDir, 'SKILL.md'), path.join(skillDir, 'SKILL.md'));

  const preview = output(run(home, ['setup', '--client', 'codex', '--dry-run']));
  assert.equal(preview.skill.changed, true);
  assert.deepEqual(preview.skill.files.filter(item => item.changed).map(item => item.file), assets);
  assert.equal(fs.existsSync(path.join(skillDir, 'assets')), false, '预览不写盘');

  const applied = output(run(home, ['setup', '--client', 'codex']));
  assert.equal(applied.skill.changed, true);
  for (const name of assets) {
    assert.ok(fs.readFileSync(path.join(skillDir, name)).equals(fs.readFileSync(path.join(sourceDir, name))), `${name} 原字节`);
  }
  assert.ok(fs.readFileSync(path.join(skillDir, 'assets', 'zcode-bridge.png')).subarray(1, 4).equals(Buffer.from('PNG')), 'PNG 未被当作文本改写');

  const snapshot = () => assets.concat(['SKILL.md']).map(name => fs.readFileSync(path.join(skillDir, name)));
  const before = snapshot();
  const again = output(run(home, ['setup', '--client', 'codex']));
  assert.equal(again.skill.changed, false);
  assert.deepEqual(snapshot(), before);
  const walk = dir => fs.readdirSync(dir, { recursive: true }).flatMap(name => {
    const full = path.join(dir, name);
    return fs.statSync(full).isDirectory() ? walk(full) : [full];
  });
  assert.equal(walk(skillDir).some(name => name.includes('.bak-')), false, '幂等不产生备份');

  const healthy = output(run(home, ['doctor', '--client', 'codex']));
  assert.equal(healthy.checks[0].skill.ok, true);
  assert.equal(healthy.checks[0].skill.files.length, 9);

  fs.rmSync(path.join(skillDir, 'assets', 'zcode-bridge.png'));
  fs.writeFileSync(path.join(skillDir, 'agents', 'openai.yaml'), 'interface: damaged\n');
  const broken = JSON.parse(run(home, ['doctor', '--client', 'codex']).stdout);
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.checks[0].skill.missing, ['assets/zcode-bridge.png']);
  assert.deepEqual(broken.checks[0].skill.mismatched, ['agents/openai.yaml']);
  const repaired = output(run(home, ['setup', '--client', 'codex']));
  assert.equal(repaired.skill.changed, true);
  const bak = fs.readdirSync(path.join(skillDir, 'agents')).filter(name => name.includes('.bak-'));
  assert.equal(bak.length, 1, '覆盖前保留一份备份');
  assert.equal(fs.readFileSync(path.join(skillDir, 'agents', bak[0]), 'utf8'), 'interface: damaged\n');
  assert.equal(output(run(home, ['doctor', '--client', 'codex'])).checks[0].skill.ok, true, '重装修复');

  // 无元数据的旧 fixture：清单只含 SKILL.md(+references)，安装不报错、不凭空生成文件
  const legacy = await mkdtemp(path.join(os.tmpdir(), 'zcode-legacy-skill-'));
  t.after(() => rm(legacy, { recursive: true, force: true }));
  fs.copyFileSync(path.join(sourceDir, 'SKILL.md'), path.join(legacy, 'SKILL.md'));
  const { skillFiles, installSkill } = await import(new URL('../lib/mcp-config.mjs', import.meta.url));
  assert.deepEqual(skillFiles(legacy), ['SKILL.md']);
  const legacyHome = await mkdtemp(path.join(os.tmpdir(), 'zcode-legacy-home-'));
  t.after(() => rm(legacyHome, { recursive: true, force: true }));
  const installed = installSkill({ client: 'claude-code', sourceDir: legacy, homeDir: legacyHome });
  assert.equal(installed.changed, true);
  assert.deepEqual(fs.readdirSync(installed.dir), ['SKILL.md']);
});
