#!/usr/bin/env node
// 通用 CLI 与旧 zcode-remote 别名。业务和 MCP 共用传输；登录/配对保留原凭据目录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { loadAuth, loadLink, localLink, loadHub, saveHub, saveHubAddress, saveCodexToken, home } from '../lib/auth.mjs';
import { waitMaxBudgetMs } from '../lib/execution-wait.mjs';
import { applyMcpConfig, previewMcpConfig, CLIENTS } from '../lib/mcp-config.mjs';

const VERSION = '0.18.8';
// npm 安装使用发布通道，源码工作区直接启动当前检出版本。
function mcpLaunch(args) {
  const bin = fileURLToPath(import.meta.url);
  const installed = path.basename(path.resolve(path.dirname(bin), '../..')) === 'node_modules';
  const options = ['mcp', '--transport', args.transport || 'auto',
    ...(args.profile ? ['--profile', args.profile] : []),
    ...(args.policy ? ['--policy', args.policy] : []),
    ...(args.device !== undefined ? ['--device', args.device] : [])];
  if (!installed) return { command: process.execPath, args: [bin, ...options] };
  const latest = ['-y', 'zcode-bridge@latest', ...options];
  if (process.platform === 'win32') {
    const npx = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npx-cli.js');
    if (!fs.existsSync(npx)) reject('npx-not-found', '请安装包含 npm 的 Node.js 22 或更新版本');
    return { command: process.execPath, args: [npx, ...latest] };
  }
  return { command: 'npx', args: latest };
}

