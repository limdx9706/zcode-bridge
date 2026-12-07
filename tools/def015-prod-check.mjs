// DEF-015 生产验收（只读：只导航和读取，不发送任何消息，不产生模型回合）。
// 流程：私密链接 → 设备 → 首页 → 打开目标会话（消息数基线）→ reload → 回到同一会话 →
// 消息是否重新渲染；再开第二个 tab 进同一会话（共享订阅 + 强制快照路径）→ 是否渲染。
// 会话页空白（DEF-015）表现为：标题栏在、消息区 0 条、模型名缺失。
//
// 用法：ZCODE_PHONE_TOKEN=<手机令牌> node tools/def015-prod-check.mjs <标题正则>
// 令牌只从环境变量读（不进 argv、不打印）；截图落 .local/def015-prod-check/（含真实会话内容，仅本地）。
// 目标请用专用 QA 会话标题，不要用工作会话/监督会话。
// 刷新后的落点有三种（都是官方行为）：恢复到会话页 / 首页草稿视图 / 设备列表——脚本逐一识别并回到目标会话。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const TOKEN = process.env.ZCODE_PHONE_TOKEN;
if (!TOKEN || !process.argv[2]) { console.error('用法：ZCODE_PHONE_TOKEN=<手机令牌> node tools/def015-prod-check.mjs <标题正则>'); process.exit(2); }
const OUT = '.local/def015-prod-check';
fs.mkdirSync(OUT, { recursive: true });
const TITLE_RX = new RegExp(process.argv[2]);
const SITE = 'https://zcode-bridge.ldx9706.cloud/';

const report = { steps: [], console: [] };
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });

// 会话页"消息已渲染"的判据：消息区里的操作按钮（每条消息自带"复制"等）。空白视图 = 0。
const messageActions = page => page.getByRole('button', { name: /^复制$/ }).count();
/** 等消息数达到 min。返回 {count, ms, ok} */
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
/** 任务列表就绪 = "加载中"消失且出现列表项（桌面忙时列表要十几秒，给足余量）。 */
const waitTaskListReady = async page => {
  const t = Date.now();
  while (Date.now() - t < 120_000) {
    const loading = await page.getByText('加载中...', { exact: true }).count();
    const items = await page.getByRole('listitem').count();
    if (!loading && items > 0) return true;
    await page.waitForTimeout(1000);
  }
  return false;
};
/** 已连上设备后的落点识别与导航：进目标会话并等消息数达到 min。返回 {landing, ...waitMessages} */
const reachSession = async (page, min, label) => {
  const t0 = Date.now();
  const taskRow = page.getByText(TITLE_RX, { exact: false }).first();
  // 落点一：恢复到会话页（消息直接渲染）
  let result = await waitMessages(page, min, 15_000);
  if (result.ok) return { landing: `${label}:会话页（恢复上次视图）`, ...result };
  // 落点二：设备列表
  if (await page.getByRole('heading', { name: '选择电脑' }).count()) {
    const device = page.getByRole('listitem').getByRole('button', { name: /jylbnq89/ }).first();
    await device.tap();
    await page.mouse.move(0, 0);
    await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 60_000 });
    result = await waitMessages(page, min, 15_000);
    if (result.ok) return { landing: `${label}:设备列表→恢复会话页`, ...result };
  }
  // 落点三：首页草稿视图（手机布局下任务列表收在侧栏）——点左上角返回进入任务列表
  if (!(await page.getByText('任务列表', { exact: true }).count())) {
    const back = page.getByRole('button', { name: /返回任务首页|返回/ }).first();
    if (await back.count()) {
      await back.tap().catch(() => {});
      await page.mouse.move(0, 0);
    }
  }
  const listed = await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 60_000 }).then(() => true).catch(() => false);
  const ready = listed && await waitTaskListReady(page);
  if (ready) await expandUntil(page, taskRow);
  if (!(await taskRow.count())) return { landing: `${label}:任务列表未就绪（桌面忙）`, ...result, totalMs: Date.now() - t0 };
  await taskRow.tap();
  await page.mouse.move(0, 0);
  await page.getByRole('textbox').first().waitFor({ timeout: 60_000 });
  result = await waitMessages(page, min, 90_000);
  return { landing: `${label}:首页→重新进入会话`, ...result, totalMs: Date.now() - t0 };
};

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on('pageerror', e => report.console.push(`[pageerror] ${String(e).slice(0, 200)}`));
  const shot = (target, n) => target.screenshot({ path: path.join(OUT, `${n}.png`) }).catch(() => {});

  let t0 = Date.now();
  await page.goto(`${SITE}#token=${TOKEN}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 60_000 });
  await page.locator('body').getByText(/正在加载设备/).waitFor({ state: 'detached', timeout: 30_000 }).catch(() => {});
  await page.getByRole('listitem').getByRole('button', { name: /jylbnq89/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 60_000 });
  await waitTaskListReady(page);
  report.steps.push({ name: '登录→首页', ms: Date.now() - t0 });

  const row = page.getByText(TITLE_RX, { exact: false }).first();
  await expandUntil(page, row);
  await row.waitFor({ timeout: 60_000 });
  report.openedTarget = (await row.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 60);

  t0 = Date.now();
  await row.tap();
  await page.mouse.move(0, 0);
  await page.getByRole('textbox').first().waitFor({ timeout: 60_000 });
  report.steps.push({ name: '打开会话→输入框', ms: Date.now() - t0 });
  const before = await waitMessages(page, 1, 90_000);
  report.before = before;
  await shot(page, '01-before-reload');

  // reload：页面重新建连、重新订阅（DEF-015 触发点）
  t0 = Date.now();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '选择电脑' }).or(page.getByRole('textbox').first()).or(page.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 60_000 });
  report.steps.push({ name: 'reload→落点', ms: Date.now() - t0 });
  await shot(page, '02-after-reload-landing');
  const after = await reachSession(page, before.count, 'reload后');
  report.after = after;
  await shot(page, '03-after-reenter');
  report.verdict = before.count === 0 ? 'INCONCLUSIVE（基线会话无消息）'
    : after.ok ? `RENDERED（reload 后消息恢复渲染；落点 ${after.landing}）` : `BLANK（reload 后会话页空白；落点 ${after.landing}）`;

  // 第二个 tab 进同一会话：新页面加入已存在的共享订阅，初始状态来自强制快照（resync）
  const page2 = await context.newPage();
  page2.on('pageerror', e => report.console.push(`[pageerror:p2] ${String(e).slice(0, 200)}`));
  t0 = Date.now();
  await page2.goto(SITE, { waitUntil: 'domcontentloaded' });
  await page2.getByRole('heading', { name: '选择电脑' }).or(page2.getByRole('textbox').first()).or(page2.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 60_000 });
  const second = await reachSession(page2, before.count, '第二tab');
  report.secondTab = { ...second, sinceOpen: Date.now() - t0 };
  await shot(page2, '04-second-tab');
  // 原 tab 在第二个 tab 加入（强制快照）后仍完整
  report.firstTabAfterJoin = await messageActions(page);
  await page2.close();
} catch (error) {
  report.error = String(error?.stack || error).slice(0, 500);
} finally {
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  console.log(JSON.stringify(report, null, 1));
  await browser.close();
}
