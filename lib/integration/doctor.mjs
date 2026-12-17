// P5：doctor 的只读自检。配置比对只读，握手只启动本模块推导出的 Bridge 进程——
// 绝不执行配置里的 command/args（那是不可信输入）；无法从 stdio 验证的能力显式标未知。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readMcpEntry, clientSpecs, skillDirOf, skillFiles, sameFileBytes } from '../mcp-config.mjs';
import { checkCodexPlugin } from './codex-plugin.mjs';
import { TASKS_EXTENSION_ID } from '../../mcp/tasks-2663.mjs';

const SKILL_CLIENTS = new Set(['claude-code', 'opencode']);
const PROTOCOL_VERSION = '2026-07-28';

const managedOf = (client, entry) => {
  if (!entry || typeof entry !== 'object') return null;
  const opencode = client === 'opencode';
  const env = entry.env ?? entry.environment;
  return {
    command: opencode ? (Array.isArray(entry.command) ? entry.command : null) : entry.command ?? null,
    args: opencode ? (Array.isArray(entry.command) ? entry.command.slice(1) : null) : entry.args ?? null,
    timeout: client === 'codex' ? entry.tool_timeout_sec ?? null
      : opencode ? (entry.timeout && typeof entry.timeout === 'object' ? entry.timeout.execution ?? null : entry.timeout ?? null)
        : entry.timeout ?? null,
    env: env && typeof env === 'object' ? Object.fromEntries(['ZCODE_REMOTE_HOME']
      .filter(key => env[key] !== undefined).map(key => [key, env[key]])) : null,
    type: opencode ? entry.type ?? null : undefined,
    disabled: entry.disabled === true,
  };
};

/** 预期条目由安装参数推导（与 setup 同一份 command/args/env/预算），不是从配置里猜。 */
export const expectedOf = ({ client, command, args, timeoutMs, env }) => {
  const opencode = client === 'opencode';
  return {
    command: opencode ? [command, ...args] : command,
    args,
    timeout: client === 'codex' ? Math.ceil(timeoutMs / 1000) : timeoutMs,
    env: Object.fromEntries(['ZCODE_REMOTE_HOME'].filter(key => env?.[key] !== undefined).map(key => [key, env[key]])),
    type: opencode ? 'local' : undefined,
    disabled: false,
  };
};

/** 实际配置与预期条目比对：只核对本工具管理的字段，用户的其他键不算偏差。 */
export function checkConfig({ client, command, args, timeoutMs, env, homeDir = os.homedir() } = {}) {
  const spec = clientSpecs({ timeoutMs, homeDir })[client];
  if (!spec) throw Object.assign(new Error(`未知客户端：${client}`), { code: 'invalid-arguments' });
  const read = readMcpEntry({ client, homeDir });
  if (!read.ok) return { ok: false, client, file: read.file ?? spec.file, exists: read.exists,
    entry: null, differences: [], error: read.error };
  if (!read.exists || !read.entry) return { ok: false, client, file: spec.file, exists: read.exists,
    entry: null, differences: ['missing'], hint: `先运行 setup --client ${client} 安装` };
  const expected = expectedOf({ client, command, args, timeoutMs, env });
  const actual = managedOf(client, read.entry);
  const differences = ['command', 'args', 'timeout', 'env', 'type', 'disabled']
    .filter(key => !(key==='timeout' && Number.isSafeInteger(actual.timeout) && expected.timeout && actual.timeout>=expected.timeout))
    .filter(key => JSON.stringify(actual[key]) !== JSON.stringify(expected[key]));
  return { ok: differences.length === 0, client, file: spec.file, exists: true, expected, actual, differences };
}

/** Codex 以外的客户端：Skill 全部文件逐字节比对：SKILL.md + references/*.md + agents/assets，不执行其中任何指令。 */
export function checkSkill({ client, sourceDir, homeDir = os.homedir() } = {}) {
  if (!SKILL_CLIENTS.has(client)) return { ok: true, client, supported: false, status: 'unknown', dir: null, files: [],
    hint: '该客户端没有统一的 Skill 目录；Skill 引用无法自动验证，需按客户端文档自行放置' };
  const dir = skillDirOf(client, homeDir);
  const files = skillFiles(sourceDir).map(file => {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) return { file, target, status: 'missing' };
    const status = sameFileBytes(target, path.join(sourceDir, file)) ? 'ok' : 'mismatch';
    return { file, target, status };
  });
  return { ok: files.every(item => item.status === 'ok'), client, supported: true, dir, files,
    missing: files.filter(item => item.status === 'missing').map(item => item.file),
    mismatched: files.filter(item => item.status === 'mismatch').map(item => item.file) };
}

