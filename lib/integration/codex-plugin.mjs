// Codex 的工作说明以本地插件交付：`@` 菜单会自动隐藏插件内已带的技能，独立装在
// ~/.codex/skills/zcode-bridge 的那份才会形成重复入口。做法：在 CODEX_HOME 下生成一份持久的
// 市场目录（布局同 .local/codex-bridge-market），用 codex CLI 注册市场 zcode-bridge-local 并安装
// zcode-bridge@zcode-bridge-local。插件不带 mcpServers——MCP 由宿主 config.toml 的 zcode_bridge 提供。
// 安装成功后把旧的独立技能移出扫描目录备份；任一步失败则原样保留。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { skillDirOf, skillFiles, sameFileBytes } from '../mcp-config.mjs';

export const MARKETPLACE = 'zcode-bridge-local';
export const PLUGIN_NAME = 'zcode-bridge';
export const PLUGIN_ID = `${PLUGIN_NAME}@${MARKETPLACE}`;
const DEFAULT_ICON = 'assets/zcode-bridge-logo.png';
// ChatGPT 桌面版自带的 codex：PATH 里没有 codex 时用它。
const BUNDLED_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const rootDir = fileURLToPath(new URL('../../', import.meta.url));

const marketDirOf = homeDir => path.join(homeDir, '.codex', 'zcode-bridge-market');
const stamp = () => new Date().toISOString().replace(/[-:.]/g, '');
const onPath = command => (process.env.PATH ?? '').split(path.delimiter)
  .some(dir => { try { fs.accessSync(path.join(dir, command), fs.constants.X_OK); return true; } catch { return false; } });
export const codexCommand = () => (onPath('codex') ? 'codex' : fs.existsSync(BUNDLED_CODEX) ? BUNDLED_CODEX : null);

/** 表头到下一个表头之间的 `key = value`（值带引号则解引）。 */
const valueIn = (lines, key) => {
  for (const line of lines) {
    const match = line.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*(#.*)?$`));
    if (!match) continue;
    const raw = match[1].trim();
    if (raw.startsWith('"')) { try { return JSON.parse(raw); } catch { /* 保留原文 */ } }
    return raw;
  }
  return null;
};
const bodyOf = (lines, start) => {
  const end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line));
  return lines.slice(start + 1, end < 0 ? lines.length : end);
};
const versionsOf = dir => {
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name); } catch { return []; }
  const part = name => name.split('.').map(Number);
  return names.sort((a, b) => {
    const x = part(a); const y = part(b);
    for (let i = 0; i < Math.max(x.length, y.length); i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
    return a.localeCompare(b);
  });
};

/** 读 config.toml 里的市场与插件登记（只读）。marketplace.status：absent / registered（指向本工具生成的目录）/ foreign。 */
export function readCodexPluginState({ homeDir = os.homedir() } = {}) {
  const codexHome = path.join(homeDir, '.codex');
  const file = path.join(codexHome, 'config.toml');
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
  const at = lines.findIndex(line => ['', '"'].map(quote => `[marketplaces.${quote}${MARKETPLACE}${quote}]`).includes(line.trim()));
  const source = at < 0 ? null : valueIn(bodyOf(lines, at), 'source');
  let status = 'absent';
  if (source !== null) {
    status = 'foreign';
    try { if (fs.realpathSync(source) === fs.realpathSync(marketDirOf(homeDir))) status = 'registered'; } catch { /* 指向别处 */ }
  }
  const pluginIds = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].trim().match(/^\[plugins\.(?:"([^"]+)"|([^\]"=]+))\]$/);
    const id = match?.[1] ?? match?.[2];
    if (id?.startsWith(`${PLUGIN_NAME}@`) && valueIn(bodyOf(lines, index), 'enabled') === 'true') pluginIds.push(id);
  }
  return { codexHome, file, marketplace: { status, source },
    enabled: pluginIds.includes(PLUGIN_ID), enabledElsewhere: pluginIds.filter(id => id !== PLUGIN_ID) };
}

/** 已安装插件的缓存目录（取最高版本）；没有返回 null。 */
export function installedPluginDir({ homeDir = os.homedir(), enabled, enabledElsewhere = [] } = {}) {
  const cache = path.join(homeDir, '.codex', 'plugins', 'cache');
  const markets = [...(enabled ? [MARKETPLACE] : []), ...enabledElsewhere.map(id => id.slice(PLUGIN_NAME.length + 1))];
  for (const market of markets) {
    const versions = versionsOf(path.join(cache, market, PLUGIN_NAME));
    if (versions.length) return path.join(cache, market, PLUGIN_NAME, versions.at(-1));
  }
  return null;
}

