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
  const files = ['SKILL.md'];
  const refs = path.join(sourceDir,'references');
  if (fs.existsSync(refs)) for (const file of fs.readdirSync(refs)) {
    if (file.endsWith('.md')) files.push(path.join('references',file));
  }
  const existed = fs.existsSync(path.join(target,'SKILL.md'));
  const changes = files.map(file => [path.join(target,file), fs.readFileSync(path.join(sourceDir,file),'utf8')])
    .filter(([dst,content]) => !fs.existsSync(dst) || fs.readFileSync(dst,'utf8') !== content);
  for (const [dst,content] of changes) {
    fs.mkdirSync(path.dirname(dst), { recursive:true });
    if (fs.existsSync(dst)) fs.copyFileSync(dst, dst+'.bak-'+Date.now());
    const tmp = dst + '.' + randomBytes(8).toString('hex');
    fs.writeFileSync(tmp,content,{flag:'wx'});
    fs.renameSync(tmp,dst);
  }
  return { ok:true, client, dir:target, changed:changes.length>0, existed };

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

/** 本工具要写入的 server 条目（我们的字段在前，用户附加键跟随保留）。
 *  R20-G：device 进 args（启动参数，预览/apply 一致）；env 真实写入（ZCODE_REMOTE_HOME 等，
 *  保留用户已有 env 键——只增不删）。 */
const entryOf = (previous, { command, args, timeoutField, timeoutValue, env }) => {
  const rest = { ...(previous ?? {}) };
  for (const key of ['command', 'args', 'env', ...(timeoutField ? [timeoutField] : [])]) delete rest[key];
  const mergedEnv = { ...(previous?.env && typeof previous.env === 'object' && !Array.isArray(previous.env) ? previous.env : {}), ...(env ?? {}) };
  return { command, args, ...(timeoutField ? { [timeoutField]: timeoutValue } : {}),
    ...(Object.keys(mergedEnv).length ? { env: mergedEnv } : {}), ...rest };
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
// 行尾的 \r（文件按 \n 切分后留在行内）：`.` 不匹配 \r，正则要显式收尾；替换行时原样带回，
// 否则 CRLF 文件里的键行匹配不上——旧键行留着、新键行插到前面，键重复，TOML 非法。
const EOL_OF = line => (line.endsWith('\r') ? '\r' : '');
const TOML_KEY_LINE = /^(command|args|tool_timeout_sec|env)\s*=\s*([^\r]*)\r?$/;
const ENV_HEADER_RE = /^\s*\[mcp_servers\.(?:"zcode_bridge"|zcode_bridge)\.env\]\r?$/;
const INVALID_CONFIG = message =>
  Object.assign(new Error(`${message}；不自动改写，请先手工修复`), { code: 'invalid-config' });
const QUOTED = '"((?:[^"\\\\]|\\\\.)*)"';
const unquote = (quoted, raw) => {
  if (!quoted) return raw;
  try { return JSON.parse(`"${quoted}"`); } catch { return raw; }
};

/** inline 表按顶层逗号拆成一段段（引号内、[] / {} 内的逗号不算）。 */
const splitInline = body => {
  const items = [];
  let current = '';
  let quote = '';
  let depth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      current += ch;
      if (quote === '"' && ch === '\\') current += body[++i] ?? '';
      else if (quote === "'" && ch === "'" && body[i + 1] === "'") current += body[++i];
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") { quote = ch; current += ch; }
    else if (ch === '[' || ch === '{') { depth += 1; current += ch; }
    else if (ch === ']' || ch === '}') { depth -= 1; current += ch; }
    else if (ch === ',' && depth === 0) { items.push(current); current = ''; }
    else current += ch;
  }
  items.push(current);
  return items.filter(item => item.trim());
};

/** 读现有 `env = {…}` 行：每项 { key, keyText, valueText }（key 归一化，keyText / valueText 是原文）。
 *  键值分隔符 `=` 与 `:` 都认——后者是本工具曾误写的 JSON 形式（非法 TOML），认出来才能在重跑时
 *  把用户的键带过去并把这一行修好。看不懂返回 null。 */
