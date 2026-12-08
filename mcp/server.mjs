#!/usr/bin/env node
// 标准 stdio MCP 外壳。业务经统一桥接入口；帮助/导入不启动 stdin 监听。
import { pathToFileURL } from 'node:url';
import { createBridge, validateTool } from '../lib/bridge.mjs';
import { TOOLS } from './tools.mjs';

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

export function createRpcHandler(bridge) {
  return async message => {
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' ||
        typeof message.method !== 'string' || message.id !== undefined && message.id !== null &&
        !['string', 'number'].includes(typeof message.id)) return rpcError(null, -32600, 'Invalid Request');
    if (message.id === undefined) return null;
    const { id, method, params } = message;
    let result;
    if (method === 'initialize') result = { protocolVersion: SUPPORTED.includes(params?.protocolVersion) ? params.protocolVersion : SUPPORTED[0],
      capabilities: { tools: {} }, serverInfo: { name: 'zcode-bridge', version: '0.6.0' } };
    else if (method === 'ping') result = {};
    else if (method === 'tools/list') result = { tools: TOOLS };
    else if (method === 'resources/list') result = { resources: [] };
    else if (method === 'resources/templates/list') result = { resourceTemplates: [] };
    else if (method === 'prompts/list') result = { prompts: [] };
    else if (method === 'tools/call') {
      try { validateTool(params?.name, params?.arguments); }
      catch (error) { return rpcError(id, -32602, error.message); }
      try {
        const outcome = await bridge.call(params.name, params.arguments);
        // 等待类回执带 structuredContent（2025-06-18 起协议字段；旧版本客户端忽略未知字段不受影响），
        // content 保留完整 JSON 文本保证旧客户端可读
        const { structured, ...rest } = outcome ?? {};
        result = { content: [{ type: 'text', text: JSON.stringify(outcome, null, 1) }],
          ...(outcome.ok === false ? { isError: true } : {}),
          ...(structured === true ? { structuredContent: rest } : {}) };
      } catch (error) { result = { content: [{ type: 'text', text: String(error?.message || error) }], isError: true }; }
    } else return rpcError(id, -32601, `Method not found: ${method}`);
    return { jsonrpc: '2.0', id, result };
  };
}

export function startMcpServer({ bridge = createBridge(), input = process.stdin, output = process.stdout, maxLine = 1024 * 1024 } = {}) {
  const handle = createRpcHandler(bridge);
  let buffer = '';
  let oversized = false;
  let closed = false;
  const write = message => { if (message && !closed) output.write(`${JSON.stringify(message)}\n`); };
  const line = text => {
    if (!text.trim()) return;
    let message;
    try { message = JSON.parse(text); } catch { write(rpcError(null, -32700, 'Parse error')); return; }
    void handle(message).then(write, () => write(rpcError(message?.id ?? null, -32603, 'Internal error')));
  };
  input.setEncoding('utf8');
  input.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const text = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (oversized || text.length > maxLine) {
        if (!oversized) write(rpcError(null, -32600, 'Request too large'));
        oversized = false;
      } else line(text);
    }
    if (buffer.length > maxLine) {
      if (!oversized) write(rpcError(null, -32600, 'Request too large'));
      oversized = true;
      buffer = '';
    }
  });
  const close = () => { if (!closed) { closed = true; buffer = ''; bridge.close(); } };
  input.once('end', close);
  input.once('error', close);
  output.once('error', close);
  return { close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write('用法：node mcp/server.mjs [--transport auto|direct|hub]\n或 zcode-bridge mcp [--transport auto|direct|hub]\n');
  } else if (args.length && (args.length !== 2 || args[0] !== '--transport' || !['auto', 'direct', 'hub'].includes(args[1]))) {
    process.stderr.write('无效参数；使用 --help 查看用法\n'); process.exitCode = 1;
  } else {
    const bridge = createBridge({ transport: args[1] });
    try { bridge.selectedTransport(); startMcpServer({ bridge }); }
    catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
  }
}
