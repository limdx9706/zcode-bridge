// 调试：跨工作区会话（fixture-project-b）打开后页面是否收到快照。
import { createRequire } from 'node:module';
import { startControlledStack } from '../../fixtures/controlled-stack.mjs';
import { MOBILE } from '../harness.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const stack = await startControlledStack({});
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const context = await browser.newContext(MOBILE);
  const page = await context.newPage();
  const console_ = [];
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console_.push(`[${m.type()}] ${m.text().slice(0, 400)}`); });
  await page.goto(stack.pageUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input', { timeout: 20_000 });
  await page.fill('input', stack.tokens.phone);
  await page.getByRole('button', { name: /连接/ }).tap();
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: /夹具桌面/ }).first().tap();
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
  await page.getByText('夹具任务三', { exact: true }).first().tap();
  await page.waitForTimeout(5000);
  console.log('body:', (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 300));
  console.log('frameLog:', JSON.stringify(stack.state.frameLog));
  console.log('sessionRows:', JSON.stringify(Object.fromEntries(Object.entries(stack.state.sessionRows ?? {}).map(([k, v]) => [k.slice(-12), v.length]))));
  console.log('subscribes:', JSON.stringify(stack.state.subscribes.filter(s => s.command === 'subscribeConversationV4').map(s => s.args?.sessionId)));
  const seen = new Set();
  for (const line of console_) { const k = line.slice(0, 100); if (seen.has(k) || /client\/configs|ERR_FAILED|createRoot/.test(line)) continue; seen.add(k); console.log('CONSOLE', line.replace(/\n/g, ' ').slice(0, 600)); }
} finally {
  await browser.close();
  await stack.stop();
}