const parseInlineEnv = valueText => {
  const body = valueText.trim().match(/^\{(.*)\}$/s)?.[1];
  if (body === undefined) return null;
  const out = [];
  for (const item of splitInline(body)) {
    const match = item.match(new RegExp(`^\\s*(?:${QUOTED}|([^=:\\s,{}]+))\\s*[=:]\\s*(.*?)\\s*$`, 's'));
    if (!match) return null;
    out.push({ key: unquote(match[1], match[2]), keyText: match[1] ? `"${match[1]}"` : match[2], valueText: match[3] });
  }
  return out;
};
/** 原值文本 → 汇报用的 JS 值（数组和 inline 表等认不准就给原文）。 */
const tomlValue = text => (/^"/.test(text) ? unquote(text.slice(1, -1), text)
  : /^'[^']*'$/.test(text) ? text.slice(1, -1)
    : /^(true|false)$/.test(text) ? text === 'true'
      : /^-?\d+([eE][+-]?\d+)?$/.test(text) ? Number(text) : text);

/** TOML 文本级编辑：段存在则只替换本工具键行（其余行与注释原样保留），不存在则末尾追加段。
 *  env：无子表时写一行 inline 表（用户已有的 inline env 键合并保留）；已有
 *  [mcp_servers.zcode_bridge.env] 子表时把我们的键合并进子表（inline 与子表同时存在是非法 TOML），
 *  用户的其他 env 键与注释原样保留。 */
