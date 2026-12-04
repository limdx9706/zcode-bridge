// 调试：C06 归档确认 + C07 末项打开，逐步落盘页面状态（每步 a11y 截断打印关键行）。
import { createRequire } from 'node:module';
import { startControlledStack } from '../../fixtures/controlled-stack.mjs';
import { createFixtureChannels } from '../../fixtures/fixture-services.mjs';
import { MOBILE } from '../harness.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const step = process.env.PW_STEP || 'c06';
const longChannels = ({ state }) => createFixtureChannels({ state, overrides: {
  projects: [
    { id: 'proj-empty', name: '空项目', roots: ['/tmp/proj-empty'] },
    { id: 'proj-long', name: '长列表项目', roots: ['/tmp/proj-long'] },
  ],
  tasks: Array.from({ length: 40 }, (_, index) => ({ taskId: `sess_long-${String(index + 1).padStart(2, '0')}`, title: `长列表任务 ${String(index + 1).padStart(2, '0')}`, workspacePath: '/tmp/proj-long', pinned: false, updatedAt: Date.now() - index * 1000 })),
} });
const stack = await startControlledStack(step === 'c06' ? {} : { channelsFactory: longChannels });
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const key = async page => {
  const body = await page.locator('body').innerText();
  return body.replace(/\s+/g, ' ').slice(0, 260);
};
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
  if (step === 'c06') {
    await page.getByText('夹具任务一（置顶）', { exact: true }).first().tap();
    await page.getByRole('textbox').waitFor({ timeout: 30_000 });
    await page.getByRole('button', { name: '更多', exact: true }).tap();
    await page.getByRole('menuitem', { name: '取消置顶任务' }).tap();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(1200);
    await page.getByRole('button', { name: /返回任务首页/ }).tap();
    await page.mouse.move(0, 0);
    await page.getByText('夹具任务一（置顶）', { exact: true }).waitFor({ timeout: 20_000 });
    console.log('before archive:', await key(page));
    const row = page.getByRole('listitem').filter({ hasText: '夹具任务一' }).first();
    await row.getByRole('button', { name: '归档任务' }).tap();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(600);
    console.log('确认按钮 count =', await page.getByRole('button', { name: '确认', exact: true }).count());
    await page.getByRole('button', { name: '确认', exact: true }).tap();
    await page.mouse.move(0, 0);
    for (const ms of [1000, 2000, 4000]) {
      await page.waitForTimeout(ms === 1000 ? 1000 : ms - 1000);
      const titleCount = await page.getByText('夹具任务一（置顶）', { exact: true }).count();
      const facts = [...stack.state.mutations ?? [], ...stack.state.taskMutations ?? []];
      console.log(`t+${ms}: title=${titleCount} mutations=${JSON.stringify(facts)}`);
    }
  } else {
    // 逐页展开到 40；每轮后试点当时列表末行，定位失效从第几轮开始
    for (let round = 0; round < 20 && !(await page.getByText('长列表任务 40', { exact: true }).count()); round += 1) {
      await page.getByRole('button', { name: /显示更多/ }).first().tap();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(500);
      const marker = `长列表任务 ${String((round + 1) * 5).padStart(2, '0')}`;
      const candidate = page.getByText(marker, { exact: true }).first();
      if (await candidate.count()) {
        await candidate.tap();
        await page.waitForTimeout(1800);
        const entered = await page.getByRole('heading', { level: 1, name: marker }).count();
        console.log(`round ${round + 1}: tap ${marker} → entered=${entered}`);
        if (entered) {
          await page.getByRole('button', { name: /返回任务首页/ }).first().tap();
          await page.mouse.move(0, 0);
          await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 20_000 });
          for (let back = 0; back < round + 1; back += 1) {
            const more = page.getByRole('button', { name: /显示更多/ }).first();
            if (!(await more.count())) break;
            await more.tap();
            await page.mouse.move(0, 0);
            await page.waitForTimeout(350);
          }
        }
      }
    }
    const title = page.getByText('长列表任务 40', { exact: true }).first();
    await title.scrollIntoViewIfNeeded();
    const box = await title.boundingBox();
    console.log('box:', JSON.stringify(box));
    await title.tap();
    // 不 mouse.move：官方行点击响应 pointerup 序列，立即移开指针可能打断
    await page.waitForTimeout(2500);
    console.log('after tap (no move) heading?', await page.getByRole('heading', { level: 1, name: '长列表任务 40' }).count());
    console.log('after tap heading?', await page.getByRole('heading', { level: 1, name: '长列表任务 40' }).count(), '| body:', await key(page));
    if (!(await page.getByRole('heading', { level: 1, name: '长列表任务 40' }).count())) {
      const box2 = await title.boundingBox();
      await page.touchscreen.tap(box2.x + 40, box2.y + 10);
      await page.mouse.move(0, 0);
      await page.waitForTimeout(2500);
      console.log('after touchscreen.tap heading?', await page.getByRole('heading', { level: 1, name: '长列表任务 40' }).count(), '| body:', await key(page));
    }
    if (!(await page.getByRole('heading', { level: 1, name: '长列表任务 40' }).count())) {
      // 取证：任务行命中链上的 inert / pointer-events / 遮罩
      const probe = await page.evaluate(() => {
        const find = [...document.querySelectorAll('p,span,div')].filter(el => el.textContent?.trim() === '长列表任务 40' && el.children.length === 0).at(-1);
        if (!find) return { found: false };
        const chain = [];
        let el = find;
        while (el && el !== document.body) {
          const cs = getComputedStyle(el);
          chain.push({
            tag: el.tagName, cls: String(el.className).slice(0, 80),
            pointerEvents: cs.pointerEvents, inert: el.inert === true,
            ariaHidden: el.getAttribute('aria-hidden'),
          });
          el = el.parentElement;
        }
        const top = document.elementFromPoint(find.getBoundingClientRect().x + 10, find.getBoundingClientRect().y + 8);
        return { found: true, top: top ? `${top.tagName}.${String(top.className).slice(0, 60)}` : null, sameAsTarget: top === find || find.contains(top), chain };
      });
      console.log('PROBE', JSON.stringify(probe, null, 1).slice(0, 3000));
  // 分页假说取证：展开多轮后"已置顶"区是否还在？项目分组是否还显示？
  const structure = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      hasPinned: text.includes('已置顶'),
      hasTaskA: text.includes('夹具任务一（置顶）'),
      hasProjectA: text.includes('夹具项目A'),
      hasProjectB: text.includes('夹具项目B'),
      hasTask2: text.includes('夹具任务二'),
      longListCount: (text.match(/长列表任务 \d+/g) ?? []).length,
    };
  });
  console.log('STRUCTURE', JSON.stringify(structure));
      // 命中链无拦截 + 短列表行也失效 → 疑点为全局状态（焦点/拖拽/最近一次 tap 的残留）。
      // 依次尝试：① Escape ② 点空白处 ③ 等待 2s
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
      await page.waitForTimeout(600);
      await page.getByText('夹具任务一（置顶）', { exact: true }).first().tap().catch(() => {});
      await page.mouse.move(0, 0);
      await page.waitForTimeout(2500);
      console.log('after Escape row enters chat?', await page.getByRole('textbox').count() > 0);
      if (!(await page.getByRole('textbox').count())) {
        // 深挖：row 元素的 React props（onClick 是否还在）+ 行上实际绑定的监听
        console.log('CURRENT BODY:', await key(page));
        const rowProbe = await page.evaluate(() => {
          const text = [...document.querySelectorAll('p')].filter(el => el.textContent?.trim() === '夹具任务一（置顶）').at(-1);
          if (!text) return { found: false };
          let el = text;
          const rowCandidates = [];
          while (el && el !== document.body) {
            const fiberKey = Object.keys(el).find(k => k.startsWith('__reactProps$'));
            const props = fiberKey ? el[fiberKey] : null;
            if (props && typeof props.onClick === 'function') rowCandidates.push({ tag: el.tagName, cls: String(el.className).slice(0, 70), hasOnClick: true });
            else if (fiberKey) rowCandidates.push({ tag: el.tagName, cls: String(el.className).slice(0, 70), hasOnClick: false, pointerEvents: getComputedStyle(el).pointerEvents });
            el = el.parentElement;
          }
          return { found: true, rowCandidates: rowCandidates.slice(0, 10) };
        });
        console.log('ROWPROBE', JSON.stringify(rowProbe, null, 1).slice(0, 2400));
      }
    }
  }
} finally {
  await browser.close();
  await stack.stop();
}