const HELP = {
  models: 'models [--q 关键词] [--limit 条数] [--session 会话ID] [--device 设备ID] [--transport auto|direct|hub]\n按名称或 ID 筛选模型及其思考等级。传 --session 显示会话当前选择，默认显示桌面选择。',
  create: 'create --workspace <桌面工作区路径> --model <provider/model> --text <首条消息|-> [--effort 等级] [--request-id UUID] [--device 设备ID] [--transport auto|direct|hub]\n在所选设备创建持久会话并立即发送首条消息；不自动重试。先用 models 查准确模型 ID。',
  login: 'login --link <桌面官方远控链接> [--timeout 分钟] [--chrome 浏览器路径] [--port 端口] [--push]\n首次登录必给 --link；后续复用已保存链接。--push 同步到已配对 hub。',
  status: 'status [--device 设备ID] [--transport auto|direct|hub] [--json]\n检查所选传输与连接、实际 selected 设备与能力；尚未登录时显示配置状态。',
  devices: 'devices [--device 设备ID] [--transport auto|direct|hub]\n列出账号内设备（device_ref、device_mid、display_name、alias、online_state、is_default、is_selected）。device_ref / 完整 mid / 完整 sid 供 --device 与 select 使用；名称与短码不作为路由键。',
  'rename-device': 'rename-device --device <ID> --name <名称> [--if-revision N] [--transport auto|direct|hub]\n给设备起别名（hub 作用域或本机 direct 作用域，见回执 scope）。--name \'\' 清除别名；if_revision 乐观锁（冲突报 metadata-conflict 并带当前值）。别名不参与路由——选择设备仍用 ID。',
  list: 'list [--workspace 路径] [--q 标题关键字] [--limit 1..200] [--device 设备ID] [--transport auto|direct|hub]',
  history: 'history --session <sess_ID> [--limit 1..200] [--full] [--state] [--device 设备ID] [--transport auto|direct|hub]\n按完整会话 ID 在所选设备上找工作区并读取，不依赖本地会话数据库。--full 返回原始消息字段；--state 附带待回答交互与是否可停止。',
  send: 'send --session <sess_ID> --text <内容|-> [--mode auto|send|queue|guide] [--wait 0..300] [--auto-approve true|false] [--device 设备ID] [--transport auto|direct|hub]\n--text - 从标准输入读正文。一次只投递一次，失败不会自动重发。\n--mode 省略或 auto：跟随会话设置（空闲立即发；忙时按会话「交互行为」设置插话或排队）。\n--auto-approve 默认 true：本任务回合里的工具审批自动点「允许」并继续（回执 auto_approved 列出）；false 关闭——审批以 input_required 返回，用 resolve 作答后续等。',
  reconcile: 'reconcile --session <sess_ID> --command-id <UUID> [--device 设备ID] [--transport auto|direct|hub]\n对账 send-unconfirmed 回执：按 command_id 核对输入是否已送达。ok=true 且 reconciled=desktop-ledger/history：已送达，不要重发（附 operation_id，用 wait 续等）；reconciled=desktop-queued：已受理在队列待发；error=send-not-landed：未送达，用同一内容重发是安全的。幂等：重复对账同一 command_id 返回同一 operation_id。',
  archive: 'archive --session <sess_ID> [--session …] [--unarchive] [--device 设备ID] [--transport auto|direct|hub]\n批量归档会话（可重复 --session）；--unarchive 取消归档。需要 hub 传输。',
  pin: 'pin --session <sess_ID> [--unpin] [--device 设备ID] [--transport auto|direct|hub]\n置顶/取消置顶会话。需要 hub 传输。',
  stop: 'stop --session <sess_ID> [--device 设备ID] [--transport auto|direct|hub]\n停止该会话正在跑的一轮前台执行（与手机页 Stop 按钮同门控）；空闲时返回 not-running。',
  wait: 'wait --operation <op_句柄> [--timeout-ms 250..10800000] [--device 设备ID] [--transport auto|direct|hub]\n等待一次已投递执行结束（标准路径：send --wait 0 → 保存 operation_id → wait）。只在完成/失败/取消/需要输入/预算耗尽/checkpoint/stalled 时返回；预算耗尽执行仍在跑，用同一句柄续等，绝不重新发送。timeout_ms 默认 45000，上限默认 10800000（3 小时，环境变量 ZCODE_WAIT_MAX_MS 可调）——长任务单次等待挂满全程。completed 的含义：回合结束且没有本次任务留下的在途工作（后台 shell / 子智能体 / Goal）；后台仍在跑时返回 checkpoint=background-running（working，续等同一句柄），后台已结束未被唤醒处理时返回 stalled（发一条简短消息提醒会话后续等同一句柄）。需要输入时返回 pending，用 resolve 作答后续等。等待绑定句柄的发起设备：不带 --device 完全按句柄目标；带 --device 只做核对（不一致报 operation-device-mismatch）。',
  resolve: 'resolve --session <sess_ID> --interaction <交互ID> (--option <选项> [--option …] | --text <回答> | --action accept|decline|cancel) [--device 设备ID] [--transport auto|direct|hub]\n回答待处理的提问/审批；答案三选一：--option（可重复，用于多选题或多题表单）、--text、--action。permission 用选项 optionId，表单题用选项 value（多题间值重复时写 题号:选项）。交互 ID 与可选项见 history --state 的 pending。',
  mcp: 'mcp [--profile collaboration|full|minimal|readonly] [--policy strict|guided|off] [--device 设备ID] [--transport auto|direct|hub]\n启动 stdio MCP。stdout 只输出 JSON-RPC；stdin 关闭即释放连接。--device 写入桥启动默认（本进程内全部会话工具的默认设备；不写入任何持久配置）。',
  'mcp-config': 'mcp-config [--client codex|claude-code|cursor|gemini-cli|opencode] [--apply] [--device 设备ID] [--transport auto|direct|hub] [--format json|toml]\n输出本机可直接使用的 MCP 配置（不含认证 token）。--device 作为启动 args 的真实一部分（--device <ID>）写入条目；ZCODE_REMOTE_HOME 真实写入 env。--client 指定客户端时打印该客户端的目标文件与条目；加 --apply 直接写入：只更新本工具字段（command/args/env/工具超时），保留其他配置、env 键与注释，写前备份 <file>.bak-<时间戳>，幂等可重跑（无变化不写）。Codex 同时安装本地插件 zcode-bridge@zcode-bridge-local（工作说明与图标随插件，MCP 只来自本条配置；旧的 ~/.codex/skills/zcode-bridge 移到 ~/.codex/skills-backup 备份），Claude Code 同时安装 Skill，OpenCode 等其他客户端只写配置。已启用的 Bridge 插件自带 MCP、或同时启用多个时，Codex 不写配置，回执 ok:false 并说明原因。超时与等待上限同源（默认 3 小时）。',
  setup: 'setup [--client codex|claude-code|cursor|gemini-cli|opencode] [--dry-run] [--device 设备ID] [--transport auto|direct|hub] [--profile collaboration|full|minimal|readonly] [--policy strict|guided|off]\n新 Agent 的安装入口：写入 MCP 配置并安装工作说明（Codex 是本地插件 zcode-bridge@zcode-bridge-local，MCP 只来自宿主配置，旧独立 Skill 移到 ~/.codex/skills-backup 备份；Claude Code / OpenCode 是独立 Skill）。--dry-run 只预览不写。无 --client 时列出本机已有客户端（交互终端可选择）。复用 mcp-config 的保留其他键、写前备份与幂等逻辑；JSONC 无法安全改写时给出明确提示。',
  doctor: 'doctor [--client codex|claude-code|cursor|gemini-cli|opencode] [--transport auto|direct|hub] [--device 设备ID] [--profile collaboration|full|minimal|readonly] [--policy strict|guided|off]\n只读自检：读取实际配置与预期条目比对，核对 Codex 已启用的插件及其图标、Skill 的 SKILL.md 与全部 references，安全启动本仓库自带的 Bridge 做真实 stdio initialize 与 tools/list（绝不执行配置里的命令）。报告版本、指令、工具、等待预算；无法验证的能力明确标为未知。',
  pair: 'pair --hub <https://hub地址> [--code]\n--code 使用服务器生成的一次性授权码配对；交互终端会提示输入，也支持从标准输入读取。不加 --code 保留原有管理令牌配对方式。',
  upgrade: 'upgrade [--check] [--dry-run] [--yes] [--force] [--allow-downgrade] [--ssh 主机别名] [--remote-dir 路径] [--timeout 秒]\n一键升级 hub：目标校验 → SSH 身份绑定（preflight，远端令牌指纹比对，防部署到错误服务器）→ rsync 同步（lib vendor hub deploy bin mcp web .dockerignore README.md，排除凭据与 data）→ 服务器执行 deploy/deploy.sh → 健康检查 → release-cleanup（异常只标注，不改部署结论）。hub 与本地版本一致时输出 already-up-to-date；本地比 hub 旧时拒绝（防降级，显式 --allow-downgrade 才放行）。--check 只检测不部署（报告本地/hub/桌面版本与兼容性）；--dry-run 预览将变更的文件（rsync -azn --itemize-changes，同版本/降级差异也能预览，不部署）；--yes 跳过交互确认（agent 用，不放行降级）；--force 版本一致但代码不同时强制重部署；--ssh 默认 tencent；--remote-dir 默认 /opt/zcode-bridge。',
  push: 'push\n把本机登录凭据和远控链接推送到已配对 hub。',
  'phone-link': 'phone-link\n输出手机端私密登录链接。',
};
const USAGE = `zcode-bridge ${VERSION} — ZCode 通用 CLI / MCP\n用法：zcode-bridge <命令> [参数]\n命令：${Object.keys(HELP).join('、')}\n帮助：<命令> --help 或 help <命令>；版本：--version\n连接：--transport / ZCODE_TRANSPORT = auto|direct|hub。auto 沿用已有 hub 配对，否则 direct。\n首次：zcode-bridge login --link <桌面 Web 远控链接>\nMCP：zcode-bridge mcp --transport direct\n凭据目录 ~/.ydt/zcode-remote 可用 ZCODE_REMOTE_HOME 覆盖。`;

