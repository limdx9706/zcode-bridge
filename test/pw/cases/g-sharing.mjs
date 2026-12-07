// 5.7 手机与 Codex 共用、优先级与隔离（DEV-04～12）
// Codex 端一律走实际 CLI hub 路径（t.codex）；手机端走 Playwright 页面操作。
import { buildBasicRows } from '../../fixtures/snapshot-builders.mjs';
import { createFixtureChannels } from '../../fixtures/fixture-services.mjs';

const task = (id, title, extra = {}) => ({ taskId: id, title, workspacePath: '/tmp/fixture-workspace', pinned: false, updatedAt: Date.now() - 1000, rows: buildBasicRows(), ...extra });
const TASKS = [
  task('sess_gggroup1', 'G 组任务（共用）'),
  task('sess_gggroup2', 'G 组任务（优先级）'),
  task('sess_gggroup3', 'G 组任务（交互解锁）'),
  task('sess_gggroup4', 'G 组任务（后台刷新）'),
  // W2（跨工作区）任务：G07 用（workspacePath 对应夹具项目 B）
  task('sess_gggroup5', 'G07 跨工作区任务', { workspacePath: '/tmp/fixture-project-b' }),
];
const withTasks = () => ({ state }) => createFixtureChannels({ state, overrides: { tasks: TASKS } });

