#!/usr/bin/env node
// Codex 侧的 MCP 工具（stdio，无依赖）：把 hub 的 HTTP 接口包装成 Codex 可直接调用的工具。
// hub 地址与 Codex token 读自 ZCODE_REMOTE_HOME（默认 ~/.ydt/zcode-remote）下的 hub.json 与 codex-token，由 zcode-remote pair 写入。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME_DIR = process.env.ZCODE_REMOTE_HOME || path.join(os.homedir(), '.ydt', 'zcode-remote');
const readJson = file => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
const readToken = () => {
  try {
    return fs.readFileSync(path.join(HOME_DIR, 'codex-token'), 'utf8').trim();
  } catch {
    return null;
  }
};

const TOOLS = [
  {
    name: 'zcode_status',
    description: '检查 ZCode 桥接状态：服务器是否持有凭据、桌面端是否可连。不带任何密钥。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'zcode_list_sessions',
    description: '列出桌面 ZCode 的会话（可按工作区路径和标题关键字过滤），返回会话 ID、标题、工作区。拿到 ID 后用 zcode_read_session 读内容。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: '只列这个工作区路径下的会话；省略则列全部' },
        q: { type: 'string', description: '标题关键字（不区分大小写）' },
        limit: { type: 'integer', description: '最多返回条数，默认 50，最大 200' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_read_session',
    description: '读取 ZCode 某个会话最近的可见消息：用户与助手的正文、工具调用及状态、思考过程字数。会先唤醒闲置会话。',
    inputSchema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: { type: 'string', description: 'ZCode 会话 ID，形如 sess_xxxxxxxx-…' },
        limit: { type: 'integer', description: '返回最近多少条消息，默认 20，最大 200' },
        full: { type: 'boolean', description: 'true 时返回未压缩的原始消息（含工具输入输出），内容可能很大' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zcode_send_message',
    description: '把一条消息发进 ZCode 的已有对话（由桌面 ZCode 自己的运行时执行）。可选等待 ZCode 的回复。mode=send 需会话空闲；queue 排队；guide 在回合进行中插话。',
    inputSchema: {
      type: 'object',
      required: ['session_id', 'text'],
      properties: {
        session_id: { type: 'string', description: '目标 ZCode 会话 ID' },
        text: { type: 'string', description: '要发送的消息内容' },
        mode: { type: 'string', enum: ['send', 'queue', 'guide'], description: '投递方式，默认 send' },
        wait_seconds: { type: 'integer', description: '发送后最多等多少秒让 ZCode 回复，0 表示不等，最大 300' },
      },
      additionalProperties: false,
    },
  },
];

async function callHub(hub, token, method, pathname, body, timeoutMs) {
  const response = await fetch(hub.url + pathname, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

async function runTool(name, args) {
  const hub = readJson(path.join(HOME_DIR, 'hub.json'));
  const token = readToken();
  if (!hub?.url || !token) {
    return { isError: true, text: '尚未与 ZCode hub 配对：在 Mac 上执行 zcode-remote pair --hub <hub地址>（管理 token 从标准输入传入）。' };
  }
  const query = new URLSearchParams();
  if (args.workspace) query.set('workspace', String(args.workspace));
  if (args.q) query.set('q', String(args.q));
  if (args.limit) query.set('limit', String(args.limit));
  const suffix = query.toString() ? `?${query}` : '';
  let result;
  if (name === 'zcode_status') result = await callHub(hub, token, 'GET', '/v1/status', undefined, 20_000);
  else if (name === 'zcode_list_sessions') result = await callHub(hub, token, 'GET', `/v1/sessions${suffix}`, undefined, 90_000);
  else if (name === 'zcode_read_session') {
    result = await callHub(hub, token, 'POST', `/v1/sessions/${encodeURIComponent(args.session_id)}/history`, { limit: args.limit, full: args.full === true }, 120_000);
  } else if (name === 'zcode_send_message') {
    result = await callHub(hub, token, 'POST', `/v1/sessions/${encodeURIComponent(args.session_id)}/send`,
      { text: args.text, mode: args.mode, wait_seconds: args.wait_seconds }, 180_000 + Number(args.wait_seconds || 0) * 1000);
  } else {
    return { isError: true, text: `未知工具：${name}` };
  }
  // 上游登录失效时把处理办法直接告诉 Codex，让它转告用户。
  if (result.status === 401 && result.data?.error === 'upstream-login-required') {
    return { isError: true, text: `ZCode 桥接的智谱登录已失效。请在 Mac 上执行：zcode-remote login --push（会弹出浏览器让用户登录），完成后重试。` };
  }
  return { isError: result.status >= 400, text: JSON.stringify(result.data, null, 1) };
}

// ---------- MCP stdio：一行一条 JSON-RPC ----------
const write = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

async function handle(message) {
  if (message.method === 'initialize') {
    return { protocolVersion: SUPPORTED.includes(message.params?.protocolVersion) ? message.params.protocolVersion : '2024-11-05',
      capabilities: { tools: {} }, serverInfo: { name: 'zcode-bridge', version: '0.1.0' } };
  }
  if (message.method === 'ping') return {};
  if (message.method === 'tools/list') return { tools: TOOLS };
  // Codex Desktop 状态页会调这几个辅助方法；不答或答错形会被标成异常（WARN: Unexpected response type）。
  if (message.method === 'resources/list') return { resources: [] };
  if (message.method === 'resources/templates/list') return { resourceTemplates: [] };
  if (message.method === 'prompts/list') return { prompts: [] };
  if (message.method === 'tools/call') {
    const { name, arguments: args = {} } = message.params || {};
    try {
      const outcome = await runTool(name, args);
      return { content: [{ type: 'text', text: outcome.text }], ...(outcome.isError ? { isError: true } : {}) };
    } catch (error) {
      return { content: [{ type: 'text', text: `调用 hub 失败：${String(error?.message || error)}` }], isError: true };
    }
  }
  return undefined; // 通知或未知方法：不应答
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', async chunk => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id === undefined) continue; // 通知
    try {
      const result = await handle(message);
      if (message.method?.startsWith('notifications/')) continue;
      write({ jsonrpc: '2.0', id: message.id, result: result ?? {} });
    } catch (error) {
      write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error?.message || error) } });
    }
  }
});
