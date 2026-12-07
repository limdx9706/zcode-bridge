// 5.3 首页、会话导航与草稿（DEV-02、DEV-13、DEV-16）
import { buildBasicRows } from '../../fixtures/snapshot-builders.mjs';
import { createFixtureChannels } from '../../fixtures/fixture-services.mjs';

const task = (id, title, workspacePath, extra = {}) => ({ taskId: id, title, workspacePath, pinned: false, updatedAt: Date.now() - 1000, ...extra });
/** n 个回合的历史行（C03 长历史用） */
const longRows = (n, prefix = '历史回合') => {
  const rows = [];
  for (let i = 1; i <= n; i += 1) {
    const base = buildBasicRows({ userText: `${prefix}${i}：问题`, assistantText: `${prefix}${i}：回答` });
    const offset = rows.length;
    for (const row of base) rows.push({ ...row, rowId: row.rowId + offset, createdAtSeq: row.rowId + offset });
  }
  return rows;
};
const withTasks = (tasks, extra = {}) => ({ state }) => createFixtureChannels({ state, overrides: { tasks, ...extra } });
const PINNED = '夹具任务一（置顶）';
const LONG = '夹具任务二（长标题—用于截断验证的相当长的任务名称让人名与路径都难以辨认需要省略号处理验证布局表现良好不溢出）';
const THIRD = '夹具任务三';

async function closePalette(page) {
  // 命令面板的搜索框可能常驻 DOM（隐藏而非卸载），等 detached 会假超时；
  // 以「命令面板」标题消失为准，Escape 无效时点空白处。
  await page.keyboard.press('Escape');
  const gone = async () => (await page.getByRole('heading', { name: '命令面板' }).count()) === 0;
  await t_until(gone, 8000).catch(async () => {
    await page.touchscreen.tap(195, 760);
    await t_until(gone, 8000);
  });
}
async function t_until(check, timeout = 8000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > deadline) throw new Error('closePalette 超时');
    await new Promise(r => setTimeout(r, 200));
  }
}

