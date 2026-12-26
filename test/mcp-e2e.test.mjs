// S5+R20：真实 stdio MCP 进程 + 受控 hub 端到端 —— 全部工具逐个走通（codex token）；
// R20 select→list/read 与 rename 往返也经真实 stdio 进程验证（T14）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin/zcode-remote.mjs');

function mcpClient(child, timeoutMs = 45_000, { onNotification = null } = {}) {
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
      if (row.id === undefined || row.id === null) { onNotification?.(row); continue; } // 通知（无 id）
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

test('stdio MCP e2e（受控 hub）：任务、等待 + 交互/设备/停止/置顶/归档/select/rename/Goal 全走通', { timeout: 180_000 }, async t => {
  const stack = await startControlledStack({});
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-mcp-e2e-'));
  const child = spawn(process.execPath, [BIN, 'mcp','--profile','full', '--transport', 'hub'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ZCODE_REMOTE_HOME: home,
      ZCODE_HUB_URL: stack.baseUrl,
      ZCODE_HUB_TOKEN: stack.tokens.codex,
      ZCODE_CLIENT_TIMEOUT_MS:'10860000', ZCODE_TRANSPORT: '',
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
  const TASKS_EXT = 'io.modelcontextprotocol/tasks';
  const taskedNotifications = [];
  const call = mcpClient(child, 45_000, { onNotification: row => {
    if (row.method === 'notifications/progress') taskedNotifications.push(row);
  } });
  const tools = (await call('tools/list')).result.tools.map(tool => tool.name).sort();
  assert.ok(tools.includes('zcode_task_submit'));
  const stage={session_id:'sess_fixture-a',task_id:'E2E1',workspace:'/tmp/fixture-workspace',
    task:'QA_060',self_test:'verify',acceptance:'review response'};
  const invoke = async (name, args) => {
    const row = await call('tools/call', { name, arguments: args });
    assert.ok(row.result, `${name} 无 result：${JSON.stringify(row).slice(0, 300)} ${stderr.slice(-300)}`);
    const value = JSON.parse(row.result.content[0].text);
    assert.equal(value.ok, true, `${name} 失败：${JSON.stringify(value).slice(0, 300)}`);
    return value;
  };

  // 设备列表：默认设备 is_default
  const devices = await invoke('zcode_task_inspect', {view:'devices',});
  assert.ok(devices.devices.length >= 1);
  assert.equal(devices.devices.find(device => device.is_default).device_mid, stack.mid);

  // 长任务等待全链路（0.6.0，真实 stdio MCP → 真实 hub）：send(wait=0) → operation_id → zcode_wait 完成
  const sent = await invoke('zcode_task_submit',stage);
  assert.equal(sent.status,'completed'); assert.ok(sent.review_id);
  assert.match(sent.operation_id, /^op_[0-9a-f]{24}$/, `send 返回 op_ 句柄：${JSON.stringify(sent).slice(0, 200)}`);
  const waitRow = await call('tools/call', { name: 'zcode_task_inspect', arguments: {view:'wait',operation_id: sent.operation_id, timeout_ms: 20000 } });
  assert.ok(waitRow.result, `zcode_wait 无 result：${JSON.stringify(waitRow).slice(0, 300)}`);
  const waited = JSON.parse(waitRow.result.content[0].text);
  assert.equal(waited.status, 'completed', `等待未完成：${JSON.stringify(waited).slice(0, 200)}`);
  assert.equal(waited.wait_timed_out, false);
  assert.equal(waited.executor_claim?.text, '夹具回复：已收到并处理。');
  assert.equal(waitRow.result.structuredContent?.status, 'completed', '回执带 structuredContent（状态与正文同源）');
  const sendsTotal = stack.state.commands.filter(envelope => envelope?.type === 'sendText').length;
  const reWait = await call('tools/call', { name: 'zcode_task_inspect', arguments: {view:'wait',operation_id: sent.operation_id, timeout_ms: 2000 } });
  assert.equal(JSON.parse(reWait.result.content[0].text).status, 'completed');
  assert.equal(stack.state.commands.filter(envelope => envelope?.type === 'sendText').length, sendsTotal, '重复等待不重投');

  const status = await invoke('zcode_task_inspect', { view: 'status', task_id: stage.task_id });
  assert.equal(status.operation_id, sent.operation_id);
  assert.equal(status.contract, undefined);
  const open = await invoke('zcode_task_inspect', { view: 'list', q: 'e2e', open_only: true, session_id: stage.session_id });
  assert.deepEqual(open.tasks.map(t => t.task_id), [stage.task_id]);
  const inspection=await invoke('zcode_task_inspect',{task_id:'E2E1',view:'evidence'});
  assert.equal(inspection.status,'ready_for_review');
  const blocked=await call('tools/call',{name:'zcode_task_submit',arguments:{...stage,task_id:'E2E2'}});
  assert.equal(JSON.parse(blocked.result.content[0].text).error,'review-required');
  const accepted=await invoke('zcode_task_review',{task_id:'E2E1',decision:'accepted',review:'Verified the reply and single delivery.'});
  assert.equal(accepted.status,'accepted');
  // R29-4：对账工具走同一真实 stdio MCP → hub /reconcile 路由 → 服务只读对账
  const recRow = await call('tools/call', { name: 'zcode_task_inspect', arguments: {view:'reconcile', session_id: 'sess_fixture-a', command_id: '3f1c2a4e-5b6d-4a8c-9e0f-1a2b3c4d5e6f' } });
  assert.ok(recRow.result, `zcode_reconcile_send 无 result：${JSON.stringify(recRow).slice(0, 300)}`);
  const reconciled = JSON.parse(recRow.result.content[0].text);
  assert.equal(reconciled.ok, false, `未送出的 command_id 应判未送达：${JSON.stringify(reconciled).slice(0, 300)}`);
  assert.equal(reconciled.error, 'send-not-landed');

  // W07/W08 原生 Tasks 全链路（2026-07-28 握手 + 扩展声明）：tasked send → CreateTaskResult
  // → tasks/get 至 completed（内联 result）。走同一真实子进程与真实 hub。
  const tasksInit = await call('initialize', {
    protocolVersion: '2026-07-28',
    capabilities: { extensions: { [TASKS_EXT]: {} } },
    _meta: { [TASKS_EXT]: {} },
  });
  assert.deepEqual(tasksInit.result.capabilities.extensions[TASKS_EXT], {}, 'modern era 握手宣告 tasks 扩展');
  const tasked = await call('tools/call', {
    name:'zcode_task_submit',
    arguments:{...stage,task_id:'E2E2',depends_on:['E2E1']},
    _meta: { [TASKS_EXT]: {}, progressToken: 'tok-tasks-e2e' },
  });
  assert.equal(tasked.result.resultType, 'task', `应返回 CreateTaskResult：${JSON.stringify(tasked.result).slice(0, 200)}`);
  assert.equal(tasked.result.status, 'working');
  const taskId = tasked.result.taskId;
  const notifications = taskedNotifications;
  const getMeta = { [TASKS_EXT]: {} };
  let taskDone = null;
  for (let i = 0; i < 40; i += 1) {
    const got = await call('tasks/get', { taskId, _meta: getMeta });
    if (got.result.status === 'completed') { taskDone = got.result; break; }
    await new Promise(r => setTimeout(r, 250));
  }
  assert.equal(taskDone?.status, 'completed', `tasks/get 未到 completed：${JSON.stringify(taskDone).slice(0, 200)}`);
  assert.equal(taskDone.result.isError, false);
  const taskPayload = JSON.parse(taskDone.result.content[0].text);
  assert.equal(taskPayload.ok, true);
  assert.equal(taskPayload.reply.text, '夹具回复：已收到并处理。', '任务 result 带本次回复（引擎判据同源）');
  assert.equal(taskPayload.operation_id, taskId, 'taskId 即 operation_id（同一句柄两种协议面）');
  assert.ok(notifications.some(n => n.method === 'notifications/progress' && n.params.progressToken === 'tok-tasks-e2e'),
    '终态 notifications/progress 已推送（progressToken 回带）');
  assert.equal(notifications.filter(n => n.params.progressToken === 'tok-tasks-e2e').length, 1, '终态通知恰好一条（可恢复引用=taskId）');
  // 交互：注入 pending → read include_state 读到 → resolve 作答 → 页面侧记录
  stack.state.setPhase('sess_fixture-a', 'running');
  stack.state.addInteraction('sess_fixture-a', {
    interactionId: 'it-e2e-1', kind: 'userInput', anchorRowId: null, createdAt: Date.now(),
    payload: { kind: 'userInput', prompt: 'QA_S5：是否继续？', freeText: false,
      options: [{ optionId: 'continue', label: '继续' }, { optionId: 'cancel', label: '取消' }] },
  });
  const read = await invoke('zcode_task_inspect', {view:'history', session_id: 'sess_fixture-a', limit: 2, include_state: true });
  assert.equal(read.state.pending[0].interactionId, 'it-e2e-1');
  const resolved = await invoke('zcode_resolve_interaction', { session_id: 'sess_fixture-a', interaction_id: 'it-e2e-1', option_id: 'continue' });
  assert.equal(resolved.interactionId, 'it-e2e-1');
  assert.equal(stack.state.resolvedInteractions.at(-1).optionId, 'continue');

  // 表单类：选项外的答案是 isError 且不发命令；多选经真实 stdio 进程按官方形状落到桌面
  const raw = async (name, args) => {
    const row = await call('tools/call', { name, arguments: args });
    assert.ok(row.result, `${name} 无 result：${JSON.stringify(row).slice(0, 300)} ${stderr.slice(-300)}`);
    return { isError: row.result.isError === true, value: JSON.parse(row.result.content[0].text) };
  };
  stack.state.addInteraction('sess_fixture-a', {
    interactionId: 'it-e2e-2', kind: 'userInput', anchorRowId: null, createdAt: Date.now(),
    payload: { kind: 'userInput', prompt: 'QA_S5：多选', freeText: true, questions: [{ question: '启用哪些功能？', header: '功能', multiSelect: true,
      options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }] },
  });
  const outside = await raw('zcode_resolve_interaction', { session_id: 'sess_fixture-a', interaction_id: 'it-e2e-2', option_id: 'zzz' });
  assert.equal(outside.isError, true); assert.equal(outside.value.error, 'invalid-option');
  assert.deepEqual(outside.value.interaction.questions[0].options.map(option => option.value), ['a', 'b']);
  const multi = await raw('zcode_resolve_interaction', { session_id: 'sess_fixture-a', interaction_id: 'it-e2e-2', options: ['a', 'b'] });
  assert.equal(multi.isError, false); assert.equal(multi.value.ok, true);
  assert.deepEqual(stack.state.resolvedInteractions.at(-1).content, { answers: { '启用哪些功能？': 'a, b' }, answer_0: ['a', 'b'], answer: ['a', 'b'] });

  // 停止：running → 落桌面（交互用例已置 running）
  const stopped = await invoke('zcode_stop_session', { session_id: 'sess_fixture-a' });
  assert.equal(stopped.executionId, 'fixture-exec-1');

  assert.equal(stack.state.commands.filter(envelope => envelope?.type === 'stop').length, 1);

  // 置顶 / 归档（官方 action 通道；受控夹具记录在 relay 内部 state）
  await invoke('zcode_pin_session', { session_id: 'sess_fixture-a', pinned: true });
  assert.equal(stack.relay.state.actionRequests.filter(row => row.kind === 'pin').at(-1).value, true);
  await invoke('zcode_archive_sessions', { session_ids: ['sess_fixture-a'], archived: true });
  assert.equal(stack.relay.state.actionRequests.filter(row => row.kind === 'archive').at(-1).value, true);

  // R20：select → list/read 往返 + rename 往返（真实 stdio MCP → 真实 hub，不只测桥内函数）。
  // 先加一台第二设备，select 切过去后不带 device 的调用落到新默认。
  const second = await stack.addDevice({ sid: 'e2e-sid-2', mid: 'e2e-mid-2', name: 'e2e 第二台',
    workspacePath: '/tmp/fixture-e2e-2',
    workspaces: [{ workspacePath: '/tmp/fixture-e2e-2', label: 'e2e-2' }],
    channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: [
      { taskId: 'sess_e2e020001', title: 'e2e 第二台的任务', workspacePath: '/tmp/fixture-e2e-2', pinned: false, updatedAt: Date.now() },
    ] } }) });
  const selected = await invoke('zcode_select_device', { device: 'e2e-mid-2' });
  assert.equal(selected.scope, 'mcp-instance');
  assert.equal(selected.device.device_mid, 'e2e-mid-2');
  const afterSelect = await invoke('zcode_task_inspect', {view:'sessions', limit: 10 });
  assert.deepEqual(afterSelect.sessions.map(s => s.sessionId), ['sess_e2e020001'], 'select 后默认设备已是第二台');
  assert.equal(afterSelect.device.device_mid, 'e2e-mid-2');
  const readSecond = await invoke('zcode_task_inspect', {view:'history', session_id: 'sess_e2e020001', limit: 3 });
  assert.equal(readSecond.device.device_mid, 'e2e-mid-2');
  // rename 往返：设置 → 列表可见 → if_revision 冲突带当前值 → 清除回原名
  const renamed = await invoke('zcode_rename_device', { device: 'e2e-mid-2', name: 'e2e 别名机' });
  assert.equal(renamed.scope, 'hub');
  assert.equal(renamed.device.revision, 1);
  const listedAfterRename = await invoke('zcode_task_inspect', {view:'devices',});
  const aliasRow = listedAfterRename.devices.find(d => d.device_mid === 'e2e-mid-2');
  assert.deepEqual([aliasRow.alias, aliasRow.display_name], ['e2e 别名机', 'e2e 别名机']);
  const conflict = await raw('zcode_rename_device', { device: 'e2e-mid-2', name: 'x', if_revision: 0 });
  assert.equal(conflict.isError, true);
  assert.equal(conflict.value.error, 'metadata-conflict');
  assert.equal(conflict.value.current.revision, 1);
  const cleared = await invoke('zcode_rename_device', { device: 'e2e-mid-2', name: '' });
  assert.deepEqual([cleared.device.alias, cleared.device.display_name], [null, 'e2e 第二台']);
  assert.ok(second, '第二设备已加入受控栈');
  // select 回第一台（保持后续用例语义清晰；收尾前不留第二台默认）
  await invoke('zcode_select_device', { device: stack.mid });

  child.stdin.end();
  await new Promise(resolve => child.once('exit', resolve));
});
