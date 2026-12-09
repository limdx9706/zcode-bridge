// P4：把本 MCP 写进常见客户端配置——`mcp-config --client <name> --apply`。
// 原则：只增不删（只更新本工具字段 command/args/超时，保留用户其他配置与注释）；写前备份
// `<file>.bak-<时间戳>`；原子写（tmp+rename）；幂等（无变化不写、不产生新备份）。
// TOML（codex）走文本级编辑以保留注释；JSON 客户端保留对象里的其他键。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const CLIENTS = ['codex', 'claude-code', 'cursor', 'gemini-cli'];
const SERVER_KEY = 'zcode_bridge';
// 随 MCP 一起安装的 skill（教 agent 何时用、怎么组合 send→wait；工具描述只管参数）。
// 各客户端的 skill 目录：Codex 与 Claude Code 都从 ~/.codex/skills 或 ~/.claude/skills 发现。
export const SKILL_NAME = 'zcode-bridge';
const skillDirOf = (client, homeDir) => client === 'claude-code'
  ? path.join(homeDir, '.claude', 'skills', SKILL_NAME)
  : path.join(homeDir, '.codex', 'skills', SKILL_NAME);

/** 安装 skill（幂等：内容相同不写）。sourceDir 是仓库内的 skills/zcode-bridge。 */
export function installSkill({ client, sourceDir, homeDir = os.homedir() }) {
  const target = skillDirOf(client, homeDir);
  const src = path.join(sourceDir, 'SKILL.md');
  const dst = path.join(target, 'SKILL.md');
  const content = fs.readFileSync(src, 'utf8');
  const existed = fs.existsSync(dst);
  if (existed && fs.readFileSync(dst, 'utf8') === content) {
    return { ok: true, client, dir: target, changed: false };
  }
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(dst, content);
  return { ok: true, client, dir: target, changed: true, existed };
}

/** 各客户端的目标文件与本工具字段形状（timeoutMs 与 P1 等待上限同源；codex 单位是秒）。 */
export const clientSpecs = ({ timeoutMs, homeDir = os.homedir() } = {}) => ({
  codex: { file: path.join(homeDir, '.codex', 'config.toml'), format: 'toml',
    timeoutField: 'tool_timeout_sec', timeoutValue: Math.ceil(timeoutMs / 1000) },
  'claude-code': { file: path.join(homeDir, '.claude.json'), format: 'json',
    timeoutField: 'timeout', timeoutValue: timeoutMs },
  cursor: { file: path.join(homeDir, '.cursor', 'mcp.json'), format: 'json', timeoutField: null },
  'gemini-cli': { file: path.join(homeDir, '.gemini', 'settings.json'), format: 'json',
    timeoutField: 'timeout', timeoutValue: timeoutMs },
});

/** 本工具要写入的 server 条目（我们的字段在前，用户附加键跟随保留）。 */
const entryOf = (previous, { command, args, timeoutField, timeoutValue }) => {
  const rest = { ...(previous ?? {}) };
  for (const key of ['command', 'args', ...(timeoutField ? [timeoutField] : [])]) delete rest[key];
  return { command, args, ...(timeoutField ? { [timeoutField]: timeoutValue } : {}), ...rest };
};

const applyJson = (original, fields) => {
  let root = {};
  if (original.trim()) {
    try { root = JSON.parse(original); } catch {
      throw Object.assign(new Error('现有配置不是合法 JSON；不自动改写，请先手工修复'), { code: 'invalid-config' });
    }
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
      throw Object.assign(new Error('现有配置顶层不是 JSON 对象；不自动改写'), { code: 'invalid-config' });
    }
  }
  const container = (root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers))
    ? root.mcpServers : (root.mcpServers = {});
  const previous = (container[SERVER_KEY] && typeof container[SERVER_KEY] === 'object' && !Array.isArray(container[SERVER_KEY]))
    ? container[SERVER_KEY] : null;
  const entry = entryOf(previous, fields);
  const updatedKeys = previous
    ? Object.keys(entry).filter(key => JSON.stringify(previous[key]) !== JSON.stringify(entry[key]))
    : Object.keys(entry);
  const changed = !previous || updatedKeys.length > 0;
  container[SERVER_KEY] = entry;
  return { text: `${JSON.stringify(root, null, 2)}\n`, changed, updatedKeys, entry };
};

const TOML_HEADER = '[mcp_servers.zcode_bridge]';
const TOML_KEY_LINE = /^(command|args|tool_timeout_sec)\s*=\s*(.*)$/;

