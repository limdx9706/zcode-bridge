import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { defaultChrome } from '../lib/login.mjs';

const bin = fileURLToPath(new URL('../bin/zcode-remote.mjs', import.meta.url));
const baseEnv = { ...process.env, ZCODE_REMOTE_HOME: '/dev/null/no-config', ZCODE_HUB_URL: '', ZCODE_HUB_TOKEN: '', ZCODE_TRANSPORT: '' };

test('CLI 帮助在无可用配置时离线可用；无效参数退出且不连网', () => {
  for (const command of ['login', 'status', 'devices', 'list', 'history', 'send', 'models', 'create', 'resolve', 'stop', 'archive', 'pin', 'mcp', 'mcp-config', 'pair', 'push', 'phone-link', 'upgrade']) {
    const result = spawnSync(process.execPath, [bin, command, '--help'], { encoding: 'utf8', env: baseEnv, timeout: 5000 });
    assert.equal(result.status, 0, result.stderr); assert.ok(result.stdout.length); assert.equal(result.stderr, '');
  }
  for (const args of [['status', '--transport', 'wrong'], ['send', '--session'], ['status', '--text', 'ignored'], ['bogus']]) {
    const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: baseEnv, timeout: 5000 });
    assert.equal(result.status, 1); assert.equal(JSON.parse(result.stderr).ok, false);
  }
});

