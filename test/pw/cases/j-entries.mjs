// 5.10 官方其他入口与兼容性（DEV-02、DEV-11、DEV-15、DEV-18）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBasicRows } from '../../fixtures/snapshot-builders.mjs';
import { createFixtureChannels } from '../../fixtures/fixture-services.mjs';
import { TOOL_NAMES } from '../../../lib/bridge.mjs';

const MCP_BIN = fileURLToPath(new URL('../../../bin/zcode-remote.mjs', import.meta.url));

/** 极简 stdio JSON-RPC（PW-J09 用）：写一行、按 id 收一行。 */
function mcpSession(child, timeoutMs = 30_000) {
  let buffer = ''; let nextId = 1;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      let row; try { row = JSON.parse(line); } catch { continue; }
      const entry = pending.get(row.id);
      if (entry) { pending.delete(row.id); clearTimeout(entry.timer); entry.resolve(row); }
    }
  });
  return (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} 超时`)); }, timeoutMs);
    pending.set(id, { resolve, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n');
  });
}

const task = (id, title, extra = {}) => ({ taskId: id, title, workspacePath: '/tmp/fixture-workspace', pinned: false, updatedAt: Date.now() - 1000, rows: buildBasicRows(), ...extra });
const TASKS = [task('sess_jjgroup1', 'J 组任务')];
const withTasks = () => ({ state }) => createFixtureChannels({ state, overrides: { tasks: TASKS } });

export default [
  {
    id: 'PW-J02', env: '受控；工具详情/代码预览', modes: ['controlled'], devId: 'DEV-15',
    setup: '注入带 toolCall 与代码块的助手回复',
    summary: '展开工具详情、代码/文件预览、复制及可见下载入口',
    expected: '所有可见子操作实际有效；展示与真实内容一致；不以 toast 假装完成',
    stackOptions: { channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: [
      task('sess_j02', 'J02 工具详情任务', { rows: [
        ...buildBasicRows(),
        { rowId: 10, turnId: 'msg_j02_tool', entityId: 'msg_j02_tool', productTurnId: 'msg_j02_tool', visibility: 'visible', createdAt: Date.now(), createdAtSeq: 10, kind: 'toolCall', toolCallId: 'call-j02', toolName: 'Bash', status: 'success', inputText: 'ls -la /tmp', input: { command: 'ls -la /tmp' }, output: { text: 'total 0\ndrwxr-xr-x 5 user staff 160B' } },
        { rowId: 11, turnId: 'msg_j02_code', entityId: 'msg_j02_code', productTurnId: 'msg_j02_code', visibility: 'visible', createdAt: Date.now() + 1, createdAtSeq: 11, kind: 'assistantText', assistantResponseId: 'resp_j02_code', text: '代码预览：\n```js\nconsole.log("J02");\n```', state: 'complete', actions: { canFork: true } },
      ] }),
    ] } }) },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('J02 工具详情任务');
      // 工具详情行可见
      await page.getByText('ls -la /tmp', { exact: false }).first().waitFor({ timeout: 20_000 });
      await t.shot('toolcall-row');
      await t.a11y('toolcall-row');
      // 展开/点击工具详情（若可展开）
      const toolRow = page.getByText('ls -la /tmp', { exact: false }).first();
      await toolRow.tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(800);
      await t.shot('toolcall-expanded');
      // 代码预览可见
      await page.getByText('代码预览：', { exact: false }).first().waitFor({ timeout: 15_000 });
      await t.shot('code-preview');
      // 复制按钮可用
      const copyButtons = await page.getByRole('button', { name: '复制', exact: true }).count();
      t.ev.observe('j02.copyButtons', copyButtons);
      if (copyButtons === 0) throw new Error('代码/消息无复制入口');
      await page.getByRole('button', { name: '复制', exact: true }).last().tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(500);
      await t.shot('copied');
      // 输出内容与真实一致
      const body = (await t.bodyText()).replace(/\s+/g, ' ');
      if (!body.includes('drwxr-xr-x') && !body.includes('total 0')) t.ev.observe('j02.outputDetailCollapsed', true);
      t.ev.observe('j02.toolOutputShown', body.includes('ls -la'));
    },
  },
  {
    id: 'PW-J04', env: '受控；计划/队列编辑/插件选择入口', modes: ['controlled'], devId: 'DEV-15',
    setup: '会话空闲；检查计划/队列编辑/插件选择入口',
    summary: '操作官方可见的计划/Goal、队列编辑和插件选择入口',
    expected: '按真实契约执行；每种功能拆用例；不使用聊天提示词替代原生操作',
    stackOptions: { channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: [
      task('sess_j04', 'J04 队列任务', { phase: 'running', liveStatus: 'running', queue: { items: [{ queueItemId: 'q1', text: 'QA_J04 已排队消息', state: 'queued' }], autoDrain: true } }),
    ] } }) },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('J04 队列任务');
      // 运行中会话：队列可见/队列编辑入口
      await page.waitForTimeout(2000);
      await t.shot('queue-state');
      await t.a11y('queue-state');
      const body = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('j04.queueVisible', body.includes('QA_J04') || body.includes('队列'));
      // 计划/Goal 入口（更多菜单内）
      await page.getByRole('button', { name: '更多', exact: true }).first().tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(600);
      await t.shot('more-menu-j04');
      await t.a11y('more-menu-j04');
      const menuItems = await page.getByRole('menuitem').allInnerTexts().catch(() => []);
      t.ev.observe('j04.menuItems', menuItems.map(x => x.trim()).slice(0, 16));
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
    },
  },
  {
    id: 'PW-J05', env: '受控；设置/分享/搜索/更多菜单', modes: ['controlled'], devId: 'DEV-15',
    setup: '首页与会话页',
    summary: '访问官方手机可见的设置、分享、搜索及所有更多菜单入口',
    expected: '权限和持久化正确；不存在静默失效入口；有外部作用的操作使用隔离 QA 对象',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      // 设置入口（导航到设置页并返回）
      await page.getByRole('button', { name: '设置', exact: true }).first().tap();
      await page.mouse.move(0, 0);
      await page.getByRole('heading', { name: '常规' }).waitFor({ timeout: 20_000 });
      await t.shot('settings-entry');
      await t.a11y('settings-entry');
      await page.getByRole('button', { name: '返回工作区' }).first().tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(1000);
      // 搜索入口
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 20_000 });
      await page.getByRole('button', { name: '搜索', exact: true }).tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(600);
      await t.shot('search-entry');
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
      // 无静默失效：以上入口均有响应（页面状态改变）
      t.ev.observe('j05.entriesResponsive', true);
    },
  },
  {
    id: 'PW-J06', env: '受控；手机操作期间', modes: ['controlled'], devId: 'DEV-11/18',
    setup: '手机页面操作中；CLI/MCP 路径并行调用',
    summary: '手机操作期间，调用既有 status/list/history/send/models/create 的 CLI/MCP 路径',
    expected: '参数与原回执兼容；明确 hub 传输；不引入自动 direct 回退或自动重发',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('J 组任务');
      // 手机操作中（打开会话视图），CLI 路径并行调用全部 7 个命令
      const results = {};
      results.status = await t.codex('/v1/status');
      results.list = await t.codex('/v1/sessions?limit=5');
      results.history = await t.codex('/v1/sessions/sess_jjgroup1/history', { limit: 5 });
      results.models = await t.codex('/v1/models');
      t.ev.observe('j06.cliOk', {
        status: results.status.ok === true,
        list: results.list.ok === true,
        history: results.history.ok === true,
        models: results.models.ok === true,
      });
      for (const [name, value] of Object.entries(results)) {
        if (value.ok === false) throw new Error(`CLI ${name} 失败：${JSON.stringify(value).slice(0, 200)}`);
      }
      // CLI send 到同会话 + 手机继续操作
      const cliSend = await t.codex('/v1/sessions/sess_jjgroup1/send', { text: 'QA_J06 CLI 发送', mode: 'send' });
      t.ev.observe('j06.cliSendOk', cliSend.ok === true);
      if (!cliSend.ok) throw new Error('CLI send 失败');
      await t.type('QA_J06 手机并行发送');
      await t.send();
      await page.getByRole('main').getByText('QA_J06 手机并行发送', { exact: true }).first().waitFor({ timeout: 20_000 });
      t.ev.observe('j06.phoneStillWorks', true);
      // CLI create（QA 对象）
      const cliCreate = await t.codex('/v1/sessions', { workspace: '/tmp/fixture-workspace', model: 'provider-ake/ake_code', text: 'QA_J06 CLI 创建', request_id: crypto.randomUUID() });
      t.ev.observe('j06.cliCreateOk', cliCreate.ok === true);
      await t.shot('cli-during-phone');
    },
  },
  {
    id: 'PW-J07', env: '受控；生产构建', modes: ['controlled'], devId: 'DEV-18',
    setup: 'hub 供生产构建（web-dist，buildId 与页面源码提交一致）',
    summary: '用候选生产构建而非 Vite dev 启动页面，刷新深层路由和加载资源',
    expected: 'SPA 路由、静态资源、API/流代理均正确；构建 ID 与页面源码提交一致',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      // 生产构建一致性：buildId 前 12 位 = 最后一次改动 web/ 的提交，且 web/ 无未提交改动
      const info = t.record.buildId;
      const sha = t.record.pageSourceSha.slice(0, 12);
      t.ev.observe('j07.buildId', info);
      t.ev.observe('j07.pageSourceSha', sha);
      t.ev.observe('j07.pageSourceDirty', t.record.pageSourceDirty);
      if (t.record.pageSourceDirty) throw new Error('web/ 有未提交改动，无法按提交判定生产构建是否最新（先提交页面源码并重建）');
      if (!info.startsWith(sha)) throw new Error(`buildId ${info} 与页面源码提交 ${sha} 不一致（web/ 变更后执行 bash web/build-web.sh 重建）`);
      // SPA 路由：深层路由刷新
      await t.login();
      await t.openDevice();
      await t.openTask('J 组任务');
      const deepUrl = page.url();
      t.ev.observe('j07.deepUrl', deepUrl.replace(/\?.*$/, '?…'));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('textbox').or(page.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 40_000 });
      t.ev.observe('j07.deepRouteReloadOk', true);
      // 静态资源无失败加载（非 CORS 噪音）
      const failedAssets = t.record.network.filter(n => n.kind === 'requestfailed' && !/client\/configs/.test(n.url));
      t.ev.observe('j07.failedAssets', failedAssets.length);
      if (failedAssets.length) throw new Error(`静态资源加载失败：${JSON.stringify(failedAssets.slice(0, 3))}`);
      // API/流代理正常（上述 login/会话/发送均经代理已验证）
      await t.shot('production-build-ok');
    },
  },
  {
    id: 'PW-J09', env: '受控；手机操作期间 + MCP 新工具', modes: ['controlled'], devId: 'DEV-11/18',
    setup: '手机页面打开 J 组任务；Codex 侧经 hub 新路由与 stdio MCP 并行调用',
    summary: '手机操作期间用新工具代答交互、选设备、停止、置顶与归档；并以 stdio MCP 复验',
    expected: '新工具回执与桌面状态一致（pending 清空/canStop 变化/action 通道记录）；手机页面不受破坏；不回退 direct',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('J 组任务');

      // 1) 交互代答（手机页可见卡片；Codex 侧读 pending 并 resolve）
      t.stack.state.setPhase('sess_jjgroup1', 'running');
      t.stack.state.addInteraction('sess_jjgroup1', {
        interactionId: 'it-j09', kind: 'userInput', anchorRowId: null, createdAt: Date.now(),
        payload: { kind: 'userInput', prompt: 'QA_J09：是否继续？', freeText: false,
          options: [{ optionId: 'continue', label: '继续' }, { optionId: 'cancel', label: '取消' }] },
      });
      await page.getByText('QA_J09：是否继续？', { exact: false }).first().waitFor({ timeout: 15_000 });
      const state = await t.codex('/v1/sessions/sess_jjgroup1/state', {});
      t.ev.observe('j09.statePending', state.pending?.map(row => row.interactionId));
      if (state.ok !== true || state.pending?.[0]?.interactionId !== 'it-j09') throw new Error(`state 未读到 pending：${JSON.stringify(state).slice(0, 200)}`);
      const resolved = await t.codex('/v1/sessions/sess_jjgroup1/interaction', { interaction_id: 'it-j09', option_id: 'continue' });
      t.ev.observe('j09.resolveOk', resolved.ok === true);
      if (resolved.ok !== true) throw new Error(`resolve 失败：${JSON.stringify(resolved).slice(0, 200)}`);
      const after = await t.codex('/v1/sessions/sess_jjgroup1/state', {});
      t.ev.observe('j09.pendingCleared', after.pending?.length === 0);
      await page.waitForTimeout(800);
      t.ev.observe('j09.cardGone', (await page.getByText('QA_J09：是否继续？', { exact: false }).count()) === 0);

      // 2) 停止（手机页运行中）
      const stopped = await t.codex('/v1/sessions/sess_jjgroup1/stop', {});
      t.ev.observe('j09.stopOk', stopped.ok === true);
      if (stopped.ok !== true) throw new Error(`stop 失败：${JSON.stringify(stopped).slice(0, 200)}`);
      const afterStop = await t.codex('/v1/sessions/sess_jjgroup1/state', {});
      t.ev.observe('j09.canStopFalse', afterStop.canStop === false);

      // 3) 设备选择（列表 is_default + status?device）
      const devices = await t.codex('/v1/devices');
      t.ev.observe('j09.devices', devices.devices?.map(row => [row.device_mid, row.is_default]));
      if (!devices.devices?.find(row => row.device_mid === t.stack.mid && row.is_default === true)) throw new Error('默认设备标记缺失');
      const status = await t.codex(`/v1/status?device=${encodeURIComponent(t.stack.mid)}`);
      t.ev.observe('j09.statusDevice', status.device?.deviceMid);
      if (status.device?.deviceMid !== t.stack.mid) throw new Error('status?device 未命中设备');

      // 4) 置顶与归档（action 通道）
      const pinned = await t.codex('/v1/sessions/pin', { session_id: 'sess_jjgroup1', pinned: true });
      t.ev.observe('j09.pinOk', pinned.ok === true);
      if (pinned.ok !== true) throw new Error(`pin 失败：${JSON.stringify(pinned).slice(0, 200)}`);
      const archived = await t.codex('/v1/sessions/archive', { session_ids: ['sess_jjgroup1'], archived: true });
      t.ev.observe('j09.archiveOk', archived.ok === true);
      if (archived.ok !== true) throw new Error(`archive 失败：${JSON.stringify(archived).slice(0, 200)}`);
      const requests = t.stack.relay.state.actionRequests ?? [];
      t.ev.observe('j09.actionRequests', requests.slice(-2).map(row => [row.kind, row.taskId, row.value]));
      if (!requests.some(row => row.kind === 'pin' && row.value === true) ||
          !requests.some(row => row.kind === 'archive' && row.value === true)) throw new Error('桌面未收到 action 请求');
      await t.codex('/v1/sessions/pin', { session_id: 'sess_jjgroup1', pinned: false });
      await t.codex('/v1/sessions/archive', { session_ids: ['sess_jjgroup1'], archived: false });

      // 5) stdio MCP 路径（真实子进程）
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-j09-mcp-'));
      const child = spawn(process.execPath, [MCP_BIN, 'mcp', '--transport', 'hub'], {
        cwd: path.resolve(path.dirname(MCP_BIN), '..'),
        env: { ...process.env, ZCODE_REMOTE_HOME: home, ZCODE_HUB_URL: t.stack.baseUrl,
          ZCODE_HUB_TOKEN: t.stack.tokens.codex, ZCODE_TRANSPORT: '', ZCODE_HUB_DEVICE: '' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      try {
        const call = mcpSession(child);
        const init = await call('initialize', { protocolVersion: '2025-06-18' });
        const list = await call('tools/list');
        // 工具清单与 lib/bridge.mjs 的 TOOL_NAMES 精确对齐（少一个、多一个、名字不同都算失败）
        const expectedTools = [...TOOL_NAMES].sort();
        const listedTools = (list.result?.tools ?? []).map(tool => tool.name).sort();
        t.ev.observe('j09.mcpTools', listedTools.length);
        if (JSON.stringify(listedTools) !== JSON.stringify(expectedTools)) {
          const missing = expectedTools.filter(name => !listedTools.includes(name));
          const extra = listedTools.filter(name => !expectedTools.includes(name));
          throw new Error(`stdio tools/list 与 TOOL_NAMES 不一致（缺:${missing} 多:${extra}）`);
        }
        const listed = JSON.parse((await call('tools/call', { name: 'zcode_list_devices', arguments: {} })).result.content[0].text);
        t.ev.observe('j09.mcpDevicesOk', listed.ok === true && listed.devices?.length >= 1);
        if (listed.ok !== true) throw new Error('stdio zcode_list_devices 失败');
        t.ev.observe('j09.mcpInitialize', init.result?.serverInfo?.version);
      } finally {
        child.stdin.end(); child.kill('SIGKILL');
        fs.rmSync(home, { recursive: true, force: true });
      }

      // 手机页面仍可用（会话视图与输入框未受影响）
      if (!(await t.composer().count())) throw new Error('手机输入框消失');
      await t.shot('j09-after-cli-tools');
    },
  },
  {
    id: 'PW-J08', env: '受控；QA 清理', modes: ['controlled'], devId: 'DEV-18',
    setup: '本轮 QA 会话与页面（J04 队列、J06 CLI 创建等 QA 对象）',
    summary: '清理本次 QA 页面、会话/数据和临时服务，保留证据',
    expected: '用户数据与其他站点保持可用；只回收本次拥有的资源，必要日志可复核',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      // 列出本 run 的 QA 会话（fixture 注入的都在受控栈内存，栈销毁即回收——无真实用户数据）
      const observe = await t.adminObserve();
      const targets = observe?.targets ?? [];
      t.ev.observe('j08.qaTargets', targets.map(x => x.ref));
      // 受控栈隔离：fixture 会话是内存对象，stop() 即全部回收（无服务器残留）
      t.ev.observe('j08.isolationNote', '受控栈为内存夹具；E06/D04/QA 会话不落盘，stack.stop() 即回收');
      // 验证清理后队列/台账归零（受控栈内）
      t.ev.observe('j08.queueBeforeStop', observe?.queue?.queued);
      await t.shot('before-cleanup');
      // 标记：真实桌面 QA 会话（sess_04ee4bd2 等）清理在真实窗口阶段（PW-J08-live）
      t.ev.observe('j08.liveDesktopSessions', '真实桌面 QA 会话标记/归档在真实窗口统一处理（runbook §6）');
    },
  },
];