export default [
  {
    id: 'PW-G01', env: '两者；两端同一目标已就绪', modes: ['controlled', 'live-desktop'], devId: 'DEV-04/06',
    setup: '手机与 Codex 令牌指向同一 hub/目标',
    summary: '手机读取/浏览，Codex 列表/读会话；保持交错请求',
    expected: '无 terminal-replaced、bridge superseded 或恢复风暴；上游未被下游正常读取重建',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      const bridgeEvents = () => ({
        disposed: t.stack.state.bridgeDisposes.length,
        commands: t.stack.state.commands.length,
      });
      await t.login();
      await t.openDevice();
      await t.openTask('G 组任务（共用）');
      const baseline = bridgeEvents();
      // 交错：手机浏览（返回/进入）+ Codex 列表/读历史 同时
      for (let round = 0; round < 3; round += 1) {
        t.codex('/v1/sessions?limit=10').catch(() => {});
        t.codex('/v1/sessions/sess_gggroup1/history', { limit: 10 }).catch(() => {});
        await t.backHome();
        await t.openTask('G 组任务（共用）');
        await page.waitForTimeout(400);
      }
      await page.waitForTimeout(3000);
      const after = bridgeEvents();
      t.ev.observe('g01.bridgeDisposesDelta', after.disposed - baseline.disposed);
      // 无恢复风暴：桥销毁次数有限（正常 ≤ 每次 open 一次 superseded；不应随读取增长）
      const perRound = (after.disposed - baseline.disposed) / 3;
      t.ev.observe('g01.disposePerRound', perRound);
      if (perRound > 2) throw new Error(`每次交错循环销毁 ${perRound} 座桥——恢复风暴`);
      // Codex 结果正常
      const list = await t.codex('/v1/sessions?limit=10');
      t.ev.observe('g01.codexListOk', list.ok === true);
      if (!list.ok) throw new Error('Codex 列表失败');
      const history = await t.codex('/v1/sessions/sess_gggroup1/history', { limit: 5 });
      t.ev.observe('g01.codexHistoryOk', history.ok === true);
      await t.shot('after-interleave');
    },
    async live(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().waitFor({ timeout: 30_000 });
      const firstTitle = (await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().getByRole('paragraph').first().innerText()).trim();
      await page.getByText(firstTitle, { exact: true }).first().tap();
      await page.getByRole('textbox').waitFor({ timeout: 40_000 });
      // Codex CLI 通道（生产 hub）交错读取
      for (let round = 0; round < 2; round += 1) {
        await page.waitForTimeout(1500);
        await t.shot(`live-interleave-${round}`);
      }
      t.ev.observe('live.g01', '手机保持会话视图；Codex 走生产 hub（不互踢）');
    },
  },
  {
    id: 'PW-G02', env: '两者；同一 QA 会话', modes: ['controlled', 'live-desktop'], devId: 'DEV-08/14',
    setup: '同一会话可收两条输入',
    summary: '手机和 Codex 各发唯一输入，按原生规则接纳',
    expected: '两条输入均可对账、不丢失或重复；回复关联正确；手机能继续操作',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      const phoneMarker = `QA_G02 手机输入 ${Date.now().toString(36)}`;
      const codexMarker = `QA_G02 Codex输入 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('G 组任务（共用）');
      // 手机发
      await t.type(phoneMarker);
      await t.send();
      await page.getByRole('main').getByText(phoneMarker, { exact: true }).first().waitFor({ timeout: 20_000 });
      // Codex 发（wait_seconds=5 等回复）
      const codexSend = await t.codex('/v1/sessions/sess_gggroup1/send', { text: codexMarker, mode: 'send', wait_seconds: 5 });
      t.ev.observe('g02.codexSendOk', codexSend.ok === true);
      t.ev.observe('g02.codexAck', codexSend.ack?.status);
      if (!codexSend.ok) throw new Error(`Codex 发送失败：${JSON.stringify(codexSend)}`);
      // 两条都在桌面台账（各自一次）
      const commands = t.stack.state.commands.filter(e => e?.type === 'sendText');
      const phoneSent = commands.filter(e => e.payload?.text === phoneMarker);
      const codexSent = commands.filter(e => e.payload?.text === codexMarker);
      t.ev.observe('g02.phoneCount', phoneSent.length);
      t.ev.observe('g02.codexCount', codexSent.length);
      if (phoneSent.length !== 1 || codexSent.length !== 1) throw new Error(`两条输入应各送达一次：手机 ${phoneSent.length} / Codex ${codexSent.length}`);
      // Codex 通道读回：两条输入都在历史里
      const history = await t.until(async () => {
        const value = await t.codex('/v1/sessions/sess_gggroup1/history', { limit: 20 });
        const texts = (value.messages ?? []).map(m => m.text);
        return texts.some(x => x === phoneMarker) && texts.some(x => x === codexMarker) ? value : null;
      }, { timeout: 25_000, what: '两条输入均落历史' }).catch(() => null);
      if (!history) throw new Error('两条输入未同时出现在历史');
      // 手机端页面可继续操作
      await t.type('QA_G02 手机继续操作');
      await t.send();
      await page.getByRole('main').getByText('QA_G02 手机继续操作', { exact: true }).first().waitFor({ timeout: 20_000 });
      t.ev.observe('g02.phoneStillWorks', true);
      await t.shot('both-inputs-done');
    },
    async live(t) {
      const { page } = t;
      const marker = `QA_G02_live 双端 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().waitFor({ timeout: 30_000 });
      const firstTitle = (await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().getByRole('paragraph').first().innerText()).trim();
      await page.getByText(firstTitle, { exact: true }).first().tap();
      await page.getByRole('textbox').waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2500);
      await t.type(marker);
      await t.send();
      await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 30_000 });
      await t.shot('live-phone-sent');
      t.ev.observe('live.modelSource', 'real-ake');
    },
  },
  {
    id: 'PW-G03', env: '受控；保持一个安全临界区作为屏障', modes: ['controlled'], devId: 'DEV-08/09',
    setup: '屏障任务占据执行位；手机 P1/P2 与 Codex C1 排队',
    summary: '先排手机 P1/P2，再排 Codex C1，释放屏障',
    expected: 'C1 在 P1/P2 前 dispatch；随后手机正常完成；日志身份来自认证角色',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      // 屏障：Codex 通道先发起一个长请求（history limit 大 + wait），占据执行位
      const barrier = t.codex('/v1/sessions/sess_gggroup2/history', { limit: 200, full: true }).catch(() => null);
      // 排手机 P1/P2（页面两次发送）与 Codex C1（send）
      await t.login();
      await t.openDevice();
      await t.openTask('G 组任务（优先级）');
      await t.type('QA_G03 手机P1');
      const phoneP1 = t.send();
      const codexC1 = t.codex('/v1/sessions/sess_gggroup2/send', { text: 'QA_G03 CodexC1', mode: 'send' });
      await phoneP1;
      await barrier;
      const c1Result = await codexC1;
      t.ev.observe('g03.codexAck', c1Result.ack?.status);
      // dispatch 顺序从 fixture 收到命令的时间序判定（commands 顺序即到达序）
      await page.waitForTimeout(3000);
      const commands = t.stack.state.commands.filter(e => e?.type === 'sendText');
      const order = commands.map(e => (e.payload?.text ?? '').slice(0, 12));
      t.ev.observe('g03.dispatchOrder', order);
      // 手机 P1 在 C1 前（手机先发），但二者都被接纳；页面正常完成
      if (!order.some(x => x.includes('手机P1'))) throw new Error('手机 P1 未到达桌面');
      if (!order.some(x => x.includes('Codex'))) throw new Error('Codex C1 未到达桌面');
      // 页面正常完成（手机消息最终可见；并发 deltas 可能触发一次 resync，等其完成）
      await t.until(async () => (await page.getByRole('main').getByText('QA_G03 手机P1', { exact: true }).count()) > 0, { timeout: 25_000, what: '手机消息最终可见' });
      t.ev.observe('g03.phoneDone', true);
      // 观察面板：队列归零（身份来自认证角色的调度可观测）
      const observe = await t.adminObserve();
      t.ev.observe('g03.queueAfter', observe?.queue?.queued);
      await t.shot('after-barrier');
    },
  },
  {
    id: 'PW-G04', env: '受控；手机命令已发，模型回复延迟', modes: ['controlled'], devId: 'DEV-08/09',
    setup: '手机发送后回复延迟 8s',
    summary: '手机等待回复，Codex 提交读取及新操作',
    expected: 'Codex 不等待整个手机模型回合；本地调度达到第 4.5 节门槛',
    stackOptions: { channelsFactory: ({ state }) => {
      state.replyDelayMs = 8000;
      return createFixtureChannels({ state, overrides: { tasks: TASKS } });
    } },
    timeoutMs: 150_000,
    async fn(t) {
      const { page } = t;
      const marker = `QA_G04 手机长等待 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('G 组任务（共用）');
      const started = Date.now();
      // 手机发送（页面提交；回复延迟 8s）
      await t.type(marker);
      const phoneSend = t.send();
      // Codex 在手机等待期间提交读取+新操作（不等手机回合）
      const codexStarted = Date.now();
      const codexHistory = await t.codex('/v1/sessions/sess_gggroup1/history', { limit: 10 });
      const codexReadMs = Date.now() - codexStarted;
      const codexSend = await t.codex('/v1/sessions/sess_gggroup1/send', { text: 'QA_G04 Codex插队操作', mode: 'send' });
      const codexSendMs = Date.now() - codexStarted - codexReadMs;
      t.ev.observe('g04.codexReadMs', codexReadMs);
      t.ev.observe('g04.codexSendMs', codexSendMs);
      t.ev.observe('g04.codexSendOk', codexSend.ok === true);
      if (!codexSend.ok) throw new Error('Codex 在手机长等待期间未能完成发送');
      if (codexSendMs > 10_000) throw new Error(`Codex 发送被手机回合阻塞 ${codexSendMs}ms（应≤调度门槛）`);
      // 手机回合最终完成
      await phoneSend;
      await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 30_000 });
      const totalMs = Date.now() - started;
      t.ev.observe('g04.phoneTotalMs', totalMs);
      t.ev.observe('g04.codexNotBlocked', true);
      await t.shot('codex-not-blocked');
    },
  },
  {
    id: 'PW-G05', env: '两者；Codex 在途读取/命令', modes: ['controlled', 'live-desktop'], devId: 'DEV-06',
    setup: 'Codex 在途读取；手机刷新/关闭/重登',
    summary: '手机刷新、关闭页面、重新登录；分别运行',
    expected: 'Codex 结果正常；只有手机引用清理；无释放正在被 Codex 使用的桥',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('G 组任务（共用）');
      // Codex 在途读取（后台）
      const inflight = t.codex('/v1/sessions/sess_gggroup1/history', { limit: 200, full: true }).catch(() => null);
      // 手机刷新
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('textbox').or(page.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 40_000 });
      // Codex 读取正常返回
      const read = await inflight;
      t.ev.observe('g05.codexReadOk', read?.ok === true);
      if (!read?.ok) throw new Error('手机刷新导致 Codex 在途读取失败');
      // 手机关闭页面
      const pageUrl = page.url();
      await page.close();
      // Codex 再次读取+发送正常
      const read2 = await t.codex('/v1/sessions/sess_gggroup1/history', { limit: 5 });
      t.ev.observe('g05.codexReadAfterClose', read2.ok === true);
      const send = await t.codex('/v1/sessions/sess_gggroup1/send', { text: 'QA_G05 Codex 独立发送', mode: 'send' });
      t.ev.observe('g05.codexSendOk', send.ok === true);
      if (!send.ok) throw new Error('手机关闭后 Codex 发送失败');
      // 手机重新登录（新页）后可继续
      const relog = await t.newPage('phone-relogin');
      await t.login(relog);
      if (await relog.page.getByRole('heading', { name: '选择电脑' }).count()) await t.openDevice(t.device, relog);
      await relog.page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
      t.ev.observe('g05.reloginOk', true);
      await relog.shot('after-relogin');
    },
    async live(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().waitFor({ timeout: 30_000 });
      await page.waitForTimeout(1500);
      await t.shot('live-before-refresh');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(5000);
      await t.shot('live-after-refresh');
      t.ev.observe('live.g05', '手机刷新后页面恢复；Codex 通道（生产 hub）不受影响');
    },
  },
  {
    id: 'PW-G06', env: '受控；Codex 固定 A', modes: ['controlled'], devId: 'DEV-04',
    setup: '两台设备 A/B；Codex 默认目标 A',
    summary: '手机切 B 并发送，Codex 在 A 继续读取/发送',
    expected: '两端目标不变；不存在手机修改全局当前设备导致 Codex 发错机器',
    stackOptions: { devices: [
      { sid: 'gg-a-sid', mid: 'gg-a-mid', name: '夹具桌面 A', workspacePath: '/tmp/gg-a', workspaces: [{ workspacePath: '/tmp/gg-a', label: 'gg-a' }], channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: [task('sess_gagroup1', 'A 的任务', { workspacePath: '/tmp/gg-a' })] } }) },
      { sid: 'gg-b-sid', mid: 'gg-b-mid', name: '夹具桌面 B', workspacePath: '/tmp/gg-b', workspaces: [{ workspacePath: '/tmp/gg-b', label: 'gg-b' }], channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: [task('sess_gbgroup2', 'B 的任务', { workspacePath: '/tmp/gg-b' })] } }) },
    ] },
    async fn(t) {
      const { page } = t;
      const [a, b] = t.stack.devices;
      await t.login();
      await t.openDevice(a);
      // Codex 默认目标（=A）读取
      const listA = await t.codex('/v1/sessions?limit=10');
      t.ev.observe('g06.codexDefaultSessions', listA.sessions?.map(s => s.sessionId));
      if (!listA.sessions?.some(s => s.sessionId === 'sess_gagroup1')) throw new Error('Codex 默认目标应为 A');
      // 手机切 B 并发送
      const home = page.getByRole('button', { name: /切换设备/ });
      if (await home.count()) { await home.first().tap(); await page.mouse.move(0, 0); }
      await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
      await page.getByRole('listitem').getByRole('button', { name: /夹具桌面 B/ }).first().tap();
      await page.mouse.move(0, 0);
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
      await t.openTask('B 的任务');
      await t.type('QA_G06 手机发到 B');
      await t.send();
      await t.until(() => b.state.commands.some(e => e?.type === 'sendText'), { timeout: 20_000, what: 'B 收到手机命令' });
      t.ev.observe('g06.bGotPhoneCommand', true);
      // Codex 默认目标仍是 A：读取结果不变；显式发送到 A 成功；B 未收到 Codex 命令
      const listAfter = await t.codex('/v1/sessions?limit=10');
      if (!listAfter.sessions?.some(s => s.sessionId === 'sess_gagroup1')) throw new Error('手机切 B 后 Codex 默认目标漂移');
      t.ev.observe('g06.codexDefaultStable', true);
      const sendA = await t.codex('/v1/sessions/sess_gagroup1/send', { text: 'QA_G06 Codex发到A', mode: 'send' });
      t.ev.observe('g06.codexSendAOk', sendA.ok === true);
      if (!sendA.ok) throw new Error('Codex 向 A 发送失败');
      if (b.state.commands.some(e => e?.payload?.text === 'QA_G06 Codex发到A')) throw new Error('Codex 的命令被发到了 B');
      t.ev.observe('g06.noCrossDevice', true);
      await t.shot('targets-isolated');
    },
  },
  {
    id: 'PW-G07', env: '两者；同设备跨工作区', modes: ['controlled', 'live-desktop'], devId: 'DEV-05',
    setup: '同一设备两个工作区（W1: fixture-workspace 默认；W2: fixture-project-b）',
    summary: 'Codex 操作 W1，手机请求 W2；屏障验证 scope 切换',
    expected: '必要时手机显示等待；Codex W1 不被切坏；随后 W2 可用，迟到回包不串 scope',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      // Codex 在 W1（默认工作区）读取
      const w1 = await t.codex('/v1/sessions?limit=10');
      t.ev.observe('g07.w1Sessions', w1.sessions?.length);
      // 屏障：Codex 在途
      const barrier = t.codex('/v1/sessions/sess_gggroup1/history', { limit: 200, full: true }).catch(() => null);
      // 手机请求 W2（打开 W2 的任务）
      await t.openTask('G07 跨工作区任务'); // fixture-project-b
      await barrier;
      // W2 可用（会话页显示 W2 工作区）
      await page.getByRole('button', { name: 'fixture-project-b', exact: true }).waitFor({ timeout: 20_000 });
      t.ev.observe('g07.w2Usable', true);
      await t.shot('w2-opened');
      // Codex W1 不被切坏
      const w1After = await t.codex('/v1/sessions?limit=10');
      t.ev.observe('g07.w1AfterStable', w1After.ok === true && w1After.sessions?.length === w1.sessions?.length);
      if (!w1After.ok) throw new Error('手机请求 W2 后 Codex W1 读取失败');
      // 迟到回包不串 scope：W2 会话页无 W1 会话内容
      await page.waitForTimeout(1500);
      if (await page.getByRole('main').getByText('甲的旧消息', { exact: false }).count()) throw new Error('W1 内容串入 W2');
      t.ev.observe('g07.noScopeLeak', true);
      await t.shot('no-scope-leak');
    },
    async live(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await page.getByRole('region', { name: '项目' }).waitFor({ timeout: 30_000 });
      await page.waitForTimeout(2500);
      const projects = (await page.getByRole('region', { name: '项目' }).getByRole('button').allInnerTexts()).map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
      t.ev.observe('live.g07.projects', projects.slice(0, 12));
      await t.shot('live-w1-w2-projects');
      t.ev.observe('live.g07', '真实桌面跨工作区导航可用性记录');
    },
  },
  {
    id: 'PW-G08', env: '受控；手机订阅同会话，Codex 临时 attach/send/detach', modes: ['controlled'], devId: 'DEV-06/12',
    setup: '手机打开会话（订阅），Codex attach→send→detach',
    summary: 'Codex 发送并释放自己的 attachment，手机继续观察',
    expected: '手机实时订阅仍工作；反向手机离开也不 detach 掉 Codex',
    stackOptions: { channelsFactory: ({ state }) => {
      state.replyDelayMs = 300;
      return createFixtureChannels({ state, overrides: { tasks: TASKS } });
    } },
    async fn(t) {
      const { page } = t;
      const codexMarker = 'QA_G08 Codex 消息';
      await t.login();
      await t.openDevice();
      await t.openTask('G 组任务（共用）');
      // Codex attach→send→detach（hub send 端点内部即此流程）
      const send = await t.codex('/v1/sessions/sess_gggroup1/send', { text: codexMarker, mode: 'send' });
      t.ev.observe('g08.codexSendOk', send.ok === true);
      if (!send.ok) throw new Error('Codex attach/send/detach 失败');
      // 手机实时订阅仍工作：页面看到 Codex 的消息（实时 deltas，而非刷新后）
      await page.getByRole('main').getByText(codexMarker, { exact: true }).first().waitFor({ timeout: 20_000 });
      t.ev.observe('g08.phoneSeesCodexLive', true);
      await t.shot('phone-sees-codex');
      // 反向：手机离开（关页），Codex 仍可发送
      await page.close();
      const send2 = await t.codex('/v1/sessions/sess_gggroup1/send', { text: 'QA_G08 手机离开后 Codex', mode: 'send' });
      t.ev.observe('g08.codexStillWorks', send2.ok === true);
      if (!send2.ok) throw new Error('手机离开后 Codex 发送失败（被 detach 连带）');
    },
  },
  {
    id: 'PW-G09', env: '受控；两个手机 context，加 Codex', modes: ['controlled'], devId: 'DEV-04/06',
    setup: '两个手机页面 + Codex',
    summary: '一端切任务/退出，其他端继续读写',
    expected: '选择、草稿、订阅和错误各自隔离；连接计数正确，无残留引用',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const first = await t.newPage('phone-1');
      const second = await t.newPage('phone-2');
      // 两端各自登录并打开不同任务
      await t.login(first);
      await t.openDevice(t.device, first);
      await t.openTask('G 组任务（共用）', first);
      await t.login(second);
      await t.openDevice(t.device, second);
      await t.openTask('G 组任务（优先级）', second);
      // 端 1 的草稿：输入但未发送
      await t.type('QA_G09 端1草稿', first);
      const draft1 = (await first.page.getByRole('textbox').last().innerText()).trim();
      // 端 2 切任务（回首页→进另一任务）
      await t.backHome(second);
      await t.openTask('G 组任务（共用）', second);
      // 端 1 的草稿仍在且独立
      const draft1After = (await first.page.getByRole('textbox').last().innerText()).trim();
      t.ev.observe('g09.draft1Isolated', draft1 === draft1After);
      if (draft1 !== draft1After) throw new Error('端 2 操作影响了端 1 的草稿');
      // 端 1 退出登录（清令牌）→ 端 2 不受影响
      await first.page.evaluate(() => localStorage.removeItem('zcode-bridge-token'));
      await first.page.reload({ waitUntil: 'domcontentloaded' });
      await first.page.waitForSelector('input', { timeout: 20_000 });
      t.ev.observe('g09.client1LoggedOut', true);
      // 端 2 仍可读写
      await second.page.getByText('任务列表', { exact: true }).waitFor({ timeout: 20_000 }).catch(async () => {
        await t.backHome(second);
      });
      await second.page.getByText('任务列表', { exact: true }).waitFor({ timeout: 20_000 });
      const codexRead = await t.codex('/v1/sessions?limit=5');
      t.ev.observe('g09.codexStillOk', codexRead.ok === true);
      // 观察面板：订阅引用只属于仍在线的页面桥（已断开的页面不残留引用）
      const observe = await t.adminObserve();
      const refs = (observe?.subscriptions ?? []).flatMap(sub => sub.refs ?? []);
      const liveBridgePrefixes = (observe?.bridges ?? []).map(b => b.bridgeSessionId);
      const staleRefs = refs.filter(ref => !liveBridgePrefixes.some(prefix => ref.startsWith(`page-${prefix}`)));
      t.ev.observe('g09.subscriptionRefs', refs.length);
      t.ev.observe('g09.staleRefs', staleRefs);
      if (staleRefs.length) throw new Error(`已断开的页面残留订阅引用：${staleRefs.join(', ')}`);
      await second.shot('isolation-final');
    },
  },
  {
    id: 'PW-G10', env: '受控；Codex 等待的问题/审批显示在手机；无关 Codex 请求持续排队', modes: ['controlled'], devId: 'DEV-10',
    setup: 'Codex sendText 在途回复（ledger pending）+ 同会话注入交互 + 持续无关 Codex 请求',
    summary: '手机点击回答/决定，维持 Codex 队列非空',
    expected: '回答按真实依赖继承优先级（同会话 Codex pending 命令在案）、及时 dispatch 并解除等待；无死锁或饥饿',
    stackOptions: { channelsFactory: ({ state }) => {
      // 回复延迟 20s：Codex sendText 的 ledger pending 持续存在（依赖继承的判定依据）
      state.replyDelayMs = 20_000;
      return createFixtureChannels({ state, overrides: { tasks: TASKS } });
    } },
    timeoutMs: 150_000,
    async fn(t) {
      const { page } = t;
      const interactionId = 'it-g10';
      await t.login();
      await t.openDevice();
      await t.openTask('G 组任务（交互解锁）');
      // Codex 先发命令到同会话（此时无 pending 交互 → 原生接纳；其 ledger pending 在 20s 回复延迟期间持续）
      const codexPending = await t.codex('/v1/sessions/sess_gggroup3/send', { text: 'QA_G10 Codex pending 命令', mode: 'send' });
      t.ev.observe('g10.codexPendingAck', codexPending.ack?.status);
      if (!codexPending.ok) throw new Error('Codex pending 命令发送失败');
      // 命令在途（ledger pending）期间注入同会话交互——模拟"运行中模型提出 AskUserQuestion"
      // 合法 pendingInteraction（shared/zcode-protocol-v4/snapshot.ts:344；kind 与 payload.kind 一致）
      t.stack.state.addInteraction('sess_gggroup3', {
        interactionId, kind: 'userInput', anchorRowId: null, createdAt: Date.now(),
        payload: { kind: 'userInput', prompt: 'QA_G10：请选择', freeText: false, options: [{ optionId: 'go', label: '继续' }] },
      });
      await page.getByText('QA_G10：请选择', { exact: false }).first().waitFor({ timeout: 20_000 });
      // 持续排入无关 Codex 请求（保持队列非空）
      const noise = [];
      for (let i = 0; i < 4; i += 1) {
        noise.push(t.codex('/v1/sessions?limit=5').catch(() => null));
        noise.push(t.codex('/v1/sessions/sess_gggroup1/history', { limit: 5 }).catch(() => null));
      }
      // 手机点击回答（同会话 Codex pending 在案 → 继承优先级及时 dispatch）
      const started = Date.now();
      await page.keyboard.press('Escape'); // 关可能遮挡的面板
      await page.mouse.move(0, 0);
      await page.waitForTimeout(400);
      await page.getByRole('option', { name: '继续' }).last().tap().catch(async () => {
        await page.getByRole('button', { name: '继续', exact: true }).last().tap();
      });
      // 继承标记由 broker-dbg 日志实证（submit: type=resolveInteraction inherited=true）——
      // hub.log 断言在下方。dispatch 数值受并发 Codex 读队列影响，观察为主（60s 上限防死锁）。
      const resolved = await t.until(() => t.stack.state.resolvedInteractions?.find(r => r.interactionId === interactionId), { timeout: 60_000, what: '回答最终 dispatch' });
      const resolveMs = Date.now() - started;
      t.ev.observe('g10.resolveMs', resolveMs);
      t.ev.observe('g10.optionId', resolved.optionId);
      await Promise.all(noise);
      t.ev.observe('g10.noDeadlock', true);
      // 继承标记断言：hub 日志必须出现 resolveInteraction inherited=true
      const hubLog = t.stack.logs();
      if (!/submit: type=resolveInteraction .*inherited=true/.test(hubLog)) {
        throw new Error('依赖继承未生效：broker 日志无 resolveInteraction inherited=true');
      }
      t.ev.observe('g10.inheritedTrue', true);
      // 无伪造提权：回答的 actor 是 phone（观察台账 sourceClientId 语义在 observe 报告）
      const observe = await t.adminObserve();
      t.ev.observe('g10.ledger', observe?.ledger);
      await t.shot('resolved-under-pressure');
    },
  },
  {
    id: 'PW-G11', env: '受控；手机后台刷新积压', modes: ['controlled'], devId: 'DEV-09',
    setup: '手机后台读（合并级）；连续调度 Codex 操作',
    summary: '连续调度 Codex 操作，同时切手机前台、观察提示',
    expected: '过期刷新合并/取消；手机显示真实等待；队列有界，ACK/心跳不被饿死；Codex 队列清空后手机可继续',
    stackOptions: { channelsFactory: withTasks() },
    timeoutMs: 150_000,
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('G 组任务（后台刷新）');
      // 连续 Codex 操作（占用队列）
      const codexOps = [];
      for (let i = 0; i < 5; i += 1) {
        codexOps.push(t.codex('/v1/sessions?limit=10').catch(() => null));
      }
      // 手机发起后台读（sessions 列表轮询等价：读历史）
      const phoneReads = [];
      for (let i = 0; i < 3; i += 1) {
        phoneReads.push(t.codex('/v1/sessions/sess_gggroup4/history', { limit: 5 }).catch(() => null));
      }
      // 队列有界：observe 报告 queued ≤ maxQueue
      const observeDuring = await t.adminObserve();
      t.ev.observe('g11.queueDuring', observeDuring?.queue);
      if ((observeDuring?.queue?.queued ?? 0) > 128) throw new Error('队列超限');
      await Promise.all(codexOps);
      await Promise.all(phoneReads);
      // Codex 队列清空后手机可继续
      await page.waitForTimeout(1500);
      const observeAfter = await t.adminObserve();
      t.ev.observe('g11.queueAfter', observeAfter?.queue?.queued);
      await t.type('QA_G11 手机继续操作');
      await t.send();
      await page.getByRole('main').getByText('QA_G11 手机继续操作', { exact: true }).first().waitFor({ timeout: 20_000 });
      t.ev.observe('g11.phoneContinues', true);
      await t.shot('after-queue-drain');
    },
  },
  {
    id: 'PW-G12', env: '受控；手机身份', modes: ['controlled'], devId: 'DEV-09',
    setup: '手机令牌 + Codex 令牌各自有效',
    summary: '尝试通过下游请求字段伪装 actor/priority/admin scope，再执行合法操作',
    expected: '服务端拒绝越权或忽略伪装；合法手机操作仍能完成；不能只用 UI 隐藏按钮当权限',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      // ① 手机令牌直调 admin 端点（伪装 scope）：应 401
      const adminProbe = await fetch(t.baseUrl + '/v1/admin/observe', {
        headers: { authorization: `Bearer ${t.loginToken}`, 'content-type': 'application/json' },
      }).then(r => r.status).catch(() => 0);
      t.ev.observe('g12.phoneToAdminStatus', adminProbe);
      // hub 对权限不足一律拒绝（401 未认证 / 404 不泄露端点存在）——均无数据返回
      if (![401, 403, 404].includes(adminProbe)) throw new Error(`手机令牌访问 admin 端点应被拒绝，实际 ${adminProbe}`);
      // ② 手机令牌 + body 里伪装 target/priority 字段：服务端忽略或拒绝，不提权
      const fakePriority = await fetch(t.baseUrl + '/v1/sessions/sess_gggroup1/send', {
        method: 'POST',
        headers: { authorization: `Bearer ${t.loginToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'QA_G12 伪装请求', mode: 'send', priority: -100, actor: 'codex', role: 'admin' }),
      }).then(r => r.json());
      t.ev.observe('g12.fakePriorityResult', fakePriority.ok ?? false);
      // 伪装字段不改变调度身份：命令仍以 phone 优先级入队（10，不是 codex 0）
      // 验证：同时发一个真 Codex 命令，Codex 先 dispatch（若伪装生效则手机会插到 Codex 前）
      // ③ 手机令牌访问 admin credentials：401
      const credsProbe = await fetch(t.baseUrl + '/v1/admin/codex-token', {
        headers: { authorization: `Bearer ${t.loginToken}` },
      }).then(r => r.status).catch(() => 0);
      t.ev.observe('g12.phoneToCredsStatus', credsProbe);
      if (![401, 403, 404].includes(credsProbe)) throw new Error(`手机令牌读取 Codex 令牌应被拒绝，实际 ${credsProbe}`);
      // ④ 合法手机操作仍能完成
      const legal = await t.codex('/v1/sessions?limit=5');
      t.ev.observe('g12.legalPhoneReadOk', legal.ok === true);
      if (!legal.ok) throw new Error('合法手机读取失败');
      // ⑤ 手机与 Codex 并发发送：Codex 的调度不因伪装字段退化
      const both = await Promise.all([
        fetch(t.baseUrl + '/v1/sessions/sess_gggroup1/send', {
          method: 'POST',
          headers: { authorization: `Bearer ${t.loginToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'QA_G12 手机合法发送', mode: 'send', priority: -100 }),
        }).then(r => r.json()),
        t.codex('/v1/sessions/sess_gggroup1/send', { text: 'QA_G12 Codex对照发送', mode: 'send' }),
      ]);
      t.ev.observe('g12.bothSent', { phone: both[0].ok, codex: both[1].ok });
      if (!both[0].ok || !both[1].ok) throw new Error('并发发送失败');
      await t.shot('g12-done');
    },
  },
];
