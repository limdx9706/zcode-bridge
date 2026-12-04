// 调试：归档 → 归档管理页完整结构（找恢复入口的真实形态）。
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
  const dump = async name => {
    const a11y = String(await page.locator('body').ariaSnapshot());
    console.log(`\n===== ${name}\n${a11y.split('\n').filter(l => !/命令面板|搜索并执行/.test(l)).slice(0, 80).join('\n')}`);
  };
  await page.goto(stack.pageUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input', { timeout: 20_000 });
  await page.fill('input', stack.tokens.phone);
  await page.getByRole('button', { name: /连接/ }).tap();
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: /夹具桌面/ }).first().tap();
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
  await page.getByText('夹具任务一（置顶）', { exact: true }).first().tap();
  await page.getByRole('textbox').waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: '更多', exact: true }).tap();
  await page.getByRole('menuitem', { name: '取消置顶任务' }).tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /返回任务首页/ }).tap();
  await page.mouse.move(0, 0);
  await page.getByText('夹具任务一（置顶）', { exact: true }).waitFor({ timeout: 20_000 });
  await page.getByRole('listitem').filter({ hasText: '夹具任务一' }).first().getByRole('button', { name: '归档任务' }).tap();
  await page.mouse.move(0, 0);
  await page.getByRole('button', { name: '确认', exact: true }).tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(2000);
  console.log('mutations:', JSON.stringify([...stack.state.mutations ?? [], ...stack.state.taskMutations ?? []]));
  await page.getByRole('button', { name: '设置', exact: true }).tap();
  await page.getByRole('button', { name: '归档管理' }).tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(1500);
  await dump('archive-management');
  await page.getByRole('button', { name: /夹具项目A/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(1500);
  await dump('after-group-tap');
  await page.getByRole('button', { name: /夹具项目A的归档操作/ }).tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(1000);
  await dump('group-more-menu');
} finally {
  await browser.close();
  await stack.stop();
}
