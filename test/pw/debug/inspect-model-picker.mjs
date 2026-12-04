// 调试：读模型选择器（dialog「选择模型」）的组件 props，定位供应商被过滤的原因。需未压缩调试包。
import path from 'node:path';
import { createRequire } from 'node:module';
import { startControlledStack } from '../../fixtures/controlled-stack.mjs';
import { MOBILE, LOCAL } from '../harness.mjs';
import { inspectComponentProps } from './inspect-fiber.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const stack = await startControlledStack({ webDist: path.join(LOCAL, 'web-dist-debug') });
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
  await page.getByText('夹具任务一（置顶）', { exact: true }).first().tap();
  await page.getByRole('textbox').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1000);
  await page.getByRole('button', { name: /ake_code/ }).last().tap();
  await page.mouse.move(0, 0);
  const dialog = page.getByRole('dialog', { name: '选择模型' });
  await dialog.waitFor({ timeout: 10_000 });
  // 列出祖先链上每个函数组件的名称与 props 键，并展开含 provider/model 字样的数组长度
  const rows = await dialog.evaluate(el => {
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
    let fiber = el[key];
    const out = [];
    const describe = (v) => {
      if (Array.isArray(v)) return `Array(${v.length})${v.length && typeof v[0] === 'object' ? ' ' + JSON.stringify(v[0]).slice(0, 260) : ''}`;
      if (v && typeof v === 'object') { const keys = Object.keys(v); return `{${keys.slice(0, 14).join(',')}}`; }
      return typeof v === 'function' ? '[fn]' : String(v);
    };
    for (let depth = 0; fiber && depth < 70; depth += 1, fiber = fiber.return) {
      const type = fiber.type;
      if (typeof type !== 'function') continue;
      const name = type.displayName || type.name || '(anon)';
      const props = fiber.memoizedProps ?? {};
      const keys = Object.keys(props);
      const interesting = keys.filter(k => /provider|model|entitle|avail|select|option|group/i.test(k));
      out.push(`${name}: ${keys.length} keys${interesting.length ? ' | ' + interesting.map(k => `${k}=${describe(props[k])}`).join(' ; ') : ''}`);
    }
    return out;
  });
  for (const row of rows) console.log('FIBER', row.slice(0, 900));
} finally {
  await browser.close();
  await stack.stop();
}