/** 生成的市场文件：[{ file（市场目录内相对路径）, source（仓库内来源；null 表示生成）, content }]。 */
export function codexPluginFiles({ sourceDir } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, '.codex-plugin/plugin.json'), 'utf8'));
  delete manifest.mcpServers; // 宿主已配 MCP，插件再带一份就是双 MCP
  const icons = [...new Set([manifest.interface?.composerIcon, manifest.interface?.logo])]
    .filter(Boolean).map(file => file.replace(/^\.\//, ''));
  if (!icons.length) icons.push(DEFAULT_ICON);
  const marketplace = { name: MARKETPLACE, interface: { displayName: 'ZCode Bridge Local' }, plugins: [{
    name: PLUGIN_NAME, source: { source: 'local', path: './bridge' },
    policy: { installation: 'AVAILABLE' }, category: 'Developer Tools' }] };
  const json = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  return [
    { file: '.agents/plugins/marketplace.json', source: null, content: json(marketplace) },
    { file: 'bridge/.codex-plugin/plugin.json', source: null, content: json(manifest) },
    ...icons.map(file => ({ file: `bridge/${file}`, source: path.join(rootDir, file), content: fs.readFileSync(path.join(rootDir, file)) })),
    ...skillFiles(sourceDir).map(file => ({ file: `bridge/skills/${PLUGIN_NAME}/${file}`,
      source: path.join(sourceDir, file), content: fs.readFileSync(path.join(sourceDir, file)) })),
  ];
}

const isCurrent = (target, item) => fs.existsSync(target)
  && (item.source ? sameFileBytes(target, item.source) : fs.readFileSync(target).equals(item.content));

/** 预览：市场文件的存在/一致性、登记状态与旧独立技能，不写盘、不调用 codex。 */
export function previewCodexPlugin({ sourceDir, homeDir = os.homedir() } = {}) {
  const state = readCodexPluginState({ homeDir });
  const dir = marketDirOf(homeDir);
  // 已有别的 local 市场，或别的市场（如官方市场）里的同名插件已启用：不生成、不注册第二份
  const reuse = state.marketplace.status === 'foreign' || (!state.enabled && state.enabledElsewhere.length > 0);
  const files = (reuse ? [] : codexPluginFiles({ sourceDir }))
    .map(item => ({ file: item.file, target: path.join(dir, item.file), changed: !isCurrent(path.join(dir, item.file), item) }));
  const legacy = skillDirOf('codex', homeDir);
  return { client: 'codex', supported: true, mode: 'plugin', dir, plugin: PLUGIN_ID,
    marketplace: state.marketplace, enabled: state.enabled, enabledElsewhere: state.enabledElsewhere,
    files, legacySkill: { dir: legacy, present: fs.existsSync(path.join(legacy, 'SKILL.md')) },
    changed: files.some(item => item.changed) || (!state.enabled && state.enabledElsewhere.length === 0)
      || fs.existsSync(path.join(legacy, 'SKILL.md')) };
}

/** 安装：写市场目录 → codex plugin marketplace add → codex plugin add → 移走旧独立技能。失败返回 ok:false，旧技能不动。 */
export function installCodexPlugin({ sourceDir, homeDir = os.homedir(), spawnImpl = spawnSync } = {}) {
  const state = readCodexPluginState({ homeDir });
  const dir = marketDirOf(homeDir);
  const base = { client: 'codex', supported: true, mode: 'plugin', dir, plugin: PLUGIN_ID };
  const legacy = skillDirOf('codex', homeDir);
  const legacyPresent = () => fs.existsSync(path.join(legacy, 'SKILL.md'));
  const fail = outcome => ({ ...base, ...outcome, ok: false, changed: false, marketplace: state.marketplace,
    legacySkill: { dir: legacy, status: legacyPresent() ? 'kept' : 'absent' } });
  const run = args => {
    const command = codexCommand();
    if (!command) return { step: 'codex', error: 'codex-not-found', message: 'PATH 里没有 codex，也未找到 ChatGPT 桌面版自带的 codex' };
    const result = spawnImpl(command, ['plugin', ...args], { encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, HOME: homeDir, CODEX_HOME: state.codexHome } });
    if (result.error || result.status !== 0) return { step: `plugin ${args.join(' ')}`, error: 'codex-failed',
      message: String(result.stderr || result.stdout || result.error?.message || '').trim().slice(0, 500) };
    return null;
  };

  // 别的市场里的同名插件已启用：不注册第二份；已有别的 local 市场时只做 plugin add（下方不生成目录）
  const reuse = !state.enabled && state.enabledElsewhere.length > 0;
  let files = [];
  let written = 0;
  if (!reuse) {
    if (state.marketplace.status !== 'foreign') {
      files = codexPluginFiles({ sourceDir });
      for (const item of files) {
        if (isCurrent(path.join(dir, item.file), item)) continue;
        const target = path.join(dir, item.file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const tmp = `${target}.${randomBytes(8).toString('hex')}`;
        fs.writeFileSync(tmp, item.content, { flag: 'wx' });
        fs.renameSync(tmp, target);
        written += 1;
      }
      if (state.marketplace.status === 'absent') {
        const failed = run(['marketplace', 'add', dir, '--json']);
        if (failed) return fail(failed);
      }
    }
    // 每次都跑：plugin add 幂等，并按市场源刷新已安装的缓存
    const failed = run(['add', PLUGIN_ID, '--json']);
    if (failed) return fail(failed);
  }

  const after = readCodexPluginState({ homeDir });
  const installed = installedPluginDir({ homeDir, ...after });
  if (!(after.enabled || after.enabledElsewhere.length) || !installed
    || !fs.existsSync(path.join(installed, 'skills', PLUGIN_NAME, 'SKILL.md'))) {
    return fail({ step: 'verify', error: 'plugin-not-active', message: 'codex 未把插件登记为启用，或安装缓存里没有 Skill' });
  }
  let legacySkill = { dir: legacy, status: 'absent' };
  if (legacyPresent()) {
    const backup = path.join(state.codexHome, 'skills-backup', `${PLUGIN_NAME}-${stamp()}`);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.renameSync(legacy, backup);
    legacySkill = { dir: legacy, status: 'moved', backup };
  }
  return { ...base, ok: true, enabled: after.enabled, enabledElsewhere: after.enabledElsewhere,
    changed: written > 0 || !state.enabled || legacySkill.status === 'moved',
    files: files.map(item => ({ file: item.file, target: path.join(dir, item.file) })),
    marketplace: after.marketplace, installedPath: installed, legacySkill };
}

/** doctor：识别已启用的插件、安装缓存里的 Skill 与图标、是否重复带 MCP、旧独立技能是否仍在扫描目录。只读。 */
export function checkCodexPlugin({ sourceDir, homeDir = os.homedir() } = {}) {
  const state = readCodexPluginState({ homeDir });
  const base = { client: 'codex', supported: true, mode: 'plugin', plugin: PLUGIN_ID,
    marketplace: state.marketplace, enabled: state.enabled, enabledElsewhere: state.enabledElsewhere };
  const legacy = skillDirOf('codex', homeDir);
  const legacySkill = { dir: legacy, present: fs.existsSync(path.join(legacy, 'SKILL.md')) };
  const installed = installedPluginDir({ homeDir, ...state });
  const active = state.enabled || state.enabledElsewhere.length > 0;
  const empty = { ...base, installedPath: installed, files: [], missing: [], mismatched: [], icon: null,
    bundledMcp: null, legacySkill };
  if (!active || !installed) return { ...empty, ok: false,
    problems: [active ? 'cache-missing' : 'not-installed', ...(legacySkill.present ? ['legacy-skill'] : [])],
    hint: active ? '插件缓存缺失，重新运行 setup --client codex 安装' : '先运行 setup --client codex 安装' };
  const skillRoot = path.join(installed, 'skills', PLUGIN_NAME);
  const files = skillFiles(sourceDir).map(file => {
    const target = path.join(skillRoot, file);
    if (!fs.existsSync(target)) return { file, target, status: 'missing' };
    return { file, target, status: sameFileBytes(target, path.join(sourceDir, file)) ? 'ok' : 'mismatch' };
  });
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(installed, '.codex-plugin', 'plugin.json'), 'utf8')); } catch { /* 损坏按缺图处理 */ }
  const iconFile = manifest?.interface?.composerIcon?.replace(/^\.\//, '') || null;
  const iconTarget = iconFile ? path.join(installed, iconFile) : null;
  const icon = { file: iconFile, target: iconTarget, status: 'missing' };
  if (iconTarget && fs.existsSync(iconTarget) && fs.existsSync(path.join(rootDir, iconFile))) {
    icon.status = sameFileBytes(iconTarget, path.join(rootDir, iconFile)) ? 'ok' : 'mismatch';
  }
  const bundledMcp = Boolean(manifest?.mcpServers);
  const missing = files.filter(item => item.status === 'missing').map(item => item.file);
  const mismatched = files.filter(item => item.status === 'mismatch').map(item => item.file);
  const problems = [...missing, ...mismatched, ...(icon.status === 'ok' ? [] : [`icon-${icon.status}`]),
    ...(bundledMcp ? ['bundled-mcp'] : []), ...(legacySkill.present ? ['legacy-skill'] : [])];
  return { ...base, ok: problems.length === 0, problems, installedPath: installed, files, missing, mismatched,
    icon, bundledMcp, legacySkill, ...(problems.length ? { hint: '重新运行 setup --client codex 修复' } : {}) };
}
