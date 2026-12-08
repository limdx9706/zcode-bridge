// P4：mcp-config --client --apply 行为测试（lib 层，homeDir 注入临时目录；每个客户端至少一条
// 「已有配置只更新本工具字段、保留其他内容」）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { applyMcpConfig, previewMcpConfig, CLIENTS, clientSpecs } from '../lib/mcp-config.mjs';

const base = { command: '/usr/bin/node', args: ['/opt/bridge/bin/zcode-remote.mjs', 'mcp', '--transport', 'hub'], timeoutMs: 10_800_000 };

async function tmpHome() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zcode-mcp-config-'));
  return { homeDir: dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const read = (homeDir, rel) => fs.readFileSync(path.join(homeDir, rel), 'utf8');

test('P4 codex（TOML）：已有 zcode_bridge 段只更新本工具字段，其他 server 与注释原样保留', async t => {
  const { homeDir, cleanup } = await tmpHome();
  t.after(cleanup);
  const file = path.join(homeDir, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    '# 顶部注释：用户的模型偏好',
    'model = "gpt-5.3"',
    '',
    '[mcp_servers.other_server]',
    'command = "uvx"',
    'args = ["some-mcp"]',
    '',
    '# zcode 桥：手工加过备注',
    '[mcp_servers.zcode_bridge]',
    'command = "/old/node"',
    'args = ["/old/path/server.mjs", "mcp"]',
    'trust_notes = "保留我"',
    '',
    '[mcp_servers.zcode_bridge.env]',
    'MY_VAR = "keep"',
    '',
    '[profiles.fast]',
    'model = "gpt-5-mini"',
    '',
  ].join('\n'));
  const result = applyMcpConfig({ ...base, client: 'codex', homeDir });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.deepEqual(result.updatedKeys.sort(), ['args', 'command', 'tool_timeout_sec']);
  assert.ok(result.backup?.startsWith(file + '.bak-'), '写前备份');
  assert.equal(fs.readFileSync(result.backup, 'utf8').includes('/old/node'), true, '备份保存旧内容');
  const next = read(homeDir, path.join('.codex', 'config.toml'));
  assert.match(next, /command = "\/usr\/bin\/node"/);
  assert.match(next, /args = \["\/opt\/bridge\/bin\/zcode-remote.mjs","mcp","--transport","hub"\]/);
  assert.match(next, /tool_timeout_sec = 10800/, '超时与等待上限同源（毫秒→秒）');
  assert.match(next, /trust_notes = "保留我"/, '用户附加键保留');
  assert.match(next, /\[mcp_servers\.zcode_bridge\.env\]\nMY_VAR = "keep"/, '子表保留');
  assert.match(next, /# zcode 桥：手工加过备注/, '注释保留');
  assert.match(next, /# 顶部注释：用户的模型偏好/, '段外注释保留');
  assert.match(next, /\[mcp_servers\.other_server\][\s\S]*command = "uvx"/, '其他 server 保留');
  assert.match(next, /\[profiles\.fast\]/, '后续段保留');
});

test('P4 codex（TOML）：无配置文件时追加段；幂等重跑不产生新备份、内容不再变化', async t => {
  const { homeDir, cleanup } = await tmpHome();
  t.after(cleanup);
  const first = applyMcpConfig({ ...base, client: 'codex', homeDir });
  assert.equal(first.changed, true);
  assert.equal(first.backup, null, '新文件无备份');
  assert.equal(first.existed, false);
  const text = read(homeDir, path.join('.codex', 'config.toml'));
  assert.match(text, /^\[mcp_servers\.zcode_bridge\]$/m);
  const second = applyMcpConfig({ ...base, client: 'codex', homeDir });
  assert.equal(second.changed, false, '幂等：无变化不写');
  assert.deepEqual(second.updatedKeys, []);
  assert.equal(second.backup, null, '无变化不产生备份');
  assert.equal(read(homeDir, path.join('.codex', 'config.toml'), ), text, '文件未被重写');
});

test('P4 claude-code（~/.claude.json JSON）：只更新本工具字段，用户其他 server 与附加键保留', async t => {
  const { homeDir, cleanup } = await tmpHome();
  t.after(cleanup);
  const file = path.join(homeDir, '.claude.json');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    numStartups: 7,
    mcpServers: {
      filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] },
      zcode_bridge: { command: '/old/node', args: ['/old.mjs'], type: 'stdio', timeout: 60000 },
    },
  }, null, 2));
  const result = applyMcpConfig({ ...base, client: 'claude-code', homeDir });
  assert.equal(result.changed, true);
  assert.deepEqual(result.updatedKeys.sort(), ['args', 'command', 'timeout']);
  const root = JSON.parse(read(homeDir, '.claude.json'));
  assert.equal(root.numStartups, 7, '顶层其他键保留');
  assert.deepEqual(root.mcpServers.filesystem, { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] }, '其他 server 原样');
  const ours = root.mcpServers.zcode_bridge;
  assert.equal(ours.command, '/usr/bin/node');
  assert.deepEqual(ours.args, base.args);
  assert.equal(ours.timeout, 10_800_000, '超时毫秒 = 等待上限');
  assert.equal(ours.type, 'stdio', '用户附加键保留');
  assert.ok(fs.readFileSync(result.backup, 'utf8').includes('/old/node'));
});