function parseArgs(argv) {
  const boolean = new Set(['--full', '--state', '--unarchive', '--unpin', '--help', '-h', '--json', '--push', '--version', '--apply', '--yes', '--check', '--force', '--allow-downgrade', '--dry-run', '--code']);
  const value = new Set(['--profile','--policy','--link', '--timeout', '--workspace', '--session', '--limit', '--text', '--mode', '--wait', '--port', '--chrome', '--hub', '--transport', '--q', '--format', '--model', '--effort', '--request-id', '--interaction', '--option', '--action', '--device', '--name', '--if-revision', '--operation', '--timeout-ms', '--client', '--ssh', '--remote-dir', '--timeout', '--auto-approve', '--command-id']);
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (value.has(token)) {
      const next = argv[++i];
      if (next === undefined || token !== '--text' && next.startsWith('--')) throw Object.assign(new Error(`缺少参数值：${token}`), { code: 'invalid-arguments' });
      const key = token.slice(2);
      out[key] = ['session', 'option'].includes(key) && out[key] !== undefined ? [].concat(out[key], next) : next;
    } else if (boolean.has(token)) out[token === '-h' ? 'help' : token.slice(2)] = true;
    else if (token.startsWith('-') && token !== '-') throw Object.assign(new Error(`未知选项：${token}`), { code: 'invalid-arguments' });
    else out._.push(token);
  }
  return out;
}
const emit = value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const reject = (code, message) => { throw Object.assign(new Error(message), { code }); };
const positive = (value, fallback, label) => {
  if (value === undefined) return fallback;
  const result = Number(value);
  if (!Number.isInteger(result) || result <= 0) reject('invalid-arguments', `${label} 必须为正整数`);
  return result;
};

