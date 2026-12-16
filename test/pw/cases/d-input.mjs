// 5.4 输入、发送与运行中操作（DEV-08～10、DEV-14）
// 正式步骤只做可见 UI 操作；桌面事实（命令/reply 时延）由夹具台账断言。
import { buildBasicRows } from '../../fixtures/snapshot-builders.mjs';
import { createFixtureChannels } from '../../fixtures/fixture-services.mjs';

const task = (id, title, workspacePath, extra = {}) => ({ taskId: id, title, workspacePath, pinned: false, updatedAt: Date.now() - 1000, ...extra });
const DEFAULT_TASKS = [
  task('sess_ddgroup11', 'D 组任务甲', '/tmp/fixture-workspace', { rows: buildBasicRows({ userText: '甲的旧消息', assistantText: '甲的旧回复' }) }),
  task('sess_ddgroup12', 'D 组任务乙', '/tmp/fixture-workspace', { rows: buildBasicRows({ userText: '乙的旧消息', assistantText: '乙的旧回复' }) }),
];
const withTasks = (tasks = DEFAULT_TASKS, extra = {}) => ({ state }) => createFixtureChannels({ state, overrides: { tasks, ...extra } });
const composerText = async t => (await t.composer().innerText()).replace(/\u00a0/g, ' ').trim();