test('Chrome 路径可覆盖；各平台从可用候选发现', () => {
  assert.equal(defaultChrome({ env: { ZCODE_CHROME: '/custom/chrome' }, exists: () => false }), '/custom/chrome');
  assert.equal(defaultChrome({ platform: 'linux', env: {}, exists: file => file === '/usr/bin/chromium' }), '/usr/bin/chromium');
  const expected = path.join('/programs', 'Google', 'Chrome', 'Application', 'chrome.exe');
  assert.equal(defaultChrome({ platform: 'win32', env: { PROGRAMFILES: '/programs' }, exists: file => file === expected }), expected);
  assert.equal(defaultChrome({ platform: 'darwin', env: {}, exists: () => true }), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
});

async function server(t, handle) {
  const instance = http.createServer(handle);
  instance.listen(0, '127.0.0.1'); await once(instance, 'listening');
  t.after(() => { instance.closeAllConnections(); instance.close(); });
  return `http://127.0.0.1:${instance.address().port}`;
}
async function setup(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-bridge-cli-'));
  t.after(() => rm(home, { recursive: true, force: true })); return home;
}
function cli(t, args, env) {
  const child = spawn(process.execPath, [bin, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  let stderr = ''; child.stderr.on('data', data => { stderr += data; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, stderr: () => stderr };
}
function rpc(client) {
  let buffer = ''; let nextId = 1;
  const pending = new Map();
  client.stdout.on('data', data => {
    buffer += data;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const row = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
      const item = pending.get(row.id); if (item) { pending.delete(row.id); clearTimeout(item.timer); item.resolve(row); }
    }
  });
  return (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(`RPC timeout ${method}`)); }, 5000);
    pending.set(id, { resolve, timer }); client.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

test('真实CLI stdio进程经HTTP hub列模型/创建/读写，stdout纯JSON且EOF退出', { timeout: 15000 }, async t => {
  const home = await setup(t); const requests = [];
  const url = await server(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    requests.push({ url: req.url, method: req.method, body });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.method === 'POST' && req.url === '/v1/sessions'
      ? { ok: true, session: { sessionId: `sess_${body.request_id}` } }
      : { ok: true, capabilities:{collaboration:true}, sessions: [], models: [], messages: [], ack: { status: 'accepted' } }));
  });
  const { child, stderr } = cli(t, ['mcp','--profile','full', '--transport', 'hub'], { ...baseEnv, ZCODE_REMOTE_HOME: home, ZCODE_HUB_URL: url, ZCODE_HUB_TOKEN: 'fixture-token', ZCODE_SESSION_DB_PATH: '/not-a-local-db' });
  const call = rpc(child);
  assert.ok((await call('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo);
  assert.equal((await call('tools/list')).result.tools.length, 15);
  for (const [name, args] of [
    ['zcode_task_inspect', {view:'models',}],
    ['zcode_task_inspect', {view:'history', session_id: 'sess_12345678' }], ['zcode_task_submit',{wait:false,task_id:'T1',session_id:'sess_12345678',workspace:'/tmp',task:'run',self_test:'check',acceptance:'review'}],
    ['zcode_resolve_interaction', { session_id: 'sess_12345678', interaction_id: 'it-fixture', option_id: 'continue' }],
    ['zcode_task_inspect', {view:'devices',}], ['zcode_stop_session', { session_id: 'sess_12345678' }],
    ['zcode_archive_sessions', { session_ids: ['sess_12345678'] }], ['zcode_pin_session', { session_id: 'sess_12345678' }],
    ['zcode_wait', { operation_id: 'op_' + 'a'.repeat(24), timeout_ms: 300 }],
  ]) assert.equal(JSON.parse((await call('tools/call', { name, arguments: args })).result.content[0].text).ok, true);
  const waitRequest = requests.find(req => req.url === '/v1/operations/wait');
  assert.equal(waitRequest.method, 'POST');
  assert.equal(waitRequest.body.operation_id, 'op_' + 'a'.repeat(24));
  assert.equal(requests.filter(req => req.url.endsWith('/tasks/submit')).length, 1);
  assert.deepEqual(requests.find(req => req.url === '/v1/sessions/archive').body, { session_ids: ['sess_12345678'] });
  assert.deepEqual(requests.find(req => req.url === '/v1/sessions/pin').body, { session_id: 'sess_12345678' });
  const interaction = requests.find(req => req.url === '/v1/sessions/sess_12345678/interaction');
  assert.equal(interaction.method, 'POST');
  assert.deepEqual(interaction.body, { interaction_id: 'it-fixture', option_id: 'continue' });
  assert.equal(requests.find(req=>req.url==='/v1/tasks/submit').body.policy,'strict');
  child.stdin.end(); const [code] = await once(child, 'exit'); assert.equal(code, 0); assert.equal(stderr(), '');
});

test('stdio EOF取消挂起HTTP请求并退出，后端不会收到重复发送', { timeout: 10000 }, async t => {
  const home = await setup(t);
  let seen;
  const arrived = new Promise(resolve => seen = resolve);
  let count = 0;
  const url = await server(t, (_req, _res) => { count++; seen(); });
  const { child } = cli(t, ['mcp','--profile','full', '--transport', 'hub'], { ...baseEnv, ZCODE_REMOTE_HOME: home, ZCODE_HUB_URL: url, ZCODE_HUB_TOKEN: 'fixture-token' });
  const exited = once(child, 'exit');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'zcode_task_inspect', arguments:{view:'device_status'} } }) + '\n');
  await arrived; child.stdin.end();
  const [code] = await exited; assert.equal(code, 0); assert.equal(count, 1);
});

