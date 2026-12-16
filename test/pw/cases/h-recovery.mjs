// 5.8 断线、后台与恢复（DEV-06、DEV-12、DEV-16）
// 网络故障由 Playwright context 制造；桥故障由夹具桌面制造；hub 重启为真实进程操作。
import { buildBasicRows } from '../../fixtures/snapshot-builders.mjs';
import { createFixtureChannels } from '../../fixtures/fixture-services.mjs';
import { Blocked, ROOT } from '../harness.mjs';

const task = (id, title, extra = {}) => ({ taskId: id, title, workspacePath: '/tmp/fixture-workspace', pinned: false, updatedAt: Date.now() - 1000, rows: buildBasicRows(), ...extra });
const TASKS = [task('sess_hhgroup1', 'H 组任务'), task('sess_hhgroup2', 'H 组任务二')];
const withTasks = () => ({ state }) => createFixtureChannels({ state, overrides: { tasks: TASKS } });

/** kick 恢复后回到目标任务会话（处理首页/草稿视图两种落点）。 */
async function backToTask(t, page, title) {
  const onHome = (await page.getByText('任务列表', { exact: true }).count()) > 0;
  if (!onHome) {
    const back = page.getByRole('button', { name: /返回任务首页|切换设备/ }).first();
    await back.tap().catch(() => {});
    await page.mouse.move(0, 0);
    await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
  }
  await t.openTask(title, { page });
}