const applyToml = (original, fields) => {
  const lines = original.length ? original.split('\n') : [];
  const cr = original.includes('\r\n') ? '\r' : ''; // 新写入的行跟随文件行尾
  const envEntries = Object.entries(fields.env ?? {});
  const envItem = ([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`; // 值是 JS 值
  const ours = {
    command: `command = ${JSON.stringify(fields.command)}`,
    args: `args = ${JSON.stringify(fields.args)}`,
    ...(fields.timeoutField ? { [fields.timeoutField]: `${fields.timeoutField} = ${fields.timeoutValue}` } : {}),
  };
  const headerIndex = lines.findIndex(line => {
    const trimmed = line.trim();
    return trimmed === TOML_HEADER || trimmed === '[mcp_servers."zcode_bridge"]';
  });
  // 段范围：头之后到下一个表头（[ 开头，含 [mcp_servers.zcode_bridge.env] 子表）
  const sectionEnd = (list, start) => {
    for (let i = start + 1; i < list.length; i += 1) {
      if (/^\s*\[/.test(list[i])) return i;
    }
    return list.length;
  };
  let envChangedKeys = [];
  let envReport = fields.env;
  let working = lines;
  // env 子表合并：定位 [mcp_servers.zcode_bridge.env]，在其体内替换/补齐我们的键
  const envHeaderIndex = lines.findIndex(line => ENV_HEADER_RE.test(line));
  if (envHeaderIndex >= 0 && envEntries.length) {
    const end = sectionEnd(lines, envHeaderIndex);
    const oursEnv = Object.fromEntries(envEntries.map(entry => [entry[0], envItem(entry)]));
    const originalValues = {};
    const body = working.slice(envHeaderIndex + 1, end).map(line => {
      const match = line.match(/^(\s*)("[^"]+"|[^=\s]+)\s*=\s*([^\r]*)\r?$/);
      if (!match) return line;
      const key = unquote(match[2].startsWith('"') ? match[2].slice(1, -1) : null, match[2]);
      if (!(key in oursEnv)) return line;
      originalValues[key] = match[3].trim();
      return `${match[1]}${oursEnv[key]}${EOL_OF(line)}`;
    });
    const missing = Object.keys(oursEnv).filter(key => originalValues[key] === undefined);
    const outBody = missing.length ? [...missing.map(key => `${oursEnv[key]}${cr}`), ...body] : body;
    envChangedKeys = Object.keys(oursEnv).filter(key =>
      originalValues[key] === undefined || originalValues[key] !== oursEnv[key].slice(oursEnv[key].indexOf('=') + 1).trim());
    working = [...working.slice(0, envHeaderIndex + 1), ...outBody, ...working.slice(end)];
  } else if (envEntries.length) {
    // 无子表：inline 表（合法 TOML 1.0）——键值用 `=` 分隔，不能用 JSON 的 `:`
    const end = headerIndex >= 0 ? sectionEnd(lines, headerIndex) : -1;
    const lineIndex = lines.findIndex((line, index) => index > headerIndex && index < end
      && TOML_KEY_LINE.test(line) && line.match(TOML_KEY_LINE)[1] === 'env');
    const kept = [];
    if (lineIndex >= 0) {
      const existing = parseInlineEnv(lines[lineIndex].match(TOML_KEY_LINE)[2]);
      if (!existing) throw INVALID_CONFIG('现有 zcode_bridge 的 env 行无法识别');
      kept.push(...existing.filter(item => !(item.key in fields.env)));
    }
    ours.env = `env = { ${[...envEntries.map(entry => envItem(entry)),
      ...kept.map(item => `${item.keyText} = ${item.valueText}`)].join(', ')} }`; // 用户的键原样带回
    envReport = { ...Object.fromEntries(kept.map(({ key, valueText }) => [key, tomlValue(valueText)])), ...fields.env };
  }
  const wantedKeys = Object.keys(ours);
  const entry = { command: fields.command, args: fields.args,
    ...(fields.timeoutField ? { [fields.timeoutField]: fields.timeoutValue } : {}),
    ...(envEntries.length ? { env: envReport } : {}) };
  if (headerIndex < 0) {
    const out = [...working];
    while (out.length && out.at(-1).trim() === '') out.pop(); // 追加前去掉尾部空行
    if (out.length) out.push(cr);
    out.push(`${TOML_HEADER}${cr}`, ...wantedKeys.map(key => `${ours[key]}${cr}`));
    return { text: `${out.join('\n')}\n`, changed: true, updatedKeys: [...wantedKeys, ...envChangedKeys], entry };
  }
  const end = sectionEnd(working, headerIndex);
  const originalValues = {};
  const body = working.slice(headerIndex + 1, end).map(line => {
    const match = line.match(TOML_KEY_LINE);
    if (!match || originalValues[match[1]] !== undefined) return line;
    originalValues[match[1]] = match[2].trim();
    return ours[match[1]] ? `${ours[match[1]]}${EOL_OF(line)}` : line;
  });
  const missing = wantedKeys.filter(key => originalValues[key] === undefined);
  const outBody = missing.length ? [...missing.map(key => `${ours[key]}${cr}`), ...body] : body;
  const updatedKeys = [...wantedKeys.filter(key =>
    originalValues[key] === undefined ||
    originalValues[key] !== ours[key].slice(ours[key].indexOf('=') + 1).trim()), ...envChangedKeys];
  const text = [...working.slice(0, headerIndex + 1), ...outBody, ...working.slice(end)].join('\n');
  return { text, changed: text !== original, updatedKeys, entry };
};

/** 只读预览：不写文件，返回目标文件与将要写入的条目。 */
export function previewMcpConfig({ client, command, args, timeoutMs, homeDir, env } = {}) {
  const spec = clientSpecs({ timeoutMs, homeDir })[client];
  if (!spec) throw Object.assign(new Error(`未知客户端：${client}；可选：${CLIENTS.join(' / ')}`), { code: 'invalid-arguments' });
  const existed = fs.existsSync(spec.file);
  const original = existed ? fs.readFileSync(spec.file, 'utf8') : '';
  const apply = spec.format === 'json' ? applyJson : applyToml;
  const { entry } = apply(original, { command, args, timeoutField: spec.timeoutField, timeoutValue: spec.timeoutValue, env });
  return { ok: true, client, file: spec.file, format: spec.format, existed, entry };
}

/** 应用写入。返回 { ok, client, file, changed, updatedKeys, backup, existed, entry }。 */
export function applyMcpConfig({ client, command, args, timeoutMs, homeDir, env } = {}) {
  const spec = clientSpecs({ timeoutMs, homeDir })[client];
  if (!spec) throw Object.assign(new Error(`未知客户端：${client}；可选：${CLIENTS.join(' / ')}`), { code: 'invalid-arguments' });
  const { file, format, timeoutField, timeoutValue } = spec;
  const existed = fs.existsSync(file);
  const original = existed ? fs.readFileSync(file, 'utf8') : '';
  const apply = format === 'json' ? applyJson : applyToml;
  const { text, changed, updatedKeys, entry } = apply(original,
    { command, args, timeoutField, timeoutValue, env });
  if (!changed) return { ok: true, client, file, changed: false, updatedKeys: [], backup: null, existed, entry };
  const backup = existed ? `${file}.bak-${new Date().toISOString().replace(/[-:.]/g, '')}` : null;
  if (backup) fs.writeFileSync(backup, original);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return { ok: true, client, file, changed: true, updatedKeys, backup, existed, entry };
}
