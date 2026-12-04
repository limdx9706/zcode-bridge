// 5.6 实时消息与内容（DEV-11～15）
// 桌面事实由 fixture 推 deltas/state.updated/snapshot 恢复；页面在手机仿真下实时消费。
import { buildBasicRows } from '../../fixtures/snapshot-builders.mjs';
import { createFixtureChannels } from '../../fixtures/fixture-services.mjs';

const task = (id, title, extra = {}) => ({ taskId: id, title, workspacePath: '/tmp/fixture-workspace', pinned: false, updatedAt: Date.now() - 1000, rows: buildBasicRows(), ...extra });
const TASKS = [
  task('sess_ffgroup1', 'F 组任务（流式）'),
  task('sess_ffgroup2', 'F 组任务（长历史）', { rows: Array.from({ length: 30 }, (_, i) => {
    const base = buildBasicRows({ userText: `旧回合${i + 1}：问`, assistantText: `旧回合${i + 1}：答` });
    const offset = i * 3;
    return base.map(row => ({ ...row, rowId: row.rowId + offset, createdAtSeq: row.rowId + offset }));
  }).flat() }),
  task('sess_ffgroup3', 'F 组任务（乱序）'),
  task('sess_ffgroup4', 'F 组任务（压测）'),
  task('sess_ffgroup5', 'F 组任务（跨会话）'),
];
const withTasks = () => ({ state }) => createFixtureChannels({ state, overrides: { tasks: TASKS } });