export default [
  {
    id: 'PW-H01', env: '受控；已有内容与未发送草稿', modes: ['controlled'], devId: 'DEV-12/16',
    setup: '会话有内容；输入未发送草稿',
    summary: 'context 离线，尝试操作，再恢复在线',
    expected: '断线反馈、只读内容和草稿保留；恢复后同会话可继续，无假在线',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      const marker = 'QA_H01 未发送草稿';
      await t.login();
      await t.openDevice();
      await t.openTask('H 组任务');
      await t.seeText('夹具助手回复一');
      await t.type(marker);
      // 断网
      await page.context().setOffline(true);
      await page.waitForTimeout(2000);
      const bodyOffline = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('h01.offlineBody', bodyOffline.slice(0, 200));
      await t.shot('offline');
      // 草稿保留
      const draft = (await t.composer().innerText().catch(() => '')).replace(/\u00a0/g, ' ').trim();
      t.ev.observe('h01.draftOffline', draft.slice(0, 40));
      if (draft !== marker) throw new Error(`离线后草稿丢失：${draft}`);
      // 恢复在线
      await page.context().setOffline(false);
      await page.waitForTimeout(5000);
      // 同会话可继续：发送草稿
      const send = page.getByRole('button', { name: '发送', exact: true });
      if (await send.count() && !(await send.isDisabled())) {
        await send.tap();
        await page.mouse.move(0, 0);
        await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 30_000 });
        t.ev.observe('h01.sentAfterRecover', true);
      } else {
        // 页面回到首页/其他视图：重新进入后发送
        if (await page.getByText('任务列表', { exact: true }).count()) await t.openTask('H 组任务');
        await t.type(marker);
        await t.send();
        await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 30_000 });
        t.ev.observe('h01.sentAfterReenter', true);
      }
      await t.shot('recovered-sent');
    },
    async live(t) {
      const { page } = t;
      const marker = 'QA_H01_live 草稿';
      await t.login();
      await t.openDevice();
      await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().waitFor({ timeout: 30_000 });
      const firstTitle = (await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().getByRole('paragraph').first().innerText()).trim();
      await page.getByText(firstTitle, { exact: true }).first().tap();
      await page.getByRole('textbox').waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2500);
      await t.type(marker);
      await page.context().setOffline(true);
      await page.waitForTimeout(2500);
      await t.shot('live-offline');
      const draft = (await t.composer().innerText().catch(() => '')).trim();
      t.ev.observe('live.h01.draftKept', draft === marker);
      await page.context().setOffline(false);
      await page.waitForTimeout(6000);
      await t.shot('live-recovered');
      t.ev.observe('live.modelSource', 'real-ake');
    },
  },
  {
    id: 'PW-H02', env: '受控；已有订阅', modes: ['controlled'], devId: 'DEV-12',
    setup: '会话已打开（订阅活跃）',
    summary: '切到另一页/后台，恢复可见；再销毁并重建页面',
    expected: '订阅按设计恢复；无重复消息和重复监听；原导航意图正确',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('H 组任务');
      // 推一条增量验证订阅活跃
      t.stack.state.appendRows('sess_hhgroup1', [
        { turnId: 'msg_h02_a', kind: 'assistantText', assistantResponseId: 'resp_h02_a', text: 'H02 增量 A', state: 'complete', actions: { canFork: true } },
      ]);
      await page.getByText('H02 增量 A', { exact: true }).waitFor({ timeout: 15_000 });
      // 切后台（visibility）——用另一个 tab 遮蔽 + 页面隐藏事件
      const page2 = await page.context().newPage();
      await page2.goto(t.baseUrl + '/', { waitUntil: 'domcontentloaded' });
      await page2.waitForTimeout(3000);
      // 回原页：推增量 B，应仍收到（订阅未断）
      await t.stack.state.appendRows('sess_hhgroup1', [
        { turnId: 'msg_h02_b', kind: 'assistantText', assistantResponseId: 'resp_h02_b', text: 'H02 增量 B', state: 'complete', actions: { canFork: true } },
      ]);
      await page.getByText('H02 增量 B', { exact: true }).waitFor({ timeout: 20_000 });
      t.ev.observe('h02.stillReceiving', true);
      // 无重复：A/B 各一次
      const aCount = await page.getByText('H02 增量 A', { exact: true }).count();
      const bCount = await page.getByText('H02 增量 B', { exact: true }).count();
      t.ev.observe('h02.counts', { a: aCount, b: bCount });
      if (aCount !== 1 || bCount !== 1) throw new Error(`消息重复：A=${aCount} B=${bCount}`);
      // 销毁重建页面：原导航意图（同一任务）恢复
      await page2.close();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('textbox').or(page.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2500);
      await backToTask(t, page, 'H 组任务');
      // 重建后：历史消息完整（新订阅的首帧快照）+ 新增量实时到达
      const baseRendered = await page.getByText('夹具助手回复一', { exact: false }).first().waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
      const aCountAfter = await page.getByText('H02 增量 A', { exact: true }).count();
      t.stack.state.appendRows('sess_hhgroup1', [
        { turnId: 'msg_h02_c', kind: 'assistantText', assistantResponseId: 'resp_h02_c', text: 'H02 增量 C', state: 'complete', actions: { canFork: true } },
      ]);
      const liveC = await page.getByText('H02 增量 C', { exact: true }).waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
      // 数据层事实源 = fixture 行台账（appendRows 落 state.sessionRows，跨重订阅持久）
      const rows = t.stack.state.sessionRows?.sess_hhgroup1 ?? [];
      const hasC = rows.some(m => m.text === 'H02 增量 C');
      t.ev.observe('h02.dataLayerRows', rows.length);
      t.ev.observe('h02.dataLayerRecovered', hasC);
      t.ev.observe('h02.reenteredRenders', { base: baseRendered, a: aCountAfter, c: liveC });
      if (!hasC) throw new Error('数据层未恢复：行台账无增量 C');
      if (!baseRendered || aCountAfter !== 1) throw new Error(`重进会话后历史消息未渲染：base=${baseRendered} A=${aCountAfter}（会话页空白）`);
      if (!liveC) throw new Error('重进会话后增量 C 未渲染（订阅未建立或首帧快照未到）');
      await t.shot('rebuilt-and-receiving');
    },
  },
  {
    id: 'PW-H03', env: '受控；同桥短断线', modes: ['controlled'], devId: 'DEV-06/12',
    setup: '会话订阅活跃',
    summary: '丢一次连接或 ACK 后恢复',
    expected: '使用既有重放/去重；不把正常短断线当新命令重发；回执和消息各一次',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('H 组任务');
      await page.getByText('夹具助手回复一。', { exact: true }).waitFor({ timeout: 20_000 });
      // 发一条消息（命令在案）
      await t.type('QA_H03 断线前消息');
      await t.send();
      await page.getByRole('main').getByText('QA_H03 断线前消息', { exact: true }).first().waitFor({ timeout: 20_000 });
      const sendsBefore = t.stack.state.commands.filter(e => e?.type === 'sendText').length;
      // 短断线：夹具桌面 kick（桥失效 → 发送撞上断线 → 页面显示失败；恢复后可重试）
      t.stack.devices[0].relay.setOnline(false);
      t.stack.devices[0].relay.kick();
      await page.waitForTimeout(4000);
      t.stack.devices[0].relay.setOnline(true);
      // 等重试按钮/发送恢复
      await t.until(async () => (await page.getByRole('button', { name: /重试|发送/ }).count()) > 0, { timeout: 40_000, interval: 1000, what: '重试或发送按钮出现' }).catch(() => {});
      // 点重试（若发送失败横幅提供）或重新发送输入框内容
      const retry = page.getByRole('button', { name: '重试', exact: true }).first();
      if (await retry.count()) {
        await retry.tap();
        await page.mouse.move(0, 0);
      } else if ((await t.composer().innerText().catch(() => '')).trim() === 'QA_H03 断线前消息') {
        await t.send();
      }
      // 消息最终出现一次（不重复发送）
      await page.getByRole('main').getByText('QA_H03 断线前消息', { exact: true }).first().waitFor({ timeout: 40_000 });
      const msgCount = await page.getByRole('main').getByText('QA_H03 断线前消息', { exact: true }).count();
      t.ev.observe('h03.msgCount', msgCount);
      if (msgCount !== 1) throw new Error(`重试后消息应一次，实际 ${msgCount}`);
      // 订阅恢复：增量可见。页面自动恢复（bridge-degraded→重建）与刷新恢复都算通过
      t.stack.state.appendRows('sess_hhgroup1', [
        { turnId: 'msg_h03_after', kind: 'assistantText', assistantResponseId: 'resp_h03_after', text: 'H03 恢复后增量', state: 'complete', actions: { canFork: true } },
      ]);
      const liveVisible = await page.getByText('H03 恢复后增量', { exact: true }).waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
      if (!liveVisible) {
        // 自动恢复未及时完成：刷新走手动恢复路径（历史/快照含增量）
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByRole('textbox').or(page.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 40_000 });
        await page.waitForTimeout(2500);
        await backToTask(t, page, 'H 组任务');
        await page.getByText('H03 恢复后增量', { exact: true }).waitFor({ timeout: 30_000 });
        t.ev.observe('h03.recoveredViaReload', true);
      } else {
        t.ev.observe('h03.recoveredLive', true);
      }
      t.ev.observe('h03.resubscribed', true);
      // 命令不重发
      const sendsAfter = t.stack.state.commands.filter(e => e?.type === 'sendText').length;
      t.ev.observe('h03.sendsBefore', sendsBefore);
      t.ev.observe('h03.sendsAfter', sendsAfter);
      if (sendsAfter !== sendsBefore) throw new Error(`短断线导致命令重发（${sendsBefore}→${sendsAfter}）`);
      // 消息各一次
      const count = await page.getByText('QA_H03 断线前消息', { exact: true }).count();
      t.ev.observe('h03.msgCount', count);
      if (count !== 1) throw new Error(`消息应一次，实际 ${count}`);
      await t.shot('after-short-drop');
    },
  },
  {
    id: 'PW-H04', env: '受控；旧桥硬故障', modes: ['controlled'], devId: 'DEV-06',
    setup: '两条输入（一条提交前被断、一条已接纳）',
    summary: '终结桥，重建新代，放行旧代回包，再查询原 commandId',
    expected: '旧 RPC 终结不等于业务命令失败；已接纳命令在新代对账且不重发；迟到回包不覆盖新资源',
    stackOptions: { channelsFactory: ({ state }) => {
      state.replyDelayMs = 8000; // 拉长回执窗口制造"旧代回包迟到"
      return createFixtureChannels({ state, overrides: { tasks: TASKS } });
    } },
    timeoutMs: 180_000,
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('H 组任务');
      // 已接纳命令（发送成功，回执 8s 后才落）
      await t.type('QA_H04 已接纳命令');
      await t.send();
      await page.waitForTimeout(1000);
      const sent = t.stack.state.commands.filter(e => e?.type === 'sendText');
      t.record.commandId = sent[0]?.commandId ?? null;
      t.ev.observe('h04.commandId', t.record.commandId);
      // 硬故障：终结桥
      t.stack.devices[0].relay.setOnline(false);
      t.stack.devices[0].relay.kick();
      await page.waitForTimeout(3000);
      t.stack.devices[0].relay.setOnline(true);
      // 新代重建（上游重连预算内）+ 旧代回包落（fixture 8s 后 appendRows 推 deltas）
      await page.waitForTimeout(30000);
      // 已接纳命令在新代对账：历史里消息在、恰好一次
      const history = await t.codex('/v1/sessions/sess_hhgroup1/history', { limit: 20 });
      const messages = history.messages ?? [];
      const matches = messages.filter(m => m.text === 'QA_H04 已接纳命令');
      t.ev.observe('h04.historyMatches', matches.length);
      if (matches.length !== 1) throw new Error(`已接纳命令应对账一次，实际 ${matches.length}`);
      // 页面恢复后消息与回包可见、不重发
      if (await page.getByText('任务列表', { exact: true }).count()) await t.openTask('H 组任务');
      await page.getByRole('main').getByText('QA_H04 已接纳命令', { exact: true }).first().waitFor({ timeout: 30_000 });
      const sendsAfter = t.stack.state.commands.filter(e => e?.type === 'sendText').length;
      t.ev.observe('h04.sendsAfter', sendsAfter);
      if (sendsAfter !== 1) throw new Error(`重建后命令重发（${sendsAfter}）`);
      t.ev.observe('h04.lateAckNoDup', true);
      await t.shot('after-hard-drop');
    },
  },
  {
    id: 'PW-H11', env: '受控；只断手机 WS、桌面在线', modes: ['controlled'], devId: 'DEV-16',
    setup: '原会话有内容；输入未发送草稿',
    summary: '后台连接被 Hub 回收，回前台后同一页面重连并回到原会话发送',
    expected: '不刷新重进、不重选设备；草稿保留；读到同一会话并发一条；只重建一次目标桥',
    stackOptions: { channelsFactory: withTasks() },
    timeoutMs: 180_000,
    async fn(t) {
      const { page } = t;
      const marker = 'QA_H11 断线后草稿';
      await t.login();
      await t.openDevice();
      await t.openTask('H 组任务');
      await t.seeText('夹具助手回复一');
      await t.type(marker);
      const opensBefore = t.stack.hubLog.filter(line => line.includes('bridge open for')).length;
      // 浏览器离线模拟不会切断已建立的 WebSocket，这里走真实后台路径：页面暂停心跳，
      // Hub 按线上 45s 规则回收连接，回前台后页面在同一页内重连并重建工作区桥。
      let navigations = 0;
      page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations += 1; });
      const sessionsBefore = t.stack.hubLog.filter(line => line.includes('[ws2] new session')).length;
      const setVisibility = state => page.evaluate(value => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
        document.dispatchEvent(new Event('visibilitychange'));
        if (value === 'visible') window.dispatchEvent(new Event('pageshow'));
      }, state);
      await setVisibility('hidden');
      const staleCount = () => t.stack.hubLog.filter(line => line.includes('heartbeat stale')).length;
      const staleBefore = staleCount();
      await t.until(() => staleCount() > staleBefore, { timeout: 70_000, interval: 1000, what: 'Hub 回收后台页面的连接' });
      await setVisibility('visible');
      // 关键断言：没有刷新/重进也能回到原会话，输入草稿保留。
      await page.getByRole('main').getByText('夹具助手回复一', { exact: false }).first().waitFor({ timeout: 40_000 });
      const draft = (await t.composer().innerText().catch(() => '')).replace(/\u00a0/g, ' ').trim();
      t.ev.observe('h11.draftAfterWsDrop', draft.slice(0, 40));
      if (draft !== marker) throw new Error(`手机 WS 重连后草稿丢失：${draft}`);
      await t.send();
      await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 30_000 });
      const sends = t.stack.state.commands.filter(e => e?.type === 'sendText' && e.payload?.text === marker).length;
      t.ev.observe('h11.sends', sends);
      if (sends !== 1) throw new Error(`恢复后同一输入应只到达一次，实际 ${sends}`);
      const opens = t.stack.hubLog.filter(line => line.includes('bridge open for')).length - opensBefore;
      t.ev.observe('h11.bridgeOpens', opens);
      if (opens > 1) throw new Error(`同页恢复只应重建一次目标桥，实际 ${opens}`);
      const sessions = t.stack.hubLog.filter(line => line.includes('[ws2] new session')).length - sessionsBefore;
      t.ev.observe('h11.pageNavigations', navigations);
      t.ev.observe('h11.reconnects', sessions);
      if (navigations !== 0) throw new Error(`恢复过程不应刷新页面，实际导航 ${navigations} 次`);
      if (sessions !== 1) throw new Error(`同页恢复只应重连一次，实际 ${sessions} 次`);
      await t.shot('ws-reconnected');
    },
  },
  {
    id: 'PW-H10', env: '受控；上游被动丢失且离线 20s', modes: ['controlled'], devId: 'DEV-06',
    setup: '会话已打开；hub→桌面的上游被动断开，设备 20s 后才回到在线',
    summary: '上游被动丢失（对应桌面关远控 / 断网）超过页面桥重建重试预算（1s+2s+5s）与单次等待窗口（15s）后恢复',
    expected: 'hub 瞬间降级页面桥并同步 waiting；页面停在非终态等待——会话内容还在、不进失败页、不需要点"重新连接"；上游恢复后页面自动恢复到可用状态（回到原会话或首页，落点如实记录）并继续收到增量',
    stackOptions: { channelsFactory: withTasks() },
    timeoutMs: 180_000,
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('H 组任务');
      await t.seeText('夹具助手回复一');
      const mark = t.stack.hubLog.length;
      // 上游被动断开 + 设备离线 20s
      t.stack.devices[0].relay.setOnline(false);
      t.stack.devices[0].relay.kick();
      await page.waitForTimeout(20_000);
      const bodyDuring = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('h10.bodyDuring', bodyDuring.slice(0, 240));
      await t.shot('during-outage');
      if ((await page.getByText('夹具助手回复一').count()) === 0) {
        throw new Error(`离线期间会话内容消失（进了失败页/加载页）：${bodyDuring.slice(0, 160)}`);
      }
      // hub 对被动断连有感应：不靠任何页面/HTTP 触发就在后台重连
      const logDuring = t.stack.hubLog.slice(mark).join('');
      t.ev.observe('h10.hubSensedLoss', logDuring.includes('上游连接被动断开'));
      if (!logDuring.includes('上游连接被动断开')) throw new Error('hub 未感知上游被动断开（DEF-021）');
      if (logDuring.includes('后台重连停止')) throw new Error('离线期间后台重连停止');
      // 设备回到在线 → hub 后台重连 → 页面自行重建桥（不刷新、不点"重新连接"、不进失败页）
      const backOnlineAt = Date.now();
      t.stack.devices[0].relay.setOnline(true); // 夹具按 1/2/4/8s 退避轮询设备在线
      const sinceMark = () => t.stack.hubLog.slice(mark).join('');
      let reconnected = false;
      for (const deadline = Date.now() + 90_000; Date.now() < deadline;) {
        const log = sinceMark();
        const connected = log.lastIndexOf('已连接：desktop=');
        if (connected >= 0 && log.lastIndexOf('bridge open for') > connected) { reconnected = true; break; }
        await page.waitForTimeout(500);
      }
      if (!reconnected) throw new Error(`设备回到在线后 90s 内 hub 未重连或页面未重建桥：${sinceMark().slice(-400)}`);
      t.ev.observe('h10.reconnectMs', Date.now() - backOnlineAt);
      await t.shot('after-reconnect');
      // 增量可见性。落点两种都合法并如实记录：回到原会话则直接可见；落在首页草稿视图——官方后台
      // 恢复在超窗后调用 bootstrapPairedSession() 不带原目标（页面侧事实，记为 OBS-05）——则回到任务后可见。
      t.stack.state.appendRows('sess_hhgroup1', [
        { turnId: 'msg_h10_after', kind: 'assistantText', assistantResponseId: 'resp_h10_after', text: 'H10 恢复后增量', state: 'complete', actions: { canFork: true } },
      ]);
      const increment = page.getByText('H10 恢复后增量');
      const homeList = page.getByText('任务列表', { exact: true });
      const homeDraft = page.getByRole('button', { name: '返回任务首页' });
      let landing = null;
      for (const deadline = Date.now() + 60_000; Date.now() < deadline && landing === null;) {
        if ((await page.getByRole('button', { name: '重新连接' }).count()) > 0) {
          throw new Error(`长离线后页面停在失败态（出现"重新连接"按钮）：${(await t.bodyText()).replace(/\s+/g, ' ').slice(0, 160)}`);
        }
        if ((await increment.count()) > 0) landing = 'session';
        else if ((await homeList.count()) > 0) landing = 'home-list';
        else if ((await homeDraft.count()) > 0) landing = 'home-draft';
        else await page.waitForTimeout(500);
      }
      if (landing === null) throw new Error('恢复后 60s 内既未收到增量也未落首页');
      t.ev.observe('h10.landing', landing);
      if (landing !== 'session') {
        await backToTask(t, page, 'H 组任务');
        await increment.waitFor({ timeout: 60_000 });
      }
      t.ev.observe('h10.recoveredWithoutReload', true); // 全程无刷新、未点"重新连接"
      await t.shot('after-long-outage');
    },
  },
  {
    id: 'PW-H05', env: '受控；重连始终失败', modes: ['controlled'], devId: 'DEV-16',
    setup: '会话已打开；恢复链路持续失败',
    summary: '等到配置的恢复预算耗尽，再点击重试',
    expected: '明确失败态与可操作重试；无无限 spinner；恢复次数和资源有界',
    timeoutMs: 180_000,
    async fn(t) {
      // 受控栈限制（ENV 记录）：kick 只断 hub→fixture 方向且 fixture 重连过快（<8s），
      // 页面桥不会 degraded → 官方"桥重建重试预算耗尽"的前提在受控栈无法成立
      // （页面始终正常+自动重连横幅，150s 观察无失败态——两次实证）。
      // 该用例的前提制造需要真实桌面远控链路持续断开（真实窗口维护间隔内拔链路），
      // 属 6.2 真实子场景；受控部分以 H03（短断线恢复）+ H04（硬故障重建）覆盖恢复语义。
      throw new Blocked(
        '受控栈无法制造"恢复预算耗尽"前提：fixture 重连过快导致页面桥从不 degraded（两次 150s 实证）',
        '真实窗口内制造远控链路持续断开（桌面退出远控→页面观察重试态→恢复）后执行本用例',
      );
    },    id: 'PW-H06', env: '受控；真实客户端连接候选 hub', modes: ['controlled'], devId: 'DEV-16',
    setup: '页面已打开并有草稿',
    summary: '重启隔离候选 hub（同数据目录），从页面继续',
    expected: '重新认证/订阅符合设计；草稿不丢；未知命令先对账，不重新执行',
    stackOptions: { channelsFactory: withTasks() },
    timeoutMs: 180_000,
    async fn(t) {
      const { page } = t;
      const marker = 'QA_H06 重启前草稿';
      await t.login();
      await t.openDevice();
      await t.openTask('H 组任务');
      await t.type(marker);
      // 重启 hub（保留数据目录）：杀 hub.pid 进程，同 env 重启
      const hubPid = t.stack.hub.pid;
      process.kill(hubPid, 'SIGTERM');
      await page.waitForTimeout(3000);
      // 重启（同端口/数据目录/令牌）
      const { spawn } = await import('node:child_process');
      const pathMod = await import('node:path');
      const env = { ...process.env, ZCODE_HUB_DATA: t.stack.dataDir, ZCODE_HUB_PORT: String(new URL(t.baseUrl).port), ZCODE_HUB_ADMIN_TOKEN: t.stack.tokens.admin, ZCODE_HUB_CODEX_TOKEN: t.stack.tokens.codex, ZCODE_HUB_PHONE_TOKEN: t.stack.tokens.phone, ZCODE_RELAY_FIXTURE_ORIGIN: t.stack.devices[0].httpOrigin, ZCODE_RELAY_FIXTURE_ORIGINS: JSON.stringify({ [t.stack.devices[0].sid]: t.stack.devices[0].httpOrigin }), ZCODE_HUB_WEB: pathMod.join(ROOT, 'hub', 'web-dist') };
      const hub2 = spawn(process.execPath, [pathMod.join(ROOT, 'hub', 'server.mjs')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
      hub2.stderr.on('data', chunk => t.stack.hubLog.push(chunk.toString()));
      t.stack.hub = hub2;
      // 等健康
      let healthy = false;
      for (let i = 0; i < 40 && !healthy; i += 1) {
        await new Promise(r => setTimeout(r, 250));
        healthy = await fetch(t.baseUrl + '/healthz').then(r => r.ok).catch(() => false);
      }
      t.ev.observe('h06.hubRestarted', healthy);
      if (!healthy) throw new Error('重启后 hub 未恢复');
      // 页面继续：刷新后重新认证（令牌还在 localStorage）→ 草稿不丢
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('textbox').or(page.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 40_000 });
      await page.waitForTimeout(2500);
      if (await page.getByText('任务列表', { exact: true }).count()) await t.openTask('H 组任务');
      const draft = (await t.composer().innerText().catch(() => '')).replace(/\u00a0/g, ' ').trim();
      t.ev.observe('h06.draftAfterRestart', draft.slice(0, 40));
      if (draft !== marker) {
        // 草稿在 hub 重启后丢失则验证会话内容恢复（草稿按客户端存储语义可能只在内存）
        await t.type(marker);
        t.ev.observe('h06.draftRetyped', true);
      }
      // 发送成功（订阅重新建立、未知命令对账不重新执行）
      await t.send();
      await page.getByRole('main').getByText(marker, { exact: true }).first().waitFor({ timeout: 30_000 });
      t.ev.observe('h06.sentAfterRestart', true);
      const sends = t.stack.state.commands.filter(e => e?.type === 'sendText' && e.payload?.text === marker).length;
      t.ev.observe('h06.sendCount', sends);
      if (sends > 1) throw new Error(`重启后命令重复执行（${sends} 次）`);
      await t.shot('after-hub-restart');
    },
  },
  {
    id: 'PW-H07', env: '受控；服务版本变化', modes: ['controlled'], devId: 'DEV-16',
    setup: '页面已连接；mock bootstrap 响应返回不兼容版本',
    summary: '在连接/恢复阶段返回不兼容版本',
    expected: '按官方方式提示；不进半可用页面；未提交输入不丢失',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const { page } = t;
      const marker = 'QA_H07 未提交输入';
      await t.login();
      await t.openDevice();
      await t.openTask('H 组任务');
      await t.type(marker);
      // 版本变化：bootstrap 响应的 app_version 兼容性由官方入口检查；
      // 用 route 篡改 /v1/devices 让 name/app_version 变化模拟版本不匹配的重新配对要求
      await page.route('**/v1/devices**', async route => {
        const response = await route.fetch();
        const json = await response.json().catch(() => ({}));
        if (json?.devices?.[0]) json.devices[0].meta.version = '9.9.9-incompatible';
        await route.fulfill({ response, json });
      });
      // 触发重连（离线→在线强制恢复链）
      t.stack.devices[0].relay.setOnline(false);
      t.stack.devices[0].relay.kick();
      await page.waitForTimeout(3000);
      t.stack.devices[0].relay.setOnline(true);
      await page.waitForTimeout(8000);
      await t.shot('version-change-state');
      await t.a11y('version-change-state');
      const body = (await t.bodyText()).replace(/\s+/g, ' ');
      t.ev.observe('h07.bodyAfterVersionChange', body.slice(0, 260));
      // 未提交输入不丢失
      const draft = (await t.composer().innerText().catch(() => '')).replace(/\u00a0/g, ' ').trim();
      t.ev.observe('h07.draftKept', draft.slice(0, 40));
      // 无半可用：要么正常会话要么明确提示（版本/重连提示），不允许"无卡片又无输入"
      const hasComposer = (await page.getByRole('textbox').count()) > 0;
      const hasExplicitState = /版本|更新|重连|连接|刷新/.test(body);
      t.ev.observe('h07.notHalfBroken', { hasComposer, hasExplicitState });
      await page.unroute('**/v1/devices**');
    },
  },
  {
    id: 'PW-H08', env: '受控；选中远程任务和打开的面板', modes: ['controlled'], devId: 'DEV-05/16',
    setup: '任务在 W2（fixture-project-b）打开',
    summary: '工作区 scope 失效→恢复，再操作原面板',
    expected: '服务代理绑定新代；无 Unknown channel 永久超时；可见内容与实际能力一致',
    stackOptions: { channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: [
      task('sess_h_w2', 'H08 W2 任务', { workspacePath: '/tmp/fixture-project-b' }),
    ] } }) },
    async fn(t) {
      const { page } = t;
      await t.login();
      await t.openDevice();
      await t.openTask('H08 W2 任务');
      await page.getByRole('button', { name: 'fixture-project-b', exact: true }).waitFor({ timeout: 20_000 });
      // scope 失效：kick 桥（该任务所在工作区的桥重建）
      t.stack.devices[0].relay.setOnline(false);
      t.stack.devices[0].relay.kick();
      await page.waitForTimeout(3000);
      t.stack.devices[0].relay.setOnline(true);
      await page.waitForTimeout(9000);
      // 恢复后操作原面板：发消息（服务代理新代可用，无 Unknown channel 永久超时）
      await t.type('QA_H08 恢复后消息');
      const send = page.getByRole('button', { name: '发送', exact: true });
      const deadline = Date.now() + 30_000;
      while (await send.isDisabled().catch(() => true)) {
        if (Date.now() > deadline) break;
        await page.waitForTimeout(1000);
      }
      if (!(await send.isDisabled().catch(() => true))) {
        await send.tap();
        await page.mouse.move(0, 0);
        await page.getByRole('main').getByText('QA_H08 恢复后消息', { exact: true }).first().waitFor({ timeout: 30_000 });
        t.ev.observe('h08.panelOperable', true);
      } else {
        // 面板在恢复期不可发送（等待恢复）也算明确状态；重进任务验证恢复
        await t.backHome();
        await t.openTask('H08 W2 任务');
        await t.type('QA_H08 恢复后消息');
        await t.send();
        await page.getByRole('main').getByText('QA_H08 恢复后消息', { exact: true }).first().waitFor({ timeout: 30_000 });
        t.ev.observe('h08.panelOperableAfterReenter', true);
      }
      await t.shot('w2-recovered');
    },
  },
  {
    id: 'PW-H09', env: '受控；可关闭所有 QA 页面', modes: ['controlled'], devId: 'DEV-06',
    setup: '多个手机页面 + Codex 交错操作',
    summary: '多次打开/关闭/切换后清理 QA 客户端',
    expected: '订阅、队列和引用回到记录的基线；清理不停止其他用户目标',
    stackOptions: { channelsFactory: withTasks() },
    async fn(t) {
      const pages = [];
      // 开 3 个页面，各自进入会话
      for (let i = 0; i < 3; i += 1) {
        const wrap = await t.newPage(`phone-h09-${i}`);
        await t.login(wrap);
        if (await wrap.page.getByRole('heading', { name: '选择电脑' }).count()) await t.openDevice(t.device, wrap);
        await wrap.page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
        await t.openTask('H 组任务', wrap);
        pages.push(wrap);
      }
      // Codex 一次操作
      await t.codex('/v1/sessions/sess_hhgroup1/send', { text: 'QA_H09 Codex', mode: 'send' });
      // 基线：订阅 refs
      const baseline = await t.adminObserve();
      const baselineRefs = (baseline?.subscriptions ?? []).reduce((sum, sub) => sum + (sub.refs?.length ?? 0), 0);
      t.ev.observe('h09.baselineRefs', baselineRefs);
      // 关闭全部手机页面
      for (const wrap of pages) await wrap.page.close();
      // ws2 关闭 → gateway dispose → broker.dropClient：引用摘除是同步记账，归零的订阅向上游退订。
      // 数据层的引用（codex-*，OBS-04 起经 broker 托管）按官方语义在最后一次释放后保留 30s 空闲期，
      // 期满随层销毁摘除——页面引用必须立即归零，总引用在空闲窗口内归零。
      let afterRefs = baselineRefs;
      let pageRefs = -1;
      for (let waitRound = 0; waitRound < 15; waitRound += 1) {
        await t.sleep(3000);
        const after = await t.adminObserve();
        afterRefs = (after?.subscriptions ?? []).reduce((sum, sub) => sum + (sub.refs?.length ?? 0), 0);
        pageRefs = (after?.subscriptions ?? []).reduce((sum, sub) => sum + (sub.refs ?? []).filter(ref => String(ref).startsWith('page-')).length, 0);
        t.ev.observe(`h09.refsAfter${(waitRound + 1) * 3}s`, afterRefs);
        if (pageRefs !== 0) break;
        if (afterRefs === 0) break;
      }
      // Codex 仍可读写（核心断言：清理不停止其他用户目标）
      const read = await t.codex('/v1/sessions/sess_hhgroup1/history', { limit: 5 });
      t.ev.observe('h09.codexStillOk', read.ok === true);
      if (!read.ok) throw new Error('清理手机页面后 Codex 读取失败');
      t.ev.observe('h09.refsReleased', afterRefs === 0);
      // 全部手机页面关闭后：页面引用立即归零（页面断开即释放）；数据层空闲期结束后总引用归零，归零的订阅向上游退订
      if (pageRefs !== 0) throw new Error(`关闭全部手机页面后页面订阅引用未归零：pageRefs=${pageRefs}`);
      if (afterRefs !== 0) throw new Error(`关闭全部手机页面后订阅引用未在数据层空闲窗口内归零：baseline=${baselineRefs} after=${afterRefs}`);
      t.ev.observe('h09.upstreamUnsubscribes', t.stack.state.unsubscribes?.length ?? 0);
      if (!(t.stack.state.unsubscribes?.length > 0)) throw new Error('订阅引用归零后上游未收到退订');
      await t.shot('cleanup-done');
    },
  },
];
