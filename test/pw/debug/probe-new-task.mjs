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
  await page.getByRole('region', { name: '项目' }).getByRole('button', { name: '新建任务', exact: true }).first().tap();
  await page.getByRole('textbox').waitFor({ timeout: 30_000 });
  await page.keyboard.type('QA 新建任务调试消息');
  await page.getByRole('button', { name: '发送', exact: true }).tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(6000);
  console.log('commands:', JSON.stringify(stack.state.commands.filter(Boolean).map(c => ({ type: c.type, sessionId: c.sessionId }))));
  const allTasks = stack.state.allTasks ?? [];
  const created = allTasks.find(t => t.taskId?.startsWith('sess_') && t.taskId !== 'sess_fixture-a' && t.taskId !== 'sess_fixture-b' && t.taskId !== 'sess_fixture-c');
  console.log('created task:', created ? JSON.stringify({ id: created.taskId, title: created.title, titlePlaceholder: created.titlePlaceholder }) : '(无)');
  console.log('heading:', await page.getByRole('heading', { level: 1 }).allInnerTexts());
  console.log('data-title:', await page.getByTestId('v4-session-title').getAttribute('data-title').catch(() => '(无)'));
  // 回首页 → 重进
  await page.getByRole('button', { name: /返回任务首页/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 20_000 });
  await page.getByText('QA 新建任务调试消息', { exact: true }).first().tap();
  await page.waitForTimeout(4000);
  console.log('re-enter heading:', await page.getByRole('heading', { level: 1 }).allInnerTexts());
  console.log('re-enter data-title:', await page.getByTestId('v4-session-title').getAttribute('data-title').catch(() => '(无)'));
  console.log('re-enter body:', (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 200));
} finally {
  await browser.close();
  await stack.stop();
}