test('CLI archive：重复 --session 合并为 session_ids，--unarchive 传 archived:false', { timeout: 10000 }, async t => {
  const home = await setup(t); const requests = [];
  const url = await server(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  const { child } = cli(t, ['archive', '--session', 'sess_aaaaaaaa-1111', '--session', 'sess_bbbbbbbb-2222', '--unarchive', '--transport', 'hub'],
    { ...baseEnv, ZCODE_REMOTE_HOME: home, ZCODE_HUB_URL: url, ZCODE_HUB_TOKEN: 'fixture-token' });
  let stdout = ''; child.stdout.on('data', chunk => { stdout += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, stdout);
  assert.deepEqual(requests.at(-1).body, { session_ids: ['sess_aaaaaaaa-1111', 'sess_bbbbbbbb-2222'], archived: false });
  assert.equal(JSON.parse(stdout).ok, true);
});

test('CLI wait：--operation/--timeout-ms 映射 zcode_wait；预算耗尽（working）不是失败退出码', { timeout: 10000 }, async t => {
  const home = await setup(t); const requests = [];
  const url = await server(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, method: req.method, body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/operations/wait'
      ? { ok: true, structured: true, status: 'working', wait_timed_out: true, elapsed_ms: 45000,
          operation: { operation_id: 'op_' + 'b'.repeat(24), session_id: 'sess_12345678' },
          message: '等待预算耗尽，执行仍在进行；用同一 operation_id 继续等待（不要重新发送任务）' }
      : { ok: true }));
  });
  const env = { ...baseEnv, ZCODE_REMOTE_HOME: home, ZCODE_HUB_URL: url, ZCODE_HUB_TOKEN: 'fixture-token' };
  const run = async args => {
    const { child, stderr } = cli(t, args, env);
    let stdout = ''; child.stdout.on('data', chunk => { stdout += chunk; });
    const [code] = await once(child, 'exit');
    return { code, stdout, stderr: stderr() };
  };
  const first = await run(['wait', '--operation', 'op_' + 'b'.repeat(24), '--timeout-ms', '1000', '--transport', 'hub']);
  assert.equal(first.code, 0, `wait 预算耗尽不是命令失败：${first.stdout} ${first.stderr}`);
  const value = JSON.parse(first.stdout);
  assert.equal(value.command, 'wait');
  assert.equal(value.status, 'working');
  assert.equal(value.wait_timed_out, true);
  // R16：预算被切成 ≤ slice 的分片循环——首片 ≈ 调用方预算，末片可能是耗尽前的毫秒尾巴
  const waitBodies = requests.filter(req => req.url === '/v1/operations/wait').map(req => req.body);
  assert.ok(waitBodies.length >= 1, '至少一个分片请求');
  assert.equal(waitBodies[0].operation_id, 'op_' + 'b'.repeat(24));
  assert.ok(waitBodies[0].timeout_ms > 900 && waitBodies[0].timeout_ms <= 1000,
    `首片预算应≈调用方预算：${waitBodies[0].timeout_ms}`);
  // 无效句柄形状：参数校验失败、退出码 1、不触网（R16 分片循环后请求数不恒为 1，对比前后计数）
  const waitCountBefore = requests.filter(req => req.url === '/v1/operations/wait').length;
  const bad = await run(['wait', '--operation', 'not-an-op', '--transport', 'hub']);
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /operation_id/);
  assert.equal(requests.filter(req => req.url === '/v1/operations/wait').length, waitCountBefore, '校验失败不触网');
});