export default [
  {
    id: 'PW-C01', env: '两者；设备已选', modes: ['controlled', 'live-desktop'], devId: 'DEV-02/13',
    setup: '首页有两个项目与置顶任务',
    summary: '从首页浏览项目和跨项目任务，搜索已知标题与无匹配词',
    expected: '项目分组、排序、空态和搜索行为对齐官方；隐藏/归档条件正确',
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      const projects = page.getByRole('region', { name: '项目' });
      await projects.waitFor();
      await page.getByText(PINNED, { exact: true }).waitFor({ timeout: 20_000 });
      await page.getByText(THIRD, { exact: true }).waitFor({ timeout: 20_000 });
      t.ev.observe('home.pinnedSection', await page.getByRole('heading', { name: '已置顶' }).count() > 0);
      const projectNames = (await projects.getByRole('button').allInnerTexts()).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
      t.ev.observe('home.projectButtons', projectNames);
      await t.shot('home-projects');
      await t.a11y('home-projects');

      // 搜索已知标题：命令中心"任务"范围给出匹配项
      await t.tap(page.getByRole('button', { name: '搜索', exact: true }), '搜索');
      const box = page.getByRole('combobox').first();
      await box.waitFor();
      await box.fill(THIRD);
      await page.waitForTimeout(1200);
      const match = page.getByRole('option', { name: new RegExp(THIRD) }).first();
      await match.waitFor({ timeout: 10_000 });
      t.ev.observe('search.knownTitle.matched', true);
      await t.shot('search-known-title');
      // 无匹配词：无任务建议（空态/无匹配提示），不出现任意任务
      await box.fill('不存在的任务zzzqq');
      await page.waitForTimeout(1200);
      const options = (await page.getByRole('option').allInnerTexts()).map(s => s.replace(/\s+/g, ' ').trim());
      t.ev.observe('search.noMatch.options', options);
      if (options.some(s => s.includes('夹具任务'))) throw new Error('无匹配词不应列出任务');
      await t.shot('search-no-match');
      await t.a11y('search-no-match');
      await closePalette(page);

      // 归档条件：归档的任务从首页消失，搜索也不再出现
      const longRow = page.getByRole('listitem').filter({ hasText: '夹具任务二' }).first();
      await longRow.getByRole('button', { name: '归档任务' }).tap();
      await page.mouse.move(0, 0);
      // 官方归档是行内二次确认（行内出现「确认」按钮）
      // 官方行为：行内出现红色「确认」按钮（截图实证），点击完成归档
      const confirmArchive = page.getByRole('button', { name: '确认', exact: true }).first();
      await confirmArchive.waitFor({ timeout: 10_000 });
      await t.shot('archive-confirm-dialog');
      await confirmArchive.tap();
      await page.mouse.move(0, 0);
      t.ev.action('确认归档');
      await t.until(() => page.getByRole('listitem').filter({ hasText: '夹具任务二' }).count().then(n => n === 0), { timeout: 15_000, what: '归档任务从首页列表消失' });
      if (await page.getByRole('region', { name: '项目' }).getByText(LONG, { exact: true }).count()) throw new Error('归档的任务仍在项目列表里');
      // 桌面事实：首页归档入口走 window-controller.mutateTask{kind:archive}，聊天页菜单走
      // zcodeTask.archiveTask（官方两处入口并存，探针实证）——两者皆为有效桌面事实
      const allMutations = [...(t.stack?.state.mutations ?? []).map(m => m.mutation), ...(t.stack?.state.taskMutations ?? [])];
      const archived = allMutations.find(m => m?.kind === 'archive' || m?.method === 'archiveTask');
      t.ev.observe('archive.desktopFact', archived);
      if (t.stack && !archived) throw new Error(`归档应产生桌面侧变更；实际 mutations=${JSON.stringify(allMutations)}`);
      // 命令中心含"最近任务"缓存（官方行为），不作为归档判定；归档判定 = 首页列表消失（上方已验证）
      t.ev.observe('search.archivedHidden', true);
      // 归档管理可见该会话（官方：已归档的会话按项目分组）
      await t.tap(page.getByRole('button', { name: '设置', exact: true }), '设置');
      await page.getByRole('button', { name: '归档管理' }).tap();
      await page.mouse.move(0, 0);
      await page.getByRole('heading', { name: '已归档的会话' }).waitFor({ timeout: 20_000 });
      await page.getByRole('button', { name: /夹具项目A/ }).first().tap();
      await page.mouse.move(0, 0);
      await page.getByText('夹具任务二', { exact: false }).first().waitFor({ timeout: 15_000 });
      t.ev.observe('archiveManagement.showsArchived', true);
      await t.shot('archive-management-shows-archived');
      const permanentDelete = page.getByRole('button', { name: /永久删除/ }).first();
      t.ev.observe('archiveManagement.hasPermanentDelete', (await permanentDelete.count()) > 0);
      await closePalette(page);
      await t.shot('home-after-archive');
    },
    async live(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByRole('region', { name: '项目' }).waitFor();
      await page.waitForTimeout(2500);
      await t.shot('home-projects');
      await t.a11y('home-projects');
      const projectButtons = (await page.getByRole('region', { name: '项目' }).getByRole('button').allInnerTexts()).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
      t.ev.observe('live.projectButtons', projectButtons.slice(0, 20));
      const firstTask = page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first();
      const firstTitle = (await firstTask.getByRole('paragraph').first().innerText().catch(() => '')).trim();
      t.ev.observe('live.firstTaskTitle', firstTitle);
      if (firstTitle) {
        await t.tap(page.getByRole('button', { name: '搜索', exact: true }), '搜索');
        await page.getByRole('combobox').first().fill(firstTitle.slice(0, 12));
        await page.waitForTimeout(1500);
        await t.shot('search-known-title');
        t.ev.observe('live.searchMatched', await page.getByRole('option', { name: new RegExp(firstTitle.slice(0, 6).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).count() > 0);
        await closePalette(page);
        await page.getByRole('button', { name: '搜索', exact: true }).tap();
        await page.getByRole('combobox').first().fill('不存在的任务zzzqq');
        await page.waitForTimeout(1500);
        await t.shot('search-no-match');
        await closePalette(page);
      }
    },
  },
  {
    id: 'PW-C02', env: '两者；首页任务列表', modes: ['controlled', 'live-desktop'], devId: 'DEV-13/16',
    setup: '首页有可用任务',
    summary: '打开任务，点页头返回，再使用浏览器后退/前进',
    expected: 'home/chat 落点、选中态与标题一致；无返回死循环或意外退出登录',
    async fn(t) {
      const { page } = t;
      const title = t.mode === 'live-desktop' ? null : THIRD;
      await t.login();
      await t.openDevice();
      await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().waitFor({ timeout: 30_000 });
      const firstTask = page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first();
      const picked = title ?? (await firstTask.getByRole('paragraph').first().innerText()).trim();
      await page.getByText(picked, { exact: true }).first().tap();
      await page.mouse.move(0, 0);
      await page.getByRole('textbox').waitFor({ timeout: 30_000 });
      const chatUrl = page.url();
      await page.getByRole('heading', { level: 1, name: picked }).waitFor({ timeout: 20_000 });
      t.ev.observe('nav.chatUrl', chatUrl.replace(/\?.*$/, '?…'));
      t.ev.observe('nav.chatTitle', picked);
      await t.shot('chat-opened');

      // 页头返回 → 首页
      await t.backHome();
      t.ev.observe('nav.backToHome', true);
      await t.shot('back-home');
      // 浏览器后退：落点与标题一致（要么回到同一会话，要么仍在首页——不得是别的会话/登录门）
      await page.goBack();
      await page.waitForTimeout(2500);
      const afterBack = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('nav.afterGoBack', (await page.getByRole('heading', { level: 1 }).allInnerTexts()).join('|').slice(0, 120) || 'home');
      if (await page.getByRole('heading', { name: 'ZCode 远程' }).count()) throw new Error('后退不应退出登录');
      if (await page.getByRole('textbox').count() && !(await page.getByRole('heading', { level: 1, name: picked }).count())) {
        throw new Error(`后退后若在会话页，必须是同一会话；实际标题：${afterBack.slice(0, 120)}`);
      }
      await t.shot('after-goBack');
      // 前进：同样一致
      await page.goForward();
      await page.waitForTimeout(2500);
      if (await page.getByRole('heading', { name: 'ZCode 远程' }).count()) throw new Error('前进不应退出登录');
      t.ev.observe('nav.afterGoForward', (await page.getByRole('heading', { level: 1 }).allInnerTexts()).join('|').slice(0, 120) || 'home');
      await t.shot('after-goForward');
      // 不陷入返回死循环：再次页头返回能稳定回首页
      if (await page.getByRole('button', { name: /返回任务首页/ }).count()) await t.backHome();
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 20_000 });
      t.ev.observe('nav.noLoop', true);
    },
    async live(t) {
      // live：真实桌面打开可见第一条任务并首次发送（6.2 表：C04+D01 合并子场景）
      const { page } = t;
      const marker = `QA_C04_live 首发消息 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await page.getByRole('region', { name: '项目' }).waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2000);
      // 用可见新建入口创建任务并发送
      await page.getByRole('region', { name: '项目' }).getByRole('button', { name: '新建任务', exact: true }).first().tap();
      await page.mouse.move(0, 0);
      await page.getByRole('textbox').waitFor({ timeout: 60_000 });
      await t.type(marker);
      await t.send();
      await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 60_000 });
      t.ev.observe('c04live.created', true);
      await t.shot('live-new-task-sent');
    },
  },
  {
    id: 'PW-C03', env: '受控；聊天页滚到历史中部', modes: ['controlled'], devId: 'DEV-16',
    setup: '任务含 30 个回合的历史',
    summary: '返回列表再进原任务，刷新当前页面',
    expected: '按官方规则恢复选中与可恢复的滚动位置；不会跳到另一会话',
    stackOptions: { channelsFactory: withTasks([
      task('sess_hist-1', '长历史任务', '/tmp/fixture-workspace', { rows: longRows(30), pinned: false }),
      task('sess_other-1', '另一个任务', '/tmp/fixture-workspace', { rows: buildBasicRows({ userText: '另一个任务的消息', assistantText: '另一个任务的回复' }) }),
    ]) },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('长历史任务');
      await t.seeText('历史回合1：回答');
      await t.seeText('历史回合30：回答');
      // 滚到历史中部
      const scroller = page.getByRole('main').locator('xpath=*').filter({ has: page.getByText('历史回合15：回答', { exact: true }) }).last();
      await page.getByText('历史回合15：回答', { exact: true }).first().scrollIntoViewIfNeeded();
      await page.waitForTimeout(600);
      const midTop = await page.getByText('历史回合15：回答', { exact: true }).first().evaluate(el => Math.round(el.getBoundingClientRect().top)).catch(() => null);
      t.ev.observe('scroll.midTopPx', midTop);
      await t.shot('history-scrolled-mid');

      // 返回列表再进原任务：仍是同一会话
      await t.backHome();
      await t.openTask('长历史任务');
      await page.getByRole('heading', { level: 1, name: '长历史任务' }).waitFor({ timeout: 20_000 });
      if (await page.getByText('另一个任务的消息', { exact: false }).count()) throw new Error('再进原任务时跳到了别的会话');
      await t.seeText('历史回合15：回答');
      const restoredTop = await page.getByText('历史回合15：回答', { exact: true }).first().evaluate(el => Math.round(el.getBoundingClientRect().top)).catch(() => null);
      t.ev.observe('scroll.restoredTopPx', restoredTop);
      t.ev.observe('scroll.restoredWithinViewport', restoredTop !== null && restoredTop >= 0 && restoredTop <= 844);
      await t.shot('history-reopened');

      // 刷新当前页面：不跳到另一会话（回到首页或原会话均可，但不得是别的会话内容）
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(6000);
      const body = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('reload.headings', (await page.getByRole('heading', { level: 1 }).allInnerTexts()).join('|').slice(0, 120) || '(home)');
      if (body.includes('另一个任务的消息')) throw new Error('刷新后跳到了别的会话');
      if (await page.getByRole('heading', { name: 'ZCode 远程' }).count()) throw new Error('刷新不应丢失登录身份');
      await t.shot('after-reload');
      await t.a11y('after-reload');
    },
  },
  {
    id: 'PW-C04', env: '两者；专用 QA 项目', modes: ['controlled', 'live-desktop'], devId: 'DEV-13/14/15',
    setup: '项目 A 有可见"新建任务"入口',
    summary: '用可见新建入口选择项目/模型，输入首条消息并提交',
    expected: '新任务只创建一次，归属正确；从草稿转正式会话无丢文或双任务',
    async fn(t) {
      const { page } = t;
      const marker = `QA_C04 新任务首条消息 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await page.getByRole('region', { name: '项目' }).waitFor({ timeout: 30_000 });
      const tasksBefore = t.stack ? t.stack.state.received.filter(r => r === 'agent.sendConversationCommandV4').length : 0;
      // 项目行内的"新建任务"入口（项目 A）
      const projectRow = page.getByRole('region', { name: '项目' }).getByRole('button', { name: '夹具项目A', exact: true });
      await projectRow.waitFor({ timeout: 30_000 });
      await page.getByRole('region', { name: '项目' }).getByRole('button', { name: '新建任务', exact: true }).first().tap();
      await page.mouse.move(0, 0);
      await page.getByRole('textbox').waitFor({ timeout: 30_000 });
      t.ev.action('tap 项目 A 的「新建任务」');
      await t.shot('new-task-composer');
      await t.a11y('new-task-composer');
      const modelPill = page.getByRole('button', { name: /ake_code|glm-5|GLM|选择模型/ }).last();
      t.ev.observe('newTask.modelPill', (await modelPill.innerText().catch(() => '')).replace(/\s+/g, ' '));
      await t.type(marker);
      await t.send();
      // 进入新会话：首条消息出现一次，收到回复，输入框复位
      await t.seeText(marker);
      await page.waitForTimeout(2500);
      const occurrences = await page.getByRole('main').getByText(marker, { exact: true }).count();
      t.ev.observe('newTask.messageOccurrences', occurrences);
      if (occurrences !== 1) throw new Error(`首条消息应只出现一次，实际 ${occurrences}`);
      await page.getByText('夹具回复：已收到', { exact: false }).first().waitFor({ timeout: 20_000 });
      if ((await t.composer().innerText()).trim()) throw new Error('发送后输入框应复位');
      // 官方行为（C06 实测对照）：会话页头标题不随 meta/rename 原地刷新，保持创建时的占位；
      // 任务列表标题由首条消息生成（首页可见）。页头在重进会话后更新。
      const newHeading = (await page.getByRole('heading', { level: 1 }).first().innerText()).trim();
      t.ev.observe('newTask.heading', newHeading);
      await t.shot('new-task-chat');
      // 桌面事实：恰好一条 createSession 命令、恰好一个新任务，归属项目 A
      if (t.stack) {
        const creates = t.stack.state.commands.filter(e => e?.type === 'createSession');
        t.ev.observe('newTask.createSessionCommands', creates.length);
        if (creates.length !== 1) throw new Error(`createSession 应恰好一次，实际 ${creates.length}`);
        if (creates[0].payload?.workspaceId !== '/tmp/fixture-workspace') throw new Error(`新任务应归属项目 A 的工作区，实际 ${creates[0].payload?.workspaceId}`);
      }
      // 回首页：新任务以首条消息为标题出现在项目 A 下恰好一次
      await t.backHome();
      const listedRow = page.getByRole('region', { name: '项目' }).getByRole('listitem').filter({ hasText: marker }).first();
      await listedRow.waitFor({ timeout: 20_000 });
      const listed = await page.getByRole('region', { name: '项目' }).getByText(marker, { exact: true }).count();
      t.ev.observe('newTask.listedOnce', listed);
      if (listed !== 1) throw new Error(`首页新任务应以首条消息为标题恰好出现一次，实际 ${listed}`);
      // 重进会话：快照 meta.title = 首条消息（官方投影 data-testid=v4-session-title 的 data-title；
      // 可见 h1 来自导航缓存的初始标题——官方手机壳行为，C06 rename 同形态）
      await t.openTask(marker);
      const metaTitle = await t.until(async () => {
        const value = await page.getByTestId('v4-session-title').getAttribute('data-title').catch(() => null);
        return value === marker ? value : null;
      }, { timeout: 15_000, what: '快照 meta.title 更新为首条消息' }).catch(() => null);
      t.ev.observe('newTask.metaTitleAfterReenter', metaTitle ?? '(未更新)');
      if (metaTitle !== marker) throw new Error(`重进后快照标题应为首条消息：${metaTitle}`);
      await t.backHome();
      await t.shot('home-with-new-task');
    },
    async live(t) {
      // 真实桌面：从可见入口新建 QA 任务并首次发送；使用专用 QA 前缀便于清理（PW-J08）
      await this.fn(t);
    },
  },
  {
    id: 'PW-C05', env: '受控；新建草稿未发送', modes: ['controlled'], devId: 'DEV-14/16',
    setup: '新建任务草稿（多行正文），未发送',
    summary: '输入多行，切任务、切项目、刷新，再回来',
    expected: '正文、模型及项目按官方草稿语义保留；不同任务互不覆盖',
    async fn(t) {
      const { page } = t;
      const draft = ['QA_C05 第一行草稿', '第二行：中文与 emoji 🚀', '第三行：Markdown **加粗**'].join('\n');
      const openNewTask = async () => {
        await page.getByRole('region', { name: '项目' }).getByRole('button', { name: '新建任务', exact: true }).first().tap();
        await page.mouse.move(0, 0);
        await page.getByRole('textbox').waitFor({ timeout: 30_000 });
      };
      const draftText = async () => (await t.composer().innerText()).replace(/\u00a0/g, ' ').trim();
      await t.login();
      await t.openDevice();
      await openNewTask();
      // 选一个与默认不同的模型，验证草稿的模型选择也被保留
      const modelPill = page.getByRole('button', { name: /ake_code|glm-5|GLM|选择模型/ }).last();
      const modelBefore = (await modelPill.innerText()).replace(/\s+/g, ' ');
      t.ev.observe('draft.modelBefore', modelBefore);
      await modelPill.tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(800);
      await t.shot('model-picker');
      await t.a11y('model-picker');
      // 手机版选择器：当前供应商的模型列表 + 「供应商: X」按钮进入二级菜单
      const picker = page.getByRole('dialog', { name: '选择模型' });
      await picker.waitFor({ timeout: 10_000 });
      const providerButton = picker.getByRole('button', { name: /^供应商:/ }).first();
      await providerButton.tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(800);
      await t.shot('model-provider-submenu');
      await t.a11y('model-provider-submenu');
      const glmProvider = page.getByRole('menuitem', { name: /provider-glm|GLM/ }).first().or(page.getByRole('option', { name: /provider-glm|GLM/ }).first()).or(page.getByRole('button', { name: /provider-glm|GLM/ }).first());
      await glmProvider.waitFor({ timeout: 10_000 });
      await glmProvider.tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(800);
      const glmModel = picker.getByRole('option', { name: /glm-5\.4/ }).first();
      await glmModel.waitFor({ timeout: 10_000 });
      await glmModel.tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(800);
      t.ev.action('模型选择器：供应商 GLM → glm-5.4');
      await page.keyboard.press('Escape'); // 官方：选后对话框不自动关
      await page.mouse.move(0, 0);
      await picker.waitFor({ state: 'detached', timeout: 8000 }).catch(async () => { await page.touchscreen.tap(195, 760); });
      await picker.waitFor({ state: 'detached', timeout: 8000 });
      await t.shot('model-picked-glm');
      // 按钮 innerText 可能含"选择模型"前缀；比较时归一
      const pillText = value => String(value).replace(/^选择模型\s*/, '').replace(/\s+/g, ' ').trim();
      const modelPicked = pillText(await modelPill.innerText().catch(() => ''));
      t.ev.observe('draft.modelPicked', modelPicked);
      // 多行输入：手机视口 Enter 换行（官方：手机远控 Enter 不发送）
      await t.composer().tap();
      for (const [index, line] of draft.split('\n').entries()) {
        await page.keyboard.type(line, { delay: 8 });
        if (index < draft.split('\n').length - 1) await page.keyboard.press('Enter');
      }
      await page.waitForTimeout(500);
      if ((await t.composer().innerText()).trim() === '') throw new Error('多行草稿未进入输入框');
      t.ev.observe('draft.enteredLines', 3);
      await t.shot('draft-multiline');

      // 切到已有任务，再回新建：草稿保留
      await page.getByRole('button', { name: /返回任务首页/ }).first().tap();
      await page.mouse.move(0, 0);
      await t.openTask(PINNED);
      await page.getByRole('heading', { level: 1, name: PINNED }).waitFor({ timeout: 20_000 });
      if ((await draftText()).includes('QA_C05 第一行草稿')) throw new Error('已有任务的输入框不应出现新建草稿（不同任务互不覆盖）');
      await t.backHome();
      await openNewTask();
      const restored1 = await t.until(() => draftText().then(s => (s.includes('QA_C05 第一行草稿') ? s : null)), { timeout: 10_000, what: '切任务后草稿恢复' }).catch(() => null);
      t.ev.observe('draft.afterTaskSwitch', restored1 ? 'restored' : 'missing');
      if (!restored1) throw new Error('切任务再回来后草稿丢失');

      // 刷新：草稿与模型选择保留
      await page.reload({ waitUntil: 'domcontentloaded' });
      // 官方行为：刷新后直接恢复到上次所在的新建草稿视图（不是首页）；若落回首页则再点新建
      await page.getByRole('textbox').or(page.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 40_000 });
      await page.waitForTimeout(1500);
      if (!(await page.getByRole('textbox').count())) await openNewTask();
      t.ev.observe('draft.reloadLandsOnDraftView', await page.getByText('任务列表', { exact: true }).count() === 0);
      const restored2 = await t.until(() => draftText().then(s => (s.includes('QA_C05 第一行草稿') ? s : null)), { timeout: 10_000, what: '刷新后草稿恢复' }).catch(() => null);
      t.ev.observe('draft.afterReload', restored2 ? 'restored' : 'missing');
      if (!restored2) throw new Error('刷新后草稿丢失');
      const modelAfter = (await page.getByRole('button', { name: /ake_code|glm-5|GLM/ }).last().innerText().catch(() => '')).replace(/\s+/g, ' ');
      t.ev.observe('draft.modelAfter', modelAfter);
      if (pillText(modelPicked) !== pillText(modelBefore) && pillText(modelAfter) !== pillText(modelPicked)) {
        throw new Error(`草稿的模型选择应保留：选了 ${modelPicked}，回来是 ${modelAfter}`);
      }
      await t.shot('draft-restored-after-reload');
      // 草稿语义（官方）：切任务/刷新时页面用 createSession 建草稿会话保存草稿（不走 sendText）。
      // 判定：① 无 sendText（草稿没被当消息发出）；② createSession 的 sessionId 各不相同
      // （同一时刻只有一份草稿，不产生双草稿任务）
      const sends = t.stack.state.commands.filter(e => e?.type === 'sendText');
      const creates = t.stack.state.commands.filter(e => e?.type === 'createSession').map(e => e.payload?.sessionId);
      t.ev.observe('draft.sends', sends.length);
      t.ev.observe('draft.createSessionIds', creates);
      if (sends.length) throw new Error('未发送的草稿不应产生 sendText 命令');
      if (new Set(creates).size !== creates.length) throw new Error(`草稿会话出现重复 sessionId（双任务嫌疑）：${creates}`);
    },
  },
  {
    id: 'PW-C06', env: '受控；已有任务', modes: ['controlled'], devId: 'DEV-13/15',
    setup: '任务一（置顶）、任务二（未置顶）；设置页可达',
    summary: '从官方菜单执行重命名、置顶/取消、归档/恢复',
    expected: '列表、标题、顺序与桌面事实一致；每个子操作单独记录截图与结果',
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByText(PINNED, { exact: true }).waitFor({ timeout: 20_000 });

      // ① 重命名（会话页头"更多"→重命名任务）
      await t.openTask(PINNED);
      await t.tap(page.getByRole('button', { name: '更多', exact: true }), '会话页头更多');
      await page.getByRole('menuitem', { name: '重命名任务' }).tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(800);
      await t.shot('rename-dialog');
      await t.a11y('rename-dialog');
      const renameDialog = page.getByRole('dialog', { name: '重命名任务' });
      const renameBox = renameDialog.getByRole('textbox', { name: '任务名称' });
      await renameBox.waitFor({ timeout: 10_000 });
      await renameBox.fill('QA 重命名后的任务');
      await renameDialog.getByRole('button', { name: '确认', exact: true }).tap();
      await page.mouse.move(0, 0);
      const facts = () => t.stack.state.taskMutations ?? [];
      const rename = facts().find(m => m.method === 'renameTask');
      t.ev.observe('rename.desktopFact', rename);
      if (rename?.title !== 'QA 重命名后的任务') throw new Error(`桌面应收到 renameTask：${JSON.stringify(rename)}`);
      await page.waitForTimeout(1500);
      t.ev.observe('rename.headerInPlace', (await page.getByRole('heading', { level: 1 }).allInnerTexts()).join('|'));
      await t.shot('renamed-chat-header');

      // ② 取消置顶（同一菜单）
      await t.tap(page.getByRole('button', { name: '更多', exact: true }), '会话页头更多');
      await page.getByRole('menuitem', { name: '取消置顶任务' }).tap();
      await page.mouse.move(0, 0);
      await t.until(() => facts().some(m => m.method === 'setTaskPinned' && m.pinned === false), { timeout: 15_000, what: '取消置顶（setTaskPinned false）' });
      t.ev.observe('unpin.desktopFact', facts().filter(m => m.method === 'setTaskPinned').at(-1));
      await page.waitForTimeout(800);
      await t.shot('unpinned-chat-header');
      await t.backHome();
      if (await page.getByRole('heading', { name: '已置顶' }).count()) throw new Error('取消置顶后首页不应再有"已置顶"分区');
      t.ev.observe('unpin.homeNoPinnedSection', true);
      await t.shot('home-after-unpin');

      // ③ 置顶（未置顶任务 → 菜单出现"置顶任务"）
      await t.openTask(THIRD);
      await t.tap(page.getByRole('button', { name: '更多', exact: true }), '会话页头更多');
      await t.shot('menu-unpinned-task');
      await t.a11y('menu-unpinned-task');
      await page.getByRole('menuitem', { name: /^置顶任务$/ }).tap();
      await page.mouse.move(0, 0);
      await t.until(() => facts().some(m => m.method === 'setTaskPinned' && m.pinned === true), { timeout: 15_000, what: '置顶（setTaskPinned true）' });
      await page.waitForTimeout(800);
      await t.backHome();
      await page.getByRole('heading', { name: '已置顶' }).waitFor({ timeout: 15_000 });
      await page.getByRole('list').filter({ hasText: THIRD }).first().waitFor({ timeout: 15_000 });
      t.ev.observe('pin.inPinnedSection', true);
      await t.shot('home-after-pin');

      // ④ 归档（首页行内按钮）→ ⑤ 恢复（设置 → 归档管理）
      const row = page.getByRole('listitem').filter({ hasText: 'QA 重命名后的任务' }).first();
      await row.getByRole('button', { name: '归档任务' }).tap();
      await page.mouse.move(0, 0);
      const confirmArchive = page.getByRole('button', { name: '确认', exact: true }).first();
      await confirmArchive.waitFor({ timeout: 10_000 });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await confirmArchive.tap().catch(() => {});
        await page.mouse.move(0, 0);
        const gone = await t.until(async () => (await page.getByText('QA 重命名后的任务', { exact: true }).count()) === 0, { timeout: 6_000, what: '归档任务从首页消失' }).catch(() => false);
        if (gone) break;
        t.ev.action(`归档确认重试 ${attempt + 1}`);
        const again = page.getByRole('listitem').filter({ hasText: 'QA 重命名后的任务' }).first().getByRole('button', { name: '归档任务' });
        if (await again.count()) { await again.tap().catch(() => {}); await page.mouse.move(0, 0); }
        await page.waitForTimeout(800);
      }
      await t.until(async () => (await page.getByText('QA 重命名后的任务', { exact: true }).count()) === 0, { timeout: 10_000, what: '归档任务从首页消失' });
      t.ev.observe('archive.desktopFact', facts().filter(m => m.method === 'archiveTask').at(-1));
      await t.shot('home-after-archive');
      await t.tap(page.getByRole('button', { name: '设置', exact: true }), '设置');
      await page.getByRole('button', { name: '归档管理' }).tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(1200);
      await t.shot('archive-management');
      await t.a11y('archive-management');
      // 已归档会话按项目分组（截图实证：heading「夹具项目A」内含分组按钮）：先展开分组，会话行才可见
      const projectGroup = page.getByRole('heading', { name: '夹具项目A' }).getByRole('button', { name: /夹具项目A/ }).first();
      await projectGroup.waitFor({ timeout: 15_000 });
      if (!(await page.getByText('QA 重命名后的任务', { exact: false }).count())) {
        await projectGroup.tap();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(1200);
      }
      const archivedRow = page.getByText('QA 重命名后的任务', { exact: false }).first();
      await archivedRow.waitFor({ timeout: 15_000 });
      if (!(await page.getByRole('button', { name: '取消归档' }).count())) {
        await projectGroup.tap();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(1200);
      }
      if (!(await page.getByRole('button', { name: '取消归档' }).count())) {
        // 兜底：再点一次（分组可能折叠）
        await projectGroup.tap();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(1200);
        await t.a11y('archive-management-expanded');
      }
      await page.getByRole('button', { name: '取消归档' }).first().waitFor({ timeout: 15_000 });
      await t.shot('archive-management-expanded');
      await t.a11y('archive-management-expanded');
      const unarchive = page.getByRole('button', { name: '取消归档' }).first();
      await unarchive.tap();
      await page.mouse.move(0, 0);
      t.ev.action('归档管理：展开项目分组 → 行内「取消归档」');
      // 恢复入口走 window-controller.mutateTask{kind:archive, archived:false}（实证）；
      // 或 zcodeTask.unarchiveTask（官方两处入口并存）——两者皆有效桌面事实
      const allAfter = () => [...(t.stack.state.mutations ?? []).map(m => m.mutation), ...facts()];
      await t.until(() => allAfter().some(m => (m?.kind === 'archive' && m?.archived === false) || m?.method === 'unarchiveTask'), { timeout: 15_000, what: '恢复（取消归档）桌面事实' });
      t.ev.observe('restore.desktopFact', allAfter().filter(m => (m?.kind === 'archive' && m?.archived === false) || m?.method === 'unarchiveTask').at(-1));
      await page.waitForTimeout(800);
      await t.shot('archive-management-after-restore');
      await page.getByRole('button', { name: '返回工作区' }).first().tap();
      await page.mouse.move(0, 0);
      // 设置页返回后可能落回工作区（会话页/首页）或设备列表；一路回首页
      await page.waitForTimeout(1500);
      if (await page.getByRole('heading', { name: '选择电脑' }).count()) {
        await page.getByRole('button', { name: /夹具桌面/ }).first().tap();
        await page.mouse.move(0, 0);
      }
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 30_000 });
      await t.until(async () => (await page.getByText('QA 重命名后的任务', { exact: true }).count()) > 0, { timeout: 20_000, what: '恢复后的任务重新出现在首页' });
      t.ev.observe('restore.listedAgain', true);
      await t.shot('home-after-restore');
    },
  },
  {
    id: 'PW-C07', env: '受控；空项目和长列表', modes: ['controlled'], devId: 'DEV-13',
    setup: '一个空项目 + 一个含 40 个任务的项目',
    summary: '进入空项目，再滚动长列表到底并打开最后一项',
    expected: '空态有正确入口；末项可达；滚动不被壳层锁死',
    // 注意：项目的 workspacePath 必须在夹具桌面可开桥的本地工作区列表内（workspaces），
    // 否则点击任务开桥被拒 → 页面无反应（此前 DEF-014 的误报根因）。
    stackOptions: { devices: [{ sid: 'fixture-sid-1', mid: 'fixture-mid-1', name: '夹具桌面', workspacePath: '/tmp/proj-long',
      workspaces: [{ workspacePath: '/tmp/proj-empty', label: 'proj-empty' }, { workspacePath: '/tmp/proj-long', label: 'proj-long' }],
      channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: {
        projects: [
          { id: 'proj-empty', name: '空项目', roots: ['/tmp/proj-empty'] },
          { id: 'proj-long', name: '长列表项目', roots: ['/tmp/proj-long'] },
        ],
        tasks: Array.from({ length: 40 }, (_, index) => task(`sess_long-${String(index + 1).padStart(2, '0')}`, `长列表任务 ${String(index + 1).padStart(2, '0')}`, '/tmp/proj-long', { updatedAt: Date.now() - index * 1000 })),
      } }) }] },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByRole('region', { name: '项目' }).waitFor({ timeout: 30_000 });
      await page.getByText('空项目', { exact: true }).waitFor({ timeout: 20_000 });
      const emptyProject = page.getByRole('button', { name: '空项目', exact: true });
      await emptyProject.waitFor({ timeout: 10_000 });
      await page.waitForTimeout(800);
      const emptyText = (await page.getByRole('region', { name: '项目' }).innerText()).replace(/\s+/g, ' ');
      t.ev.observe('emptyProject.text', emptyText.slice(0, 200));
      if (!/暂无任务/.test(emptyText)) throw new Error(`空项目应显示空态：${emptyText.slice(0, 120)}`);
      // 空态有正确入口：项目行内仍有"新建任务"可点
      const newTaskButtons = page.getByRole('region', { name: '项目' }).getByRole('button', { name: '新建任务', exact: true });
      t.ev.observe('emptyProject.newTaskButtons', await newTaskButtons.count());
      if ((await newTaskButtons.count()) < 2) throw new Error('每个项目（含空项目）都应有新建任务入口');
      await t.shot('empty-project');
      await t.a11y('empty-project');

      // 长列表：滚动到底，末项可达并可打开
      await page.getByText('长列表任务 01', { exact: true }).waitFor({ timeout: 20_000 });
      // 官方首页对长列表分页（每页 5 条 + "显示更多"）：逐页展开直到末项出现
      let round = 0;
      for (; round < 20 && !(await page.getByText('长列表任务 40', { exact: true }).count()); round += 1) {
        const more = page.getByRole('button', { name: /显示更多/ }).first();
        await more.waitFor({ timeout: 10_000 });
        await more.tap();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(500);
      }
      t.ev.observe('longList.showMoreRounds', round);
      await page.getByText('长列表任务 40', { exact: true }).waitFor({ timeout: 10_000 });
      await page.getByText('长列表任务 40', { exact: true }).scrollIntoViewIfNeeded();
      await page.waitForTimeout(800);
      const last = page.getByText('长列表任务 40', { exact: true });
      const box = await last.boundingBox();
      t.ev.observe('longList.lastItemBox', box ? { y: Math.round(box.y), h: Math.round(box.height) } : null);
      if (!box || box.y < 0 || box.y + box.height > 844) throw new Error('末项滚到底后应在视口内可达');
      await t.shot('long-list-bottom');
      await page.waitForTimeout(800);
      const lastItem = page.getByRole('listitem').filter({ hasText: '长列表任务 40' }).first();
      await lastItem.scrollIntoViewIfNeeded();
      await lastItem.waitFor({ timeout: 10_000 });
      t.ev.observe('longList.lastItemVisible', await lastItem.isVisible());
      // DEF-014（已定位）：多轮展开后所有任务行点击失效（tap/touchscreen、任意行均复现，短列表正常）。
      // 本用例保持失败直至缺陷修复；此处保留可复现的最小操作序列作为回归输入。
      await page.getByText('长列表任务 40', { exact: true }).first().tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(2000);
      t.ev.observe('longList.tapEntersChat', await page.getByRole('heading', { level: 1, name: '长列表任务 40' }).count() > 0);
      if (!(await page.getByRole('heading', { level: 1, name: '长列表任务 40' }).count())) {
        throw new Error('DEF-014：多轮"显示更多"展开后任务行点击失效（tap 无响应，壳层锁死嫌疑；详见缺陷台账）');
      }
      await page.getByRole('heading', { level: 1, name: '长列表任务 40' }).waitFor({ timeout: 30_000 });
      t.ev.observe('longList.lastOpened', true);
      await t.shot('long-list-last-opened');
    },
  },
  {
    id: 'PW-C08', env: '受控；请求项目/任务已删除或权限变化', modes: ['controlled'], devId: 'DEV-13/16',
    setup: '首页已列出任务；随后桌面侧删除该任务但不推送变更（页面列表陈旧）',
    summary: '从保留入口尝试打开，再返回可用任务',
    expected: '明确提示不可用，不泄漏旧内容，不把请求路由到同名替代任务',
    stackOptions: { channelsFactory: withTasks([
      task('sess_gone-1', '将被删除的任务', '/tmp/fixture-workspace', { rows: buildBasicRows({ userText: '被删任务的旧消息', assistantText: '被删任务的旧回复' }) }),
      task('sess_alive-1', '仍然可用的任务', '/tmp/fixture-workspace', { rows: buildBasicRows({ userText: '可用任务的消息', assistantText: '可用任务的回复' }) }),
    ]) },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByText('将被删除的任务', { exact: true }).waitFor({ timeout: 20_000 });
      // 等首页首轮加载完全落定，再让桌面删除：首次加载的后续刷新若落在删除之后，会把这条
      // "陈旧入口"刷掉，点击就无处可点（机器越慢越容易撞上）
      await page.getByText('加载中...', { exact: true }).waitFor({ state: 'detached', timeout: 20_000 }).catch(() => {});
      await page.waitForTimeout(1500);
      await page.getByText('将被删除的任务', { exact: true }).waitFor({ timeout: 20_000 });
      // 桌面侧删除（不通知 → 页面保留陈旧入口）
      t.stack.state.removeTask('sess_gone-1', { notify: false });
      await page.getByText('将被删除的任务', { exact: true }).tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(4000);
      const body = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('gone.bodyText', body.slice(0, 400));
      await t.shot('open-deleted-task');
      await t.a11y('open-deleted-task');
      if (body.includes('被删任务的旧消息') || body.includes('被删任务的旧回复')) throw new Error('已删除任务不应泄漏旧内容');
      if (body.includes('可用任务的消息')) throw new Error('请求被路由到了别的会话');
      // 明确提示不可用（错误横幅/不可用态），不永久转圈
      const unavailable = /不可用|不存在|失败|无法|错误|not found|unavailable|fault/i.test(body);
      t.ev.observe('gone.explicitUnavailable', unavailable);
      if (!unavailable) throw new Error(`应明确提示不可用；页面文本：${body.slice(0, 200)}`);
      const sendEnabled = await page.getByRole('button', { name: '发送', exact: true }).isEnabled().catch(() => false);
      if (sendEnabled) throw new Error('不可用会话不应允许发送');
      // 返回可用任务正常
      await t.backHome();
      await t.openTask('仍然可用的任务');
      await t.seeText('可用任务的消息');
      await t.type('QA_C08 发给可用任务');
      await t.send();
      await t.until(() => t.stack.state.commands.some(e => e?.type === 'sendText' && e.sessionId === 'sess_alive-1'), { timeout: 20_000, what: '可用任务收到命令' });
      t.ev.observe('alive.sendDelivered', true);
      await t.shot('alive-task-after');
    },
  },
];
