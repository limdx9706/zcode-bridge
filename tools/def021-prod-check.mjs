// 0.4.5 生产验收：DEF-021（上游断连后页面自动恢复）/ OBS-04（页面与 Codex 订阅并存）/ OBS-03（动作回执）。
//
// 用法：
//   ZCODE_PHONE_TOKEN=<手机令牌> ZCODE_CODEX_TOKEN=<codex 令牌> [ZCODE_ADMIN_TOKEN=<admin 令牌>] \
//   node tools/def021-prod-check.mjs --session <sess_id> [--send] [--drop]
//     --session <sess_id>  目标会话（必须是 QA 会话：标题以 QA_ 开头，或 id 记录在本脚本的 created.json 里）
//     --send               由手机页面在这个会话里发一条消息（模型必须是 ake_code，否则中止），发出后立刻经 Codex
//                          读同一会话（OBS-04：回合进行中并存），等回答在页面流式渲染完成
//     --drop               在服务器上切断 hub→中继的上游连接（socket-kill，模拟网络抖动），观察页面是否不点"重新连接"自动恢复
//     --codex-first        页面进入会话之前先经 Codex 读两次（页面后到：加入数据层建立的托管订阅）
//   会话已归档则先取消归档，结束后恢复归档。
// 令牌只从环境变量读（不进 argv、不打印）；截图与报告落 .local/def021-prod-check/（含真实会话内容，仅本地）。
// 会话身份一律按 id 跟踪：桌面会在回合后自动改写标题，标题只能用来在任务列表里找到那一行。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
const valueOf = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : ''; };
const SESSION_ID = valueOf('--session');
const PHONE = process.env.ZCODE_PHONE_TOKEN;
const CODEX = process.env.ZCODE_CODEX_TOKEN;
const ADMIN = process.env.ZCODE_ADMIN_TOKEN ?? '';
const SITE = 'https://zcode-bridge.ldx9706.cloud/';
const COUNT_TO = 1200; // 流式窗口：让回答足够长，Codex 读取能落在回合进行中
if (!PHONE || !CODEX || !SESSION_ID) {
  console.error('用法：ZCODE_PHONE_TOKEN=<手机令牌> ZCODE_CODEX_TOKEN=<codex 令牌> node tools/def021-prod-check.mjs --session <sess_id> [--send] [--drop]');
  process.exit(2);
}
const OUT = '.local/def021-prod-check';
fs.mkdirSync(OUT, { recursive: true });

const api = async (token, method, pathname, body) => fetch(SITE.replace(/\/$/, '') + pathname, {
  method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(200_000),
}).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
const ssh = command => execFileSync('ssh', ['tencent', command], { encoding: 'utf8', timeout: 30_000 }).trim();
/** 切断 hub 容器网络命名空间里所有到 443 的已建立连接（只有 hub→中继的上游连接）。 */
const dropUpstream = () => {
  const pid = ssh('docker inspect -f "{{.State.Pid}}" zcode-bridge-hub');
  const before = ssh(`sudo nsenter -t ${pid} -n ss -tnH state established "( dport = :https )" | wc -l`);
  ssh(`sudo nsenter -t ${pid} -n ss -K state established "( dport = :https )"`);
  return { pid, establishedBefore: Number(before) };
};

const report = { startedAt: new Date().toISOString(), steps: [], console: [] };
const launch = () => chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const newPage = async browser => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on('pageerror', e => report.console.push(`[pageerror] ${String(e).slice(0, 200)}`));
  page.on('close', () => report.console.push(`[page closed] ${new Date().toISOString()}`));
  return page;
};
const shot = (target, name) => target.screenshot({ path: path.join(OUT, `${name}.png`) }).catch(() => {});

