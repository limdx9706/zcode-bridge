// DEF-015 生产验收（只读：只导航和读取，不发送任何消息，不产生模型回合）。
// 流程：私密链接 → 设备 → 首页 → 打开目标会话（消息数基线）→ reload → 回到同一会话 →
// 消息是否重新渲染；再开第二个 tab 进同一会话（共享订阅 + 强制快照路径）→ 是否渲染。
// 会话页空白（DEF-015）表现为：标题栏在、消息区 0 条、模型名缺失。
//
// 用法：ZCODE_PHONE_TOKEN=<手机令牌> node tools/def015-prod-check.mjs <标题正则>
// 令牌只从环境变量读（不进 argv、不打印）；截图落 .local/def015-prod-check/（含真实会话内容，仅本地）。
// 目标请用专用 QA 会话标题，不要用工作会话/监督会话。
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

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on('pageerror', e => report.console.push(`[pageerror] ${String(e).slice(0, 200)}`));
  const mark = (name, since) => { const ms = Date.now() - since; report.steps.push({ name, ms }); return ms; };
  const shot = (target, n) => target.screenshot({ path: path.join(OUT, `${n}.png`) }).catch(() => {});

  let t0 = Date.now();
  await page.goto(`https://zcode-bridge.ldx9706.cloud/#token=${TOKEN}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 60_000 });
  await page.locator('body').getByText(/正在加载设备/).waitFor({ state: 'detached', timeout: 30_000 }).catch(() => {});
  await page.getByRole('listitem').getByRole('button', { name: /jylbnq89/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 60_000 });
  mark('登录→首页', t0);

  const row = page.getByText(TITLE_RX, { exact: false }).first();
  await expandUntil(page, row);
  await row.waitFor({ timeout: 60_000 });
  report.openedTarget = (await row.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 60);

  t0 = Date.now();
  await row.tap();
  await page.mouse.move(0, 0);
  await page.getByRole('textbox').first().waitFor({ timeout: 60_000 });
  mark('打开会话→输入框', t0);
  const before = await waitMessages(page, 1, 30_000);
  report.before = before;
  await shot(page, '01-before-reload');

  // reload：页面重新建连、重新订阅（DEF-015 触发点）
  t0 = Date.now();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('textbox').first().waitFor({ timeout: 60_000 });
  mark('reload→输入框', t0);
  // 落点二选一：恢复到会话页（消息直接渲染）或首页（需重新进入）
  let after = await waitMessages(page, before.count, 12_000);
  report.landing = after.ok ? '会话页（恢复上次视图）' : '待判断';
  if (!after.ok) {
    const homeRow = page.getByText(TITLE_RX, { exact: false }).first();
    await expandUntil(page, homeRow);
    if (await homeRow.count()) {
      report.landing = '首页';
      await homeRow.tap();
      await page.mouse.move(0, 0);
      await page.getByRole('textbox').first().waitFor({ timeout: 60_000 });
      mark('重进会话→输入框', t0);
      after = await waitMessages(page, before.count, 30_000);
    } else {
      report.landing = '会话页（恢复上次视图）';
    }
  }
  report.after = after;
  await shot(page, '02-after-reload');
  report.verdict = before.count === 0 ? 'INCONCLUSIVE（基线会话无消息）'
    : after.ok ? 'RENDERED（reload 后消息恢复渲染）' : 'BLANK（reload 后会话页空白）';

  // 第二个 tab 进同一会话：新页面加入已存在的共享订阅，初始状态来自强制快照（resync）
  const page2 = await context.newPage();
  page2.on('pageerror', e => report.console.push(`[pageerror:p2] ${String(e).slice(0, 200)}`));
  t0 = Date.now();
  await page2.goto('https://zcode-bridge.ldx9706.cloud/', { waitUntil: 'domcontentloaded' });
  await page2.getByRole('textbox').first().waitFor({ timeout: 60_000 });
  let second = await waitMessages(page2, before.count, 12_000);
  if (!second.ok && (await page2.getByText(TITLE_RX, { exact: false }).first().count())) {
    await page2.getByText(TITLE_RX, { exact: false }).first().tap();
    await page2.mouse.move(0, 0);
    await page2.getByRole('textbox').first().waitFor({ timeout: 60_000 });
    second = await waitMessages(page2, before.count, 30_000);
  }
  report.secondTab = { ...second, msSinceOpen: Date.now() - t0 };
  await shot(page2, '03-second-tab');
  await page2.close();
  // 原 tab 在第二个 tab 加入（强制快照）后仍完整
  report.firstTabAfterJoin = await messageActions(page);
  await page.waitForTimeout(1500);
} catch (error) {
  report.error = String(error?.message || error).slice(0, 300);
} finally {
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  console.log(JSON.stringify(report, null, 1));
  await browser.close();
}
