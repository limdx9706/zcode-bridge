// 调试：注入交互后页面是否显示卡片（抓 console + 观察帧）。
import { createRequire } from 'node:module';
import { startControlledStack } from '../../fixtures/controlled-stack.mjs';
import { MOBILE } from '../harness.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const buildBasicRows = (await import('../../fixtures/snapshot-builders.mjs')).buildBasicRows;
const { createFixtureChannels } = await import('../../fixtures/fixture-services.mjs');
const task = (id, title, extra = {}) => ({ taskId: id, title, workspacePath: '/tmp/fixture-workspace', pinned: false, updatedAt: Date.now() - 1000, rows: buildBasicRows(), phase: 'running', liveStatus: 'running', ...extra });
const TASKS = [task('sess_eegroup1', 'E 组任务（问答）')];
const seeded = TASKS.map(item => ({ ...item, pendingInteractions: [{ interactionId: 'it-persist-1', kind: 'userInput', anchorRowId: null, createdAt: Date.now(), payload: { kind: 'userInput', prompt: 'QA_E06：持久问题', freeText: false, options: [{ optionId: 'p', label: '选项一' }, { optionId: 'q', label: '选项二' }] } }] }));
const stack = await startControlledStack({ channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: seeded } }) });
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const context = await browser.newContext(MOBILE);
  const page = await context.newPage();
  const console_ = [];
  page.on('console', m => console_.push(`[${m.type()}] ${m.text().slice(0, 300)}`));
  page.on('pageerror', e => console_.push(`[pageerror] ${String(e?.stack || e).slice(0, 500)}`));
  await page.goto(stack.pageUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input', { timeout: 20_000 });
  await page.fill('input', stack.tokens.phone);
  await page.getByRole('button', { name: /连接/ }).tap();
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: /夹具桌面/ }).first().tap();
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
  await page.waitForTimeout(2000);
  console.log('HOME:', (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 320));
  await page.getByText('E 组任务（持久 pending）', { exact: true }).first().tap();
  await page.getByRole('textbox').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  const delivered = console.log('openTask done; 页面等待'); // 已带 pending，无需注入
  /*stack.state.addInteraction('sess_eegroup1', {
    interactionId: 'it-probe-1', kind: 'userInput', anchorRowId: null, createdAt: Date.now(),
    payload: { kind: 'userInput', prompt: 'QA探针：选择', freeText: false, options: [{ optionId: 'a', label: '甲' }, { optionId: 'b', label: '乙' }] },
  });*/
  await page.waitForTimeout(3000);
  console.log('card visible?', await page.getByText('QA探针：选择', { exact: false }).count());
  // 点 option 后观察：确认按钮在哪、resolve 是否发出
  await page.getByRole('option', { name: /^甲/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(1200);
  console.log('after option tap: resolved?', JSON.stringify(stack.state.resolvedInteractions ?? []), '| confirm btn:', await page.getByRole('button', { name: '确认', exact: true }).count());
  const confirm = page.getByRole('button', { name: '确认', exact: true }).first();
  if (await confirm.count()) {
    const box = await confirm.boundingBox();
    console.log('confirm box:', JSON.stringify(box));
    await confirm.tap();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(2000);
    console.log('after confirm resolved:', JSON.stringify(stack.state.resolvedInteractions ?? []));
  }
  const a11y = await page.locator('body').ariaSnapshot();
  console.log('CARD A11Y:\n', a11y.split('\n').filter(l => /QA探针|甲|乙|button|textbox|确认|提交/i.test(l)).join('\n'));
  // permission 卡片同样注入一份到任务（另会话）
  await page.waitForTimeout(800);
  const a11yFull = await page.locator('body').ariaSnapshot();
  console.log('FULL TAIL:\n', a11yFull.split('\n').slice(-40).join('\n'));
  const seen = new Set();
  for (const line of console_) { const k = line.slice(0, 110); if (seen.has(k) || /client\/configs|ERR_FAILED|createRoot|Tooltip/.test(line)) continue; seen.add(k); console.log('CONSOLE', line.replace(/\n/g, ' ').slice(0, 600)); }
} finally {
  await browser.close();
  await stack.stop();
}