async function hubRequest(url, token, pathname, { method = 'GET', body } = {}) {
  let parsed;
  try { parsed = new URL(url); } catch { reject('invalid-hub-url', 'hub 地址无效'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) reject('invalid-hub-url', 'hub 地址须为不含账号/查询参数/片段的 HTTP(S) 地址');
  const response = await fetch(String(url).replace(/\/+$/, '') + pathname, { method, redirect: 'error',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
  if (pathname === '/v1/pair/redeem' && response.status === 404) reject('hub-upgrade-required', '该 Hub 尚不支持授权码配对，请先升级 Hub');
  const data = await response.json();
  if (!response.ok || data.ok === false) reject(data.error || 'hub-request-failed', data.hint || data.message || `hub HTTP ${response.status}`);
  return data;
}
async function pushToHub() {
  const hub = loadHub(); const auth = loadAuth(); const link = loadLink();
  if (!hub?.url || !hub.adminToken) reject('hub-not-paired', '先执行 zcode-bridge pair --hub <地址>');
  if (!auth || !link) reject('auth-required', '本机尚未登录或没有保存远控链接');
  return hubRequest(hub.url, hub.adminToken, '/v1/admin/credentials', { method: 'PUT', body: { jwt: auth.jwt, provider: auth.provider, name: auth.name, link } });
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length) { process.stdout.write(`${USAGE}\n`); return; }
  const args = parseArgs(argv);
  let command = args._[0];
  if (args.version) { process.stdout.write(`${VERSION}\n`); return; }
  if (command === 'help') { command = args._[1]; args.help = true; }
  if (args.help) {
    if (command && !Object.hasOwn(HELP, command)) reject('unknown-command', `未知命令：${command}`);
    process.stdout.write(`${command ? `用法：zcode-bridge ${HELP[command]}` : USAGE}\n`); return;
  }
  if (!Object.hasOwn(HELP, command)) reject('unknown-command', `未知命令：${command || ''}；使用 --help 查看用法`);
  if (args._.length !== 1) reject('invalid-arguments', '多余的位置参数；使用 <命令> --help 查看用法');
  const allowed = {
    models: ['q', 'limit', 'session'], create: ['workspace', 'model', 'text', 'effort', 'request-id'],
    login: ['link', 'timeout', 'chrome', 'port', 'push'], status: [], list: ['workspace', 'q', 'limit'],
    history: ['session', 'limit', 'full', 'state', 'workspace'], send: ['session', 'text', 'mode', 'wait', 'auto-approve', 'workspace'], stop: ['session'], archive: ['session', 'unarchive'], pin: ['session', 'unpin'],
    resolve: ['session', 'interaction', 'option', 'text', 'action'], reconcile: ['session', 'command-id'],
    wait: ['operation', 'timeout-ms'],
    devices: ['device'], 'rename-device': ['device', 'name', 'if-revision'], mcp: ['profile','policy'], 'mcp-config': ['profile','policy','format', 'client', 'apply'], setup: ['profile','policy','client','dry-run','transport','device'], doctor: ['client','transport','device','profile','policy'], pair: ['hub', 'code'], push: [], 'phone-link': [], upgrade: ['check', 'yes', 'force', 'allow-downgrade', 'dry-run', 'ssh', 'remote-dir', 'timeout'],
  };
  const business = ['status', 'list', 'history', 'send', 'mcp', 'mcp-config', 'models', 'create', 'resolve', 'reconcile', 'devices', 'stop', 'archive', 'pin', 'wait', 'rename-device'].includes(command);
  for (const key of Object.keys(args)) if (!['_', 'json'].includes(key) && !allowed[command].includes(key) && !(business && ['transport', 'device'].includes(key))) reject('invalid-arguments', `${command} 不接受 --${key}`);

  if (command === 'login') {
    const { login } = await import('../lib/login.mjs');
    const link = args.link || loadLink();
    if (!link) reject('link-required', '请用 --link 提供桌面端 Web 远控链接');
    const result = await login({ link: localLink(link).url, timeoutMs: positive(args.timeout, 15, 'timeout') * 60_000,
      port: positive(args.port, 9337, 'port'), chrome: args.chrome,
      onTick: ({ url }) => process.stderr.write(`登录进行中：${url}\n`) });
    emit({ ok: true, command, ...result, ...(args.push ? { push: await pushToHub() } : {}) }); return;
  }
  if (command === 'pair') {
    if (!args.hub) reject('hub-required', '请用 --hub 指定地址');
    const url = args.hub.replace(/\/+$/, '');
    if (args.code) {
      let parsed;
      try { parsed = new URL(url); } catch { reject('invalid-hub-url', 'Hub 地址无效'); }
      if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)))) {
        reject('invalid-hub-url', '授权码配对需要 HTTPS（仅本机测试可使用 HTTP）');
      }
      const previous = loadHub();
      if (!previous && fs.existsSync(path.join(home(), 'hub.json'))) reject('invalid-hub-config', '现有 Hub 配置无法解析，不会覆盖');
      if (previous?.url && previous.url.replace(/\/+$/, '') !== url) reject('different-hub-configured', '已有不同 Hub 配置；请先使用单独的 ZCODE_REMOTE_HOME');
      if (process.env.ZCODE_HUB_URL && process.env.ZCODE_HUB_URL.replace(/\/+$/, '') !== url) reject('different-hub-configured', 'ZCODE_HUB_URL 指向不同 Hub；请先检查环境变量');
      let code;
      if (process.stdin.isTTY) {
        const input = createInterface({ input: process.stdin, output: process.stderr });
        try { code = (await input.question('粘贴服务器生成的一次性授权码：')).trim(); } finally { input.close(); }
      } else code = fs.readFileSync(0, 'utf8').trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(code)) reject('invalid-pairing-code', '授权码格式不正确');
      const result = await hubRequest(url, '', '/v1/pair/redeem', { method: 'POST', body: { code } });
      if (typeof result.token !== 'string' || result.token.length < 32 || /\s/.test(result.token)) reject('no-codex-token', 'Hub 没有返回有效工具令牌');
      saveHubAddress(url);
      saveCodexToken(result.token);
      emit({ ok: true, command, url, codexTokenSaved: true,
        ...(process.env.ZCODE_HUB_TOKEN && process.env.ZCODE_HUB_TOKEN !== result.token ? { warning: 'ZCODE_HUB_TOKEN 会覆盖刚保存的令牌，请检查该环境变量' } : {}),
        hint: '接入 MCP：zcode-bridge mcp-config --client codex --transport hub --apply' }); return;
    }
    const token = fs.readFileSync(0, 'utf8').trim();
    if (token.length < 32 || /\s/.test(token)) reject('invalid-admin-token', '标准输入中的管理 token 无效');
    await hubRequest(url, token, '/v1/admin/status');
    const { token: toolToken } = await hubRequest(url, token, '/v1/admin/codex-token');
    if (!toolToken) reject('no-codex-token', 'hub 没有返回工具 token');
    saveHub({ url, adminToken: token }); saveCodexToken(toolToken);
    // P6：收尾提示——agent 看到即执行的接入命令（幂等，可重复跑）
    emit({ ok: true, command, url, codexTokenSaved: true,
      hint: '接入 MCP：zcode-bridge mcp-config --client codex --apply（--client 可选 codex / claude-code / cursor / gemini-cli；幂等可重跑，详见该命令 --help）' }); return;
  }
  if (command === 'upgrade') {
    const { runUpgrade, collectUpgradeStatus } = await import('../lib/upgrade.mjs');
    const hub = loadHub();
    if (!hub?.url || !hub.adminToken) reject('upgrade-incorrect-hub', '未配对 hub：先 zcode-bridge pair --hub <地址>（管理 token 从标准输入读）');
    const ssh = args.ssh || 'tencent';
    const remoteDir = args['remote-dir'] || '/opt/zcode-bridge';
    const timeoutSec = positive(args.timeout, 900, 'timeout');
    // --check 只读：仅收集状态（local/hub/desktop/兼容性/可部署性），不部署
    if (args.check === true) {
      const status = await collectUpgradeStatus({ hubUrl: hub.url, adminToken: hub.adminToken });
      emit({ command, action: 'check', ...status });
      return;
    }
    // --dry-run（F9）：目标校验 + rsync 预览将变更的文件，不执行 deploy.sh
    if (args['dry-run'] === true) {
      // R19-A：预览只读、独立于部署决策（同版本/降级差异都可预览，不需要 --force/--allow-downgrade）
      const outcome = await runUpgrade({ hubUrl: hub.url, adminToken: hub.adminToken, ssh, remoteDir, timeoutSec,
        skipConfirm: true, dryRun: true });
      emit({ command, ...outcome }); return;
    }
    const outcome = await runUpgrade({
      hubUrl: hub.url, adminToken: hub.adminToken, ssh, remoteDir, timeoutSec,
      skipConfirm: args.yes === true,
      allowDowngrade: args['allow-downgrade'] === true, // F3：降级必须显式 --allow-downgrade
      force: args.force === true, // F5：版本一致但代码不同时强制重部署
      confirm: async status => {
        if (!process.stdin.isTTY) { process.stderr.write('非交互环境：未获 --yes，取消部署\n'); return false; }
        process.stderr.write(`即将部署 local=${status.local} → ${ssh}:${remoteDir}（hub=${status.hub}）。确认？[y/N] `);
        const answer = await new Promise(resolve => {
          let buf = '';
          const onData = chunk => { buf += chunk; if (buf.includes('\n')) { process.stdin.removeListener('data', onData); resolve(buf.trim().toLowerCase()); } };
          process.stdin.on('data', onData);
        });
        return answer === 'y' || answer === 'yes';
      },
    });
    emit({ command, ...outcome }); return;
  }
  if (command === 'push') { emit({ ok: true, command, ...(await pushToHub()) }); return; }
  if (command === 'phone-link') {
    const hub = loadHub();
    if (!hub?.url || !hub.adminToken) reject('hub-not-paired', '请先 pair');
    const { token } = await hubRequest(hub.url, hub.adminToken, '/v1/admin/phone-token');
    if (!token) reject('no-phone-token', 'hub 没有返回手机 token');
    emit({ ok: true, command, link: `${hub.url}/#token=${token}` }); return;
  }
  if (command === 'setup') {
    const { selectClient, previewSetup, applySetup } = await import('../lib/integration/setup.mjs');
    if (args.profile && !['full', 'collaboration', 'minimal', 'readonly'].includes(args.profile)) reject('invalid-arguments', 'invalid profile');
    if (args.policy && !['strict', 'guided', 'off'].includes(args.policy)) reject('invalid-arguments', 'invalid policy');
    const { command: launcher, args: cliArgs } = mcpLaunch(args);
    const env = { ZCODE_REMOTE_HOME: home() };
    const sourceDir = fileURLToPath(new URL('../skills/zcode-bridge', import.meta.url));
    let client = args.client;
    if (client === undefined) {
      const chosen = await selectClient({ isTTY: Boolean(process.stdin.isTTY), ask: async question => {
        const input = createInterface({ input: process.stdin, output: process.stderr });
        try { return await input.question(question); } finally { input.close(); }
      } });
      if (chosen.mode !== 'selected') { emit({ ok: true, command, ...chosen }); return; }
      client = chosen.client;
    }
    if (!CLIENTS.includes(client)) reject('invalid-arguments', `--client 必须是 ${CLIENTS.join(' / ')} 之一`);
    const fields = { client, command: launcher, args: cliArgs, timeoutMs: waitMaxBudgetMs()+60000, env, sourceDir };
    const outcome = args['dry-run'] ? previewSetup(fields) : applySetup(fields);
    emit({ ok: true, command, ...outcome, env });
    if (outcome.ok === false) process.exitCode = 1;
    return;
  }
  if (command === 'doctor') {
    const { availableClients } = await import('../lib/integration/setup.mjs');
    const { checkClient } = await import('../lib/integration/doctor.mjs');
    if (args.client && !CLIENTS.includes(args.client)) reject('invalid-arguments', `--client 必须是 ${CLIENTS.join(' / ')} 之一`);
    if (args.profile && !['full', 'collaboration', 'minimal', 'readonly'].includes(args.profile)) reject('invalid-arguments', 'invalid profile');
    if (args.policy && !['strict', 'guided', 'off'].includes(args.policy)) reject('invalid-arguments', 'invalid policy');
    const { command: launcher, args: cliArgs } = mcpLaunch(args);
    const env = { ...process.env, ZCODE_REMOTE_HOME: home() };
    const sourceDir = fileURLToPath(new URL('../skills/zcode-bridge', import.meta.url));
    const targets = args.client ? [args.client]
      : availableClients({ homeDir: os.homedir() }).filter(item => item.installed).map(item => item.client);
    if (!targets.length) {
      emit({ ok: false, command, checks: [], error: 'no-client-installed', hint: `先运行 setup --client ${CLIENTS[0]} 安装` });
      process.exitCode = 1;
      return;
    }
    const checks = [];
    for (const client of targets) checks.push(await checkClient({ client, command: launcher, args: cliArgs,
      timeoutMs: waitMaxBudgetMs()+60000, env, sourceDir, homeDir: os.homedir() }));
    const ok = checks.every(item => item.ok);
    emit({ ok, command, checks, ...(ok ? {} : { hint: '按 checks[].config.differences、skill|plugin 的 files[].status / problems 与 mcp.error 定位偏差' }) });
    if (!ok) process.exitCode = 1;
    return;
  }
  // 设备选择：--device 对 mcp 写入桥的环境默认（ZCODE_DEVICE，hub/direct 通用），mcp-config 写入
  // 启动 args；其余业务命令在下方逐次传入参数
  const bridgeEnv = args.device !== undefined ? { ...process.env, ZCODE_DEVICE: args.device } : process.env;
  const { createBridge } = await import('../lib/bridge.mjs');
  const bridge = createBridge({ transport: args.transport, env: bridgeEnv });
  // 启动前检查选择值；mcp 模式不向 stdout 输出 CLI 摘要。
  bridge.selectedTransport();
  if (command === 'mcp') {
    const { startMcpServer } = await import('../mcp/server.mjs');
    startMcpServer({ bridge, profile: args.profile, policy: args.policy });
    return;
  }
  if (command === 'mcp-config') {
    const { installAddon, addonKey, codexConfigGuard } = await import('../lib/integration/setup.mjs');
    // R20-G：--device 是启动 args 的真实一部分；ZCODE_REMOTE_HOME 真实写入 env（保留用户其他 env 键）
    if(args.profile&&!['full','collaboration','minimal','readonly'].includes(args.profile))reject('invalid-arguments','invalid profile');
    if(args.policy&&!['strict','guided','off'].includes(args.policy))reject('invalid-arguments','invalid policy');
    const { command: launcher, args: cliArgs } = mcpLaunch(args);
    const env = { ZCODE_REMOTE_HOME: home() };
    // P4：--client 指定客户端（可加 --apply 直接写入）；不带 --client 保持原有 --format 打印模式
    if (args.client !== undefined || args.apply) {
      const client = args.client;
      if (!client || !CLIENTS.includes(client)) {
        reject('invalid-arguments', `--client 必须是 ${CLIENTS.join(' / ')} 之一${args.apply ? '（--apply 需要指定客户端）' : ''}`);
      }
      const fields = { client, command: launcher, args: cliArgs, timeoutMs: waitMaxBudgetMs()+60000, env };
      if (args.apply) {
        // 已启用的 Bridge 插件自带 MCP、或同时启用多个：不再写第二份配置
        const guard = client === 'codex' ? codexConfigGuard() : { blocked: false };
        const applied = guard.blocked
          ? { ok: false, client, changed: false, error: guard.error, managedBy: guard.plugin ?? null, message: guard.message }
          : applyMcpConfig(fields);
        // 工作说明随 --apply 一起装：Codex 是本地插件，claude-code 是 Skill，其余客户端只装 MCP
        const addon = client === 'codex' || client === 'claude-code'
          ? installAddon({ client, sourceDir: fileURLToPath(new URL('../skills/zcode-bridge', import.meta.url)), homeDir: os.homedir() }) : null;
        emit({ command, ...applied, [addonKey(client)]: addon, env });
        if (applied.ok === false || addon?.ok === false) process.exitCode = 1;
      } else {
        emit({ command, ...previewMcpConfig(fields), env });
      }
      return;
    }
    if (args.format === 'toml') {
      const quoted = value => JSON.stringify(value);
      const envLines = Object.entries(env).map(([key, value]) => `${key} = ${quoted(value)}`).join('\n');
      process.stdout.write(`[mcp_servers.zcode_bridge]\ncommand = ${quoted(launcher)}\nargs = ${JSON.stringify(cliArgs)}\n[mcp_servers.zcode_bridge.env]\n${envLines}\n`);
    } else {
      if (args.format && args.format !== 'json') reject('invalid-arguments', 'format 必须为 json / toml');
      emit({ mcpServers: { zcode_bridge: { command: launcher, args: cliArgs, env } } });
    }
    return;
  }
  if (args.workspace && ['history', 'send'].includes(command)) process.stderr.write('workspace 参数兼容保留；以桌面会话实际所属工作区为准。\n');
  const tool = { status: 'zcode_status', list: 'zcode_list_sessions', history: 'zcode_read_session', send: 'zcode_send_message', models: 'zcode_list_models', create: 'zcode_create_session', resolve: 'zcode_resolve_interaction', reconcile: 'zcode_reconcile_send', devices: 'zcode_list_devices', stop: 'zcode_stop_session', archive: 'zcode_archive_sessions', pin: 'zcode_pin_session', wait: 'zcode_wait', 'rename-device': 'zcode_rename_device' }[command];
  let params = {};
  if (command === 'models') params = {
    ...(args.q !== undefined ? { q: args.q } : {}),
    ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}),
    ...(args.session !== undefined ? { session_id: args.session } : {}),
  };
  if (command === 'create') params = { workspace: args.workspace, model: args.model,
    text: args.text === '-' ? fs.readFileSync(0, 'utf8') : args.text,
    ...(args.effort !== undefined ? { effort: args.effort } : {}), ...(args['request-id'] ? { request_id: args['request-id'] } : {}) };
  if (command === 'list') params = { ...(args.workspace !== undefined ? { workspace: args.workspace } : {}), ...(args.q !== undefined ? { q: args.q } : {}), ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}) };
  if (command === 'history') params = { session_id: args.session, ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}), ...(args.full ? { full: true } : {}), ...(args.state ? { include_state: true } : {}) };
  if (command === 'send') params = { session_id: args.session, text: args.text === '-' ? fs.readFileSync(0, 'utf8') : args.text,
    ...(args.mode !== undefined ? { mode: args.mode } : {}), ...(args.wait !== undefined ? { wait_seconds: Number(args.wait) } : {}),
    ...(args['auto-approve'] !== undefined ? { auto_approve: args['auto-approve'] !== 'false' } : {}) };
  if (command === 'wait') params = { operation_id: args.operation, ...(args['timeout-ms'] !== undefined ? { timeout_ms: Number(args['timeout-ms']) } : {}) };
  if (command === 'rename-device') params = { device: args.device, name: args.name ?? '',
    ...(args['if-revision'] !== undefined ? { if_revision: Number(args['if-revision']) } : {}) };
  if (command === 'stop') params = { session_id: args.session };
  if (command === 'reconcile') params = { session_id: args.session, command_id: args['command-id'] };
  if (command === 'archive') params = { session_ids: [].concat(args.session), ...(args.unarchive ? { archived: false } : {}) };
  if (command === 'pin') params = { session_id: args.session, ...(args.unpin ? { pinned: false } : {}) };
  if (command === 'resolve') {
    // --option 可重复：一个即 option_id，多个即 options（多选题 / 多题表单）
    const option = args.option === undefined ? [] : [].concat(args.option);
    params = { session_id: args.session, interaction_id: args.interaction,
      ...(option.length > 1 ? { options: option } : option.length ? { option_id: option[0] } : {}),
      ...(args.text !== undefined ? { text: args.text === '-' ? fs.readFileSync(0, 'utf8') : args.text } : {}),
      ...(args.action !== undefined ? { action: args.action } : {}) };
  }
  // 设备选择：--device 随每次业务调用传给桥（devices 用它校验设备；mcp / mcp-config 已在上方写入环境默认）
  if (args.device !== undefined) params = { ...params, device: args.device };
  try {
    const result = await bridge.call(tool, params);
    emit({ command, ...result });
    if (result.ok === false) process.exitCode = 1;
  } finally { bridge.close(); }
}
main().catch(async error => {
  const { errorResult } = await import('../lib/bridge.mjs');
  process.stderr.write(JSON.stringify(errorResult(error)) + '\n');
  process.exitCode = 1;
});
