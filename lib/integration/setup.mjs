// P5：setup 的安装编排——复用 lib/mcp-config.mjs 的写入逻辑，只做「选客户端 + 预览 + 安装」。
// 原则：写入逻辑不在这里重写；Skill 目录没有统一约定的客户端只装 MCP，并在回执里标明未知。
import fs from 'node:fs';
import os from 'node:os';
import { applyMcpConfig, previewMcpConfig, installSkill, skillDirOf, skillFiles, sameFileBytes, CLIENTS, clientSpecs } from '../mcp-config.mjs';
import { previewCodexPlugin, installCodexPlugin, codexConfigGuard } from './codex-plugin.mjs';

// Codex 的工作说明随本地插件交付（见 codex-plugin.mjs）；Claude Code / OpenCode 是独立 Skill 目录。
const SKILL_CLIENTS = new Set(['claude-code', 'opencode']);
export { codexConfigGuard };

export const addonKey = client => (client === 'codex' ? 'plugin' : 'skill');

/** 已有客户端 = 目标配置文件真实存在的客户端；顺序固定，便于 agent 逐项读取。 */
export function availableClients({ homeDir } = {}) {
  // clientSpecs 需要 timeoutMs；这里只取路径，给一个正数即可（不参与安装参数）。
  return CLIENTS.map(client => {
    const file = clientSpecs({ timeoutMs: 1, homeDir })[client].file;
    return { client, file, installed: fs.existsSync(file) };
  });
}

/** 无 --client：非交互列出候选（含是否已配置），交互时让用户在列表里选一个。 */
export async function selectClient({ isTTY = false, ask = async () => '', homeDir } = {}) {
  const clients = availableClients({ homeDir });
  const ordered = [...clients].sort((a, b) => Number(b.installed) - Number(a.installed));
  const hint = '用 setup --client <name> [--dry-run] 安装或预览指定客户端';
  if (!isTTY) return { mode: 'list', clients: ordered, hint };
  const menu = ordered.map((item, index) =>
    `${index + 1}) ${item.client}${item.installed ? ' [已配置]' : ''}`).join('，');
  const answer = String(await ask(`选择客户端（${menu}）：`)).trim();
  const picked = ordered[Number(answer) - 1] ?? ordered.find(item => item.client === answer);
  return picked ? { mode: 'selected', client: picked.client, clients: ordered } : { mode: 'list', clients: ordered, hint };
}

/** Skill 预览：列出每个文件的存在/逐字节一致性，不写任何文件。 */
export function previewSkill({ client, sourceDir, homeDir = os.homedir() } = {}) {
  if (!SKILL_CLIENTS.has(client)) return {
    client, supported: false, status: 'unknown', dir: null, files: [],
    hint: '该客户端没有统一的 Skill 目录；只安装 MCP 配置，Skill 需按客户端文档自行放置',
  };
  const dir = skillDirOf(client, homeDir);
  const files = skillFiles(sourceDir).map(file => {
    const target = `${dir}/${file}`;
    const exists = fs.existsSync(target);
    return { file, target, exists, changed: !exists || !sameFileBytes(target, `${sourceDir}/${file}`) };
  });
  return { client, supported: true, dir, files, changed: files.some(item => item.changed) };
}

/** 随 MCP 一起装的工作说明：Codex 装本地插件，Claude Code / OpenCode 装独立 Skill，其余客户端为 null。 */
export const installAddon = fields => (fields.client === 'codex' ? installCodexPlugin(fields)
  : SKILL_CLIENTS.has(fields.client) ? { ...installSkill(fields), supported: true } : null);

/** Codex 已有自带 MCP 的插件或同时启用多个 Bridge 插件：不写 config.toml，回执如实标 ok:false。 */
const configOf = (client, guard, fields, homeDir, apply) => (guard.blocked
  ? { ok: apply ? false : true, client, file: clientSpecs({ timeoutMs: 1, homeDir })[client].file, changed: false,
    wouldWrite: false, error: guard.error, managedBy: guard.plugin ?? null, message: guard.message }
  : apply ? applyMcpConfig(fields) : previewMcpConfig(fields));
const guardOf = (client, homeDir) => (client === 'codex' ? codexConfigGuard({ homeDir }) : { blocked: false });

/** 预览（--dry-run）：配置、插件与 Skill 都只计算不改盘。 */
export function previewSetup({ client, command, args, timeoutMs, env, sourceDir, homeDir = os.homedir() } = {}) {
  const config = configOf(client, guardOf(client, homeDir), { client, command, args, timeoutMs, env, homeDir }, homeDir, false);
  const addon = client === 'codex' ? previewCodexPlugin({ sourceDir, homeDir })
    : previewSkill({ client, sourceDir, homeDir });
  return { ok: true, action: 'preview', client, config, [addonKey(client)]: addon };
}

/** 安装：先写配置，再装插件/Skill；配置写入失败时不触碰它们。 */
export function applySetup({ client, command, args, timeoutMs, env, sourceDir, homeDir = os.homedir() } = {}) {
  const config = configOf(client, guardOf(client, homeDir), { client, command, args, timeoutMs, env, homeDir }, homeDir, true);
  const addon = SKILL_CLIENTS.has(client) || client === 'codex' ? installAddon({ client, sourceDir, homeDir })
    : { client, supported: false, status: 'unknown', dir: null, changed: false,
      hint: '该客户端没有统一的 Skill 目录；只安装 MCP 配置，Skill 需按客户端文档自行放置' };
  return { ok: addon.ok !== false, action: 'apply', client, config, [addonKey(client)]: addon };
}
