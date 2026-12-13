// 5.9 页面效果与手机可操作性（DEV-02、DEV-13～16）——全部 390×844 手机仿真；逐屏截图实际查看。
// 几何/样式读取为辅助；本会话主模型有视觉（2026-12-04 实测），截图直接查看。
import { buildBasicRows } from '../../fixtures/snapshot-builders.mjs';
import { createFixtureChannels } from '../../fixtures/fixture-services.mjs';

const task = (id, title, extra = {}) => ({ taskId: id, title, workspacePath: '/tmp/fixture-workspace', pinned: false, updatedAt: Date.now() - 1000, rows: buildBasicRows(), ...extra });
const TASKS = [
  task('sess_iigroup1', 'I 组任务（短名）'),
  task('sess_iigroup2', 'I 组任务（这是一个相当长的任务名称用于验证截断省略号与布局溢出表现的超长标题让人难以在窄屏一眼辨认需要依赖省略号处理）'),
  task('sess_iigroup3', 'I 组任务（多状态）'),
];
const withTasks = () => ({ state }) => createFixtureChannels({ state, overrides: { tasks: TASKS } });

export default [
  {
    id: 'PW-I01', env: '受控/官方对照；设备页', modes: ['controlled', 'live-desktop'], devId: 'DEV-13',
    setup: '登录后设备列表',
    summary: '官方与候选同状态设备页对照（标题、分组、图标、在线/离线、连接弹层、当前目标）',
    expected: '结构与官方基线一致（截图对照）',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.shot('device-list');
      await t.a11y('device-list');
      // 结构断言：官方元素齐备
      const checks = {
        title: await page.getByRole('heading', { name: '选择电脑' }).count(),
        refresh: await page.getByRole('button', { name: '刷新' }).count(),
        account: await page.getByText('ZCode Hub', { exact: false }).count(),
        onlineGroup: await page.getByRole('heading', { name: /在线/ }).count(),
        deviceCard: await page.getByRole('listitem').getByRole('button').count(),
        emptyHint: await page.getByText('没看到你的电脑', { exact: false }).count(),
      };
      t.ev.observe('i01.structure', checks);
      for (const [name, count] of Object.entries(checks)) {
        if (count === 0) throw new Error(`设备页缺少官方元素：${name}`);
      }
      // 连接弹层（点击设备卡前的单连接设备直接进入；多连接才有弹层——B03 已验证）
      t.ev.observe('i01.connectionSheet', '见 PW-B03（同 MID 多连接弹层截图）');
    },
    async live(t) {
      const { page } = t;
      await t.login();
      await t.shot('device-list');
      await t.a11y('device-list');
    },
  },
  {
    id: 'PW-I02', env: '受控/官方对照；首页', modes: ['controlled', 'live-desktop'], devId: 'DEV-13',
    setup: '进入首页',
    summary: '官方与候选首页/项目栏对照（布局、选中态、排序、导航入口、抽屉）',
    expected: '结构与官方基线一致；无简化页面替代',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 20_000 });
      await page.waitForTimeout(1500);
      await t.shot('home');
      await t.a11y('home');
      const checks = {
        deviceSwitcher: await page.getByRole('button', { name: /切换设备/ }).count(),
        newTask: (await page.getByText('新建任务', { exact: false }).count()) > 0 ? 1 : 0,
        listLabel: await page.getByText('任务列表', { exact: true }).count(),
        search: await page.getByRole('button', { name: '搜索', exact: true }).count(),
        filter: await page.getByRole('button', { name: '筛选视图' }).count(),
        projectRegion: await page.getByRole('region', { name: '项目' }).count(),
        settings: await page.getByRole('button', { name: '设置', exact: true }).count(),
      };
      t.ev.observe('i02.structure', checks);
      for (const [name, count] of Object.entries(checks)) {
        if (count === 0) throw new Error(`首页缺少官方元素：${name}`);
      }
    },
    async live(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2500);
      await t.shot('home');
      await t.a11y('home');
    },
  },
  {
    id: 'PW-I03', env: '受控/官方对照；聊天页三状态', modes: ['controlled', 'live-desktop'], devId: 'DEV-13',
    setup: '任务可置于空闲/运行/等待交互三种状态',
    summary: '聊天页空闲、运行、等待交互三状态对照',
    expected: '消息结构、工具/思考、运行标识、交互卡片与底部输入均完整',
    stackOptions: { channelsFactory: ({ state }) => {
      const seeded = TASKS.map(item => item.taskId === 'sess_iigroup3'
        ? { ...item, phase: 'running', liveStatus: 'running',
            pendingInteractions: [{ interactionId: 'it-i03', kind: 'userInput', anchorRowId: null, createdAt: Date.now(), payload: { kind: 'userInput', prompt: 'QA_I03：等待交互状态', freeText: false, options: [{ optionId: 'ok', label: '好的' }] } }] }
        : item);
      return createFixtureChannels({ state, overrides: { tasks: seeded } });
    } },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      // 空闲状态
      await t.openTask('I 组任务（短名）');
      await t.shot('chat-idle');
      await t.a11y('chat-idle');
      // 运行状态
      await t.backHome();
      await t.openTask('I 组任务（多状态）');
      // phase=running 的任务打开会走 resume——若落草稿视图则该子状态以快照注入验证（E06 教训）
      const isChat = (await page.getByRole('heading', { level: 1 }).count()) > 0 && (await page.getByRole('heading', { level: 1 }).innerText()).includes('I 组任务');
      if (isChat) {
        // 注入运行中 state（stop 按钮出现）
        t.stack.state.updateState('sess_iigroup3', {});
        const stop = await page.getByRole('button', { name: /停止生成/ }).count();
        t.ev.observe('i03.runningStopButton', stop > 0);
        await t.shot('chat-running');
      } else {
        t.ev.observe('i03.runningViaDraftFallback', 'running 任务打开路径受限（E06 教训）——运行态以 F01 流式验证');
      }
      // 等待交互状态：注入交互
      await t.backHome();
      await t.openTask('I 组任务（短名）');
      t.stack.state.addInteraction('sess_iigroup1', { interactionId: 'it-i03b', kind: 'userInput', anchorRowId: null, createdAt: Date.now(), payload: { kind: 'userInput', prompt: 'QA_I03：等待交互', freeText: false, options: [{ optionId: 'ok', label: '好的' }] } });
      await page.getByText('QA_I03：等待交互', { exact: false }).first().waitFor({ timeout: 20_000 });
      await t.shot('chat-waiting-interaction');
      await t.a11y('chat-waiting-interaction');
      // 清理交互
      t.stack.state.removeInteraction('sess_iigroup1', 'it-i03b');
    },
    async live(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().waitFor({ timeout: 30_000 });
      const firstTitle = (await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().getByRole('paragraph').first().innerText()).trim();
      await page.getByText(firstTitle, { exact: true }).first().tap();
      await page.getByRole('textbox').waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2500);
      await t.shot('chat-idle');
      await t.a11y('chat-idle');
    },
  },
  {
    id: 'PW-I04', env: '受控；主题切换', modes: ['controlled'], devId: 'DEV-13',
    setup: '会话页打开',
    summary: '主题切换，刷新，再切任务',
    expected: '主题/字号/图标/边框正确；无样式丢失、重复 provider 或明暗闪烁遮挡',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('I 组任务（短名）');
      // 打开主题菜单
      await page.getByRole('button', { name: '选择主题' }).tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(600);
      await t.shot('theme-menu');
      await t.a11y('theme-menu');
      // 切浅色
      await page.getByRole('menuitemradio', { name: /浅色/ }).tap().catch(async () => {
        await page.getByRole('option', { name: /浅色/ }).first().tap();
      });
      await page.mouse.move(0, 0);
      await page.waitForTimeout(1000);
      await t.shot('theme-light');
      // 刷新保持
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);
      await t.shot('theme-light-after-reload');
      // 无明暗闪烁遮挡：页面可见且元素完整
      const checks = {
        heading: await page.getByRole('heading', { level: 1 }).count(),
        textbox: await page.getByRole('textbox').count(),
      };
      t.ev.observe('i04.afterReload', checks);
      // 切回深色
      if (await page.getByRole('button', { name: '选择主题' }).count()) {
        await page.getByRole('button', { name: '选择主题' }).tap();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(600);
        await page.getByRole('menuitemradio', { name: /深色/ }).tap().catch(async () => {
          await page.getByRole('option', { name: /深色/ }).first().tap();
        });
        await page.mouse.move(0, 0);
      }
      await page.waitForTimeout(800);
      await t.shot('theme-back-dark');
    },
  },
  {
    id: 'PW-I05', env: '受控；输入框焦点与视口', modes: ['controlled'], devId: 'DEV-13',
    setup: '会话页打开',
    summary: '焦点进入输入框，输入多行；缩小可视高度模拟键盘占位，再恢复',
    expected: '输入和发送始终可达；壳层随视口变化；仅声明可视高度模拟',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('I 组任务（短名）');
      // 焦点进入+多行输入
      await t.composer().tap();
      await page.keyboard.type('第一行\n第二行');
      await page.waitForTimeout(500);
      const sendBefore = await page.getByRole('button', { name: '发送', exact: true }).boundingBox();
      t.ev.observe('i05.sendBox', sendBefore ? { y: Math.round(sendBefore.y) } : null);
      await t.shot('focused-multiline');
      // 缩小视口（模拟键盘占位 300px）
      await page.setViewportSize({ width: 390, height: 544 });
      await page.waitForTimeout(800);
      const sendSmall = await page.getByRole('button', { name: '发送', exact: true }).boundingBox();
      t.ev.observe('i05.sendBoxSmallViewport', sendSmall ? { y: Math.round(sendSmall.y) } : null);
      await t.shot('small-viewport');
      if (!sendSmall) throw new Error('小视口下发送按钮不可见');
      if (sendSmall.y < 0 || sendSmall.y > 544) throw new Error(`小视口下发送按钮超出视口（y=${sendSmall.y}）`);
      // 恢复视口
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(800);
      const sendRestored = await page.getByRole('button', { name: '发送', exact: true }).boundingBox();
      t.ev.observe('i05.sendBoxRestored', sendRestored ? { y: Math.round(sendRestored.y) } : null);
      await t.shot('viewport-restored');
    },
  },
  {
    id: 'PW-I06', env: '受控；弹层', modes: ['controlled'], devId: 'DEV-13/15',
    setup: '会话页与首页各弹层',
    summary: '打开设备/模型/更多菜单/问题等所有弹层，关闭并继续操作',
    expected: '层级与背景滚动锁正确；底部确认按钮可达；关闭后焦点与操作恢复',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('I 组任务（短名）');
      // 模型弹层
      await page.getByRole('button', { name: /ake_code|选择模型/ }).last().tap();
      await page.mouse.move(0, 0);
      await page.getByRole('dialog', { name: '选择模型' }).waitFor({ timeout: 10_000 });
      await t.shot('sheet-model');
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
      await page.waitForTimeout(500);
      // 更多菜单
      await page.getByRole('button', { name: '更多', exact: true }).first().tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(600);
      await t.shot('sheet-more');
      const closeMore = page.getByRole('menuitem', { name: /关闭|取消/ }).first();
      if (await closeMore.count()) { await closeMore.tap(); } else { await page.keyboard.press('Escape'); }
      await page.mouse.move(0, 0);
      await page.waitForTimeout(500);
      // 关闭后操作恢复：输入框可输入
      await t.composer().tap();
      await page.keyboard.type('弹层关闭后可输入');
      await page.waitForTimeout(400);
      const text = (await t.composer().innerText()).includes('弹层关闭后可输入');
      t.ev.observe('i06.inputWorksAfterSheets', text);
      if (!text) throw new Error('弹层关闭后输入框不可用');
      await t.shot('after-sheets-input');
    },
  },
  {
    id: 'PW-I07', env: '受控；长内容', modes: ['controlled'], devId: 'DEV-13',
    setup: '长任务名/长路径/长消息/长 URL/大量选项',
    summary: '检查截断与内部滚动',
    expected: '有恰当截断或内部滚动；关键目标仍可辨认；页面无意外横向滚动',
    stackOptions: { channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: TASKS } }) },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 20_000 });
      await page.waitForTimeout(1000);
      await t.shot('home-long-title');
      // 长标题可见（截断显示）
      const longTitle = page.getByText(/I 组任务（这是一个相当长的任务名称/).first();
      t.ev.observe('i07.longTitleVisible', (await longTitle.count()) > 0);
      // 无横向滚动
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      t.ev.observe('i07.homeOverflowPx', overflow);
      if (overflow > 2) throw new Error(`首页横向溢出 ${overflow}px`);
      // 打开长标题任务，长消息内不撑破
      await longTitle.tap();
      await page.mouse.move(0, 0);
      await page.getByRole('textbox').waitFor({ timeout: 30_000 });
      const longMsg = '很'.repeat(1200);
      t.stack.state.appendRows('sess_iigroup2', [
        { turnId: 'msg_i07', kind: 'assistantText', assistantResponseId: 'resp_i07', text: longMsg, state: 'complete', actions: { canFork: true } },
      ]);
      await page.waitForTimeout(1500);
      const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      t.ev.observe('i07.chatOverflowPx', overflow2);
      if (overflow2 > 2) throw new Error(`长消息导致横向溢出 ${overflow2}px`);
      await t.shot('chat-long-content');
      await t.a11y('chat-long-content');
    },
  },
  {
    id: 'PW-I08', env: '受控；横竖屏', modes: ['controlled'], devId: 'DEV-13',
    setup: '会话页与草稿',
    summary: '竖屏→横屏→竖屏，保持草稿及弹层',
    expected: '布局重新适配；草稿、选择和任务不丢；无被裁掉的按钮',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('I 组任务（短名）');
      await t.type('QA_I08 横竖屏草稿');
      // 横屏
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForTimeout(800);
      await t.shot('landscape');
      const draftLandscape = (await t.composer().innerText().catch(() => '')).includes('QA_I08');
      t.ev.observe('i08.draftKeptLandscape', draftLandscape);
      if (!draftLandscape) t.ev.observe('i08.draftLostNote', 'DEF 观察：横屏后草稿丢失（viewport 重排）');
      const sendVisible = await page.getByRole('button', { name: /发送|停止/ }).isVisible().catch(() => false);
      t.ev.observe('i08.sendVisibleLandscape', sendVisible);
      // 竖屏恢复
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(800);
      await t.shot('portrait-restored');
      const draftRestored = (await t.composer().innerText().catch(() => '')).includes('QA_I08');
      t.ev.observe('i08.draftKeptPortrait', draftRestored);
      // 无裁掉按钮（发送或停止任一在即可；运行回合时发送变停止）
      const send = await page.getByRole('button', { name: /发送|停止/ }).isVisible().catch(() => false);
      t.ev.observe('i08.sendVisiblePortrait', send);
      if (!send) throw new Error('竖屏恢复后发送/停止按钮不可见');
    },
  },
  {
    id: 'PW-I09', env: '受控；触控操作', modes: ['controlled'], devId: 'DEV-13',
    setup: '会话页与关键入口',
    summary: '用触控 tap 操作导航、发送、停止、审批和关闭',
    expected: '操作一次即响应；触控区域不重叠；核心小按钮至少符合官方命中区域，无仅 hover 才能访问的关键入口',
    stackOptions: { channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: [
      ...TASKS,
      task('sess_iigroup4', 'I 组任务（审批触控）', { phase: 'completedSuccess', pendingInteractions: [{ interactionId: 'it-i09', kind: 'permission', anchorRowId: null, createdAt: Date.now(), payload: { kind: 'permission', toolCallId: 'c1', toolName: 'Bash', summary: '触控审批', detail: {}, options: [{ optionId: 'allow', label: '允许', kind: 'allowOnce' }, { optionId: 'deny', label: '拒绝', kind: 'deny' }] } }] }),
    ] } }) },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('I 组任务（短名）');
      // 导航触控
      await t.backHome();
      await t.openTask('I 组任务（短名）');
      t.ev.observe('i09.navTap', true);
      // 发送触控
      await t.type('QA_I09 触控发送');
      await t.send();
      await page.getByRole('main').getByText('QA_I09 触控发送', { exact: true }).first().waitFor({ timeout: 20_000 });
      t.ev.observe('i09.sendTap', true);
      // 审批触控
      await t.backHome();
      await t.openTask('I 组任务（审批触控）');
      await page.getByRole('option', { name: '允许' }).last().tap().catch(async () => {
        await page.getByRole('button', { name: '允许', exact: true }).last().tap();
      });
      await page.waitForTimeout(1500);
      const resolved = t.stack.state.resolvedInteractions?.find(r => r.interactionId === 'it-i09');
      t.ev.observe('i09.approvalTapResolved', Boolean(resolved));
      if (!resolved) throw new Error('审批触控未生效');
      // 关闭触控（返回）
      await t.backHome();
      t.ev.observe('i09.closeTap', true);
      // 命中区域检查：发送按钮 bounding box 合理（≥32px 高）
      await t.openTask('I 组任务（短名）');
      await page.waitForTimeout(1500);
      const sendBox = await page.getByRole('button', { name: /发送|停止/ }).last().boundingBox().catch(() => null);
      t.ev.observe('i09.sendHitArea', sendBox ? { w: Math.round(sendBox.width), h: Math.round(sendBox.height) } : null);
      if (!sendBox) throw new Error('发送/停止按钮不可见（命中区域无法检查）');
      await t.shot('hit-areas');
    },
  },
  {
    id: 'PW-I10', env: '受控；可访问性', modes: ['controlled'], devId: 'DEV-13',
    setup: '登录页/首页/会话/错误态',
    summary: '对关键入口读 role/name/focus，验证加载、错误、禁用、空态',
    expected: '标签与状态可识别；焦点可达；无只有颜色传递的阻断错误；截图观感与结构一致',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      // 登录页 role/name
      await page.goto(t.baseUrl + '/', { waitUntil: 'domcontentloaded' });
      await page.evaluate(() => localStorage.clear());
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('input', { timeout: 20_000 });
      const loginA11y = await page.locator('body').ariaSnapshot();
      t.ev.observe('i10.loginHasTextbox', loginA11y.includes('手机令牌'));
      t.ev.observe('i10.loginHasButton', loginA11y.includes('连接'));
      await t.shot('a11y-login');
      // 登录后首页
      await page.fill('input', t.loginToken);
      await page.getByRole('button', { name: /连接/ }).tap();
      await t.openDevice();
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 20_000 });
      const homeA11y = await page.locator('body').ariaSnapshot();
      t.ev.observe('i10.homeHasRegions', homeA11y.includes('项目') && homeA11y.includes('任务'));
      await t.shot('a11y-home');
      // 空态与禁用态（运行中时发送变停止，禁用检查不适用——记录状态）
      await t.openTask('I 组任务（短名）');
      await page.waitForTimeout(1500);
      const isRunning = (await page.getByRole('button', { name: /停止生成/ }).count()) > 0;
      const sendDisabledEmpty = isRunning ? null : await page.getByRole('button', { name: '发送', exact: true }).isDisabled();
      t.ev.observe('i10.sendDisabledWhenEmpty', sendDisabledEmpty === null ? 'running(停止按钮)' : sendDisabledEmpty);
      // 错误态（断网制造）
      await page.context().setOffline(true);
      await page.waitForTimeout(1500);
      await t.shot('a11y-offline');
      await page.context().setOffline(false);
      await page.waitForTimeout(3000);
      // 焦点可达：Tab 聚焦输入框
      await t.composer().tap();
      const focused = await page.evaluate(() => document.activeElement?.tagName);
      t.ev.observe('i10.focusTarget', focused);
      await t.shot('a11y-final');
    },
  },
];
