// 5.2 设备、窗口与工作区（DEV-04～06）
// 正式步骤只做可见 UI 操作；设备/窗口状态由夹具桌面（relay 边界）与页面网络层制造。
import { buildBasicRows } from '../../fixtures/snapshot-builders.mjs';
import { createFixtureChannels } from '../../fixtures/fixture-services.mjs';

const task = (id, title, workspacePath, extra = {}) => ({ taskId: id, title, workspacePath, pinned: false, updatedAt: Date.now() - 1000, ...extra });
const rowsWith = userText => buildBasicRows({ userText, assistantText: `${userText}——回复` });
/** 每台设备一个服务面：各自的任务与快照消息（标记文本用于验证不串设备）；delay 可让某通道的调用延迟应答 */
const deviceChannels = (tasks, { delay = {} } = {}) => ({ state }) => {
  const channels = createFixtureChannels({ state, overrides: { tasks } });
  const wrapped = { ...channels };
  for (const [name, ms] of Object.entries(delay)) {
    const handler = channels[name];
    wrapped[name] = {
      call: async (...args) => { await new Promise(r => setTimeout(r, ms)); return handler.call(...args); },
      listen: handler.listen,
    };
  }
  return wrapped;
};
export const deviceDef = (sid, mid, name, workspacePath, tasks, extra = {}) => ({
  sid, mid, name, workspacePath, workspaces: [{ workspacePath, label: workspacePath.split('/').pop() }],
  channelsFactory: deviceChannels(tasks, extra), ...(extra.def ?? {}),
});

const TASK_A = 'A 设备的任务甲';
const TASK_B = 'B 设备的任务乙';
const MSG_A = 'A 设备里的消息';
const MSG_B = 'B 设备里的消息';

export const twoDevices = (overrides = {}) => [
  deviceDef('dev-a-sid', 'dev-a-mid', '夹具桌面 A', '/tmp/ws-a',
    [task('sess_dev-a-1', TASK_A, '/tmp/ws-a', { rows: rowsWith(MSG_A) })], overrides.a),
  deviceDef('dev-b-sid', 'dev-b-mid', '夹具桌面 B', '/tmp/ws-b',
    [task('sess_dev-b-1', TASK_B, '/tmp/ws-b', { rows: rowsWith(MSG_B) })], overrides.b),
];

/** 从当前页回到设备列表并选另一台设备（可见入口：首页"切换设备"→设备卡片） */
export async function switchDevice(page, device) {
  const home = page.getByRole('button', { name: /切换设备/ });
  if (await home.count()) { await home.first().tap(); await page.mouse.move(0, 0); }
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: new RegExp(device.name) }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
}

