// 调试：新建任务流程里夹具台账与页面状态（C04 标题生成定位）。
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
  await page.goto(stack.pageUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input', { timeout: 20_000 });
  await page.fill('input', stack.tokens.phone);
  await page.getByRole('button', { name: /连接/ }).tap();
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: /夹具桌面/ }).first().tap();
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
  await page.waitForTimeout(1500);
  console.log('home body:', (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 300));
  await page.getByText('D 组任务甲', { exact: true }).first().tap();
  await page.getByRole('textbox').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1000);
  console.log('after open subscribes:', JSON.stringify(stack.state.subscriptionIdBySession));
  await page.keyboard.type('QA_D01 probe message');
  await page.getByRole('button', { name: '发送', exact: true }).tap();
  await page.mouse.move(0, 0);
  for (const ms of [2000, 5000, 10000]) {
    await page.waitForTimeout(ms === 2000 ? 2000 : ms - (ms === 5000 ? 2000 : 5000));
    console.log(`t+${ms}:`, 'subIdBySession=', JSON.stringify(stack.state.subscriptionIdBySession),
      '| msgs=', (stack.state.sessionMessages?.['sess_d-1'] ?? []).length,
      '| pageRunning=', await page.getByRole('button', { name: /停止生成/ }).count() > 0,
      '| body=', (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(-120));
  }
} finally {
  await browser.close();
  await stack.stop();
}
