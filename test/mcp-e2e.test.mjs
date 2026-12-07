// S5：真实 stdio MCP 进程 + 受控 hub 端到端 —— tools/list 11 个，新工具逐个走通（codex token）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin/zcode-remote.mjs');

function mcpClient(child, timeoutMs = 45_000) {
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      let row; try { row = JSON.parse(line); } catch { continue; }
      const entry = pending.get(row.id);
      if (entry) { pending.delete(row.id); clearTimeout(entry.timer); entry.resolve(row); }
    }
  });
  return (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} 超时`)); }, timeoutMs);
    pending.set(id, { resolve, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n');
  });
}

test('stdio MCP e2e（受控 hub）：11 工具 + 交互/设备/停止/置顶/归档全走通', { timeout: 120_000 }, async t => {
  const stack = await startControlledStack({});
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-mcp-e2e-'));
  const child = spawn(process.execPath, [BIN, 'mcp', '--transport', 'hub'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ZCODE_REMOTE_HOME: home,
      ZCODE_HUB_URL: stack.baseUrl,
      ZCODE_HUB_TOKEN: stack.tokens.codex,
      ZCODE_TRANSPORT: '',
      ZCODE_HUB_DEVICE: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    child.stdin.end(); child.kill('SIGKILL');
    await rm(home, { recursive: true, force: true });
    await stack.stop();
  });
  const call = mcpClient(child);
  assert.equal((await call('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.version, '0.4.0');
  const tools = (await call('tools/list')).result.tools.map(tool => tool.name).sort();
  assert.deepEqual(tools, ['zcode_archive_sessions', 'zcode_create_session', 'zcode_list_devices', 'zcode_list_models',
    'zcode_list_sessions', 'zcode_pin_session', 'zcode_read_session', 'zcode_resolve_interaction',
    'zcode_send_message', 'zcode_status', 'zcode_stop_session']);
  const invoke = async (name, args) => {
    const row = await call('tools/call', { name, arguments: args });
    assert.ok(row.result, `${name} 无 result：${JSON.stringify(row).slice(0, 300)} ${stderr.slice(-300)}`);
    const value = JSON.parse(row.result.content[0].text);
    assert.equal(value.ok, true, `${name} 失败：${JSON.stringify(value).slice(0, 300)}`);
    return value;
  };

  // 设备列表：默认设备 is_default
  const devices = await invoke('zcode_list_devices', {});
  assert.ok(devices.devices.length >= 1);
  assert.equal(devices.devices.find(device => device.is_default).device_mid, stack.mid);

  // 交互：注入 pending → read include_state 读到 → resolve 作答 → 页面侧记录
  stack.state.setPhase('sess_fixture-a', 'running');
  stack.state.addInteraction('sess_fixture-a', {
    interactionId: 'it-e2e-1', kind: 'userInput', anchorRowId: null, createdAt: Date.now(),
    payload: { kind: 'userInput', prompt: 'QA_S5：是否继续？', freeText: false,
      options: [{ optionId: 'continue', label: '继续' }, { optionId: 'cancel', label: '取消' }] },
  });
  const read = await invoke('zcode_read_session', { session_id: 'sess_fixture-a', limit: 2, include_state: true });
  assert.equal(read.state.pending[0].interactionId, 'it-e2e-1');
  const resolved = await invoke('zcode_resolve_interaction', { session_id: 'sess_fixture-a', interaction_id: 'it-e2e-1', option_id: 'continue' });
  assert.equal(resolved.interactionId, 'it-e2e-1');
  assert.equal(stack.state.resolvedInteractions.at(-1).optionId, 'continue');

  // 停止：running → 落桌面
  const stopped = await invoke('zcode_stop_session', { session_id: 'sess_fixture-a' });
  assert.equal(stopped.executionId, 'fixture-exec-1');
  assert.equal(stack.state.commands.filter(envelope => envelope?.type === 'stop').length, 1);

  // 置顶 / 归档（官方 action 通道；受控夹具记录在 relay 内部 state）
  await invoke('zcode_pin_session', { session_id: 'sess_fixture-a', pinned: true });
  assert.equal(stack.relay.state.actionRequests.filter(row => row.kind === 'pin').at(-1).value, true);
  await invoke('zcode_archive_sessions', { session_ids: ['sess_fixture-a'], archived: true });
  assert.equal(stack.relay.state.actionRequests.filter(row => row.kind === 'archive').at(-1).value, true);

  child.stdin.end();
  await new Promise(resolve => child.once('exit', resolve));
});
