// 生成夹具的"官方空服务"默认层（生成物提交进仓库，测试期不依赖 ZCode monorepo）。
//
// 来源（均为官方 zai-org/ZCode 固定提交 a4b44451，与页面构建同批）：
//   - createHomeOnlyWebRemoteControlServices 及两个工厂：packages/web/src/main.tsx
//     （仓库内逐字副本 web/src/remote/homeOnlyServices.ts，本脚本会与官方原件比对，不一致即拒绝生成）
//   - 服务属性 → 通道名映射：程序化解析 packages/client/src/remoteServiceAccess.ts
//     与 packages/services/src/**/contract.ts（createServiceDescriptor(ServiceChannels.X)），不手抄
//
// 用法：node tools/gen-official-empty-services.mjs [--repo /tmp/zcode-web-build/repo]
// 产物：test/fixtures/generated/official-empty-services.mjs
// 仅当固定提交变化时需要重跑；平时以提交的生成物为准。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const repo = args.includes('--repo') ? args[args.indexOf('--repo') + 1] : '/tmp/zcode-web-build/repo';
const PINNED = 'a4b44451';
const OUT = path.join(ROOT, 'test/fixtures/generated/official-empty-services.mjs');

const die = message => { console.error(`生成失败：${message}`); process.exit(1); };

if (!fs.existsSync(path.join(repo, 'packages/client/src/remoteServiceAccess.ts'))) die(`找不到官方检出 ${repo}（用 --repo 指定）`);
const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (!head.startsWith(PINNED)) die(`官方检出 HEAD=${head} 不是固定提交 ${PINNED}`);

