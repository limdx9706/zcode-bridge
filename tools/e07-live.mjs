// E07 真实窗口：页面回答原生 pending（真实 ake 产生），再从 Codex 通道读取确认两端一致。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const RUN_ID = fs.readFileSync('.local/mobile-native/current-run-id.txt', 'utf8').trim();
const env = JSON.parse(fs.readFileSync(`.local/mobile-native/${RUN_ID}/candidate-hub/env.json`, 'utf8'));
const OUT = `.local/mobile-native/${RUN_ID}/PW-E07/attempt-live`;
fs.mkdirSync(OUT, { recursive: true });
const SESSION = process.argv[2] ?? 'sess_EAB5BE6C-C196-47D4-8378-0273EC1CABF4';

const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const report = { session: SESSION, steps: [], console: [] };
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on('pageerror', e => report.console.push(`[pageerror] ${String(e).slice(0, 200)}`));
  const shot = async name => page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const a11y = async name => fs.writeFileSync(path.join(OUT, `${name}.a11y.yml`), String(await page.locator('body').ariaSnapshot().catch(() => '')));

  await page.goto('http://127.0.0.1:18791/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input', { timeout: 20_000 });
  await page.fill('input', env.ZCODE_HUB_PHONE_TOKEN);
  await page.getByRole('button', { name: /连接/ }).tap();
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
  report.steps.push('login-ok');
  await shot('01-device-list');

  // 设备卡（真实桌面）
  await page.getByRole('listitem').getByRole('button', { name: /jylbnq89/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 60_000 });
  report.steps.push('home-ok');
  await shot('02-home');

  // 找 QA 会话（标题含 QA_E07_live）
  let target = page.getByText(/QA_E07_live/, { exact: false }).first();
  for (let round = 0; round < 10 && !(await target.count()); round += 1) {
    const more = page.getByRole('button', { name: /显示更多/ }).first();
    if (!(await more.count())) break;
    await more.tap();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
  }
  await target.waitFor({ timeout: 20_000 });
  await target.tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(5000);
  await shot('03-session-open');
  await a11y('03-session-open');

  // 交互卡片：AskUserQuestion（好/一般）
  const questionText = page.getByText(/今天状态如何/, { exact: false }).first();
  await questionText.waitFor({ timeout: 60_000 });
  report.steps.push('card-visible');
  await shot('04-interaction-card');
  await a11y('04-interaction-card');

  // 点"好"选项（官方卡片：按钮或 listbox option）
  const goodOption = page.getByRole('button', { name: '好', exact: true }).last();
  if (await goodOption.count()) await goodOption.tap();
  else await page.getByRole('option', { name: '好' }).last().tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(1000);
  await shot('05-option-selected');

  const confirm = page.getByRole('button', { name: '确认', exact: true }).last();
  if (await confirm.count() && !(await confirm.isDisabled().catch(() => false))) {
    await confirm.tap();
    await page.mouse.move(0, 0);
  }
  report.steps.push('answered');
  await page.waitForTimeout(4000);
  await shot('06-after-answer');
  await a11y('06-after-answer');
  report.answered = true;
} catch (error) {
  report.error = String(error?.message || error).slice(0, 300);
} finally {
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  await browser.close();
  console.log(JSON.stringify(report, null, 1));
}