test('CLI resolve：重复 --option 合并为 options；mcp / mcp-config 的 --device 生效', { timeout: 20000 }, async t => {
  const home = await setup(t); const requests = [];
  const url = await server(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/status' ? { ok: true, capabilities: { interactions: true, deviceSelection: true, stop: true, taskActions: true } } : { ok: true }));
  });
  const env = { ...baseEnv, ZCODE_REMOTE_HOME: home, ZCODE_HUB_URL: url, ZCODE_HUB_TOKEN: 'fixture-token' };
  // 假 hub 与用例同进程：必须异步等待子进程（spawnSync 会阻塞本进程事件循环，假 hub 永远无法应答）
  const run = async args => {
    const { child, stderr } = cli(t, args, env);
    let stdout = ''; child.stdout.on('data', chunk => { stdout += chunk; });
    const [code] = await once(child, 'exit');
    return { code, stdout, stderr: stderr() };
  };
  const interactions = () => requests.filter(row => row.url.endsWith('/interaction'));
  const resolve = await run(['resolve', '--session', 'sess_aaaaaaaa-1111', '--interaction', 'it-1', '--option', 'pg', '--option', 'no', '--transport', 'hub']);
  assert.equal(resolve.code, 0, resolve.stderr);
  assert.deepEqual(interactions().at(-1).body, { interaction_id: 'it-1', options: ['pg', 'no'] });
  const single = await run(['resolve', '--session', 'sess_aaaaaaaa-1111', '--interaction', 'it-1', '--option', 'pg', '--transport', 'hub']);
  assert.equal(single.code, 0, single.stderr);
  assert.deepEqual(interactions().at(-1).body, { interaction_id: 'it-1', option_id: 'pg' });

  // mcp --device：该进程的会话工具都带上此设备
  const { child, stderr } = cli(t, ['mcp','--profile','full', '--transport', 'hub', '--device', 'dev-x'], env);
  const call = rpc(child);
  await call('initialize', { protocolVersion: '2025-06-18' });
  const listed = await call('tools/call', { name: 'zcode_task_inspect', arguments: {view:'sessions',} });
  assert.equal(JSON.parse(listed.result.content[0].text).ok, true);
  assert.equal(requests.at(-1).url, '/v1/sessions?device=dev-x');
  child.stdin.end(); const [code] = await once(child, 'exit'); assert.equal(code, 0); assert.equal(stderr(), '');

  // mcp-config --device（R20-G）：--device 写进启动 args（真实生效）；env 只写 ZCODE_REMOTE_HOME
  const config = await run(['mcp-config', '--transport', 'hub', '--device', 'dev-x']);
  const configEntry = JSON.parse(config.stdout).mcpServers.zcode_bridge;
  assert.deepEqual(configEntry.args.slice(-2), ['--device', 'dev-x'], '--device 是启动 args 的真实一部分');
  assert.equal(configEntry.env.ZCODE_REMOTE_HOME, home, 'ZCODE_REMOTE_HOME 真实写入 env');
  assert.equal(configEntry.env.ZCODE_HUB_DEVICE, undefined, 'device 不再写进 env（避免与 args 双源）');
  assert.match((await run(['mcp-config', '--transport', 'hub', '--format', 'toml', '--device', 'dev-x'])).stdout, /"--device","dev-x"/);
  assert.equal((await run(['mcp-config', '--transport', 'hub', '--format', 'toml'])).stdout.includes('--device'), false);
});

test('P4 CLI：mcp-config --client --apply 真实进程写入 $HOME（备份路径回显、幂等重跑不写）；--client 预览不落盘', async () => {
  const { mkdtempSync, existsSync, readFileSync, rmSync } = fsSync;
  const home = mkdtempSync(path.join(os.tmpdir(), 'zcode-mcp-cli-'));
  try {
    // Windows 上 os.homedir() 取 USERPROFILE 而非 HOME：不一起覆盖就会读写开发者的真实 ~/.codex
    const env = { ...baseEnv, HOME: home, USERPROFILE: home, ZCODE_REMOTE_HOME: path.join(home, 'creds') };
    const preview = spawnSync(process.execPath, [bin, 'mcp-config', '--client', 'codex', '--transport', 'auto'], { encoding: 'utf8', env, timeout: 8000 });
    assert.equal(preview.status, 0, preview.stderr);
    const previewOut = JSON.parse(preview.stdout);
    assert.equal(previewOut.client, 'codex');
    assert.match(previewOut.file, /\.codex[/\\]config\.toml$/);
    assert.equal(previewOut.existed, false);
    assert.equal(existsSync(previewOut.file), false, '预览不写文件');
    assert.equal(previewOut.entry.command, process.execPath, '预览给出将要写入的条目');

    const applied = spawnSync(process.execPath, [bin, 'mcp-config', '--client', 'codex', '--apply', '--transport', 'auto'], { encoding: 'utf8', env, timeout: 30_000 });
    // Codex 随 --apply 安装本地插件，需要本机有 codex CLI；没有时配置照写、插件步骤报 codex-not-found
    const { codexCommand } = await import(new URL('../lib/integration/codex-plugin.mjs', import.meta.url));
    assert.equal(applied.status, codexCommand() ? 0 : 1, applied.stderr);
    const out = JSON.parse(applied.stdout);
    assert.equal(out.changed, true);
    assert.equal(out.backup, null, '新文件无备份');
    assert.match(readFileSync(out.file, 'utf8'), /tool_timeout_sec = 10860/, '三小时加一分钟收尾');

    assert.equal(codexCommand() ? out.plugin.ok : out.plugin.error, codexCommand() ? true : 'codex-not-found');
    const again = spawnSync(process.execPath, [bin, 'mcp-config', '--client', 'codex', '--apply', '--transport', 'auto'], { encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(JSON.parse(again.stdout).changed, false, '幂等：无变化不写');
    assert.equal(JSON.parse(again.stdout).plugin.changed, false, '重复 --apply 插件无变化');
    const bad = spawnSync(process.execPath, [bin, 'mcp-config', '--client', 'vscode', '--apply', '--transport', 'auto'], { encoding: 'utf8', env, timeout: 8000 });
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stderr).ok, false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('P6 pair：成功回执带 MCP 接入提示（agent 看到即执行）', { timeout: 15000 }, async t => {
  const requests = [];
  const url = await server(t, async (req, res) => {
    for await (const chunk of req) void chunk; // 排干请求体
    requests.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/admin/codex-token'
      ? { ok: true, token: 'codex-token-'.repeat(4) } : { ok: true }));
  });
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-pair-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...baseEnv, ZCODE_REMOTE_HOME: path.join(home, 'creds') };
  // 假 hub 与用例同进程：必须异步等待子进程（spawnSync 会阻塞本进程事件循环，假 hub 永远无法应答）
  const { child, stderr } = cli(t, ['pair', '--hub', url], env);
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stdin.end('a'.repeat(40)); // 管理 token 从标准输入读
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, stderr());
  assert.deepEqual(requests, ['/v1/admin/status', '/v1/admin/codex-token']);
  const out = JSON.parse(stdout);
  assert.equal(out.ok, true);
  assert.equal(out.codexTokenSaved, true);
  assert.match(out.hint, /mcp-config --client codex --apply/, '回执带接入命令');
  assert.match(out.hint, /codex \/ claude-code \/ cursor \/ gemini-cli/);
});

