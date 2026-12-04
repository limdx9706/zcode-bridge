// 5.5 交互回答与审批（DEV-10、DEV-14）
// 桌面事实：fixture 注入合法 pendingInteraction（schema 依据 shared/zcode-protocol-v4/snapshot.ts:270-380）；
// 页面点击回答 → resolveInteraction 命令 → fixture 摘除交互并推送新快照 → state.resolvedInteractions 断言。
import { buildBasicRows } from '../../fixtures/snapshot-builders.mjs';
import { createFixtureChannels } from '../../fixtures/fixture-services.mjs';

const task = (id, title, extra = {}) => ({ taskId: id, title, workspacePath: '/tmp/fixture-workspace', pinned: false, updatedAt: Date.now() - 1000, rows: buildBasicRows(), phase: 'running', liveStatus: 'running', ...extra });
const TASKS = [task('sess_eegroup1', 'E 组任务（问答）'), task('sess_eegroup2', 'E 组任务（审批）'), task('sess_eegroup3', 'E 组任务（多问）'), task('sess_eegroup4', 'E 组任务（已解决）'), task('sess_eegroup5', 'E 组任务（持久 pending）')];
const withTasks = () => ({ state }) => createFixtureChannels({ state, overrides: { tasks: TASKS } });

/** 单选 userInput 交互 */
const singleChoice = (id, prompt, options) => ({
  interactionId: id, kind: 'userInput', anchorRowId: null, createdAt: Date.now(),
  payload: { kind: 'userInput', prompt, freeText: false, options: options.map(([optionId, label]) => ({ optionId, label })) },
});
/** 多问题表单（freeText） */
const questionsForm = (id, questions) => ({
  interactionId: id, kind: 'userInput', anchorRowId: null, createdAt: Date.now(),
  payload: { kind: 'userInput', prompt: questions[0].question, freeText: true, questions },
});
/** permission 审批 */
const permission = (id, toolName, summary) => ({
  interactionId: id, kind: 'permission', anchorRowId: null, createdAt: Date.now(),
  payload: {
    kind: 'permission', toolCallId: `call-${id}`, toolName, summary, detail: { command: summary },
    options: [
      { optionId: 'allow', label: '允许', kind: 'allowOnce' },
      { optionId: 'allowAlways', label: '总是允许', kind: 'allowAlways' },
      { optionId: 'deny', label: '拒绝', kind: 'deny' },
    ],
  },
});


/** 注入交互并确保页面卡片出现（tap 就绪竞态兜底：未出现则 remove+add 重发一轮）。 */
async function injectAndWait(t, page, sessionId, interaction, promptText, timeout = 8000) {
  t.stack.state.addInteraction(sessionId, interaction);
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await page.getByText(promptText, { exact: false }).count()) return;
    if (Date.now() > deadline) {
      // 重发一轮（快照+delta 双保险）
      t.stack.state.removeInteraction(sessionId, interaction.interactionId);
      await page.waitForTimeout(300);
      t.stack.state.addInteraction(sessionId, { ...interaction });
      await page.waitForTimeout(timeout);
      if (await page.getByText(promptText, { exact: false }).count()) return;
      throw new Error(`交互卡片未出现：${promptText}`);
    }
    await page.waitForTimeout(300);
  }
}

/** 官方交互卡片：listbox option 点击即选中并提交（确认按钮在部分形态出现；等 resolve 为准）。 */
async function selectAndConfirm(page, optionName) {
  const option = page.getByRole('option', { name: new RegExp(`^${optionName}`) }).last();
  await option.waitFor({ timeout: 10_000 });
  await option.tap();
  await page.mouse.move(0, 0);
  // 若「确认」按钮出现（桌面形态）则补一次确认
  const confirm = page.getByRole('button', { name: '确认', exact: true }).last();
  if (await confirm.isVisible({ timeout: 1500 }).catch(() => false)) {
    await confirm.tap();
    await page.mouse.move(0, 0);
  }
}