const officialMain = fs.readFileSync(path.join(repo, 'packages/web/src/main.tsx'), 'utf8');
const copy = fs.readFileSync(path.join(ROOT, 'web/src/remote/homeOnlyServices.ts'), 'utf8');
/** 从 marker 起按花括号配对截出完整函数（忽略字符串/模板/注释里的括号由简单状态机近似处理）。 */
const extractFunction = (text, marker) => {
  const i = text.indexOf(marker);
  if (i < 0) return null;
  let depth = 0, seen = false, quote = null;
  for (let j = i; j < text.length; j += 1) {
    const c = text[j], next = text[j + 1];
    if (quote) {
      if (c === '\\') { j += 1; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '/' && next === '/') { j = text.indexOf('\n', j); continue; }
    if (c === '{') { depth += 1; seen = true; }
    else if (c === '}') { depth -= 1; if (seen && depth === 0) return text.slice(i, j + 1); }
  }
  return null;
};
const sliceFrom = extractFunction;
for (const marker of ['function createUnsupportedHomeOnlyService', 'function createEmptyHomeOnlyService', 'export function createHomeOnlyWebRemoteControlServices']) {
  const a = sliceFrom(officialMain, marker);
  const b = sliceFrom(copy, marker);
  if (!a || !b || a !== b) die(`仓库副本与官方原件不一致（${marker}）；先核对来源再生成`);
}

// ---- 1) 服务属性 → 通道名（程序化推导） ----
const { ServiceChannels } = await import(path.join(ROOT, 'vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs'));
const accessor = fs.readFileSync(path.join(repo, 'packages/client/src/remoteServiceAccess.ts'), 'utf8');
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(full) : [full];
});
const descriptorToChannelKey = new Map();
for (const file of walk(path.join(repo, 'packages/services/src')).filter(f => /\.ts$/.test(f))) {
  const text = fs.readFileSync(file, 'utf8');
  // 两种官方写法：createServiceDescriptor<T>(ServiceChannels.X) 与字面量（gen-ui：createServiceDescriptor<T>("gen-ui")）
  for (const m of text.matchAll(/export const (I\w+Service)\s*=\s*createServiceDescriptor[^;]*?\(\s*(?:ServiceChannels\.(\w+)|"([\w-]+)")/g)) {
    descriptorToChannelKey.set(m[1], m[2] ?? m[3]);
  }
}
// 同名桥接：契约里 ITaskGroupService.channelName = ServiceChannels.TaskGroups（'task-groups'）
const propertyToChannel = {};
const unresolved = [];
for (const m of accessor.matchAll(/this\.(\w+)\s*=\s*ProxyChannel\.toService[\s\S]{0,200}?getChannel\((I\w+)\.channelName\)/g)) {
  const [, property, descriptor] = m;
  const key = descriptorToChannelKey.get(descriptor);
  if (!key) { unresolved.push(`${property}←${descriptor}`); continue; }
  propertyToChannel[property] = ServiceChannels[key] ?? key; // 枚举键或字面量通道名
}
// 窗口目录组（windowProjectDirectory）与 Prov Provisioning 的 defineProperty 写法
for (const m of accessor.matchAll(/(\w+):\s*ProxyChannel\.toService[\s\S]{0,200}?getChannel\((I\w+)\.channelName\)/g)) {
  const [, property, descriptor] = m;
  const key = descriptorToChannelKey.get(descriptor);
  if (key) propertyToChannel[`windowProjectDirectory.${property}`] = ServiceChannels[key] ?? key;
}
if (unresolved.length) die(`这些服务属性找不到通道契约：${unresolved.join(', ')}`);
for (const must of ['fileService', 'zcodeTaskService', 'zcodeAgentService', 'taskGroupService', 'projectService', 'settingService', 'modelSelectionService', 'oauthService', 'clientConfigService']) {
  if (!propertyToChannel[must]) die(`映射缺 ${must}——官方访问器结构可能变了`);
}

// ---- 2) 官方空服务 TS → JS（esbuild transform；仅类型擦除） ----
const requireMonorepo = createRequire(path.join(repo, 'package.json'));
let esbuild;
try { esbuild = requireMonorepo('esbuild'); } catch { die(`官方检出里没有 esbuild（${repo}）；无法转译`); }
const tsBody = copy
  .replace(/^import type \{ Root \} from "@zcode\/ui";\s*$/m, '')
  .replace(/^import \{ resolveWebRemoteControlScreenLocale \} from "[^"]+";\s*$/m, '')
  .replace(/^type RootServices =.*$\n?type ServiceMethod =.*$\n?/m, '');
// 官方 resolveWebRemoteControlScreenLocale（webRemoteControlScreenCopy.ts:302-305）：zh* → zh-CN，否则 en-US
const localeFn = `const resolveWebRemoteControlScreenLocale = language => language.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";\n`;
const transformed = esbuild.transformSync(localeFn + tsBody, { loader: 'ts', format: 'esm', target: 'es2022' });
const js = transformed.code.replace(/^export function createHomeOnlyWebRemoteControlServices/m, 'export function createHomeOnlyWebRemoteControlServices');

const banner = `// 生成物，勿手改——再生成：node tools/gen-official-empty-services.mjs
// 来源：zai-org/ZCode @ ${head}（与页面构建同批）
//   - createHomeOnlyWebRemoteControlServices：packages/web/src/main.tsx（经仓库逐字副本 web/src/remote/homeOnlyServices.ts）
//   - SERVICE_PROPERTY_CHANNELS：程序化解析 packages/client/src/remoteServiceAccess.ts + packages/services/src/**/contract.ts
// 用途：受控桌面夹具的默认服务层——未覆盖的服务按官方 home-only 空实现应答，
// 使夹具对官方 UI 的"未知成员"行为与官方一致，而不是各处 undefined。
`;
const moduleText = `${banner}
export const PROVENANCE = ${JSON.stringify({ repo: 'zai-org/ZCode', commit: head, uiCopy: 'web/src/remote/homeOnlyServices.ts' }, null, 2)};

/** 服务属性 → 通道名（官方 RemoteServiceAccess 装配）。 */
export const SERVICE_PROPERTY_CHANNELS = ${JSON.stringify(propertyToChannel, null, 2)};

${js}
`;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, moduleText);
console.log(`已生成 ${path.relative(ROOT, OUT)}（${Object.keys(propertyToChannel).length} 个服务属性映射）`);