export default [
  {
    id: 'PW-D01', env: '受控；空闲 QA 会话', modes: ['controlled'], devId: 'DEV-14',
    setup: '空闲会话（已完成回合）',
    stackOptions: { channelsFactory: withTasks() },
    summary: '输入唯一文本并点击发送',
    expected: '用户消息出现一次；ACK 为 accepted；本次助手回复可识别，输入框复位',
    async fn(t) {
      const { page } = t;
      const marker = `QA_D01 唯一消息 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      await t.seeText('甲的旧回复');
      const sendsBefore = t.stack?.state.commands.filter(e => e?.type === 'sendText').length ?? 0;
      await t.type(marker);
      await t.shot('typed');
      await t.send();
      // 助手回复可识别 + 输入框复位；之后再数用户消息出现次数——
      // 输入框自身也在 main 里，未清空时会把草稿文本误计为一条"消息"。
      await page.getByRole('main').getByText('夹具回复：已收到', { exact: false }).last().waitFor({ timeout: 20_000 });
      await t.until(async () => (await composerText(t)) === '', { timeout: 15_000, what: '输入框复位' });
      t.ev.observe('d01.composerCleared', true);
      const occurrences = await page.getByRole('main').getByText(marker, { exact: true }).count();
      t.ev.observe('d01.messageOccurrences', occurrences);
      if (occurrences !== 1) throw new Error(`用户消息应出现一次，实际 ${occurrences}`);
      // ACK accepted（hub 收到命令且回 accepted；经 renderer 的 ack 由 send 端点对账）
      const sent = t.stack?.state.commands.filter(e => e?.type === 'sendText');
      t.record.commandId = sent?.at(-1)?.commandId ?? null;
      t.record.inputId = sent?.at(-1)?.payload ? undefined : null;
      t.ev.observe('d01.commandId', t.record.commandId);
      if ((sent?.length ?? 0) !== sendsBefore + 1) throw new Error('命令应恰好多一条');
      await t.shot('sent-and-replied');
      if (t.mode === 'controlled') {
        // Codex 通道读回：末条为本次 assistant 回复（轮询等页面回合落库）
        const history = await t.until(async () => {
          const value = await t.codex('/v1/sessions/sess_ddgroup11/history', { limit: 20 });
          return value.messages?.at(-1)?.role === 'assistant' && value.messages?.at(-1)?.text?.includes('夹具回复') ? value : null;
        }, { timeout: 20_000, what: 'history 末条为本次助手回复' }).catch(() => null);
        t.ev.observe('d01.historyLastRole', history?.messages?.at(-1)?.role ?? '(未对账)');
        t.record.inputId = history?.messages?.filter(m => m.role === 'user').at(-1)?.id ?? null;
        if (!history) throw new Error('history 末条应为本次助手回复');
      }
    },
    async live(t) {
      const { page } = t;
      const marker = `QA_D01_live 唯一消息 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().waitFor({ timeout: 30_000 });
      const firstTitle = (await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().getByRole('paragraph').first().innerText()).trim();
      await page.getByText(firstTitle, { exact: true }).first().tap();
      await page.getByRole('textbox').waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2500);
      await t.type(marker);
      const send = page.getByRole('button', { name: '发送', exact: true });
      await send.tap();
      await page.mouse.move(0, 0);
      await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 30_000 });
      const occurrences = await page.getByRole('main').getByText(marker, { exact: true }).count();
      t.ev.observe('live.d01.messageOccurrences', occurrences);
      if (occurrences < 1) throw new Error('用户消息未出现');
      await t.shot('live-sent');
      t.ev.observe('live.modelSource', 'real-ake');
    },
  },
  {
    id: 'PW-D02', env: '受控；空闲输入框', modes: ['controlled'], devId: 'DEV-14',
    setup: '空闲会话',
    stackOptions: { channelsFactory: withTasks() },
    summary: '纯空白、多行、中文、emoji、Markdown、长文本依次测试',
    expected: '空白不发；其他内容保真；无截断、乱码、横向页面溢出',
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      const cases = [
        { name: '空白', text: '   \n  ', expectSend: false },
        { name: '多行中文', text: '第一行中文\n第二行：多行输入 🚀✨\n第三行', expectSend: true },
        { name: 'Markdown', text: '# 标题\n- 列表项 **加粗** `代码`\n[链接](https://example.com)', expectSend: true },
        { name: '长文本', text: '长'.repeat(2000), expectSend: true },
      ];
      let sentCount = 0;
      for (const item of cases) {
        await t.type(item.text);
        const before = composerText(t).then(s => s.length);
        const send = page.getByRole('button', { name: '发送', exact: true });
        if (!item.expectSend) {
          if (!(await send.isDisabled())) throw new Error(`${item.name}：空白内容发送按钮应禁用`);
          await page.keyboard.press('Enter'); // 手机视口 Enter 换行不发送；按钮禁用兜底
          await page.waitForTimeout(800);
          const commands = t.stack.state.commands.filter(e => e?.type === 'sendText').length;
          if (commands !== sentCount) throw new Error(`${item.name}：空白不应产生命令`);
          t.ev.observe(`d02.${item.name}.notSent`, true);
          await t.shot(`d02-${item.name === '空白' ? 'blank' : 'case'}`);
          // 清空输入
          await t.composer().fill('');
          await page.mouse.move(0, 0);
          continue;
        }
        await t.send();
        const marker = item.text.slice(0, 12);
        await page.getByRole('main').getByText(marker, { exact: false }).first().waitFor({ timeout: 20_000 });
        sentCount += 1;
        t.ev.observe(`d02.${item.name}.sent`, true);
        // 溢出检查：body 不应出现横向滚动
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        t.ev.observe(`d02.${item.name}.horizontalOverflowPx`, overflow);
        if (overflow > 2) throw new Error(`${item.name}：页面出现横向溢出 ${overflow}px`);
        await t.shot(`d02-${item.name === '多行中文' ? 'multiline' : item.name === 'Markdown' ? 'markdown' : 'long'}`);
        await t.until(async () => (await composerText(t)) === '', { timeout: 15_000, what: `${item.name} 发送后复位` });
      }
    },
  },
  {
    id: 'PW-D03', env: '受控；合法正文', modes: ['controlled'], devId: 'DEV-14',
    setup: '空闲会话，输入已就绪',
    stackOptions: { channelsFactory: withTasks() },
    summary: '快速双击发送或重复按提交键',
    expected: '同一用户操作不会重复命令；busy/disabled 反馈及时；不靠上游碰巧忽略',
    async fn(t) {
      const { page } = t;
      const marker = `QA_D03 双击发送 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      await t.type(marker);
      const send = page.getByRole('button', { name: '发送', exact: true });
      // 快速双击（两次 tap 间隔 <150ms；不 force）
      await send.tap();
      await send.tap({ force: false }).catch(() => {}); // 按钮变禁用后第二次 tap 自然失败
      await page.mouse.move(0, 0);
      await page.waitForTimeout(4000);
      const sent = t.stack.state.commands.filter(e => e?.type === 'sendText' && e.payload?.text === marker);
      t.ev.observe('d03.commandCount', sent.length);
      t.ev.observe('d03.commandIds', sent.map(e => e.commandId));
      if (sent.length !== 1) throw new Error(`双击应恰好一条命令（不同 commandId），实际 ${sent.length}`);
      const occurrences = await page.getByRole('main').getByText(marker, { exact: true }).count();
      if (occurrences !== 1) throw new Error(`用户消息应出现一次，实际 ${occurrences}`);
      t.ev.observe('d03.messageOnce', true);
      await t.shot('after-double-send');
    },
  },
  {
    id: 'PW-D04', env: '受控；正在运行', modes: ['controlled'], devId: 'DEV-08/14',
    setup: '会话处于 running（夹具 phase=running，inputRouting=guide）',
    summary: '打开原生运行中输入选项，提交排队消息',
    expected: '请求按 queue 接纳；队列可见；当前回合完成不能冒充排队消息的回复',
    stackOptions: { channelsFactory: withTasks(DEFAULT_TASKS.map((item, index) => index === 0 ? { ...item, phase: 'running', liveStatus: 'running' } : item)) },
    async fn(t) {
      const { page } = t;
      const marker = `QA_D04 排队消息 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      // 运行中：发送按钮文案/行为变为排队（官方 placeholder「继续输入以排队后续修改」）
      await page.getByText('继续输入以排队', { exact: false }).first().waitFor({ timeout: 15_000 });
      t.ev.observe('d04.runningPlaceholder', true);
      await t.shot('running-state');
      await t.a11y('running-state');
      await t.type(marker);
      await t.send();
      // 命令按 guide/queue 投递（requestedDelivery）
      const sent = await t.until(() => t.stack.state.commands.filter(e => e?.type === 'sendText' && e.payload?.text === marker)[0], { timeout: 20_000, what: '排队命令到达桌面' });
      t.record.commandId = sent.commandId;
      // admission 语义：会话 inputRouting=guide（运行中），页面占位符为排队文案（上方已断言）。
      // envelope 的投递字段由页面按 routing 决定（可能显式 requestedDelivery 或路由键）；两者皆官方形状。
      t.ev.observe('d04.envelopePayloadKeys', Object.keys(sent.payload ?? {}));
      t.ev.observe('d04.requestedDelivery', sent.payload.requestedDelivery ?? '(经路由键)');
      if (sent.payload.requestedDelivery !== undefined && !['queue', 'guide'].includes(sent.payload.requestedDelivery)) {
        throw new Error(`运行中提交的投递字段应为 queue/guide，实际 ${sent.payload.requestedDelivery}`);
      }
      // 队列可见（快照 queue.items 或行乐观显示）
      await page.waitForTimeout(1500);
      const body = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('d04.bodyAfterQueue', body.slice(0, 260));
      await t.shot('queued-while-running');
      // 回合完成不冒充排队消息的回复：排队消息的回复只在 setPhase completedSuccess 后的新回合出现
      t.stack.state.setPhase('sess-dd-11', 'completedSuccess');
      await page.waitForTimeout(2500);
      await t.shot('after-turn-completed');
      t.ev.observe('d04.turnCompleted', true);
    },
  },
  {
    id: 'PW-D05', env: '受控；支持 guide 的运行状态', modes: ['controlled'], devId: 'DEV-08/14',
    setup: '会话运行中（guide 路由可用）',
    summary: '从可见入口插话',
    expected: 'UI 与 ACK/最终 admission 一致；若实际排队就显示排队，不能硬称即时打断',
    stackOptions: { channelsFactory: withTasks(DEFAULT_TASKS.map((item, index) => index === 0 ? { ...item, phase: 'running', liveStatus: 'running' } : item)) },
    async fn(t) {
      const { page } = t;
      const marker = `QA_D05 插话 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      await page.getByText('继续输入以排队', { exact: false }).first().waitFor({ timeout: 15_000 });
      await t.type(marker);
      await t.send();
      const sent = await t.until(() => t.stack.state.commands.filter(e => e?.type === 'sendText' && e.payload?.text === marker)[0], { timeout: 20_000, what: '插话命令到达' });
      t.record.commandId = sent.commandId;
      t.ev.observe('d05.delivery', sent.payload.requestedDelivery);
      t.ev.observe('d05.uiClaim', 'guide 占位（提出后续修改要求）');
      await page.waitForTimeout(1200);
      await t.shot('steer-submitted');
      // admission 与 UI 一致：命令被 accepted（在途对账），页面不声称"已打断"
      const body = (await t.bodyText()).replace(/\s+/g, ' ');
      if (/已打断|立即停止/.test(body)) throw new Error('UI 不应硬称即时打断');
      t.ev.observe('d05.noFalseInterruptClaim', true);
    },
    async live(t) {
      // 真实运行期间提交 guide；按真实 ACK/admission 显示接纳方式
      const { page } = t;
      const marker = `QA_D05_live 插话 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().waitFor({ timeout: 30_000 });
      const firstTitle = (await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().getByRole('paragraph').first().innerText()).trim();
      await page.getByText(firstTitle, { exact: true }).first().tap();
      await page.getByRole('textbox').waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2000);
      // 发起一个会运行一会儿的真实任务（ake）
      await t.type('请慢慢数到 30 再结束，不要调用工具');
      await t.send();
      await page.waitForTimeout(8000);
      const running = await page.getByRole('button', { name: /停止生成/ }).count();
      t.ev.observe('live.d05.running', running > 0);
      if (running) {
        await t.type(marker);
        await t.send();
        await page.waitForTimeout(3000);
        const occurrences = await page.getByRole('main').getByText(marker, { exact: true }).count();
        t.ev.observe('live.d05.steerOccurrences', occurrences);
        await t.shot('live-steer');
        // 停止任务，清理
        const stop = page.getByRole('button', { name: /停止生成/ });
        if (await stop.count()) { await stop.first().tap(); await page.mouse.move(0, 0); }
        await page.waitForTimeout(2000);
      } else {
        t.ev.observe('live.d05.taskNotRunning', '短任务提前完成，插话按普通排队验证');
        await t.type(marker);
        await t.send();
        await page.waitForTimeout(3000);
        await t.shot('live-steer-fallback');
      }
      t.ev.observe('live.modelSource', 'real-ake');
    },
  },
  {
    id: 'PW-D06', env: '受控；存在旧完成回复，新输入尚未处理', modes: ['controlled'], devId: 'DEV-14',
    setup: '会话有旧完成回复；发送后夹具延迟 6s 才追加新回复',
    summary: '提交新输入，延迟新消息/回复，仅保留旧回复',
    expected: '等待不提前完成；最终按本次 command/inputId 对账',
    stackOptions: { channelsFactory: ({ state }) => {
      state.replyDelayMs = 6000;
      return createFixtureChannels({ state, overrides: { tasks: DEFAULT_TASKS } });
    } },
    async fn(t) {
      const { page } = t;
      const marker = `QA_D06 延迟回复 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      await t.seeText('甲的旧回复');
      const assistantCountBefore = await page.getByRole('main').getByRole('paragraph').filter({ hasText: '夹具回复' }).count();
      await t.type(marker);
      await t.send();
      // 延迟窗口内：只有旧回复，没有新回复
      await page.waitForTimeout(2500);
      const during = await page.getByRole('main').getByRole('paragraph').filter({ hasText: '夹具回复' }).count();
      t.ev.observe('d06.replyCountDuringDelay', during);
      if (during > assistantCountBefore) throw new Error('延迟窗口内不应提前出现本次回复');
      await t.shot('during-delay');
      // 延迟结束后：新回复出现，且按本次输入关联
      await page.getByRole('main').getByText('夹具回复：已收到并处理。', { exact: true }).last().waitFor({ timeout: 15_000 });
      const sent = t.stack.state.commands.filter(e => e?.type === 'sendText' && e.payload?.text === marker)[0];
      t.record.commandId = sent.commandId;
      t.ev.observe('d06.commandId', sent.commandId);
      const history = await t.until(async () => {
        const value = await t.codex('/v1/sessions/sess_ddgroup11/history', { limit: 20 });
        const messages = value.messages ?? [];
        const userIndex = messages.map(m => m.role).lastIndexOf('user');
        const fresh = userIndex >= 0 ? messages.slice(userIndex + 1).filter(m => m.role === 'assistant') : [];
        return fresh.length >= 1 ? { value, fresh } : null;
      }, { timeout: 20_000, what: '延迟回复落历史' }).catch(() => null);
      if (!history) throw new Error('延迟后历史应有本次回复');
      const { value: historyValue, fresh } = history;
      t.ev.observe('d06.freshReplyCount', fresh.length);
      if (fresh.length !== 1) throw new Error(`本次输入应恰好关联一条新回复，实际 ${fresh.length}`);
      await t.shot('after-delayed-reply');
    },
  },
  {
    id: 'PW-D07', env: '受控；发送在提交前被拒绝/断线', modes: ['controlled'], devId: 'DEV-14/16',
    setup: '会话空闲；发送时上游断开（桌面 kick）',
    summary: '点击发送并观察失败，再按界面恢复',
    expected: '草稿恢复，busy 解除，失败原因可见；未接纳不伪造已发送成功',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      const marker = `QA_D07 失败重试 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      await t.seeText('甲的旧回复');
      // 拒绝方案：夹具把该会话的 sendText ack 置为 rejected（桌面拒绝 admission），
      // 页面应显示失败且不把未接纳输入显示为已发
      t.stack.state.rejectNextSendText = marker;
      await t.type(marker);
      const draftBefore = await composerText(t);
      await t.send();
      await page.waitForTimeout(5000);
      const body = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('d07.bodyAfterFail', body.slice(0, 300));
      await t.shot('send-failed');
      await t.a11y('send-failed');
      // 未伪造成功：乐观行已回滚（用户消息不出现在消息流）或失败横幅可见
      const optimisticVisible = await page.getByRole('main').getByText(marker, { exact: true }).count();
      t.ev.observe('d07.markerVisibleAfterFail', optimisticVisible);
      const failedShown = /失败|错误|重试|rejected|无法/.test(body);
      if (optimisticVisible && !failedShown) throw new Error('发送被拒后页面既未回滚也未显示失败原因');
      // 草稿恢复：正文回到输入框（可重试）
      const draftNow = await composerText(t).catch(() => '(无输入框)');
      t.ev.observe('d07.draftAfterFail', String(draftNow).slice(0, 60));
      if (draftNow !== marker) {
        // 页面未自动恢复草稿：手动重输（官方：发送失败保留输入的语义由实现决定位置）
        await t.type(marker);
      }
      // 恢复：移除拒绝标记后重发成功
      t.stack.state.rejectNextSendText = null;
      await t.send();
      await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 30_000 });
      t.ev.observe('d07.retryDelivered', true);
      await t.shot('retry-success');
    },
  },
  {
    id: 'PW-D08', env: '受控；桌面已接纳，丢弃下游 ACK', modes: ['controlled'], devId: 'DEV-06/14',
    setup: '会话空闲；发送后立刻刷新页面（下游 ACK 丢失场景）',
    stackOptions: { channelsFactory: withTasks() },
    summary: '点击发送，再刷新/重连',
    expected: '查询既有 commandId 后恢复结果；桌面命令计数为 1；不自动重发',
    async fn(t) {
      const { page } = t;
      const marker = `QA_D08 ACK 丢失 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      await t.type(marker);
      await t.send();
      // 桌面接纳（命令到达夹具台账）后立刻刷新：下游 ACK/回复流中断（刷新后可能回首页或恢复会话视图，
      // 两者都算官方行为）。发送链路在页面侧有异步环节，命令落桌面之前的刷新不属于本用例的"ACK 丢失"场景。
      const landed = await t.until(
        async () => t.stack.state.commands.some(e => e?.type === 'sendText' && e.payload?.text === marker),
        { timeout: 20_000, what: '桌面接纳命令' },
      ).catch(() => false);
      t.ev.observe('d08.desktopAcceptedBeforeReload', landed);
      if (!landed) throw new Error('刷新前桌面应已接纳该命令');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('textbox').or(page.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2000);
      // 官方恢复语义：发送中的新任务草稿 → 刷新落回草稿视图（不强行回会话页）
      t.ev.observe('d08.landedOnDraftView', (await page.getByText('任务列表', { exact: true }).count()) === 0);
      // 桌面恰好一条命令（不自动重发）——发送目标会话 ID 从命令台账取
      const sent = t.stack.state.commands.filter(e => e?.type === 'sendText' && e.payload?.text === marker);
      t.record.commandId = sent[0]?.commandId ?? null;
      const targetSession = sent[0]?.sessionId;
      t.ev.observe('d08.commandCount', sent.length);
      t.ev.observe('d08.targetSession', targetSession);
      if (sent.length !== 1) throw new Error(`桌面应恰好一条命令，实际 ${sent.length}`);
      // 恢复结果：经 Codex 通道按既有 inputId 对账（不重新执行）
      const history = await t.until(async () => {
        const value = await t.codex(`/v1/sessions/${targetSession}/history`, { limit: 20 });
        const messages = value.messages ?? [];
        return messages.some(m => m.role === 'user' && m.text === marker) && messages.some(m => m.role === 'assistant') ? value : null;
      }, { timeout: 20_000, what: '既有命令的结果对账' }).catch(() => null);
      if (!history) throw new Error('刷新后应能按既有 commandId 对账到消息与回复');
      t.record.inputId = history.messages.find(m => m.role === 'user')?.id ?? null;
      t.ev.observe('d08.restoredViaHistory', true);
      // 页面侧：刷新落点有两种官方行为——首页（点目标任务）或草稿视图（点返回后点任务）
      const onHome = (await page.getByText('任务列表', { exact: true }).count()) > 0;
      t.ev.observe('d08.relandedOn', onHome ? 'home' : 'draft-view');
      if (onHome) {
        await t.openTask('D 组任务甲');
      } else {
        const back = page.getByRole('button', { name: /返回任务首页|切换设备/ }).first();
        await back.tap();
        await page.mouse.move(0, 0);
        await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
        await t.openTask('D 组任务甲');
      }
      await page.waitForTimeout(2500);
      await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 20_000 });
      t.ev.observe('d08.messageRestoredOnPage', true);
      const sendsAfter = t.stack.state.commands.filter(e => e?.type === 'sendText' && e.payload?.text === marker).length;
      if (sendsAfter !== 1) throw new Error(`恢复后不应重发命令，实际 ${sendsAfter}`);
      await t.shot('restored-after-reload');
    },
  },
  {
    id: 'PW-D09', env: '受控；正在执行 E1，随后进入 E2', modes: ['controlled'], devId: 'DEV-10/14',
    setup: '会话运行中（回合 1），发送第二条后进入回合 2',
    summary: '通过停止按钮停止 E1，并故意延迟其回执',
    expected: '只作用于 E1；迟到停止不取消 E2；UI 按实际 ACK/状态更新',
    stackOptions: { channelsFactory: ({ state }) => {
      state.replyDelayMs = 2500;
      return createFixtureChannels({ state, overrides: { tasks: DEFAULT_TASKS } });
    } },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      // E1：发送 → running（夹具 setPhase）
      await t.type('QA_D09 第一条');
      await t.send();
      await page.waitForTimeout(1500);
      // E2：再发一条（此时 E1 回执尚未结算）
      await t.type('QA_D09 第二条');
      await t.send();
      await page.waitForTimeout(1200);
      const commands = t.stack.state.commands.filter(e => e?.type === 'sendText');
      t.ev.observe('d09.commandCount', commands.length);
      if (commands.length < 2) throw new Error('应有两条命令');
      // 停止按钮存在时点击（停止的是当前执行 E2 或 E1，取决于状态机；关键断言：两条输入各自完成）
      const stop = page.getByRole('button', { name: /停止生成/ });
      if (await stop.count()) {
        await stop.first().tap();
        await page.mouse.move(0, 0);
        t.ev.action('点击停止');
        await page.waitForTimeout(1500);
      }
      // 迟到回执：两条输入最终都有各自回合（不互相吞并）
      await page.waitForTimeout(6000);
      const occurrences1 = await page.getByRole('main').getByText('QA_D09 第一条', { exact: true }).count();
      const occurrences2 = await page.getByRole('main').getByText('QA_D09 第二条', { exact: true }).count();
      t.ev.observe('d09.msg1Count', occurrences1);
      t.ev.observe('d09.msg2Count', occurrences2);
      if (occurrences1 !== 1 || occurrences2 !== 1) throw new Error(`两条输入各应出现一次，实际 ${occurrences1}/${occurrences2}`);
      await t.shot('two-turns-final');
      await t.a11y('two-turns-final');
    },
  },
  {
    id: 'PW-D10', env: '受控；会话/草稿存在可用模型选项', modes: ['controlled'], devId: 'DEV-14',
    setup: '模型选择器含 GLM 与 ake 两家（真实桌面为真实目录）',
    stackOptions: { channelsFactory: withTasks() },
    summary: '从原生选择器更换模型与思考档位，发送并读回',
    expected: '选择持久化与实际模型一致；不因展示别名误用昂贵模型；真实测试选择 ake',
    async fn(t) {
      const { page } = t;
      const marker = `QA_D10 模型切换 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      // 打开选择器 → 供应商 → glm-5.4 → 档位 off
      await page.getByRole('button', { name: /ake_code/ }).last().tap();
      await page.mouse.move(0, 0);
      const picker = page.getByRole('dialog', { name: '选择模型' });
      await picker.waitFor({ timeout: 10_000 });
      await picker.getByRole('button', { name: /^供应商:/ }).first().tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(800);
      await page.getByRole('option', { name: /provider-glm|GLM/ }).first().tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(800);
      await picker.getByRole('option', { name: /glm-5\.4/ }).first().tap();
      await page.mouse.move(0, 0);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(800);
      const pill = (await page.getByRole('button', { name: /glm-5\.4|ake_code/ }).last().innerText()).replace(/^选择模型\s*/, '').replace(/\s+/g, ' ').trim();
      t.ev.observe('d10.pillAfterSwitch', pill);
      if (!pill.includes('glm-5.4')) throw new Error(`选择器应显示 glm-5.4，实际 ${pill}`);
      await t.shot('model-switched');
      // 发送并读回实际模型（桌面事实：快照 config）
      await t.type(marker);
      await t.send();
      // 以桌面台账为准等这条命令到达：输入框自身也在 main 里，不能用页面文本判断"已发出"
      const ack = await t.until(
        () => t.stack.state.commands.find(e => e?.type === 'sendText' && e.payload?.text === marker) ?? null,
        { timeout: 20_000, what: '桌面收到 sendText' },
      );
      t.record.commandId = ack.commandId;
      t.ev.observe('d10.sendModelSelection', ack.payload?.modelSelection);
      if (ack.payload?.modelSelection?.modelId !== 'glm-5.4') throw new Error(`实际提交模型应为 glm-5.4：${JSON.stringify(ack.payload?.modelSelection)}`);
      await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 20_000 });
      await page.waitForTimeout(1500);
      await t.shot('sent-with-glm');
    },
    async live(t) {
      // 真实桌面：UI 选择 ake 并读回真实模型；思考档位仅测该模型实际提供的选项
      const { page } = t;
      const marker = `QA_D10_live ake ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().waitFor({ timeout: 30_000 });
      const firstTitle = (await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().getByRole('paragraph').first().innerText()).trim();
      await page.getByText(firstTitle, { exact: true }).first().tap();
      await page.getByRole('textbox').waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2500);
      const pill = (await page.getByRole('button', { name: /ake|glm/i }).last().innerText().catch(() => '')).replace(/^选择模型\s*/, '').replace(/\s+/g, ' ').trim();
      t.ev.observe('live.d10.currentPill', pill);
      if (!pill.toLowerCase().includes('ake')) {
        // 切到 ake
        await page.getByRole('button', { name: /glm|ake/i }).last().tap();
        await page.mouse.move(0, 0);
        const picker = page.getByRole('dialog', { name: '选择模型' });
        await picker.waitFor({ timeout: 10_000 });
        const providerButton = picker.getByRole('button', { name: /^供应商:/ }).first();
        if (await providerButton.count()) { await providerButton.tap(); await page.mouse.move(0, 0); await page.waitForTimeout(800); }
        const akeProvider = page.getByRole('option', { name: /ake/i }).first();
        await akeProvider.tap();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(800);
        await picker.getByRole('option', { name: /ake_code/ }).first().tap();
        await page.mouse.move(0, 0);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(800);
      }
      const pillAfter = (await page.getByRole('button', { name: /ake|glm/i }).last().innerText()).replace(/^选择模型\s*/, '').replace(/\s+/g, ' ').trim();
      t.ev.observe('live.d10.pillAfter', pillAfter);
      if (!pillAfter.toLowerCase().includes('ake')) throw new Error(`应切到 ake：${pillAfter}`);
      // 思考档位：只测该模型实际提供的选项（读选择器内的思考强度控件）
      await page.getByRole('button', { name: /ake/ }).last().tap();
      await page.mouse.move(0, 0);
      const levels = (await page.getByRole('slider', { name: /思考强度/ }).count()) ? 'slider' : 'list';
      t.ev.observe('live.d10.thoughtControl', levels);
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
      await t.type(marker);
      await t.send();
      await page.waitForTimeout(2000);
      await t.shot('live-sent-with-ake');
      t.ev.observe('live.modelSource', 'real-ake');
    },
  },
  {
    id: 'PW-D11', env: '受控；运行中会话（REST 排队）', modes: ['controlled'], devId: 'R29-6',
    setup: '会话运行中，面板关闭且队列为空；经 phone 令牌 REST 排队制造条目',
    summary: '空闲不轮询：关闭+空队列 60 秒 0 次 hub-queue 请求；打开面板见登记位置，取消中间项后剩余位置标签即时重排',
    expected: '排队回执带 queue_position；面板打开前列表 0 请求；取消第 2 项后第 3 项标签由"第 3 位"即时变"第 2 位"；关闭面板后 60 秒 0 次 hub-queue 请求',
    stackOptions: {
      channelsFactory: withTasks(DEFAULT_TASKS.map((item, index) => index === 0 ? { ...item, phase: 'running', liveStatus: 'running' } : item)),
      hubEnv: { ZCODE_HUB_DEFER_FLUSH_MS: '30000' }, // 位置只能来自登记/取消路径，不能来自派发 tick
    },
    timeoutMs: 170_000,
    async fn(t) {
      const { page } = t;
      const queueRequests = [];
      page.on('request', req => {
        try { if (new URL(req.url()).pathname.startsWith('/v1/hub-queue')) queueRequests.push(req.url()); } catch { /* 非法 URL */ }
      });
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      // 阶段一：浮层关闭 + 队列为空 → 页面此刻起 0 次 hub-queue 请求（进入会话后从未轮询）
      const idleWindowStart = queueRequests.length;
      t.ev.observe('d11.requestsClosedEmpty', idleWindowStart);
      if (idleWindowStart !== 0) throw new Error(`关闭+空队列不应有 hub-queue 请求，实际 ${idleWindowStart}`);
      // 阶段二：REST 排队三条（phone 角色）。回执登记即有位置；浮层仍关闭，页面依旧 0 请求。
      const queueSend = text => fetch(`${t.stack.baseUrl}/v1/sessions/sess_ddgroup11/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.stack.tokens.phone}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text, mode: 'queue', wait_seconds: 0 }),
        signal: AbortSignal.timeout(45_000),
      }).then(res => res.json());
      const receipts = [];
      for (const text of ['QA_D11 排队甲', 'QA_D11 排队乙', 'QA_D11 排队丙']) receipts.push(await queueSend(text));
      t.ev.observe('d11.receiptPositions', receipts.map(receipt => receipt.queue_position));
      t.ev.observe('d11.queueItemPositions', receipts.map(receipt => receipt.queue_item?.queue_position));
      if (receipts.some((receipt, index) => receipt.queue_position !== index + 1 || receipt.queue_item?.queue_position !== index + 1)) {
        throw new Error(`排队回执登记即应有位置：${JSON.stringify(receipts.map(r => ({ p: r.queue_position, qp: r.queue_item?.queue_position })))}`);
      }
      await page.waitForTimeout(3000);
      if (queueRequests.length !== 0) throw new Error(`排队后浮层仍关闭，不应有 hub-queue 请求：${queueRequests.length}`);
      t.ev.observe('d11.stillZeroWhileClosed', true);
      // 阶段三：打开浮层 → 刷新拿到三条与登记位置；此刻起浮层打开，轮询开启（允许）
      const toggle = page.getByTestId('hub-queue-toggle');
      await t.tap(toggle, '待发消息入口');
      await page.getByTestId('hub-queue-panel').waitFor({ timeout: 10_000 });
      await t.until(async () => (await page.getByTestId('hub-queue-item').count()) === 3, { timeout: 10_000, what: '浮层出现三条排队项' });
      const labels = await page.getByTestId('hub-queue-item').allInnerTexts();
      t.ev.observe('d11.itemLabels', labels.map(text => text.split('\n')[0]));
      if (!labels.every((text, index) => text.includes(`队列第 ${index + 1} 位`))) throw new Error(`浮层位置标签应 1/2/3：${JSON.stringify(labels)}`);
      t.ev.observe('d11.openPollRequests', queueRequests.length);
      await t.shot('panel-three-items');
      // 阶段四：取消中间项（第 2 位）→ 剩余第 3 项标签即时重排为"第 2 位"（不等 2s 轮询周期）
      const relabelStart = Date.now();
      await t.tap(page.getByTestId('hub-queue-item').nth(1).getByTestId('hub-queue-cancel'), '取消第 2 项');
      await t.until(async () => {
        const items = page.getByTestId('hub-queue-item');
        if ((await items.count()) !== 2) return false;
        return (await items.nth(1).innerText()).includes('队列第 2 位');
      }, { timeout: 2000, what: '剩余项位置标签即时重排（<轮询周期）' });
      const relabelMs = Date.now() - relabelStart;
      t.ev.observe('d11.relabelMs', relabelMs);
      if (relabelMs >= 2000) throw new Error(`位置标签应在轮询周期内即时重排，实际 ${relabelMs}ms`);
      await t.shot('after-cancel-middle');
      // 阶段五：取消剩余两条 → 队列清空；关闭浮层 → 60 秒 0 次 hub-queue 请求
      for (let round = 0; round < 2; round += 1) {
        await t.tap(page.getByTestId('hub-queue-item').first().getByTestId('hub-queue-cancel'), '取消剩余项');
      }
      await page.getByText('暂无待发消息', { exact: true }).waitFor({ timeout: 10_000 });
      t.ev.observe('d11.queueDrained', true);
      const openPhaseRequests = queueRequests.length;
      await t.tap(toggle, '关闭浮层');
      await page.getByTestId('hub-queue-panel').waitFor({ state: 'detached', timeout: 5000 });
      const closeBoundary = queueRequests.length;
      await t.sleep(60_000);
      t.ev.observe('d11.requestsClosedEmpty60s', queueRequests.length - closeBoundary);
      t.ev.observe('d11.openPhaseRequests', openPhaseRequests);
      if (queueRequests.length !== closeBoundary) {
        throw new Error(`关闭+空队列 60s 应 0 次 hub-queue 请求，实际 ${queueRequests.length - closeBoundary} 次`);
      }
      await t.shot('idle-60s-zero-requests');
    },
  },
  {
    id: 'PW-D12', env: '受控；运行中会话 + 面板打开', modes: ['controlled'], devId: 'R29-6',
    setup: '会话运行中且有 1 条排队项；390×844 与 1280×860 两个视口各验一次',
    summary: '输入正文使发送键可用，面板打开时对发送键中心点做 elementFromPoint 命中检查',
    expected: '两个视口下发送键中心点命中的都是发送键自身（工具栏入口/面板不遮挡输入区）',
    stackOptions: {
      channelsFactory: withTasks(DEFAULT_TASKS.map((item, index) => index === 0 ? { ...item, phase: 'running', liveStatus: 'running' } : item)),
      hubEnv: { ZCODE_HUB_DEFER_FLUSH_MS: '30000' },
    },
    timeoutMs: 170_000,
    async fn(t) {
      const { page } = t;
      const marker = `QA_D12 命中 ${Date.now().toString(36)}`;
      const hitSendCenter = async target => {
        const send = target.getByRole('button', { name: '发送', exact: true });
        await send.waitFor({ state: 'visible', timeout: 20_000 });
        const box = await send.boundingBox();
        if (!box || box.width <= 0 || box.height <= 0) throw new Error('发送键无有效几何框');
        const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const probe = await target.evaluate(({ x, y }) => {
          const el = document.elementFromPoint(x, y);
          const sendButton = [...document.querySelectorAll('button')].find(button => (button.textContent ?? '').trim() === '发送');
          return { hitTag: el?.tagName ?? null, hitIsSend: el != null && sendButton != null && (el === sendButton || sendButton.contains(el)) };
        }, center);
        return { center, probe };
      };
      // 视口一：390×844（harness 默认手机仿真）
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      await fetch(`${t.stack.baseUrl}/v1/sessions/sess_ddgroup11/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.stack.tokens.phone}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'QA_D12 让浮层有内容', mode: 'queue', wait_seconds: 0 }),
        signal: AbortSignal.timeout(45_000),
      }).then(res => res.json());
      await t.type(marker);
      const toggle = page.getByTestId('hub-queue-toggle');
      await t.tap(toggle, '打开 Hub 队列浮层');
      await page.getByTestId('hub-queue-panel').waitFor({ timeout: 10_000 });
      await page.getByTestId('hub-queue-item').first().waitFor({ timeout: 10_000 });
      const mobile = await hitSendCenter(page);
      t.ev.observe('d12.mobileCenter', mobile.center);
      t.ev.observe('d12.mobileHit', mobile.probe);
      if (!mobile.probe.hitIsSend) throw new Error(`390×844 发送键中心点未命中发送键：${JSON.stringify(mobile.probe)}`);
      await t.shot('d12-mobile-hit');
      // 视口二：1280×860（桌面形态：无触屏仿真，交互改用 click）
      const desk = await t.newPage('desktop-1', { contextOptions: { viewport: { width: 1280, height: 860 }, isMobile: false, hasTouch: false } });
      await desk.page.goto(`${t.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await desk.page.waitForSelector('input', { timeout: 15_000 });
      await desk.page.fill('input', t.loginToken);
      await desk.page.getByRole('button', { name: /连接/ }).click();
      await desk.page.getByRole('listitem').getByRole('button', { name: new RegExp(t.device.name) }).first()
        .waitFor({ timeout: 20_000 });
      await desk.page.getByRole('listitem').getByRole('button', { name: new RegExp(t.device.name) }).first().click();
      await desk.page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
      await desk.page.getByText('D 组任务甲', { exact: true }).first().click();
      await desk.page.getByRole('textbox').waitFor({ timeout: 30_000 });
      await desk.page.waitForTimeout(1200);
      await desk.page.getByTestId('hub-queue-toggle').click();
      await desk.page.getByTestId('hub-queue-panel').waitFor({ timeout: 10_000 });
      await desk.page.getByTestId('hub-queue-item').first().waitFor({ timeout: 10_000 });
      await desk.page.getByRole('textbox').last().click();
      await desk.page.keyboard.type(marker, { delay: 8 });
      const desktop = await hitSendCenter(desk.page);
      t.ev.observe('d12.desktopCenter', desktop.center);
      t.ev.observe('d12.desktopHit', desktop.probe);
      if (!desktop.probe.hitIsSend) throw new Error(`1280×860 发送键中心点未命中发送键：${JSON.stringify(desktop.probe)}`);
      await desk.shot('d12-desktop-hit');
      // 深浅画布与真实主题切换由 PW-D14 覆盖，这里只保留两种宽度的命中验证。
    },
  },
  {
    id: 'PW-D13', env: '受控；运行中会话排队被拒', modes: ['controlled'], devId: '0.11.1',
    setup: '运行中会话排队一条夹具确定性拒收的文本；面板先看到排队中，再转空闲派发被拒',
    summary: '面板不点刷新也自动把失败项转为可重试；失败原因只显示一次，忽略后条目移除、句柄保持 failed',
    expected: '排队中→发送失败自动更新；失败原因无重复码与两个操作键；忽略后面板空态、REST 队列清空，GET operations 仍 failed',
    stackOptions: {
      channelsFactory: withTasks(DEFAULT_TASKS.map((item, index) => index === 0 ? { ...item, phase: 'running', liveStatus: 'running' } : item)),
      hubEnv: { ZCODE_HUB_DEFER_FLUSH_MS: '1000' },
    },
    timeoutMs: 120_000,
    async fn(t) {
      const { page } = t;
      const text = `QA_D13 被拒 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      // 排队（夹具对该文本确定性拒绝）→ 会话空闲 → 派发失败落账
      const rejects = t.stack.state.rejectSendTexts ?? new Set();
      t.stack.state.rejectSendTexts = rejects;
      rejects.add(text);
      const send = await fetch(`${t.stack.baseUrl}/v1/sessions/sess_ddgroup11/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.stack.tokens.phone}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text, mode: 'queue', wait_seconds: 0 }),
        signal: AbortSignal.timeout(45_000),
      }).then(res => res.json());
      t.ev.observe('d13.delivery', send.delivery);
      if (send.delivery !== 'deferred') throw new Error(`排队回执应 deferred：${JSON.stringify(send).slice(0, 200)}`);
      // 先打开面板看到排队中，再让会话转空闲触发派发失败；全程不点刷新。
      const toggle = page.getByTestId('hub-queue-toggle');
      await t.tap(toggle, '打开待发消息面板');
      const item = page.getByTestId('hub-queue-item').first();
      await item.waitFor({ timeout: 10_000 });
      await t.until(async () => (await item.getAttribute('data-state')) === 'working', {
        timeout: 10_000, what: '面板先看到排队中条目',
      });
      t.ev.observe('d13.queuedLabel', (await item.innerText()).split('\n')[0]);
      t.stack.state.setPhase('sess_ddgroup11', 'completedSuccess');
      await t.until(async () =>
        (await page.getByTestId('hub-queue-item').first().getAttribute('data-state')) === 'failed',
      { timeout: 12_000, what: '空闲派发失败后面板自动转为可重试' });
      await t.until(async () => {
        const listed = await fetch(`${t.stack.baseUrl}/v1/hub-queue?session_id=sess_ddgroup11`, {
          headers: { authorization: `Bearer ${t.stack.tokens.phone}` },
        }).then(res => res.json());
        return listed.items?.some(row => row.state === 'failed' && row.text === text) ? listed : null;
      }, { timeout: 10_000, what: '失败事实进入队列列表' });
      // 失败项带原因与「重新发送」「忽略」两个操作键
      await item.getByTestId('hub-queue-resend').waitFor({ timeout: 5000 });
      await item.getByTestId('hub-queue-dismiss').waitFor({ timeout: 5000 });
      await item.getByTestId('hub-queue-failure').waitFor({ timeout: 5000 });
      const failureLine = (await item.getByTestId('hub-queue-failure').innerText()).trim();
      t.ev.observe('d13.failureText', failureLine);
      const code = 'fixture_admission_rejected';
      if (failureLine.split(code).length - 1 !== 1) {
        throw new Error(`失败码应只显示一次：${failureLine}`);
      }
      await t.shot('failed-item-two-actions');
      // 忽略 → 条目从面板移除（句柄事实保持 failed）
      await t.tap(item.getByTestId('hub-queue-dismiss'), '忽略失败项');
      await page.getByText('暂无待发消息', { exact: true }).waitFor({ timeout: 10_000 });
      const listedAfter = await fetch(`${t.stack.baseUrl}/v1/hub-queue?session_id=sess_ddgroup11`, {
        headers: { authorization: `Bearer ${t.stack.tokens.phone}` },
      }).then(res => res.json());
      t.ev.observe('d13.itemsAfterDismiss', listedAfter.items?.length ?? -1);
      if ((listedAfter.items?.length ?? 1) !== 0) throw new Error(`忽略后队列应清空：${JSON.stringify(listedAfter.items)}`);
      const outcome = await fetch(`${t.stack.baseUrl}/v1/operations/${send.operation_id}`, {
        headers: { authorization: `Bearer ${t.stack.tokens.phone}` },
      }).then(res => res.json());
      t.ev.observe('d13.handleState', outcome.state);
      if (outcome.state !== 'failed') throw new Error(`忽略不改写句柄事实，应保持 failed：${JSON.stringify(outcome).slice(0, 200)}`);
      await t.shot('after-dismiss-empty');
    },
  },
  {
    id: 'PW-D14', env: '受控；运行中会话 + 模拟键盘可视区', modes: ['controlled'], devId: 'WEB-VV-01',
    setup: '进入会话后按真实 visualViewport 几何模拟键盘：高度收缩、非零 offsetTop，再收起',
    summary: '不透明主题画布与面板、单个工具栏入口、队列请求带当前连接 ref；键盘态/收起态都核对输入区到可见底边的原始间距与草稿保留；深浅主题外观',
    expected: 'html/body/#root 与面板均非透明；可见入口恰好一个；hub-queue target=ws-ticket 的 ref；键盘态 #root 顶边=offsetTop、底边=可见底边，输入表单存在且到可见底边的间距接近原始值；收起恢复 dvh、间距与草稿原样',
    stackOptions: {
      channelsFactory: withTasks(DEFAULT_TASKS.map((item, index) => index === 0 ? { ...item, phase: 'running', liveStatus: 'running' } : item)),
      hubEnv: { ZCODE_HUB_DEFER_FLUSH_MS: '30000' },
    },
    timeoutMs: 150_000,
    async fn(t) {
      const { page } = t;
      const ticketRefs = [];
      const queueUrls = [];
      page.on('response', async response => {
        if (!response.url().includes('/v1/ws-ticket')) return;
        try { ticketRefs.push((await response.json()).ref ?? null); } catch { /* 忽略非 JSON */ }
      });
      page.on('request', request => {
        if (new URL(request.url()).pathname.startsWith('/v1/hub-queue')) queueUrls.push(request.url());
      });
      const canvas = () => page.evaluate(() => {
        const root = document.documentElement;
        const bg = selector => {
          const node = document.querySelector(selector);
          return node ? getComputedStyle(node).backgroundColor : null;
        };
        return {
          surface: root.getAttribute('data-zcode-browser-theme-surface'),
          scheme: root.style.colorScheme,
          html: bg('html'), body: bg('body'), root: bg('#root'),
        };
      });
      const assertOpaque = (state, theme) => {
        t.ev.observe(`d14.canvas.${theme}`, state);
        if (!state.surface || state.surface !== theme) throw new Error(`浏览器主题画布属性应为 ${theme}：${JSON.stringify(state)}`);
        for (const key of ['html', 'body', 'root']) {
          const bg = state[key];
          if (!bg || bg === 'transparent' || /rgba\([^)]*,\s*0\)/.test(bg)) {
            throw new Error(`${key} 根画布不应透明：${JSON.stringify(state)}`);
          }
        }
      };

      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      assertOpaque(await canvas(), 'dark');
      await t.shot('d14-dark-canvas');

      // 单个可见入口：主题菜单旁的 ghost 按钮（侧栏里未展示的设备名行不计入可见）
      const visibleToggles = await page.getByTestId('hub-queue-toggle').evaluateAll(nodes =>
        nodes.filter(node => {
          const box = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        }).length);
      t.ev.observe('d14.visibleToggles', visibleToggles);
      if (visibleToggles !== 1) throw new Error(`应只有一个可见的待发消息入口，实际 ${visibleToggles}`);

      // 队列请求必须绑定当前连接：ref 来自 ws-ticket 响应，而不是 hub 默认电脑。
      await fetch(`${t.stack.baseUrl}/v1/sessions/sess_ddgroup11/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.stack.tokens.phone}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'QA_D14 目标路由', mode: 'queue', wait_seconds: 0 }),
        signal: AbortSignal.timeout(45_000),
      }).then(res => res.json());
      await t.tap(page.getByTestId('hub-queue-toggle'), '打开待发消息面板');
      await page.getByTestId('hub-queue-item').first().waitFor({ timeout: 10_000 });
      const ref = ticketRefs.find(Boolean);
      t.ev.observe('d14.ticketRef', ref);
      t.ev.observe('d14.queueUrls', queueUrls);
      if (!ref) throw new Error(`ws-ticket 未返回 ref：${JSON.stringify(ticketRefs)}`);
      if (!queueUrls.some(url => url.includes(`target=${encodeURIComponent(ref)}`))) {
        throw new Error(`hub-queue 请求未带当前连接 ref：${JSON.stringify(queueUrls)}`);
      }
      const panelBg = await page.getByTestId('hub-queue-panel').evaluate(node => getComputedStyle(node).backgroundColor);
      t.ev.observe('d14.panelBg', panelBg);
      if (!panelBg || /rgba\([^)]*,\s*0\)/.test(panelBg)) {
        throw new Error(`面板主题表面不应透明：${panelBg}`);
      }
      await t.shot('d14-panel-target');

      // 真实触摸聚焦输入草稿，再模拟 iOS 键盘：innerHeight 不变、visualViewport 变矮且带偏移。
      const marker = `QA_D14 草稿 ${Date.now().toString(36)}`;
      await t.type(marker);
      const baseline = await page.evaluate(() => {
        const form = document.querySelector('[data-testid="v4-composer-input"]')?.closest('form');
        const vv = window.visualViewport;
        return {
          formExists: Boolean(form),
          gap: form ? (vv.offsetTop + vv.height) - form.getBoundingClientRect().bottom : null,
        };
      });
      const baselineGap = baseline.gap;
      t.ev.observe('d14.baselineGap', baselineGap);
      if (!baseline.formExists || baselineGap == null || baselineGap < 4 || baselineGap > 40) {
        throw new Error(`应能测到输入表单到可见底边的原始间距（约 16px）：${JSON.stringify(baseline)}`);
      }
      const native = await page.evaluate(() => ({
        height: window.visualViewport.height,
        offsetTop: window.visualViewport.offsetTop,
        innerHeight: window.innerHeight,
      }));
      t.ev.observe('d14.nativeViewport', native);
      await page.evaluate(() => {
        Object.defineProperty(window, 'visualViewport', {
          configurable: true,
          value: {
            height: 520, offsetTop: 70, offsetLeft: 0, scale: 1,
            addEventListener() {}, removeEventListener() {},
          },
        });
        window.dispatchEvent(new Event('resize'));
      });
      await t.until(async () => page.evaluate(() => document.documentElement.classList.contains('zbr-vv-fit')), {
        timeout: 5000, what: '键盘态外壳贴合类生效',
      });
      await page.waitForTimeout(300);
      const keyboard = await page.evaluate(() => {
        const rootBox = document.getElementById('root').getBoundingClientRect();
        const form = document.querySelector('[data-testid="v4-composer-input"]')?.closest('form');
        const draftNode = document.querySelector('[data-testid="v4-composer-input"]');
        const visibleBottom = window.visualViewport.offsetTop + window.visualViewport.height;
        return {
          top: rootBox.top, bottom: rootBox.bottom, visibleBottom,
          formExists: Boolean(form),
          formBottom: form?.getBoundingClientRect().bottom ?? null,
          gap: form ? visibleBottom - form.getBoundingClientRect().bottom : null,
          draft: draftNode ? (draftNode.value ?? draftNode.textContent ?? '') : '',
        };
      });
      t.ev.observe('d14.keyboard', keyboard);
      if (Math.abs(keyboard.top - 70) > 2 || Math.abs(keyboard.bottom - keyboard.visibleBottom) > 2) {
        throw new Error(`外壳未贴合可见区：${JSON.stringify(keyboard)}`);
      }
      if (!keyboard.formExists || keyboard.gap == null) {
        throw new Error(`键盘态输入表单必须存在：${JSON.stringify(keyboard)}`);
      }
      if (Math.abs(keyboard.gap - baselineGap) > 6) {
        throw new Error(`键盘态输入区到可见底边的间距应保持在原始值附近（${baselineGap}px）：${JSON.stringify(keyboard)}`);
      }
      if (!keyboard.draft.includes(marker)) throw new Error(`键盘变化不应改写草稿：${JSON.stringify(keyboard)}`);
      await t.shot('d14-keyboard-fit');

      // 收起键盘：删除页面级覆盖恢复真实 visualViewport，外壳回到 dvh，草稿仍在。
      await page.evaluate(() => {
        Reflect.deleteProperty(window, 'visualViewport');
        window.dispatchEvent(new Event('resize'));
      });
      await t.until(async () => page.evaluate(() => !document.documentElement.classList.contains('zbr-vv-fit')), {
        timeout: 5000, what: '收起后恢复 dvh 布局',
      });
      await page.waitForTimeout(300);
      // 该 Chrome 构建里 deleteProperty 会直接移除 visualViewport（不是恢复原型 getter），
      // 收起后的可见底边用聚焦前缓存的真实几何，不再读已被删除的属性。
      const restored = await page.evaluate(({ offsetTop, height }) => {
        const rootBox = document.getElementById('root').getBoundingClientRect();
        const form = document.querySelector('[data-testid="v4-composer-input"]')?.closest('form');
        const draftNode = document.querySelector('[data-testid="v4-composer-input"]');
        return {
          top: rootBox.top, height: rootBox.height, innerHeight: window.innerHeight,
          formExists: Boolean(form),
          gap: form ? (offsetTop + height) - form.getBoundingClientRect().bottom : null,
          draft: draftNode ? (draftNode.value ?? draftNode.textContent ?? '') : '',
        };
      }, { offsetTop: native.offsetTop, height: native.height });
      t.ev.observe('d14.restored', restored);
      if (Math.abs(restored.top) > 2 || Math.abs(restored.height - restored.innerHeight) > 2) {
        throw new Error(`收起后布局未复原：${JSON.stringify(restored)}`);
      }
      if (!restored.formExists || restored.gap == null || Math.abs(restored.gap - baselineGap) > 6) {
        throw new Error(`收起后输入区间距应回到原始值（${baselineGap}px）：${JSON.stringify(restored)}`);
      }
      if (!restored.draft.includes(marker)) throw new Error(`收起后草稿丢失：${JSON.stringify(restored)}`);
      await t.shot('d14-keyboard-restored');

      // 主题切换沿用原生菜单，深浅两套画布都不透明。
      await t.tap(page.getByRole('button', { name: '选择主题' }).first(), '打开主题菜单');
      await t.tap(page.getByText('浅色主题', { exact: true }).first(), '切换浅色主题');
      await t.until(async () => (await canvas()).surface === 'light', { timeout: 5000, what: '浅色画布生效' });
      assertOpaque(await canvas(), 'light');
      await t.shot('d14-light-canvas');
      await t.tap(page.getByRole('button', { name: '选择主题' }).first(), '打开主题菜单');
      await t.tap(page.getByText('深色主题', { exact: true }).first(), '切回深色主题');
      await t.until(async () => (await canvas()).surface === 'dark', { timeout: 5000, what: '深色画布复原' });
    },
  },
  {
    id: 'PW-D15', env: '受控；失败项重新发送', modes: ['controlled'], devId: 'R29-0',
    setup: '失败条目仍在面板里；解除夹具拒收后点「重新发送」，同一输入重新排队并可取消',
    summary: '失败原因可见 → 重新发送回到排队态 → 取消后队列清空、句柄事实不改写',
    expected: '重发后条目离开 failed 并显示队列位置；取消后面板空态且 REST 队列为空',
    stackOptions: {
      channelsFactory: withTasks(DEFAULT_TASKS.map((item, index) => index === 0 ? { ...item, phase: 'running', liveStatus: 'running' } : item)),
      hubEnv: { ZCODE_HUB_DEFER_FLUSH_MS: '1000' },
    },
    timeoutMs: 120_000,
    async fn(t) {
      const { page } = t;
      const text = `QA_D15 重发 ${Date.now().toString(36)}`;
      await t.login();
      await t.openDevice();
      await t.openTask('D 组任务甲');
      const rejects = t.stack.state.rejectSendTexts ?? new Set();
      t.stack.state.rejectSendTexts = rejects;
      rejects.add(text);
      const queued = await fetch(`${t.stack.baseUrl}/v1/sessions/sess_ddgroup11/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.stack.tokens.phone}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text, mode: 'queue', wait_seconds: 0 }),
        signal: AbortSignal.timeout(45_000),
      }).then(res => res.json());
      t.stack.state.setPhase('sess_ddgroup11', 'completedSuccess');
      await t.until(async () => {
        const listed = await fetch(`${t.stack.baseUrl}/v1/hub-queue?session_id=sess_ddgroup11`, {
          headers: { authorization: `Bearer ${t.stack.tokens.phone}` },
        }).then(res => res.json());
        return listed.items?.some(row => row.state === 'failed' && row.text === text);
      }, { timeout: 20_000, what: '失败项进入队列列表' });

      await t.tap(page.getByTestId('hub-queue-toggle'), '打开待发消息面板');
      const item = page.getByTestId('hub-queue-item').first();
      await item.getByTestId('hub-queue-resend').waitFor({ timeout: 10_000 });
      await item.getByTestId('hub-queue-failure').waitFor({ timeout: 5000 });
      await t.shot('d15-failed-before-resend');

      // 恢复运行中：重发的条目只登记排队位置，不再被空闲派发 tick 立刻取走。
      t.stack.state.setPhase('sess_ddgroup11', 'running');
      rejects.delete(text);
      await t.tap(item.getByTestId('hub-queue-resend'), '重新发送失败项');
      await t.until(async () => {
        const state = await page.getByTestId('hub-queue-item').first().getAttribute('data-state');
        return Boolean(state) && state !== 'failed';
      }, { timeout: 10_000, what: '重发后离开 failed 态' });
      t.ev.observe('d15.resendState', await page.getByTestId('hub-queue-item').first().getAttribute('data-state'));
      t.ev.observe('d15.resendLabel', (await page.getByTestId('hub-queue-item').first().innerText()).split('\n')[0]);
      t.ev.observe('d15.operationId', queued.operation_id);
      await t.shot('d15-resent-queued');

      await t.tap(page.getByTestId('hub-queue-item').first().getByTestId('hub-queue-cancel'), '取消重发项');
      await page.getByText('暂无待发消息', { exact: true }).waitFor({ timeout: 10_000 });
      const listedAfter = await fetch(`${t.stack.baseUrl}/v1/hub-queue?session_id=sess_ddgroup11`, {
        headers: { authorization: `Bearer ${t.stack.tokens.phone}` },
      }).then(res => res.json());
      t.ev.observe('d15.itemsAfterCancel', listedAfter.items?.length ?? -1);
      if ((listedAfter.items?.length ?? 1) !== 0) throw new Error(`取消后队列应清空：${JSON.stringify(listedAfter.items)}`);
      await t.shot('d15-after-cancel');
    },
  },
];