// F7（0.8.3）：upgrade --check 的 CLI 层端到端——临时 ZCODE_REMOTE_HOME + 本地假 hub，
// 真实拉起 node bin/zcode-remote.mjs upgrade --check（此前 --check 没登记进 parseArgs 报「未知选项」）。
test('F7 upgrade --check 端到端：pair 后 --check 报 local/hub/desktop/兼容性，未知选项不再出现', { timeout: 20000 }, async t => {
  const requests = [];
  const url = await server(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    requests.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/admin/codex-token') {
      res.end(JSON.stringify({ ok: true, token: 'codex-token-'.repeat(4) }));
    } else if (req.url === '/v1/admin/status') {
      res.end(JSON.stringify({ ok: true, hub: { version: '9.9.9' } // 与仓库版本无关：恒比本地新
        , targets: [{ upstream: { desktopAppVersion: '4.2.0' } }] }));
    } else {
      res.end(JSON.stringify({ ok: true })); // /healthz 等
    }
  });
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-upgrade-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...baseEnv, ZCODE_REMOTE_HOME: path.join(home, 'creds') };

  // 先 pair（写入 hub 配置），再 upgrade --check
  const pair = cli(t, ['pair', '--hub', url], env);
  let pairStdout = '';
  pair.child.stdout.on('data', chunk => { pairStdout += chunk; });
  pair.child.stdin.end('a'.repeat(40));
  const [pairCode] = await once(pair.child, 'exit');
  assert.equal(pairCode, 0, pair.stderr());
  assert.equal(JSON.parse(pairStdout).ok, true);

  const { child, stderr } = cli(t, ['upgrade', '--check'], env);
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, `--check 应成功（不再报未知选项）：${stderr()}`);
  const out = JSON.parse(stdout);
  assert.equal(out.command, 'upgrade');
  assert.equal(out.action, 'check');
  assert.equal(out.hub, '9.9.9');
  assert.equal(out.desktop, '4.2.0');
  assert.equal(out.compatibility, 'supported');
  assert.equal(out.updateAvailableReason, 'local-older', `假 hub（9.9.9）比本地（${out.local}）新：提示不要降级`);
  assert.deepEqual(requests.filter(u => u === '/healthz'), ['/healthz'], 'check 先做了目标校验');
});
