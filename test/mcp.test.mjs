import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createRpcHandler, startMcpServer } from '../mcp/server.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const request = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });

test('MCP：握手、工具清单与Codex辅助方法均有合法响应', async () => {
  const handle = createRpcHandler({ call: async () => ({ ok: true }) });
  for (const protocolVersion of ['2025-06-18', '2025-03-26', '2024-11-05']) {
    const result = await handle(request('initialize', { protocolVersion }));
    assert.equal(result.result.protocolVersion, protocolVersion);
    assert.equal(result.result.serverInfo.name, 'zcode-bridge');
  }
  const tools = (await handle(request('tools/list'))).result.tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['zcode_status', 'zcode_list_sessions', 'zcode_read_session', 'zcode_send_message', 'zcode_list_models', 'zcode_create_session', 'zcode_resolve_interaction', 'zcode_list_devices', 'zcode_stop_session', 'zcode_archive_sessions', 'zcode_pin_session', 'zcode_wait', 'zcode_hub_update', 'zcode_rename_device', 'zcode_select_device', 'zcode_takeover_full_access', 'zcode_reconcile_send', 'zcode_goal_get', 'zcode_goal_set', 'zcode_goal_pause', 'zcode_goal_resume', 'zcode_goal_clear'].sort());
  const wait = tools.find(tool => tool.name === 'zcode_wait');
  assert.equal(wait.annotations?.readOnlyHint, true, 'zcode_wait 声明只读（W06）');
  assert.match(wait.description, /operation_id/);
  assert.match(wait.description, /不要用重复发送|绝不重新发送/);
  // P7：等待语义写进工具描述——agent 读描述就知道单次挂满全程、续等、禁止 sleep 轮询
  assert.match(wait.description, /3 小时/, '写明单次默认挂到终态或 3 小时上限');
  assert.match(wait.description, /同一 operation_id 续等/);
  assert.match(wait.description, /sleep \+ zcode_read_session 轮询/, '明确禁止 sleep+读会话轮询');
  const send = tools.find(tool => tool.name === 'zcode_send_message');
  assert.match(send.description, /wait_seconds: 0 \+ zcode_wait\(operation_id\)/, 'send 描述引导 wait 0 + zcode_wait');
  assert.match(send.description, /3 小时/);
  for (const [method, key] of [['resources/list', 'resources'], ['resources/templates/list', 'resourceTemplates'], ['prompts/list', 'prompts']]) {
    assert.deepEqual((await handle(request(method))).result, { [key]: [] });
  }
});

test('MCP：未知方法/无效请求/工具参数清晰报错；通知不响应、不投递', async () => {
  let called = 0;
  const handle = createRpcHandler({ call: async () => { called++; return { ok: true }; } });
  assert.equal((await handle(request('unknown'))).error.code, -32601);
  assert.equal((await handle([])).error.code, -32600);
  assert.equal((await handle(request('tools/call', { name: 'zcode_read_session', arguments: {} }))).error.code, -32602);
  assert.equal((await handle(request('tools/call', { name: 'zcode_status', arguments: null }))).error.code, -32602);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'zcode_send_message' } }), null);
  assert.equal(called, 0);
});

test('MCP：业务失败标为isError，成功保留原JSON内容', async () => {
  for (const ok of [true, false]) {
    const handle = createRpcHandler({ call: async () => ({ ok, sessions: [] }) });
    const result = (await handle(request('tools/call', { name: 'zcode_list_sessions' }))).result;
    assert.equal(Boolean(result.isError), !ok);
    assert.deepEqual(JSON.parse(result.content[0].text), { ok, sessions: [] });
  }
});

test('MCP：等待回执带 structuredContent（等待状态与执行状态区分）；普通工具不附带', async () => {
  const outcome = { ok: true, structured: true, status: 'working', wait_timed_out: true,
    operation: { operation_id: 'op_' + 'a'.repeat(24), session_id: 'sess_1' }, message: '预算耗尽可续等' };
  const handle = createRpcHandler({ call: async () => outcome });
  const result = (await handle(request('tools/call', { name: 'zcode_wait', arguments: { operation_id: 'op_' + 'a'.repeat(24) } }))).result;
  assert.equal(result.isError, undefined, '等待预算耗尽不是工具错误');
  assert.equal(result.structuredContent.status, 'working');
  assert.equal(result.structuredContent.wait_timed_out, true);
  assert.equal(result.structuredContent.structured, undefined, '内部标记不外泄');
  const plain = (await createRpcHandler({ call: async () => ({ ok: true, sessions: [] }) })(request('tools/call', { name: 'zcode_list_sessions' }))).result;
  assert.equal(plain.structuredContent, undefined, '非等待工具不附带 structuredContent');
});

test('stdio：分片/CRLF、坏JSON、超长行后恢复；stdin关闭释放连接', async () => {
  const input = new PassThrough(); const output = new PassThrough();
  let text = ''; let closed = 0;
  output.on('data', chunk => { text += chunk; });
  startMcpServer({ input, output, bridge: { call: async () => ({ ok: true }), close: () => closed++ }, maxLine: 256 });
  input.write('{bad json}\n');
  const line = JSON.stringify(request('ping', undefined, 'fragmented'));
  input.write(line.slice(0, 15)); input.write(line.slice(15) + '\r\n');
  input.write('x'.repeat(300)); input.write('end\n'); input.write(JSON.stringify(request('ping', undefined, 'recovered')) + '\n');
  await tick();
  const responses = text.trim().split('\n').map(row => JSON.parse(row));
  assert.equal(responses[0].error.code, -32700);
  assert.equal(responses.filter(row => row.error?.code === -32600).length, 1);
  assert.ok(responses.some(row => row.id === 'fragmented' && row.result));
  assert.ok(responses.some(row => row.id === 'recovered' && row.result));
  input.end(); await tick(); assert.equal(closed, 1);
});