test('P4 cursor（~/.cursor/mcp.json）：无超时字段的客户端只更新 command/args，其他 server 保留', async t => {
  const { homeDir, cleanup } = await tmpHome();
  t.after(cleanup);
  const rel = path.join('.cursor', 'mcp.json');
  fs.mkdirSync(path.join(homeDir, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, rel), JSON.stringify({
    mcpServers: {
      zcode_bridge: { command: '/old/node', args: ['/old.mjs'], disabled: false },
      notes: { command: 'uvx', args: ['notes-mcp'] },
    },
  }, null, 2));
  const result = applyMcpConfig({ ...base, client: 'cursor', homeDir });
  assert.deepEqual(result.updatedKeys.sort(), ['args', 'command'], 'cursor 不写超时字段');
  const root = JSON.parse(read(homeDir, rel));
  assert.deepEqual(root.mcpServers.notes, { command: 'uvx', args: ['notes-mcp'] });
  assert.equal(root.mcpServers.zcode_bridge.disabled, false, '附加键保留');
  assert.equal(root.mcpServers.zcode_bridge.command, '/usr/bin/node');
});

test('P4 gemini-cli（~/.gemini/settings.json）：更新本工具字段，theme 等顶层配置保留', async t => {
  const { homeDir, cleanup } = await tmpHome();
  t.after(cleanup);
  const rel = path.join('.gemini', 'settings.json');
  fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, rel), JSON.stringify({
    theme: 'dracula',
    mcpServers: { zcode_bridge: { command: '/old/node', args: ['/old.mjs'], description: '旧桥' } },
  }, null, 2));
  const result = applyMcpConfig({ ...base, client: 'gemini-cli', homeDir });
  assert.deepEqual(result.updatedKeys.sort(), ['args', 'command', 'timeout']);
  const root = JSON.parse(read(homeDir, rel));
  assert.equal(root.theme, 'dracula', '顶层配置保留');
  assert.equal(root.mcpServers.zcode_bridge.timeout, 10_800_000);
  assert.equal(root.mcpServers.zcode_bridge.description, '旧桥', '附加键保留');
});

test('P4 通用：未知客户端拒绝；坏 JSON 不改写；preview 不落盘；四客户端 specs 齐全', async t => {
  const { homeDir, cleanup } = await tmpHome();
  t.after(cleanup);
  assert.throws(() => applyMcpConfig({ ...base, client: 'vscode', homeDir }), /未知客户端/);
  for (const client of CLIENTS) assert.ok(clientSpecs({ timeoutMs: 1, homeDir })[client].file, client);
  const bad = path.join(homeDir, '.claude.json');
  fs.writeFileSync(bad, '{ broken json');
  assert.throws(() => applyMcpConfig({ ...base, client: 'claude-code', homeDir }), /不自动改写/, '坏 JSON 拒绝改写');
  assert.equal(fs.readFileSync(bad, 'utf8'), '{ broken json', '原文件未被破坏');
  const preview = previewMcpConfig({ ...base, client: 'cursor', homeDir });
  assert.equal(preview.ok, true);
  assert.equal(fs.existsSync(path.join(homeDir, '.cursor', 'mcp.json')), false, 'preview 不写文件');
  assert.equal(preview.entry.command, base.command);
});