// 会话页"消息已渲染"的判据：消息区里每条消息自带的"复制"按钮。空白视图 = 0。
const messageActions = page => page.getByRole('button', { name: /^复制$/ }).count();
const sendButton = page => page.getByRole('button', { name: '发送', exact: true }).count();
const waitMessages = async (page, min, timeout) => {
  const t = Date.now();
  let count = 0;
  while (Date.now() - t < timeout) {
    count = await messageActions(page);
    if (count >= min) return { count, ms: Date.now() - t, ok: true };
    await page.waitForTimeout(400);
  }
  return { count, ms: Date.now() - t, ok: false };
};
const expandUntil = async (page, row) => {
  for (let r = 0; r < 40 && !(await row.count()); r += 1) {
    const more = page.getByRole('button', { name: /显示更多/ }).first();
    if (!(await more.count())) break;
    await more.tap(); await page.mouse.move(0, 0); await page.waitForTimeout(250);
  }
};
const waitTaskListReady = async page => {
  const t = Date.now();
  while (Date.now() - t < 150_000) {
    const loading = await page.getByText('加载中...', { exact: true }).count();
    if (!loading && await page.getByRole('listitem').count() > 0) return true;
    await page.waitForTimeout(1000);
  }
  return false;
};
/** 落点三选一：恢复到会话页 / 设备列表 / 首页草稿。设备列表标题可能只闪一下就恢复上次视图，稳定 2.5s 再判。 */
const landed = async target => {
  await target.getByRole('heading', { name: '选择电脑' }).or(target.getByRole('textbox').first()).or(target.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 90_000 });
  await target.waitForTimeout(2500);
};
/** 登录到首页任务列表（落点可能是会话页 / 首页草稿 / 设备列表，逐一回到任务列表）。 */
const reachHome = async target => {
  if (await target.getByRole('heading', { name: '选择电脑' }).count()) {
    // 设备列表要向中继探测，桌面忙时可能二三十秒才出条目：等按钮可见再点
    const device = target.getByRole('listitem').getByRole('button', { name: /jylbnq89|lidongxindeMacBook/ }).first();
    await device.waitFor({ timeout: 120_000 });
    await target.waitForTimeout(600);
    await device.tap();
    await target.mouse.move(0, 0);
  } else if (await target.getByRole('textbox').count() && !(await target.getByText('任务列表', { exact: true }).count())) {
    const back = target.getByRole('button', { name: /返回任务首页|返回/ }).first();
    if (await back.count()) { await back.tap().catch(() => {}); await target.mouse.move(0, 0); }
  }
  await target.getByText('任务列表', { exact: true }).waitFor({ timeout: 90_000 });
  return waitTaskListReady(target);
};
const openRow = async (target, row) => {
  await expandUntil(target, row);
  await row.waitFor({ timeout: 60_000 });
  await row.tap();
  await target.mouse.move(0, 0);
  await target.getByRole('textbox').last().waitFor({ timeout: 60_000 });
};
const observeOf = async () => (ADMIN ? (await api(ADMIN, 'GET', '/v1/admin/observe')).body : null);
const subscriptionOf = async sessionId => {
  const found = ((await observeOf())?.subscriptions ?? []).find(s => s.topic.endsWith(sessionId));
  return found ? { upstreamSubscriptionId: found.upstreamSubscriptionId, refs: found.refs } : null;
};

