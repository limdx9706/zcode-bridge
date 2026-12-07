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
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['zcode_status', 'zcode_list_sessions', 'zcode_read_session', 'zcode_send_message', 'zcode_list_models', 'zcode_create_session', 'zcode_resolve_interaction', 'zcode_list_devices', 'zcode_stop_session', 'zcode_archive_sessions', 'zcode_pin_session'].sort());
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