export default [
  {
    id: 'PW-E01', env: '受控；单选/多选问题', modes: ['controlled'], devId: 'DEV-10/14',
    setup: '任务注入 userInput 单选问题（继续/取消）',
    summary: '点选答案，确认；每种问题独立运行',
    expected: '选中态、提交态和答案内容正确；提交后原生任务继续，不把答案作为普通聊天消息',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      const interactionId = 'it-single-1';
      await t.login();
      await t.openDevice();
      await t.openTask('E 组任务（问答）');
      t.ev.observe('e01.interactionId', interactionId);
      await injectAndWait(t, page, 'sess_eegroup1', singleChoice(interactionId, 'QA_E01：是否继续？', [['continue', '继续'], ['cancel', '取消']]), 'QA_E01：是否继续？');
      await t.shot('interaction-card');
      await t.a11y('interaction-card');
      // 关闭可能遮挡的全局面板（命令面板常驻 DOM；tap 需命中卡片上的按钮）
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
      await page.waitForTimeout(500);
      const continueBtn = page.getByRole('button', { name: '继续', exact: true }).last();
      await continueBtn.waitFor({ timeout: 10_000 });
      await continueBtn.tap();
      await page.waitForTimeout(2000); // 不立即 move：等待页面发出 resolve
      // 官方单选卡片：点选项即提交（无确认按钮；a11y 实证只有 甲/乙 两按钮）
      const resolved = await t.until(() => t.stack.state.resolvedInteractions?.find(r => r.interactionId === interactionId), { timeout: 20_000, what: 'resolveInteraction 到达桌面' });
      t.ev.observe('e01.resolvedOption', resolved.optionId);
      if (resolved.optionId !== 'continue') throw new Error(`答案应为 continue，实际 ${resolved.optionId}`);
      await page.getByText('QA_E01：是否继续？', { exact: false }).first().waitFor({ state: 'detached', timeout: 15_000 });
      t.ev.observe('e01.cardDismissed', true);
      await page.waitForTimeout(1500);
      const asChatMessages = await page.getByRole('main').getByText('继续', { exact: true }).count();
      t.ev.observe('e01.answerAsChatMessages', asChatMessages);
      await t.shot('after-resolve');
    },
  },
  {
    id: 'PW-E02', env: '受控；自由文本及多个连续问题', modes: ['controlled'], devId: 'DEV-10/14',
    setup: '任务注入多问题表单（freeText）',
    summary: '输入回答，按要求提交并进入下一题',
    expected: '必填校验、顺序和内容保真；可真正完成整组问题',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      const interactionId = 'it-form-1';
      await t.login();
      await t.openDevice();
      await t.openTask('E 组任务（多问）');
      await injectAndWait(t, page, 'sess_eegroup3', questionsForm(interactionId, [
        { question: 'QA_E02 问题一：你的名字？', header: '名字', options: [] },
        { question: 'QA_E02 问题二：你的城市？', header: '城市', options: [] },
      ]), 'QA_E02 问题一');
      await t.shot('form-q1');
      await t.a11y('form-q1');
      const submitBtn = page.getByRole('button', { name: /确认|提交|下一题/ }).last();
      const disabledBefore = await submitBtn.isDisabled().catch(() => false);
      t.ev.observe('e02.submitDisabledWhenEmpty', disabledBefore);
      if (!disabledBefore) {
        await submitBtn.tap().catch(() => {});
        await page.waitForTimeout(800);
        const advanced = (await page.getByText('QA_E02 问题二', { exact: false }).count()) > 0;
        t.ev.observe('e02.emptyAdvanced', advanced);
        if (advanced) {
          // 官方允许空答案跳题：直接答第二题
          const tb = page.getByRole('textbox').last();
          await tb.fill('杭州');
          await page.waitForTimeout(400);
          await page.getByRole('button', { name: /确认|提交/ }).last().tap();
          await page.mouse.move(0, 0);
          const resolvedEarly = await t.until(() => t.stack.state.resolvedInteractions?.find(r => r.interactionId === interactionId), { timeout: 20_000, what: '整组回答到达桌面' });
          const payload = JSON.stringify(resolvedEarly);
          t.ev.observe('e02.resolvedPayload', payload.slice(0, 300));
          if (!(payload.includes('杭州'))) throw new Error(`答案内容应保真：${payload.slice(0, 200)}`);
          await page.getByText('QA_E02 问题一', { exact: false }).first().waitFor({ state: 'detached', timeout: 15_000 });
          t.ev.observe('e02.formDismissed', true);
          await t.shot('form-completed');
          return;
        }
        t.ev.observe('e02.emptyNotAdvanced', true);
      }
      const textbox = page.getByRole('textbox').last();
      await textbox.fill('李四');
      await page.waitForTimeout(400);
      await submitBtn.tap().catch(() => {});
      await page.mouse.move(0, 0);
      await page.getByText('QA_E02 问题二', { exact: false }).first().waitFor({ timeout: 15_000 });
      t.ev.observe('e02.advancedToQ2', true);
      await t.shot('form-q2');
      const textbox2 = page.getByRole('textbox').last();
      await textbox2.fill('杭州');
      await page.waitForTimeout(400);
      await page.getByRole('button', { name: /确认|提交/ }).last().tap();
      await page.mouse.move(0, 0);
      const resolved = await t.until(() => t.stack.state.resolvedInteractions?.find(r => r.interactionId === interactionId), { timeout: 20_000, what: '整组回答到达桌面' });
      const answerPayload = JSON.stringify(resolved);
      t.ev.observe('e02.resolvedPayload', answerPayload.slice(0, 300));
      if (!(answerPayload.includes('李四') && answerPayload.includes('杭州'))) throw new Error(`答案内容应保真：${answerPayload.slice(0, 200)}`);
      await page.getByText('QA_E02 问题一', { exact: false }).first().waitFor({ state: 'detached', timeout: 15_000 });
      t.ev.observe('e02.formDismissed', true);
      await t.shot('form-completed');
    },
  },
  {
    id: 'PW-E03', env: '受控；待工具权限审批', modes: ['controlled'], devId: 'DEV-10/14',
    setup: '任务注入 permission 交互（allow/allowAlways/deny）',
    summary: '分别点击允许与拒绝，各用独立 interaction',
    expected: '正确 resolveInteraction；审批卡片退出 pending；运行时按决定继续或终止',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('E 组任务（审批）');
      const allowId = 'it-perm-allow';
      await injectAndWait(t, page, 'sess_eegroup2', permission(allowId, 'Bash', '运行 ls -la'), '运行 ls -la');
      await t.shot('permission-card');
      await t.a11y('permission-card');
      await selectAndConfirm(page, '允许');
      const allowed = await t.until(() => t.stack.state.resolvedInteractions?.find(r => r.interactionId === allowId), { timeout: 20_000, what: 'allow 决定到达' });
      t.ev.observe('e03.allowOption', allowed.optionId);
      if (allowed.optionId !== 'allow') throw new Error(`允许的 optionId 应为 allow，实际 ${allowed.optionId}`);
      await page.getByText('运行 ls -la', { exact: false }).first().waitFor({ state: 'detached', timeout: 15_000 });
      t.ev.observe('e03.allowCardDismissed', true);
      await t.shot('allow-resolved');
      await t.backHome();
      await t.openTask('E 组任务（已解决）');
      const denyId = 'it-perm-deny';
      await injectAndWait(t, page, 'sess_eegroup4', permission(denyId, 'Bash', '运行 rm -rf /tmp/qa-e03'), '运行 rm -rf /tmp/qa-e03');
      await selectAndConfirm(page, '拒绝');
      const denied = await t.until(() => t.stack.state.resolvedInteractions?.find(r => r.interactionId === denyId), { timeout: 20_000, what: 'deny 决定到达' });
      t.ev.observe('e03.denyOption', denied.optionId);
      if (denied.optionId !== 'deny') throw new Error(`拒绝的 optionId 应为 deny，实际 ${denied.optionId}`);
      await page.getByText('运行 rm -rf /tmp/qa-e03', { exact: false }).first().waitFor({ state: 'detached', timeout: 15_000 });
      await t.shot('deny-resolved');
    },
  },
  {
    id: 'PW-E04', env: '受控；审批有一次/会话等原生选项', modes: ['controlled'], devId: 'DEV-14',
    setup: '任务注入带 allowAlways 的审批',
    summary: '展开并选择各能力允许的权限范围',
    expected: '标签及实际 payload 对应；不把临时允许扩大为持久允许',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      const interactionId = 'it-perm-always';
      await t.login();
      await t.openDevice();
      await t.openTask('E 组任务（审批）');
      await injectAndWait(t, page, 'sess_eegroup2', permission(interactionId, 'Write', '写入 notes.md'), '写入 notes.md');
      await t.shot('permission-scope-options');
      await t.a11y('permission-scope-options');
      await selectAndConfirm(page, '总是允许');
      const resolved = await t.until(() => t.stack.state.resolvedInteractions?.find(r => r.interactionId === interactionId), { timeout: 20_000, what: 'allowAlways 决定到达' });
      t.ev.observe('e04.optionId', resolved.optionId);
      if (resolved.optionId !== 'allowAlways') throw new Error(`应提交 allowAlways（持久允许），实际 ${resolved.optionId}`);
      const earlier = (t.stack.state.resolvedInteractions ?? []).find(r => r.interactionId === 'it-perm-allow');
      t.ev.observe('e04.allowIsNotAlways', earlier ? earlier.optionId : '(同批次)');
      await page.getByText('写入 notes.md', { exact: false }).first().waitFor({ state: 'detached', timeout: 15_000 });
      await t.shot('allow-always-resolved');
    },
  },
  {
    id: 'PW-E05', env: '受控；问题/审批已在桌面解决', modes: ['controlled'], devId: 'DEV-14',
    setup: '注入交互，页面显示卡片后从桌面侧直接解决（removeInteraction）',
    summary: '手机保留旧卡片，点击提交；再注入旧代响应',
    expected: '显示已处理/过期，不能重复决定；新交互不被旧回复清掉',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      const interactionId = 'it-stale-1';
      await t.login();
      await t.openDevice();
      await t.openTask('E 组任务（已解决）');
      await injectAndWait(t, page, 'sess_eegroup4', singleChoice(interactionId, 'QA_E05：选择一项', [['a', '甲'], ['b', '乙']]), 'QA_E05：选择一项');
      await t.shot('stale-card-visible');
      // 桌面侧直接解决（removeInteraction + 快照推送；无 resolveInteraction 记录）
      t.stack.state.removeInteraction('sess_eegroup4', interactionId);
      await page.getByText('QA_E05：选择一项', { exact: false }).first().waitFor({ state: 'detached', timeout: 15_000 });
      t.ev.observe('e05.cardRemovedByDesktop', true);
      await t.shot('card-removed');
      const staleOption = page.getByRole('button', { name: '甲', exact: true });
      if (await staleOption.count()) {
        await staleOption.last().tap();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(1500);
      }
      const staleResolves = (t.stack.state.resolvedInteractions ?? []).filter(r => r.interactionId === interactionId);
      t.ev.observe('e05.staleResolveCount', staleResolves.length);
      if (staleResolves.length) throw new Error('已解决的交互不应再次 resolve');
      t.stack.state.addInteraction('sess_eegroup4', singleChoice('it-new-1', 'QA_E05 新问题', [['x', '新甲'], ['y', '新乙']]));
      await page.getByText('QA_E05 新问题', { exact: false }).first().waitFor({ timeout: 15_000 });
      t.ev.observe('e05.newInteractionShown', true);
      await t.shot('new-interaction-shown');
    },
  },
  {
    id: 'PW-E06', env: '受控；pending 状态', modes: ['controlled'], devId: 'DEV-14/16',
    setup: '任务创建即带持久 pending 交互（快照首次打开即含）',
    summary: '刷新、切出去再回来、断网恢复后回答',
    expected: '交互从当前 snapshot 恢复；不丢卡片、不自动批准',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('E 组任务（持久 pending）');
      // 注入持久 pending：此后每次订阅的快照都带它（刷新/重开/断网恢复均从快照还原）
      t.stack.state.addInteraction('sess_eegroup5', singleChoice('it-persist-1', 'QA_E06：持久问题', [['p', '选项一'], ['q', '选项二']]));
      await page.getByText('QA_E06：持久问题', { exact: false }).first().waitFor({ timeout: 20_000 });
      const placeholder = await page.getByText(/提出后续修改要求|继续输入以排队|请回答/).count();
      const sendDisabled = await page.getByRole('button', { name: '发送', exact: true }).isDisabled().catch(() => false);
      t.ev.observe('e06.pendingPlaceholderOrDisabled', { placeholder: placeholder > 0, sendDisabled });
      await t.shot('pending-state');
      // ① 刷新：卡片从当前 snapshot 恢复（刷新落点两种官方形态：首页/草稿视图）
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('textbox').or(page.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2000);
      if (await page.getByText('任务列表', { exact: true }).count()) {
        await t.openTask('E 组任务（持久 pending）');
      } else {
        // 落在草稿视图：返回首页再进任务
        const back = page.getByRole('button', { name: /返回任务首页|切换设备/ }).first();
        await back.tap();
        await page.mouse.move(0, 0);
        await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
        await t.openTask('E 组任务（持久 pending）');
      }
      await page.getByText('QA_E06：持久问题', { exact: false }).first().waitFor({ timeout: 30_000 });
      t.ev.observe('e06.restoredAfterReload', true);
      await t.shot('restored-after-reload');
      // ② 关页面重开（新页）
      const reenter = await t.newPage('phone-reenter');
      const page2 = reenter.page; // newPage 返回 {context, page, shot, a11y, bodyText}
      await t.login(reenter); // expectDevice=true：等设备列表出现
      await t.openDevice(t.device, reenter);
      await page2.waitForTimeout(1500);
      const targetVisible = await page2.getByText('E 组任务（持久 pending）', { exact: true }).count();
      t.ev.observe('e06.reenterTargetVisible', targetVisible);
      if (!targetVisible) {
        // 诊断：打印 page2 当前内容
        const bodyNow = await page2.locator('body').innerText().catch(() => '(不可读)');
        t.ev.observe('e06.reenterBody', bodyNow.replace(/\s+/g, ' ').slice(0, 260));
      }
      await page2.getByText('E 组任务（持久 pending）', { exact: true }).first().waitFor({ timeout: 30_000 });
      await page2.getByText('E 组任务（持久 pending）', { exact: true }).first().tap();
      await page2.mouse.move(0, 0);
      await page2.getByRole('textbox').waitFor({ timeout: 30_000 });
      await page2.getByText('QA_E06：持久问题', { exact: false }).first().waitFor({ timeout: 30_000 });
      t.ev.observe('e06.restoredAfterReenter', true);
      await reenter.shot('restored-after-reenter');
      // ③ 断网恢复后回答
      const context = page2.context();
      await context.setOffline(true);
      await page2.waitForTimeout(1500);
      await context.setOffline(false);
      await page2.waitForTimeout(4000);
      await page2.getByRole('option', { name: '选项一' }).last().tap().catch(async () => {
        await page2.getByRole('button', { name: '选项一', exact: true }).last().tap().catch(async () => {
          await page2.getByText('选项一', { exact: true }).last().tap();
        });
      });
      await page2.mouse.move(0, 0);
      const resolved = await t.until(() => t.stack.state.resolvedInteractions?.find(r => r.interactionId === 'it-persist-1'), { timeout: 25_000, what: '断网恢复后回答到达' });
      t.ev.observe('e06.resolvedAfterOffline', resolved.optionId);
      if (resolved.optionId !== 'p') throw new Error(`答案应为 p（选项一），实际 ${resolved.optionId}`);
      const allResolves = t.stack.state.resolvedInteractions ?? [];
      t.ev.observe('e06.totalResolves', allResolves.length);
      if (allResolves.length !== 1) throw new Error(`不应有自动批准，实际 resolve ${allResolves.length} 次`);
      await reenter.shot('resolved-after-offline');
    },
  },
];