/** TOML 文本级编辑：段存在则只替换本工具键行（其余行与注释原样保留），不存在则末尾追加段。 */
const applyToml = (original, fields) => {
  const lines = original.length ? original.split('\n') : [];
  const ours = {
    command: `command = ${JSON.stringify(fields.command)}`,
    args: `args = ${JSON.stringify(fields.args)}`,
    ...(fields.timeoutField ? { [fields.timeoutField]: `${fields.timeoutField} = ${fields.timeoutValue}` } : {}),
  };
  const headerIndex = lines.findIndex(line => {
    const trimmed = line.trim();
    return trimmed === TOML_HEADER || trimmed === '[mcp_servers."zcode_bridge"]';
  });
  const wantedKeys = Object.keys(ours);
  if (headerIndex < 0) {
    const out = [...lines];
    while (out.length && out.at(-1).trim() === '') out.pop(); // 追加前去掉尾部空行
    if (out.length) out.push('');
    out.push(TOML_HEADER, ...wantedKeys.map(key => ours[key]));
    return { text: `${out.join('\n')}\n`, changed: true, updatedKeys: wantedKeys,
      entry: { command: fields.command, args: fields.args,
        ...(fields.timeoutField ? { [fields.timeoutField]: fields.timeoutValue } : {}) } };
  }
  // 段范围：头之后到下一个顶层表头（[ 开头，含 [mcp_servers.zcode_bridge.env] 子表）
  let end = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i])) { end = i; break; }
  }
  const originalValues = {};
  const body = lines.slice(headerIndex + 1, end).map(line => {
    const match = line.match(TOML_KEY_LINE);
    if (!match || originalValues[match[1]] !== undefined) return line;
    originalValues[match[1]] = match[2].trim();
    return ours[match[1]] ?? line;
  });
  const missing = wantedKeys.filter(key => originalValues[key] === undefined);
  const outBody = missing.length ? [...missing.map(key => ours[key]), ...body] : body;
  const updatedKeys = wantedKeys.filter(key =>
    originalValues[key] === undefined ||
    originalValues[key] !== ours[key].slice(ours[key].indexOf('=') + 1).trim());
  const text = [...lines.slice(0, headerIndex + 1), ...outBody, ...lines.slice(end)].join('\n');
  return { text, changed: text !== original, updatedKeys,
    entry: { command: fields.command, args: fields.args,
      ...(fields.timeoutField ? { [fields.timeoutField]: fields.timeoutValue } : {}) } };
};

/** 只读预览：不写文件，返回目标文件与将要写入的条目。 */
export function previewMcpConfig({ client, command, args, timeoutMs, homeDir } = {}) {
  const spec = clientSpecs({ timeoutMs, homeDir })[client];
  if (!spec) throw Object.assign(new Error(`未知客户端：${client}；可选：${CLIENTS.join(' / ')}`), { code: 'invalid-arguments' });
  const existed = fs.existsSync(spec.file);
  const original = existed ? fs.readFileSync(spec.file, 'utf8') : '';
  const apply = spec.format === 'json' ? applyJson : applyToml;
  const { entry } = apply(original, { command, args, timeoutField: spec.timeoutField, timeoutValue: spec.timeoutValue });
  return { ok: true, client, file: spec.file, format: spec.format, existed, entry };
}

/** 应用写入。返回 { ok, client, file, changed, updatedKeys, backup, existed, entry }。 */
export function applyMcpConfig({ client, command, args, timeoutMs, homeDir } = {}) {
  const spec = clientSpecs({ timeoutMs, homeDir })[client];
  if (!spec) throw Object.assign(new Error(`未知客户端：${client}；可选：${CLIENTS.join(' / ')}`), { code: 'invalid-arguments' });
  const { file, format, timeoutField, timeoutValue } = spec;
  const existed = fs.existsSync(file);
  const original = existed ? fs.readFileSync(file, 'utf8') : '';
  const apply = format === 'json' ? applyJson : applyToml;
  const { text, changed, updatedKeys, entry } = apply(original,
    { command, args, timeoutField, timeoutValue });
  if (!changed) return { ok: true, client, file, changed: false, updatedKeys: [], backup: null, existed, entry };
  const backup = existed ? `${file}.bak-${new Date().toISOString().replace(/[-:.]/g, '')}` : null;
  if (backup) fs.writeFileSync(backup, original);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return { ok: true, client, file, changed: true, updatedKeys, backup, existed, entry };
}
