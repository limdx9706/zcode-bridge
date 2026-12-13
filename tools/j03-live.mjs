// J03 真实终端：打开终端，输入无副作用命令（echo），切任务再返回，验证输出与绑定。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const RUN_ID = fs.readFileSync('.local/mobile-native/current-run-id.txt', 'utf8').trim();
const env = JSON.parse(fs.readFileSync(`.local/mobile-native/${RUN_ID}/candidate-hub/env.json`, 'utf8'));
const OUT = `.local/mobile-native/${RUN_ID}/PW-J03/attempt-live`;
fs.mkdirSync(OUT, { recursive: true });
const report = { steps: [], console: [] };
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', e => report.console.push(`[pageerror] ${String(e).slice(0, 200)}`));
  const shot = async n => page.screenshot({ path: path.join(OUT, `${n}.png`) });
  const a11y = async n => fs.writeFileSync(path.join(OUT, `${n}.a11y.yml`), String(await page.locator('body').ariaSnapshot().catch(() => '')));
  await page.goto('http://127.0.0.1:18791/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input', { timeout: 20_000 });
  await page.fill('input', env.ZCODE_HUB_PHONE_TOKEN);
  await page.getByRole('button', { name: /连接/ }).tap();
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
  await page.getByRole('listitem').getByRole('button', { name: /jylbnq89/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 60_000 });
  report.steps.push('home');
  // 打开真实会话——只允许专用 QA 会话（约束：真实模型回合只用精确 ake 模型+专用 QA 会话）。
  // 2026-12-05 曾误以监督会话「继续执行 sess_c93f6c07 会话」为入口/返回目标（仅打开与返回，
  // 未发消息、未产生模型回合），已根治：目标默认 QA_ 前缀、可经 argv 覆盖，硬性拒绝监督/执行标题。
  const TARGET_QUERY = process.argv[2] ?? 'QA_J03_live';
  if (/继续执行|监督/.test(TARGET_QUERY)) throw new Error('禁止把监督/执行会话作为测试目标');
  await page.getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first().waitFor({ timeout: 30_000 });
  const targetRow = page.getByText(TARGET_QUERY, { exact: false }).first();
  await targetRow.waitFor({ timeout: 20_000 });
  await targetRow.tap();
  await page.waitForTimeout(8000);
  report.steps.push('session-open');
  // 确认在会话页（有返回任务首页按钮），展开侧边面板
  await page.getByRole('button', { name: /返回任务首页/ }).waitFor({ timeout: 20_000 });
  const panelBtn = page.getByRole('button', { name: /展开侧边面板/ });
  await panelBtn.waitFor({ timeout: 15_000 });
  await panelBtn.tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(2500);
  await shot('02-panel');
  await a11y('02-panel');
  // 终端入口（新标签页面板里的「终端 运行命令和查看输出。」按钮）
  const terminalBtn = page.getByRole('button', { name: /终端 运行命令和查看输出/ }).first();
  const hasTerminal = await terminalBtn.count();
  report.terminalEntry = hasTerminal > 0;
  if (hasTerminal) {
    await terminalBtn.tap();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(4000);
    await shot('03-terminal-open');
    await a11y('03-terminal-open');
    // 输入无副作用命令
    const termInput = page.getByRole('textbox').last();
    if (await termInput.count()) {
      await termInput.tap();
      await page.keyboard.type('echo J03_LIVE_OK');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(3000);
      await shot('04-after-echo');
      const body = await page.locator('body').innerText();
      report.echoVisible = body.includes('J03_LIVE_OK');
    }
    // 切任务再返回（同一任务）
    await page.getByRole('button', { name: /返回任务首页/ }).first().tap();
    await page.mouse.move(0, 0);
    await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 30_000 });
    const back = page.getByText(TARGET_QUERY, { exact: false }).first();
    await back.waitFor({ timeout: 20_000 });
    await back.tap();
    await page.waitForTimeout(8000);
    await shot('05-back-to-task');
    report.steps.push('reentered');
    report.echoVisible = (await page.locator('body').innerText().catch(() => '')).includes('J03_LIVE_OK');
    // 显式关闭终端（若有关闭入口）
    const closeBtn = page.getByRole('button', { name: /关闭.*终端|终端.*关闭/ }).first();
    if (await closeBtn.count()) { await closeBtn.tap(); await page.mouse.move(0, 0); report.closed = true; }
  } else {
    report.terminalEntry = false;
    report.note = '当前构建终端入口不可见（以 a11y 为准）';
  }
} catch (error) {
  report.error = String(error?.message || error).slice(0, 250);
} finally {
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  await browser.close();
  console.log(JSON.stringify(report, null, 1));
}