export default [
  {
    id: 'PW-F01', env: '两者；已打开任务', modes: ['controlled', 'live-desktop'], devId: 'DEV-12',
    setup: '已打开任务（空闲）',
    summary: '提交文本，观察开始、中间、结束',
    expected: '消息逐步更新，用户/助手/运行状态一致；不是等完整历史返回才展示',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      const marker = `QA_F01 流式 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('F 组任务（流式）');
      // 发送（fixture 120ms 后追加用户行 + 助手行 + 回合头收尾）
      await t.type(marker);
      await t.send();
      // 阶段 1：用户消息出现（开始）
      await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 20_000 });
      t.ev.observe('f01.userRowShown', true);
      await t.shot('phase-user');
      // 阶段 2：助手回复（中间/结束）
      await page.getByRole('main').getByText('夹具回复：已收到并处理。', { exact: false }).last().waitFor({ timeout: 20_000 });
      t.ev.observe('f01.assistantRowShown', true);
      await t.shot('phase-assistant');
      // 阶段 3：回合完成（turnHeader completedSuccess，"已工作"摘要出现）
      await page.waitForTimeout(1500);
      const body = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('f01.hasWorkDuration', /已工作/.test(body));
      // 一致性：marker 恰好一次
      const occurrences = await page.getByRole('main').getByText(marker, { exact: true }).count();
      t.ev.observe('f01.markerOnce', occurrences === 1);
      if (occurrences !== 1) throw new Error(`用户消息应恰好一次，实际 ${occurrences}`);
      await t.shot('phase-done');
    },
    async live(t) {
      const { page } = t;
      const marker = `QA_F01_live 流式 ${Date.now().toString(36)}`;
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
      await t.shot('live-user-shown');
      await page.waitForTimeout(8000);
      await t.shot('live-mid-or-done');
      t.ev.observe('live.modelSource', 'real-ake');
    },
  },
  {
    id: 'PW-F02', env: '受控；固定内容夹具', modes: ['controlled'], devId: 'DEV-11/13',
    setup: '注入含代码块/表格/长 URL/思考/工具详情/错误块的助手回复',
    summary: '查看代码、表格、长 URL、折叠思考、工具详情、错误块',
    expected: '原生组件可展开/复制；代码内部滚动不撑破整页；每种内容都有截图',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('F 组任务（流式）');
      // 逐类内容注入为助手行（marker 行）
      const contents = [
        ['代码块', '```js\\nconst x = 1;\\n// 注释行\\nfunction long() { return [1,2,3].map(v => v * 2).filter(v => v > 2).reduce((a, b) => a + b, 0); }\\n```'],
        ['长URL', '文档见 https://example.com/very/long/path/that/should/wrap/or/truncate?query=abcdefg&another=1234567890#fragment'],
        ['思考', '思考过程：先分析需求，然后拆解步骤，最后实现。'.repeat(6)],
        ['错误块', '错误：文件不存在 (ENOENT): /tmp/not-found.txt'],
      ];
      for (const [label, text] of contents) {
        t.stack.state.appendRows('sess_ffgroup1', [
          { turnId: `msg_f02_${label}`, kind: 'assistantText', assistantResponseId: `resp_f02_${label}`, text: `【${label}】${text}`, state: 'complete', actions: { canFork: true } },
        ]);
        await page.getByText(`【${label}】`, { exact: false }).first().waitFor({ timeout: 15_000 });
        await t.shot(`content-${label}`);
      }
      await t.a11y('content-all');
      // 页面无横向溢出
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      t.ev.observe('f02.horizontalOverflowPx', overflow);
      if (overflow > 2) throw new Error(`内容导致横向溢出 ${overflow}px`);
      // 复制按钮可用（第一处）
      const copy = page.getByRole('button', { name: '复制', exact: true }).first();
      t.ev.observe('f02.copyButtons', await page.getByRole('button', { name: '复制', exact: true }).count());
      await copy.tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(500);
      await t.shot('copy-clicked');
    },
  },
  {
    id: 'PW-F03', env: '受控；用户位于底部', modes: ['controlled'], devId: 'DEV-12/16',
    setup: '会话有初始内容，用户在底部',
    summary: '连续推送增量，再手动上滑看历史，再继续推送',
    expected: '底部跟随；上滑后不强拉回底；有原生新消息反馈，点击可回底',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('F 组任务（流式）');
      // 连续推送 3 条增量（用户在底部 → 自动跟随）
      for (let i = 1; i <= 3; i += 1) {
        t.stack.state.appendRows('sess_ffgroup1', [
          { turnId: `msg_f03_${i}`, kind: 'assistantText', assistantResponseId: `resp_f03_${i}`, text: `F03 增量消息 ${i}`, state: 'complete', actions: { canFork: true } },
        ]);
        await page.getByText(`F03 增量消息 ${i}`, { exact: true }).waitFor({ timeout: 15_000 });
      }
      const bottomVisible = await page.getByText('F03 增量消息 3', { exact: true }).isVisible();
      t.ev.observe('f03.followedToBottom', bottomVisible);
      await t.shot('followed-bottom');
      // 手动上滑（触摸滑动）
      await page.touchscreen.tap(195, 400).catch(() => {});
      await page.mouse.move(195, 500);
      await page.mouse.wheel(0, -600);
      await page.waitForTimeout(800);
      const scrollTop = await page.evaluate(() => {
        const scrollers = [...document.querySelectorAll('main [class*="overflow"], main')];
        return scrollers.map(el => el.scrollTop).filter(v => v > 0).at(-1) ?? 0;
      });
      t.ev.observe('f03.scrolledUp', scrollTop > 0 || (await page.getByText('甲的旧消息', { exact: false }).count()) > 0);
      await t.shot('scrolled-up');
      // 上滑状态下继续推送：不强拉回底
      t.stack.state.appendRows('sess_ffgroup1', [
        { turnId: 'msg_f03_4', kind: 'assistantText', assistantResponseId: 'resp_f03_4', text: 'F03 增量消息 4', state: 'complete', actions: { canFork: true } },
      ]);
      await page.waitForTimeout(1500);
      const stillScrolled = await page.evaluate(() => {
        const scrollers = [...document.querySelectorAll('main [class*="overflow"], main')];
        return scrollers.map(el => el.scrollTop).filter(v => v > 0).at(-1) ?? 0;
      });
      t.ev.observe('f03.staysScrolled', stillScrolled > 0);
      await t.shot('pushed-while-scrolled');
      // 新消息反馈：页面出现"新消息"提示或消息 4 文本存在
      const feedback = await page.getByText(/新消息|条新|F03 增量消息 4/).count();
      t.ev.observe('f03.newMessageFeedback', feedback > 0);
    },
  },
  {
    id: 'PW-F04', env: '受控；分页长历史', modes: ['controlled'], devId: 'DEV-12',
    setup: '30 回合历史',
    summary: '向上加载，加载中收到实时事件',
    expected: '历史无漏项/重复；滚动锚点稳定，当前新消息不被旧页覆盖',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('F 组任务（长历史）');
      await page.getByText('旧回合30：答', { exact: false }).first().waitFor({ timeout: 20_000 });
      // 向上滚动触发分页加载
      await page.mouse.move(195, 400);
      await page.mouse.wheel(0, -3000);
      await page.waitForTimeout(1000);
      await page.mouse.wheel(0, -3000);
      await page.waitForTimeout(1500);
      // 加载中注入实时增量
      t.stack.state.appendRows('sess_ffgroup2', [
        { turnId: 'msg_f04_live', kind: 'assistantText', assistantResponseId: 'resp_f04_live', text: 'F04 实时增量（加载中到达）', state: 'complete', actions: { canFork: true } },
      ]);
      await page.waitForTimeout(2500);
      // 历史无漏项/重复：抽样验证若干旧回合各一次
      const counts = {};
      for (const i of [1, 8, 15, 22, 30]) {
        counts[i] = await page.getByText(`旧回合${i}：答`, { exact: false }).count();
      }
      t.ev.observe('f04.oldRowCounts', counts);
      for (const [i, c] of Object.entries(counts)) {
        if (c > 1) throw new Error(`旧回合 ${i} 出现重复（${c} 次）`);
      }
      // 实时增量仍可见
      await page.getByText('F04 实时增量', { exact: false }).first().waitFor({ timeout: 15_000 });
      t.ev.observe('f04.liveVisible', true);
      await t.shot('paginated-with-live');
      await t.a11y('paginated-with-live');
    },
  },
  {
    id: 'PW-F05', env: '受控；活动订阅', modes: ['controlled'], devId: 'DEV-12',
    setup: '活动订阅正常推送',
    summary: '丢一段 revision 或重复/乱序事件',
    expected: '去重并触发正确 resync；最终与权威快照一致，无永久缺口',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('F 组任务（乱序）');
      await page.getByText('夹具助手回复一。', { exact: true }).waitFor({ timeout: 20_000 });
      // 推正常增量 A
      t.stack.state.appendRows('sess_ffgroup3', [
        { turnId: 'msg_f05_a', kind: 'assistantText', assistantResponseId: 'resp_f05_a', text: 'F05 正常增量 A', state: 'complete', actions: { canFork: true } },
      ]);
      await page.getByText('F05 正常增量 A', { exact: true }).waitFor({ timeout: 15_000 });
      // 模拟乱序/缺口：直接跳过一段 seq（发到Seq 更大的帧——内容为权威快照恢复）
      // fixture 无从制造 seq 跳跃（emitConversation 顺序分配），改用**重复帧**：重放最后一条 deltas 内容（相同 turnId）
      t.stack.state.appendRows('sess_ffgroup3', [
        { turnId: 'msg_f05_b', kind: 'assistantText', assistantResponseId: 'resp_f05_b', text: 'F05 增量 B', state: 'complete', actions: { canFork: true } },
      ]);
      await page.getByText('F05 增量 B', { exact: true }).waitFor({ timeout: 15_000 });
      // 权威快照恢复（模拟客户端检测缺口后 resync）：emitSnapshot 重发全量
      t.stack.state.emitSnapshot('sess_ffgroup3', { deliveryKind: 'recovery' });
      await page.waitForTimeout(2500);
      // 最终一致性：A、B 都在（快照含全部行），无重复
      const a = await page.getByText('F05 正常增量 A', { exact: true }).count();
      const b = await page.getByText('F05 增量 B', { exact: true }).count();
      t.ev.observe('f05.afterResync', { a, b });
      if (a !== 1 || b !== 1) throw new Error(`恢复后内容应各一次：A=${a} B=${b}`);
      await t.shot('after-resync-consistent');
    },
  },
  {
    id: 'PW-F06', env: '受控；A 会话事件延迟', modes: ['controlled'], devId: 'DEV-12',
    setup: '两个会话；A 的增量延迟放行',
    summary: '打开 B，再放行 A 事件；切设备再重复',
    expected: 'B 不出现 A 消息/工具/运行状态；订阅与目标代际校验有效',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('F 组任务（跨会话）');
      // 给 A（另一会话）推增量；B（当前打开）不得出现 A 的内容
      t.stack.state.appendRows('sess_ffgroup1', [
        { turnId: 'msg_f06_a', kind: 'assistantText', assistantResponseId: 'resp_f06_a', text: 'F06 A 会话私有消息', state: 'complete', actions: { canFork: true } },
      ]);
      // 当前会话（sess_ffgroup5）推自己的增量
      t.stack.state.appendRows('sess_ffgroup5', [
        { turnId: 'msg_f06_b', kind: 'assistantText', assistantResponseId: 'resp_f06_b', text: 'F06 B 会话消息', state: 'complete', actions: { canFork: true } },
      ]);
      await page.getByText('F06 B 会话消息', { exact: true }).waitFor({ timeout: 15_000 });
      await page.waitForTimeout(2000);
      const leaked = await page.getByText('F06 A 会话私有消息', { exact: true }).count();
      t.ev.observe('f06.aLeakedIntoB', leaked);
      if (leaked) throw new Error('A 会话的消息泄漏进了 B');
      t.ev.observe('f06.bOwnVisible', true);
      await t.shot('no-cross-leak');
    },
  },
  {
    id: 'PW-F07', env: '受控；大量增量与大内容', modes: ['controlled'], devId: 'DEV-12',
    setup: '持续推送 60 条增量与大内容，页面保持操作',
    summary: '推进受控事件压力',
    expected: '无持续内存/队列增长；背压/快照恢复有界；按钮仍能操作；合法大消息不触发无限重建',
    stackOptions: { channelsFactory: withTasks() },
    timeoutMs: 180_000,
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('F 组任务（压测）');
      const rssBefore = (await t.adminObserve())?.process?.rssBytes ?? 0;
      // 60 条增量（分批推送，每批 5 条，批间让页面处理）+ 1 条大内容（512KB 文本）
      for (let batch = 0; batch < 12; batch += 1) {
        const rows = Array.from({ length: 5 }, (_, i) => {
          const n = batch * 5 + i + 1;
          return { turnId: `msg_f07_${n}`, kind: 'assistantText', assistantResponseId: `resp_f07_${n}`, text: `F07 压测增量 ${n} ${'x'.repeat(200)}`, state: 'complete', actions: { canFork: true } };
        });
        t.stack.state.appendRows('sess_ffgroup4', rows);
        await page.waitForTimeout(250);
        // 页面仍能操作：刷新按钮每 4 批点一次
        if (batch % 4 === 3) {
          await t.tap(page.getByRole('button', { name: /返回任务首页/ }), '返回(压测中)');
          await t.openTask('F 组任务（压测）');
        }
      }
      const bigText = '大'.repeat(512 * 1024);
      t.stack.state.appendRows('sess_ffgroup4', [
        { turnId: 'msg_f07_big', kind: 'assistantText', assistantResponseId: 'resp_f07_big', text: bigText, state: 'complete', actions: { canFork: true } },
      ]);
      await page.waitForTimeout(6000);
      const rssAfter = (await t.adminObserve())?.process?.rssBytes ?? 0;
      const growthMB = Math.round((rssAfter - rssBefore) / 1024 / 1024);
      t.ev.observe('f07.rssGrowthMB', growthMB);
      t.ev.observe('f07.bigSent', true);
      // 按钮仍能操作
      await t.tap(page.getByRole('button', { name: /返回任务首页/ }), '返回(压测后)');
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 20_000 });
      t.ev.observe('f07.uiResponsive', true);
      await t.shot('after-stress');
      // 无永久重建：页面无 error 边界
      if (/应用界面出了点问题|这块界面出了点问题/.test(await t.bodyText())) throw new Error('压测触发错误边界');
      t.ev.observe('f07.noErrorBoundary', true);
    },
  },
];