export default [
  {
    id: 'PW-B01', env: '两者；设备入口', modes: ['controlled', 'live-desktop'], devId: 'DEV-04/13',
    setup: '两台已配对设备（A 在线、B 离线）',
    summary: '查看在线、离线、空列表、加载和失败状态，刷新',
    expected: '与官方结构一致；离线项不可误连；当前目标清楚',
    stackOptions: { devices: [
      deviceDef('dev-a-sid', 'dev-a-mid', '夹具桌面 A', '/tmp/ws-a', [task('sess_dev-a-1', TASK_A, '/tmp/ws-a')]),
      { ...deviceDef('dev-b-sid', 'dev-b-mid', '夹具桌面 B', '/tmp/ws-b', [task('sess_dev-b-1', TASK_B, '/tmp/ws-b')]), online: false },
    ] },
    async fn(t) {
      const { page } = t;
      const onlineHeading = async () => (await page.getByRole('heading', { name: /在线/ }).innerText()).replace(/\s+/g, ' ');
      await t.login();
      await page.getByRole('heading', { name: /在线/ }).waitFor();
      t.ev.observe('list.initial', await onlineHeading());
      if (!/在线\s*1/.test(await onlineHeading())) throw new Error(`初始应只有 A 在线，实际：${await onlineHeading()}`);
      await t.shot('device-list-A-online');
      await t.a11y('device-list-A-online');
      const deviceButtons = (await page.getByRole('list').getByRole('button').allInnerTexts()).map(s => s.replace(/\s+/g, ' '));
      t.ev.observe('list.buttons', deviceButtons);
      const bEntry = deviceButtons.find(s => s.includes('夹具桌面 B'));
      if (bEntry && !/离线/.test(bEntry)) throw new Error(`离线设备若展示必须标明离线：${bEntry}`);

      // 离线项不可误连：官方把离线设备的入口置为 disabled（不可点）
      const offlineB = page.getByRole('button', { name: /夹具桌面 B/ }).first();
      if (await offlineB.count()) {
        if (!(await offlineB.isDisabled())) throw new Error('离线设备入口应为禁用（不可连）');
        t.ev.observe('offlineB.disabled', true);
        await t.shot('offline-device-disabled');
      }

      t.stack.devices[1].relay.setOnline(true);
      await t.tap(page.getByRole('button', { name: '刷新' }), '刷新');
      await page.getByRole('heading', { name: /在线\s*2/ }).waitFor({ timeout: 20_000 });
      t.ev.observe('list.afterRefresh', await onlineHeading());
      await t.shot('device-list-both-online');

      // 全部离线：官方把离线设备单列在"离线"组，均标离线，没有任何在线项
      for (const device of t.stack.devices) device.relay.setOnline(false);
      await t.tap(page.getByRole('button', { name: '刷新' }), '刷新');
      // 刷新是异步探测；"离线"组刷新前就已存在，不能以它出现为准——以"在线"组消失为刷新完成的信号
      await page.getByRole('heading', { name: /^在线/ }).waitFor({ state: 'detached', timeout: 20_000 });
      if (await page.getByRole('heading', { name: /^在线/ }).count()) throw new Error('全部离线时不应再有"在线"组');
      const offlineButtons = (await page.getByRole('list').getByRole('button').allInnerTexts()).map(s => s.replace(/\s+/g, ' '));
      t.ev.observe('offline.buttons', offlineButtons);
      if (offlineButtons.length && !offlineButtons.every(s => /离线/.test(s))) throw new Error(`离线组的项必须标明离线：${offlineButtons}`);
      await t.shot('device-list-all-offline');
      await t.a11y('device-list-all-offline');

      // 列表接口失败（页面网络层制造）：官方失败态 + 可重试入口；恢复后重试可用
      await page.route('**/v1/devices', route => route.fulfill({ status: 502, contentType: 'application/json', body: '{"ok":false,"error":"relay-unavailable"}' }));
      await t.tap(page.getByRole('button', { name: '刷新' }), '刷新(接口失败)');
      await page.waitForTimeout(1500);
      const failureText = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('failure.bodyText', failureText.slice(0, 300));
      await t.shot('device-list-failure');
      await t.a11y('device-list-failure');
      const retry = page.getByRole('button', { name: /重试|刷新|重新/ });
      if (!(await retry.count())) throw new Error(`失败态应提供可重试入口；页面文本：${failureText.slice(0, 200)}`);
      await page.unroute('**/v1/devices');
      for (const device of t.stack.devices) device.relay.setOnline(true);
      await retry.first().tap();
      await page.getByRole('heading', { name: /在线\s*2/ }).waitFor({ timeout: 30_000 });
      t.ev.observe('recovered', await onlineHeading());
      await t.shot('device-list-recovered');

      // 空列表：没有任何已配对设备 → 官方空态文案，无设备项
      for (const device of [...t.stack.devices]) await t.stack.removeDevice(device.sid);
      await t.tap(page.getByRole('button', { name: '刷新' }), '刷新(无配对)');
      // 官方空态（无任何设备）：「暂无设备 / 在电脑端登录同一账号并开启 Web 远程控制，然后刷新列表。」
      await page.getByText('暂无设备', { exact: true }).waitFor({ timeout: 20_000 });
      await page.waitForTimeout(800);
      if (await page.getByRole('list').getByRole('button').count()) throw new Error('无配对时不应有设备项');
      t.ev.observe('empty.text', (await t.bodyText()).replace(/\s+/g, ' ').slice(0, 200));
      if (!(await page.getByRole('button', { name: '刷新', exact: true }).count())) throw new Error('空态应保留刷新入口');
      await t.shot('device-list-empty');
      await t.a11y('device-list-empty');
    },
    async live(t) {
      // 真实桌面（ENV-02 单窗口单目标）：本机在线目标实际可选、可刷新；离线/空/失败只要求受控覆盖
      const { page } = t;
      await t.login();
      await page.getByRole('heading', { name: /在线\s*1/ }).waitFor({ timeout: 40_000 });
      await t.shot('device-list-online');
      await t.a11y('device-list-online');
      await t.tap(page.getByRole('button', { name: '刷新' }), '刷新');
      await page.getByRole('heading', { name: /在线\s*1/ }).waitFor({ timeout: 40_000 });
      await t.shot('device-list-refreshed');
      await t.openDevice();
      await t.shot('home');
    },
  },
  {
    id: 'PW-B02', env: '受控；设备 A/B 各有标记会话', modes: ['controlled'], devId: 'DEV-04/06',
    setup: '两台设备，各自有标记任务与标记消息',
    summary: '选 A 打开会话，再通过可见入口选 B',
    expected: '名称、列表、消息、发送目标全部随选择切换；不是仅换标题',
    stackOptions: { devices: twoDevices() },
    async fn(t) {
      const { page } = t;
      const [a, b] = t.stack.devices;
      await t.login();
      await t.openDevice(a);
      if (!(await page.getByRole('button', { name: /切换设备/ }).innerText()).includes('夹具桌面 A')) throw new Error('首页设备名应为 A');
      await page.getByText(TASK_A, { exact: true }).waitFor({ timeout: 20_000 });
      await t.shot('A-home');
      await t.openTask(TASK_A);
      await t.seeText(MSG_A);
      if (await page.getByText(MSG_B, { exact: false }).count()) throw new Error('A 的会话里不应出现 B 的消息');
      await t.shot('A-chat');
      await t.backHome();

      await switchDevice(page, b);
      t.ev.action('切换到设备「夹具桌面 B」');
      await page.getByText(TASK_B, { exact: true }).waitFor({ timeout: 30_000 });
      if (await page.getByText(TASK_A, { exact: true }).count()) throw new Error('切到 B 后首页不应残留 A 的任务');
      const deviceLabel = (await page.getByRole('button', { name: /切换设备/ }).innerText()).replace(/\s+/g, ' ');
      t.ev.observe('B.homeDeviceLabel', deviceLabel);
      if (!deviceLabel.includes('夹具桌面 B')) throw new Error(`切换后设备名应为 B：${deviceLabel}`);
      await t.shot('B-home');
      await t.openTask(TASK_B);
      await t.seeText(MSG_B);
      if (await page.getByText(MSG_A, { exact: false }).count()) throw new Error('B 的会话里不应出现 A 的消息');
      // 发送目标随选择切换：命令只到达 B 的桌面
      await t.type('QA_B02 发给 B');
      await t.send();
      const sentB = await t.until(() => b.state.commands.filter(e => e?.type === 'sendText')[0], { timeout: 20_000, what: 'B 的桌面收到 sendText' });
      t.record.commandId = sentB.commandId;
      t.ev.observe('send.B.commandId', sentB.commandId);
      t.ev.observe('send.B.sessionId', sentB.sessionId);
      if (a.state.commands.some(e => e?.type === 'sendText')) throw new Error('发给 B 的命令不应到达 A');
      t.ev.observe('send.A.commands', 0);
      await t.seeText('QA_B02 发给 B');
      await t.shot('B-chat-sent');
    },
  },
  {
    id: 'PW-B03', env: '受控；同 MID 有两个 SID', modes: ['controlled'], devId: 'DEV-04',
    setup: '同一台电脑（MID 相同）的两个窗口连接（SID 不同），各有标记任务',
    summary: '点击该电脑，在连接弹层依次选择两个窗口',
    expected: '正确展示多连接；按 SID 打开各窗口内容，不随机选第一个',
    stackOptions: { devices: [
      deviceDef('mac-window-one', 'mac-1-mid', '夹具桌面', '/tmp/win-1', [task('sess_win-1', '窗口一的任务', '/tmp/win-1', { rows: rowsWith('窗口一里的消息') })]),
      deviceDef('mac-window-two', 'mac-1-mid', '夹具桌面', '/tmp/win-2', [task('sess_win-2', '窗口二的任务', '/tmp/win-2', { rows: rowsWith('窗口二里的消息') })]),
    ] },
    async fn(t) {
      const { page } = t;
      await t.login();
      await page.getByRole('heading', { name: '选择电脑' }).waitFor();
      await page.waitForTimeout(500);
      await t.shot('device-list-same-mid');
      await t.a11y('device-list-same-mid');
      t.ev.observe('list.text', (await page.getByRole('main').innerText()).replace(/\s+/g, ' ').slice(0, 300));
      await page.getByRole('button', { name: /夹具桌面/ }).first().tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(1200);
      await t.shot('after-click-device');
      await t.a11y('after-click-device');
      t.ev.observe('afterClick.bodyText', (await t.bodyText()).replace(/\s+/g, ' ').slice(0, 400));
      // 官方弹层：dialog「<设备名>」，按连接列出按钮「ZCode 此刻启动 · ID <sid 尾部>」+ 取消
      const picker = page.getByRole('dialog', { name: '夹具桌面' });
      await picker.waitFor({ timeout: 20_000 });
      const options = await picker.getByRole('button').allInnerTexts();
      t.ev.observe('picker.options', options.map(s => s.replace(/\s+/g, ' ')));
      if (options.length < 3) throw new Error('连接弹层应列出 2 个连接 + 取消');
      const pickWindow = async (marker, taskTitle) => {
        const option = picker.getByRole('button', { name: new RegExp(`ID .*${marker}$`) }).first();
        await option.waitFor({ timeout: 20_000 });
        await option.tap();
        await page.mouse.move(0, 0);
        await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
        await page.getByText(taskTitle, { exact: true }).waitFor({ timeout: 20_000 });
        t.ev.observe(`window.${marker}.task`, taskTitle);
      };
      await pickWindow('w-one', '窗口一的任务');
      await t.shot('window-1-home');
      // 回设备列表再次点击该电脑：弹层仍列出两个连接，选第二个
      await page.getByRole('button', { name: /切换设备/ }).first().tap();
      await page.mouse.move(0, 0);
      await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
      await page.getByRole('button', { name: /夹具桌面/ }).first().tap();
      await page.mouse.move(0, 0);
      await picker.waitFor({ timeout: 20_000 });
      t.ev.action('再次点击该电脑，连接弹层出现');
      await pickWindow('w-two', '窗口二的任务');
      await t.shot('window-2-home');
    },
  },
  {
    id: 'PW-B04', env: '受控；A 列表响应延迟', modes: ['controlled'], devId: 'DEV-04/06',
    setup: '设备 A 的项目树读取延迟 2.5s；设备 B 正常',
    summary: '选 A 后立即选 B，再放行 A 的响应',
    expected: 'B 页面不被 A 回包覆盖；旧加载及错误也不能污染 B',
    stackOptions: { devices: twoDevices({ a: { delay: { project: 2500 } } }) },
    async fn(t) {
      const { page } = t;
      const [a, b] = t.stack.devices;
      await t.login();
      await page.getByRole('button', { name: /夹具桌面 A/ }).first().tap();
      await page.mouse.move(0, 0);
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
      await page.getByText(TASK_A, { exact: true }).waitFor({ timeout: 30_000 });
      // 立即切到 B
      await switchDevice(page, b);
      t.ev.action('立即切换到设备「夹具桌面 B」');
      await page.getByText(TASK_B, { exact: true }).waitFor({ timeout: 30_000 });
      t.ev.observe('A.readTreeCalls', a.state.received.filter(r => r === 'project.readTree').length);
      // 等到 A 的迟到响应可能回来的时刻之后：B 的页面内容不变、目标仍是 B
      await page.waitForTimeout(3500);
      const body = (await t.bodyText()).replace(/\s+/g, ' ');
      if (body.includes(TASK_A) || body.includes(MSG_A)) throw new Error('B 的页面被 A 的回包污染');
      if (!body.includes(TASK_B)) throw new Error('B 的任务应仍在首页');
      if (!(await page.getByRole('button', { name: /切换设备/ }).innerText()).includes('夹具桌面 B')) throw new Error('当前目标仍是 B');
      t.ev.observe('B.pageAfterALateResponses', '仅 B 内容');
      await t.shot('B-home-after-A-late');
    },
  },
  {
    id: 'PW-B05', env: '受控；A/B 工作区路径相同', modes: ['controlled'], devId: 'DEV-04/16',
    setup: '两台设备的工作区路径相同（/tmp/same-ws），任务不同',
    summary: '在 A 写未提交草稿，切 B 写不同草稿，再切回',
    expected: '两份草稿及 Recent 分离；消息/终端 ID 不串设备',
    stackOptions: { devices: [
      deviceDef('dev-a-sid', 'dev-a-mid', '夹具桌面 A', '/tmp/same-ws', [task('sess_same-a', '同路径任务甲', '/tmp/same-ws', { rows: rowsWith('甲的历史消息') })]),
      deviceDef('dev-b-sid', 'dev-b-mid', '夹具桌面 B', '/tmp/same-ws', [task('sess_same-b', '同路径任务乙', '/tmp/same-ws', { rows: rowsWith('乙的历史消息') })]),
    ] },
    async fn(t) {
      const { page } = t;
      const [a, b] = t.stack.devices;
      const draftOf = async () => (await t.composer().innerText()).trim();
      await t.login();
      await t.openDevice(a);
      await t.openTask('同路径任务甲');
      await t.seeText('甲的历史消息');
      await t.type('甲的未提交草稿');
      if ((await draftOf()) !== '甲的未提交草稿') throw new Error(`A 草稿未进入输入框：${await draftOf()}`);
      await t.backHome();
      await switchDevice(page, b);
      t.ev.action('切换到设备「夹具桌面 B」');
      await t.openTask('同路径任务乙');
      await t.seeText('乙的历史消息');
      if ((await draftOf()).includes('甲的未提交草稿')) throw new Error('B 的输入框不应出现 A 的草稿（草稿按目标命名空间隔离）');
      await t.type('乙的未提交草稿');
      await t.shot('B-draft');
      await t.backHome();
      // Recent（命令中心"最近任务"）只含当前设备的任务
      await t.tap(page.getByRole('button', { name: '搜索', exact: true }), '搜索');
      await page.waitForTimeout(800);
      const recentGroup = page.getByRole('group', { name: '最近任务' });
      const recent = ((await recentGroup.count()) ? await recentGroup.first().innerText() : '(无最近任务组)').replace(/\s+/g, ' ');
      t.ev.observe('B.recentTasks', recent.slice(0, 200));
      if (recent.includes('同路径任务甲')) throw new Error('B 的最近任务不应含 A 的任务');
      await page.keyboard.press('Escape');
      await page.getByRole('combobox').first().waitFor({ state: 'detached', timeout: 8000 }).catch(async () => {
        await page.touchscreen.tap(195, 760); // 面板未因 Escape 关闭：点空白处关闭
      });
      await page.getByRole('combobox').first().waitFor({ state: 'detached', timeout: 8000 });
      t.ev.action('关闭命令面板');
      // 切回 A：A 的草稿仍在且未被 B 的草稿覆盖
      await switchDevice(page, a);
      t.ev.action('切回设备「夹具桌面 A」');
      await t.openTask('同路径任务甲');
      await t.until(async () => (await draftOf()).includes('甲的未提交草稿'), { timeout: 15_000, what: 'A 草稿恢复' });
      if ((await draftOf()).includes('乙的未提交草稿')) throw new Error('A 的草稿被 B 的草稿覆盖');
      t.ev.observe('A.draftRestored', await draftOf());
      await t.shot('A-draft-restored');
      for (const device of t.stack.devices) {
        if (device.state.commands.some(e => e?.type === 'sendText')) throw new Error('草稿不应被当作命令发出');
      }
    },
  },
  {
    id: 'PW-B06', env: '两者；同目标含两个项目/工作区', modes: ['controlled', 'live-desktop'], devId: 'DEV-05/13',
    setup: '同一设备两个项目（夹具项目A: /tmp/fixture-workspace、夹具项目B: /tmp/fixture-project-b），各有任务',
    summary: '从首页进入不同项目任务，回首页再切',
    expected: '工作区与任务身份正确；桌面当前选中的任务不被手机导航强行切换',
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('夹具任务三'); // 项目 B / 另一个工作区
      await page.getByRole('heading', { level: 1, name: '夹具任务三' }).waitFor({ timeout: 20_000 });
      await page.getByRole('button', { name: 'fixture-project-b', exact: true }).waitFor({ timeout: 20_000 });
      await t.seeText('夹具助手回复一');
      t.ev.observe('projectB.workspaceLabel', true);
      await t.shot('project-B-chat');
      await t.backHome();
      await t.openTask('夹具任务一（置顶）'); // 项目 A
      await page.getByRole('heading', { level: 1, name: '夹具任务一（置顶）' }).waitFor({ timeout: 20_000 });
      await page.getByRole('button', { name: 'fixture-workspace', exact: true }).waitFor({ timeout: 20_000 });
      t.ev.observe('projectA.workspaceLabel', true);
      await t.shot('project-A-chat');
      // 手机导航不改变桌面当前选中任务：没有向桌面发过 open/resume 类任务变更
      const mutations = (t.stack?.state.mutations ?? []).map(m => m.mutation?.kind);
      t.ev.observe('desktop.mutations', mutations);
      if (mutations.some(kind => ['open', 'resume'].includes(kind))) throw new Error('手机导航不应向桌面发 open/resume 任务变更');
    },
    async live(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.shot('home-projects');
      await t.a11y('home-projects');
      const projectButtons = await page.getByRole('region', { name: '项目' }).getByRole('button').allInnerTexts();
      t.ev.observe('live.projects', projectButtons.map(s => s.replace(/\s+/g, ' ')).filter(Boolean).slice(0, 20));
    },
  },
  {
    id: 'PW-B08', env: '受控；设备或窗口已关闭', modes: ['controlled'], devId: 'DEV-04/06/16',
    setup: '两台设备；正在使用的设备窗口在打开中关闭',
    summary: '选离线目标/在打开中关闭窗口，再选可用目标',
    expected: '旧请求取消或明确失败；可切回可用目标，不永久挂起，不误发到其他设备',
    stackOptions: { devices: twoDevices() },
    async fn(t) {
      const { page } = t;
      const [a, b] = t.stack.devices;
      await t.login();
      await t.openDevice(b);
      await t.openTask(TASK_B);
      await t.seeText(MSG_B);
      // 窗口关闭：B 的桌面断开
      b.relay.setOnline(false);
      b.relay.kick();
      await page.waitForTimeout(3000);
      t.ev.observe('afterClose.bodyText', (await t.bodyText()).replace(/\s+/g, ' ').slice(0, 300));
      await t.shot('after-window-closed');
      await t.a11y('after-window-closed');
      // 不得把 B 的输入发到别的设备：断开后尝试发送，A 不应收到命令
      const textbox = t.composer();
      if (await textbox.count() && await textbox.isEnabled().catch(() => false)) {
        await t.type('QA_B08 断开后输入');
        const send = page.getByRole('button', { name: '发送', exact: true });
        if (await send.count() && await send.isEnabled()) { await send.tap(); await page.waitForTimeout(3000); }
      }
      if (a.state.commands.some(e => e?.type === 'sendText')) throw new Error('断开后的输入被发到了别的设备');
      t.ev.observe('send.notLeakedToA', true);
      // 切回可用目标 A
      await page.goto(t.baseUrl + '/', { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
      await page.getByRole('button', { name: /夹具桌面 A/ }).first().tap();
      await page.mouse.move(0, 0);
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
      await t.openTask(TASK_A);
      await t.seeText(MSG_A);
      await t.type('QA_B08 发给 A');
      await t.send();
      await t.until(() => a.state.commands.some(e => e?.type === 'sendText'), { timeout: 20_000, what: 'A 收到命令' });
      t.ev.observe('recoveredOnA', true);
      await t.shot('A-chat-after-recover');
    },
  },
  {
    // R20-F：设备命名入口（本项目包装 + DeviceNameManager 对话框）。
    id: 'PW-B09', env: '受控；两台设备（A 在线、B 离线）', modes: ['controlled'], devId: 'R20-F',
    setup: '两台已配对设备（A 在线、B 离线）；官方设备页带「管理设备名称」工具条',
    summary: '真实点击管理→编辑→保存→官方列表刷新→恢复原名；取消/冲突/离线命名',
    expected: '改名后官方设备列表与连接弹层同源显示别名；取消无写入；冲突展示当前名可重提交；离线设备可命名',
    stackOptions: { devices: [
      twoDevices()[0],
      { ...twoDevices()[1], online: false },
    ] },
    async fn(t) {
      const { page } = t;
      await t.login();
      await page.getByRole('heading', { name: /在线/ }).waitFor();
      // 工具条只在设备页出现；打开管理对话框
      const manage = page.getByRole('button', { name: '管理设备名称' });
      if (!(await manage.count())) throw new Error('设备页缺少「管理设备名称」入口');
      await t.tap(manage, '管理设备名称');
      const dialog = page.getByRole('dialog', { name: '管理设备名称' });
      await dialog.waitFor();
      await t.shot('device-name-dialog');
      await t.a11y('device-name-dialog');
      // 两台都在（含离线 B，标明状态）；别名行为空、placeholder 为原名
      await dialog.getByText('夹具桌面 A', { exact: true }).waitFor();
      await dialog.getByText('夹具桌面 B', { exact: true }).waitFor();
      if (!(await dialog.getByText('离线', { exact: true }).count())) throw new Error('对话框应标明离线状态');

      // 1) 取消无写入：编辑 A → 取消 → 官方列表仍原名
      await dialog.getByRole('button', { name: '重命名' }).first().tap();
      const input = dialog.getByLabel('设备别名');
      await input.fill('取消测试别名');
      await t.shot('rename-edit-cancel');
      await dialog.getByRole('button', { name: '取消', exact: true }).tap();
      await page.waitForTimeout(600);
      if (await page.getByText('取消测试别名').count()) throw new Error('取消后不应有写入');
      if (!(await dialog.getByText('夹具桌面 A', { exact: true }).count())) throw new Error('取消后原名应保留');

      // 2) 离线设备 B 命名（在线 A 在列表里同样可改；此处覆盖离线路径）
      const rows = dialog.getByRole('listitem');
      const rowB = rows.filter({ hasText: '夹具桌面 B' });
      await rowB.getByRole('button', { name: '重命名' }).tap();
      await dialog.getByLabel('设备别名').fill('离线的乙 💻');
      await rowB.getByRole('button', { name: '保存', exact: true }).tap();
      await dialog.getByText(/已保存/).waitFor({ timeout: 15_000 });
      await t.shot('rename-offline-saved');
      // 对话框列表与官方设备列表同源：关闭对话框后官方离线组显示新别名
      await dialog.getByRole('button', { name: '关闭' }).tap();
      await page.getByRole('button', { name: /离线的乙/ }).first().waitFor({ timeout: 20_000 });
      t.ev.observe('officialList.showsAlias', true);
      await t.shot('official-list-alias');

      // 3) 冲突：先等对话框列表渲染完成，另一端（admin 通道）再改 A 的别名；
      //    UI 保存带着旧 revision → 展示当前名 → 重提交成功
      await t.tap(page.getByRole('button', { name: '管理设备名称' }), '管理设备名称(冲突前)');
      const dialog2 = page.getByRole('dialog', { name: '管理设备名称' });
      await dialog2.waitFor();
      await dialog2.getByText('夹具桌面 A', { exact: true }).waitFor({ timeout: 15_000 });
      const otherClient = await t.stack.admin('/v1/devices/rename', { method: 'POST', body: { device: 'dev-a-mid', name: '后台改名' } });
      if (!otherClient.ok) throw new Error(`另一端改名失败：${JSON.stringify(otherClient)}`);
      const rowA = dialog2.getByRole('listitem').filter({ hasText: '夹具桌面 A' });
      await rowA.getByRole('button', { name: '重命名' }).tap();
      await dialog2.getByLabel('设备别名').fill('前台想改的名字');
      await rowA.getByRole('button', { name: '保存', exact: true }).tap();
      await dialog2.getByText(/名称已被其他端修改/).waitFor({ timeout: 15_000 });
      // 冲突后输入框展示当前名字（后台改名），基于当前值重新提交
      const conflictedValue = await dialog2.getByLabel('设备别名').inputValue();
      if (conflictedValue !== '后台改名') throw new Error(`冲突应展示当前名：${conflictedValue}`);
      await t.shot('rename-conflict');
      await dialog2.getByRole('button', { name: '保存', exact: true }).tap();
      await dialog2.getByText(/已保存/).waitFor({ timeout: 15_000 });
      await t.shot('rename-conflict-resolved');

      // 4) 恢复原名（清除别名）：B 与 A 都恢复 → 官方列表回原名
      const rowB2 = dialog2.getByRole('listitem').filter({ hasText: '离线的乙' });
      await rowB2.getByRole('button', { name: '重命名' }).tap();
      await dialog2.getByRole('button', { name: '恢复原名' }).tap();
      await dialog2.getByText('已恢复原名').waitFor({ timeout: 15_000 });
      const rowA2 = dialog2.getByRole('listitem').filter({ hasText: '后台改名' });
      await rowA2.getByRole('button', { name: '重命名' }).tap();
      await dialog2.getByRole('button', { name: '恢复原名' }).tap();
      await dialog2.getByText('已恢复原名').waitFor({ timeout: 15_000 });
      await dialog2.getByRole('button', { name: '关闭' }).tap();
      // 两次恢复各触发一次官方列表刷新，迟到的旧响应可能覆盖新渲染——
      // 反复刷新并要求"两个原名同时稳定可见"，不被后续渲染翻回
      let stable = false;
      for (let attempt = 0; attempt < 8 && !stable; attempt += 1) {
        await t.tap(page.getByRole('button', { name: '刷新' }).first(), `刷新(恢复后#${attempt + 1})`);
        try {
          await page.getByRole('button', { name: /夹具桌面 A/ }).first().waitFor({ timeout: 4_000 });
          await page.getByRole('button', { name: /夹具桌面 B/ }).first().waitFor({ timeout: 4_000 });
          await page.waitForTimeout(1500);
          stable = (await page.getByRole('button', { name: /夹具桌面 A/ }).count()) > 0
            && (await page.getByRole('button', { name: /夹具桌面 B/ }).count()) > 0;
        } catch { /* 迟到的旧刷新覆盖了渲染：再刷一次 */ }
      }
      if (!stable) throw new Error('恢复原名后官方列表未稳定显示原名');
      t.ev.observe('restored.originalName', true);
      await t.shot('official-list-restored');
      await t.a11y('official-list-restored');

      // 5) 普通选设备仍正常（改名不影响路由）：官方列表可能有迟到的并发刷新渲染（名称短暂回跳），
      //    按状态选唯一的在线卡片（= A），打开其会话验证收发目标正确
      const onlineCard = page.getByRole('button', { name: /在线$/ }).first();
      await onlineCard.waitFor({ timeout: 20_000 });
      await onlineCard.tap();
      await page.waitForTimeout(2500);
      t.ev.observe('afterSelect.bodyText', (await t.bodyText()).replace(/\s+/g, ' ').slice(0, 300));
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
      await t.openTask(TASK_A);
      await t.seeText(MSG_A);
      t.ev.observe('normalSelection.ok', true);
    },
  },
];