const budgetFrom = env => {
  const raw = Number(env?.ZCODE_WAIT_MAX_MS);
  return Number.isInteger(raw) && raw >= 250 ? raw : 3 * 60 * 60_000;
};

/** 真实 stdio 握手：spawn 自己的 Bridge（command/args 来自安装参数），只发 initialize + tools/list。 */
export function probeMcp({ command, args, timeoutMs = 10_000, spawnImpl = spawn, env = process.env } = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let poll = null;
    const responses = new Map();
    // 只继承运行环境的非凭据部分：即使配置里写了别的命令，也不会在这里被执行。
    const childEnv = { ...env, ZCODE_TRANSPORT: '', ZCODE_HUB_URL: '', ZCODE_HUB_TOKEN: '', ZCODE_HUB_ADMIN_TOKEN: '' };
    let child;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      try { child.stdin.end(); } catch { /* 已关闭 */ }
      if (!child.killed) { try { child.kill(); } catch { /* 已退出 */ } }
      resolve(result);
    };
    const report = () => {
      const init = responses.get(1)?.result;
      const list = responses.get(2)?.result;
      const tools = Array.isArray(list?.tools) ? list.tools.map(tool => tool.name) : [];
      const extensions = init?.capabilities?.extensions ?? {};
      const result = {
        ok: Boolean(init && list && tools.length > 0),
        version: init?.serverInfo?.version ?? 'unknown',
        protocolVersion: init?.protocolVersion ?? 'unknown',
        instructions: typeof init?.instructions === 'string' ? init.instructions : 'unknown',
        tools, toolCount: tools.length,
        capabilities: { tools: Boolean(init?.capabilities?.tools), tasks: Object.hasOwn(extensions, TASKS_EXTENSION_ID) },
        unknownCapabilities: ['upstream-connection', 'desktop-version', 'hub-version'],
        waitBudgetMs: budgetFrom(env),
        waitBudgetSource: env?.ZCODE_WAIT_MAX_MS ? 'ZCODE_WAIT_MAX_MS' : 'default',
      };
      if (!result.ok) result.error = 'incomplete-handshake';
      if (stderr.trim()) result.stderr = stderr.slice(0, 500);
      return result;
    };
    let timer;
    try {
      child = spawnImpl(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv });
    } catch (error) {
      resolve({ ok: false, error: 'spawn-failed', message: String(error?.message ?? error) });
      return;
    }
    timer = setTimeout(() => finish({ ok: false, error: 'timeout', message: `stdio 握手超过 ${timeoutMs}ms` }), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      let index;
      while ((index = stdout.indexOf('\n')) >= 0) {
        const line = stdout.slice(0, index);
        stdout = stdout.slice(index + 1);
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line);
          if (message.id !== undefined) responses.set(message.id, message);
        } catch { /* 忽略非 JSON 行 */ }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', () => { /* Bridge 提前关闭 stdin：由 exit/超时分支汇报 */ });
    child.on('error', error => finish({ ok: false, error: 'spawn-failed', message: String(error?.message ?? error) }));
    child.on('exit', (code, signal) => {
      if (!responses.has(1) || !responses.has(2)) finish({ ok: false, error: 'early-exit',
        message: `Bridge 提前退出 code=${code} signal=${signal}${stderr.trim() ? `：${stderr.slice(0, 500)}` : ''}` });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION,
        capabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } },
        clientInfo: { name: 'zcode-bridge-doctor', version: '1' } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    poll = setInterval(() => { if (responses.has(1) && responses.has(2)) finish(report()); }, 20);
  });
}

/** 单客户端自检：配置 + 插件/Skill + 真实握手三项独立呈现，任一失败即整体失败。 */
export async function checkClient({ client, command, args, timeoutMs, env, sourceDir,
  homeDir = os.homedir(), spawnImpl = spawn } = {}) {
  const config = checkConfig({ client, command, args, timeoutMs, env, homeDir });
  const extra = client === 'codex' ? { plugin: checkCodexPlugin({ sourceDir, homeDir }) }
    : { skill: checkSkill({ client, sourceDir, homeDir }) };
  const mcp = await probeMcp({ command, args, env, spawnImpl });
  return { client, ok: config.ok && extra.plugin?.ok !== false && extra.skill?.ok !== false && mcp.ok, config, ...extra, mcp };
}