const browser = await launch();
browser.on('disconnected', () => report.console.push(`[browser disconnected] ${new Date().toISOString()}`));
let page = null;
try {
  const status = await api(CODEX, 'GET', '/v1/status');
  report.hub = { version: status.body?.hub?.version, upstream: status.body?.upstream };
  if (!status.body?.upstream?.connected) throw new Error(`上游未连接（${status.body?.upstream?.error ?? 'unknown'}）：桌面远控未开启或设备离线，验收无法进行`);

  // ---- 目标会话（按 id）：守卫 = QA 标题，或 id 记录在本脚本先前运行留下的 created.json ----
  const created = (() => { try { return JSON.parse(fs.readFileSync(path.join(OUT, 'created.json'), 'utf8')); } catch { return []; } })();
  const list = await api(CODEX, 'GET', '/v1/sessions?limit=200');
  const row = (list.body?.sessions ?? []).find(session => session.sessionId === SESSION_ID);
  if (!row) throw new Error(`会话列表里没有 ${SESSION_ID}`);
  const guard = /^QA_/.test(row.title ?? '') || created.includes(SESSION_ID);
  if (!guard) throw new Error(`目标会话不是 QA 会话（标题不以 QA_ 开头，id 也不在 created.json）：拒绝使用`);
  report.session = { sessionId: SESSION_ID, title: String(row.title).slice(0, 60), archived: Boolean(row.archived) };
  const restoreArchived = Boolean(row.archived);
  if (row.archived) {
    const t = Date.now();
    const restored = await api(CODEX, 'POST', '/v1/sessions/archive', { session_ids: [SESSION_ID], archived: false });
    report.unarchive = { ms: Date.now() - t, status: restored.status, results: restored.body?.results };
    if (restored.body?.ok !== true) throw new Error(`取消归档未确认：${JSON.stringify(restored.body).slice(0, 300)}`);
  }
  const rowLocator = target => target.getByText(row.title ?? '', { exact: false }).first();

  // ---- 页面：登录 → 首页 → 进入目标会话 ----
  page = await newPage(browser);
  let t0 = Date.now();
  await page.goto(`${SITE}#token=${PHONE}`, { waitUntil: 'domcontentloaded' });
  await landed(page);
  if (!(await reachHome(page))) throw new Error('首页任务列表未就绪（桌面忙）');
  report.steps.push({ name: '登录→首页任务列表', ms: Date.now() - t0 });

  // ---- Codex 先到（--codex-first）：页面进入会话之前先让 Codex 读两次——页面后到，加入数据层的托管订阅 ----
  if (flag('--codex-first')) {
    const first = [];
    for (let i = 0; i < 2; i += 1) {
      const read = await api(CODEX, 'POST', `/v1/sessions/${SESSION_ID}/state`);
      first.push({ status: read.status, ok: read.body?.ok, error: read.body?.error });
    }
    report.codexFirst = { reads: first, subscriptionBeforePage: await subscriptionOf(SESSION_ID) };
  }

  t0 = Date.now();
  await openRow(page, rowLocator(page));
  report.steps.push({ name: '打开会话→输入框', ms: Date.now() - t0 });
  const baseline = await waitMessages(page, 1, 90_000);
  report.baseline = baseline;
  if (flag('--codex-first')) report.subscriptionAfterPage = await subscriptionOf(SESSION_ID);

  // ---- 回合中并存（--send）：页面自己发消息 → 立刻经 Codex 读同一会话 → 等页面流式渲染完成 ----
  if (flag('--send')) {
    const modelLabel = (await page.getByText(/ake_code/).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    report.turnModel = modelLabel;
    if (!/ake_code/.test(modelLabel)) throw new Error(`会话当前模型不是 ake_code（${modelLabel || '未读到模型标签'}），按约束中止发送`);
    const text = `QA_DEF021_045：请从 1 数到 ${COUNT_TO}，每行一个数字，不要输出任何其他内容。`;
    await page.getByRole('textbox').last().tap();
    await page.mouse.move(0, 0);
    await page.keyboard.type(text, { delay: 10 });
    t0 = Date.now();
    await page.getByRole('button', { name: '发送', exact: true }).tap();
    await page.mouse.move(0, 0);
    const mid = await api(CODEX, 'POST', `/v1/sessions/${SESSION_ID}/state`);
    report.codexReadMidTurn = { sinceSendMs: Date.now() - t0, status: mid.status, ok: mid.body?.ok, phase: mid.body?.session?.phase, canStop: mid.body?.canStop };
    report.subscriptionMidTurn = await subscriptionOf(SESSION_ID);
    await shot(page, '01-mid-turn');
    // 回答流式渲染到完成：发送按钮重新出现（回合中被停止按钮顶替），消息动作按钮比基线多 2 条
    let sawRunning = mid.body?.canStop === true;
    let completeAt = null;
    let stable = 0;
    while (Date.now() - t0 < 300_000) {
      if ((await sendButton(page)) === 0) sawRunning = true;
      const messages = await messageActions(page);
      stable = sawRunning && messages >= baseline.count + 2 && (await sendButton(page)) > 0 ? stable + 1 : 0;
      if (stable >= 2) { completeAt = Date.now() - t0; break; }
      await page.waitForTimeout(700);
    }
    for (let i = 0; i < 10; i += 1) await page.mouse.wheel(0, 6000).catch(() => {});
    await page.waitForTimeout(800);
    const lastVisible = await page.getByRole('main').getByText(new RegExp(`(^|\\s)${COUNT_TO}(\\s|$)`)).first().isVisible().catch(() => false);
    report.turn = { model: modelLabel, sawRunning, completeAtMs: completeAt, lastNumberVisible: lastVisible, messages: await messageActions(page) };
    await shot(page, '02-turn-done');
    // 回合后标题可能被桌面改写：任务列表定位用的标题同步刷新
    const after = (await api(CODEX, 'GET', '/v1/sessions?limit=200')).body?.sessions?.find(session => session.sessionId === SESSION_ID);
    if (after?.title) row.title = after.title;
  }
  await shot(page, '03-baseline');

  // ---- OBS-04（只读）：页面停留期间 Codex 读同一会话 ×2；页面消息不丢；共用一条上游订阅 ----
  t0 = Date.now();
  const reads = [];
  for (let i = 0; i < 2; i += 1) {
    const read = await api(CODEX, 'POST', `/v1/sessions/${SESSION_ID}/state`);
    reads.push({ status: read.status, ok: read.body?.ok, error: read.body?.error });
  }
  await page.waitForTimeout(800);
  report.codexReads = { reads, ms: Date.now() - t0, pageMessagesAfter: await messageActions(page) };
  report.sharedSubscription = await subscriptionOf(SESSION_ID);

  // ---- 第二个页面进同一会话（独立浏览器实例，避免后台标签被挂起）：加入同一条托管订阅 ----
  const settled = await messageActions(page);
  const browser2 = await launch();
  browser2.on('disconnected', () => report.console.push(`[browser2 disconnected] ${new Date().toISOString()}`));
  let page2 = null;
  try {
    page2 = await newPage(browser2);
    t0 = Date.now();
    await page2.goto(`${SITE}#token=${PHONE}`, { waitUntil: 'domcontentloaded' });
    await landed(page2);
    await shot(page2, '04a-second-landing');
    const onTarget = (await page2.getByRole('textbox').count()) > 0 && (await rowLocator(page2).count()) > 0;
    if (!onTarget) {
      if (await page2.getByRole('textbox').count()) {
        const back = page2.getByRole('button', { name: /返回任务首页|返回/ }).first();
        if (await back.count()) { await back.tap().catch(() => {}); await page2.mouse.move(0, 0); }
      }
      if (!(await reachHome(page2))) throw new Error('第二页面：首页任务列表未就绪');
      await openRow(page2, rowLocator(page2));
    }
    const second = await waitMessages(page2, settled, 90_000);
    report.secondPage = { ...second, sinceOpen: Date.now() - t0 };
    report.firstPageAfterJoin = await messageActions(page);
    report.sharedWithTwoPages = await subscriptionOf(SESSION_ID);
    await shot(page2, '04-second-page');
  } catch (error) {
    if (page2 && !page2.isClosed()) await shot(page2, '04-second-page-failure');
    throw error;
  } finally {
    await browser2.close().catch(() => {});
  }
  await page.waitForTimeout(500);

  // ---- DEF-021：切断上游连接，页面应不点"重新连接"自动恢复 ----
  if (flag('--drop')) {
    // observe 里的 bridgeSessionId 截短成 8 位（取值只有 16 种），区分"新桥"用 openedAt
    const openedBefore = Math.max(0, ...((await observeOf())?.bridges ?? []).map(b => b.openedAt ?? 0));
    report.drop = dropUpstream();
    const timeline = [];
    t0 = Date.now();
    let recovered = null;
    let shotMid = false;
    while (Date.now() - t0 < 120_000) {
      const [textbox, messages, reconnect] = await Promise.all([
        page.getByRole('textbox').count(), messageActions(page), page.getByText('重新连接', { exact: false }).count(),
      ]);
      const snap = (await api(CODEX, 'GET', '/v1/status')).body?.upstream;
      const bridges = (await observeOf())?.bridges ?? [];
      const sample = { t: Date.now() - t0, textbox, messages, reconnect, upstream: snap?.phase, bridges: bridges.length, rebuilt: bridges.some(b => (b.openedAt ?? 0) > openedBefore) };
      const last = timeline[timeline.length - 1];
      if (!last || JSON.stringify({ ...sample, t: 0 }) !== JSON.stringify({ ...last, t: 0 })) timeline.push(sample);
      if (!shotMid && Date.now() - t0 > 1500) { await shot(page, '05-after-drop-1.5s'); shotMid = true; }
      // 恢复判据：上游重新连上 + hub 上出现新桥（页面已重建）+ 页面消息仍在、输入框可用
      if (snap?.connected && sample.rebuilt && messages >= settled && textbox > 0) { recovered = sample; break; }
      await page.waitForTimeout(500);
    }
    report.recovery = { recovered: Boolean(recovered), atMs: recovered?.t ?? null, timeline };
    await shot(page, '06-after-recovery');
    await page.waitForTimeout(1500);
    report.recovery.settledMessages = await messageActions(page);
    report.recovery.settledBridges = ((await observeOf())?.bridges ?? []).length;
  }

  // ---- 收尾：恢复归档状态 / 归档本脚本先前新建的 QA 会话（OBS-03：动作回执）----
  const cleanupIds = [];
  if (restoreArchived) cleanupIds.push(SESSION_ID);
  for (const id of created) {
    const known = (list.body?.sessions ?? []).find(session => session.sessionId === id);
    if (known && !known.archived && !cleanupIds.includes(id)) cleanupIds.push(id);
  }
  if (cleanupIds.length) {
    const t = Date.now();
    const archived = await api(CODEX, 'POST', '/v1/sessions/archive', { session_ids: cleanupIds, archived: true });
    report.archive = { ids: cleanupIds, ms: Date.now() - t, status: archived.status, ok: archived.body?.ok, results: archived.body?.results };
  }
  const okReads = report.codexReads.reads.every(read => read.ok) && report.codexReads.pageMessagesAfter >= settled;
  const refsOf = sub => sub?.refs ?? [];
  const okShared = refsOf(report.sharedSubscription).some(r => r.startsWith('codex-')) && refsOf(report.sharedSubscription).some(r => r.startsWith('page-'));
  const okSecond = report.secondPage.ok && report.firstPageAfterJoin >= settled;
  const okTurn = !flag('--send') || (report.turn.sawRunning && report.turn.completeAtMs !== null && report.codexReadMidTurn.ok);
  const okDrop = !flag('--drop') || report.recovery.recovered;
  report.verdict = `OBS-04 ${okReads && okSecond ? 'PASS' : 'FAIL'}（Codex 读同一会话 ${report.codexReads.reads.filter(r => r.ok).length}/2，页面消息 ${report.codexReads.pageMessagesAfter}≥${settled}；共用一条上游订阅 ${okShared ? '是' : '否'}；第二页面 ${report.secondPage.ok ? '渲染' : '未渲染'}）`
    + `${flag('--send') ? `；回合中并存 ${okTurn ? 'PASS' : 'FAIL'}（Codex 读 ${report.codexReadMidTurn.ok ? '成功' : '失败'}${report.codexReadMidTurn.canStop ? '、回合进行中' : '、回合已结束'}；页面流式渲染${report.turn.completeAtMs !== null ? `完成 @${report.turn.completeAtMs}ms` : '未完成'}）` : ''}`
    + `${flag('--drop') ? `；DEF-021 ${okDrop ? 'PASS' : 'FAIL'}（断连后 ${report.recovery.atMs ?? '>120000'}ms 自动恢复）` : ''}`;
} catch (error) {
  report.error = String(error?.stack || error).slice(0, 700);
  try { for (const [index, target] of browser.contexts().flatMap(c => c.pages()).entries()) await target.screenshot({ path: path.join(OUT, `99-failure-${index}.png`) }); } catch { /* 现场采集失败不影响结论 */ }
} finally {
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  console.log(JSON.stringify({ ...report, recovery: report.recovery ? { ...report.recovery, timeline: undefined } : undefined }, null, 1));
  if (report.recovery?.timeline) console.log('timeline', JSON.stringify(report.recovery.timeline));
  await browser.close().catch(() => {});
}
