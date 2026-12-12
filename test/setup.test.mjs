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
  assert.equal(root.mcpServers.zcode_bridge.timeout, 10_800_000);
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
