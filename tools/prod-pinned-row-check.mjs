// DEF-017 修复后置顶定时任务会话的完整可用性检查（只读，不发送）：
// 打开后等 20s，采集 composer 状态（发送/模型/添加上下文是否可用）与消息区渲染。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const TOKEN = process.argv[2];
const ROW_TEXT = process.argv[3] ?? '1104肥鱼运营';
const OUT = '.local/prod-pinned-row-check';
fs.mkdirSync(OUT, { recursive: true });
const report = { checks: [] };
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', e => report.checks.push({ pageerror: String(e).slice(0, 200) }));
  await page.goto(`https://zcode-bridge.ldx9706.cloud/#token=${TOKEN}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 60_000 });
  await page.locator('body').getByText(/正在加载设备/).waitFor({ state: 'detached', timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(500);
  await page.getByRole('listitem').or(page.getByRole('button')).filter({ hasText: /jylbnq89/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 60_000 });
  const row = page.getByText(ROW_TEXT, { exact: false }).first();
  await row.waitFor({ timeout: 60_000 });
  const t0 = Date.now();
  await row.tap();
  await page.mouse.move(0, 0);
  report.checks.push({ openMs: null });
  await page.getByRole('textbox').first().waitFor({ timeout: 90_000 });
  report.checks.push({ sessionOpenedMs: Date.now() - t0 });
  for (const sec of [5, 12, 20]) {
    await page.waitForTimeout(sec === 5 ? 5000 : sec === 12 ? 7000 : 8000);
    const state = await page.evaluate(() => {
      const btn = label => {
        const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || '').includes(label) || (x.textContent || '').trim() === label);
        return b ? { found: true, disabled: b.disabled } : { found: false };
      };
      const blurbs = [...document.querySelectorAll('[data-testid],[class*="message"],[class*="markdown"]')].length;
      return { send: btn('发送'), model: btn('选择模型'), attach: btn('添加上下文'), domNodes: blurbs,
        bodyHasRunBadge: document.body.innerText.includes('定时') || document.body.innerText.includes('自动化') };
    });
    report.checks.push({ atSec: sec, ...state });
  }
  await page.screenshot({ path: path.join(OUT, '01-after-20s.png') });
  fs.writeFileSync(path.join(OUT, '01-after-20s.a11y.yml'), String(await page.locator('body').ariaSnapshot().catch(() => '')));
  report.title = await page.getByRole('heading', { level: 1 }).first().innerText().catch(() => '');
  report.url = page.url();
} catch (error) { report.error = String(error?.message || error).slice(0, 300); } finally {
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  console.log(JSON.stringify(report, null, 1));
  await browser.close();
}
