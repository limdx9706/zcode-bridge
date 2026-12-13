// 探索探针（非正式用例）：遍历首页/聊天页的可见入口，逐步转储 a11y，供编写正式用例时确定 locator。
// 用法：node test/pw/probe-explore.mjs [steps...]   （不带参数=全部）
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startControlledStack } from '../fixtures/controlled-stack.mjs';
import { MOBILE, LOCAL, currentRunId } from './harness.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const only = process.argv.slice(2);
const OUT = path.join(LOCAL, currentRunId(), 'probes', 'explore');
fs.mkdirSync(OUT, { recursive: true });
const stack = await startControlledStack(process.env.PW_DEBUG_WEB ? { webDist: path.join(LOCAL, 'web-dist-debug') } : {});
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
let n = 0;
const main = async () => {
  const context = await browser.newContext(MOBILE);
  const page = await context.newPage();
  const console_ = [];
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console_.push(`[${m.type()}] ${m.text().slice(0, 700)}`); });
  page.on('pageerror', e => console_.push(`[pageerror] ${String(e?.stack || e).slice(0, 900)}`));
  const dump = async name => {
    n += 1;
    const a11y = String(await page.locator('body').ariaSnapshot().catch(e => `ERR ${e.message}`));
    fs.writeFileSync(path.join(OUT, `${String(n).padStart(2, '0')}-${name}.a11y.yml`), a11y);
    await page.screenshot({ path: path.join(OUT, `${String(n).padStart(2, '0')}-${name}.png`) }).catch(() => {});
    console.log(`\n===== ${String(n).padStart(2, '0')}-${name} url=${page.url().replace(/\?.*$/, '?…')}`);
    console.log(a11y.split('\n').filter(l => !/命令面板|搜索并执行/.test(l)).slice(0, 70).join('\n'));
  };
  const tap = async (locator, label) => { await locator.first().tap(); await page.mouse.move(0, 0); await page.waitForTimeout(700); await dump(label); };
  const want = step => !only.length || only.includes(step);
  await page.goto(stack.pageUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input', { timeout: 20_000 });
  await page.fill('input', stack.tokens.phone);
  await page.getByRole('button', { name: /连接/ }).tap();
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: /夹具桌面/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
  await dump('home');
  try {
    if (want('filter')) { await tap(page.getByRole('button', { name: '筛选视图' }), 'home-filter'); await page.keyboard.press('Escape'); await page.mouse.move(0,0); await page.waitForTimeout(400); }
    if (want('search')) { await tap(page.getByRole('button', { name: '搜索', exact: true }), 'home-search'); if (await page.getByRole('searchbox').count()) { await page.getByRole('searchbox').first().fill('夹具任务三'); await page.waitForTimeout(600); await dump('home-search-typed'); await page.getByRole('searchbox').first().fill('不存在的任务xyz'); await page.waitForTimeout(600); await dump('home-search-nomatch'); } await page.keyboard.press('Escape'); await page.mouse.move(0,0); await page.waitForTimeout(400); }
    if (want('project-more')) { await tap(page.getByRole('button', { name: '更多', exact: true }).nth(0), 'home-project-more'); await page.keyboard.press('Escape'); await page.mouse.move(0,0); await page.waitForTimeout(400); }
    if (want('newproject')) { await tap(page.getByRole('button', { name: '新项目' }), 'home-new-project'); await page.keyboard.press('Escape'); await page.mouse.move(0,0); await page.waitForTimeout(400); }
    if (want('switch-device')) { await tap(page.getByRole('button', { name: /切换设备/ }), 'home-switch-device'); await page.keyboard.press('Escape'); await page.mouse.move(0,0); await page.waitForTimeout(400); }
    if (want('settings')) { await tap(page.getByRole('button', { name: '设置', exact: true }), 'home-settings'); }
    if (want('newtask')) { await tap(page.getByRole('group', { name: /新建任务/ }), 'home-new-task'); await page.keyboard.press('Escape'); await page.mouse.move(0,0); await page.waitForTimeout(400); }
    if (want('chat')) {
      await page.getByText('夹具任务一（置顶）', { exact: true }).first().tap(); await page.mouse.move(0, 0);
      await page.getByRole('textbox').waitFor({ timeout: 30_000 }); await page.waitForTimeout(800); await dump('chat');
      const chatTap = async (locator, label) => { try { await tap(locator, label); await page.keyboard.press('Escape'); await page.mouse.move(0,0); await page.waitForTimeout(500); } catch (e) { console.log('  (chat step fail)', label, String(e?.message || e).slice(0, 120)); } };
      await chatTap(page.getByRole('button', { name: '更多', exact: true }), 'chat-header-more');
      await chatTap(page.getByRole('button', { name: '选择主题' }), 'chat-theme');
      await chatTap(page.getByRole('button', { name: '展开侧边面板' }), 'chat-side-panel');
      await chatTap(page.getByRole('button', { name: '切换模式' }), 'chat-mode');
      await chatTap(page.getByRole('button', { name: /ake_code/ }), 'chat-model');
      await chatTap(page.getByRole('button', { name: '添加上下文' }), 'chat-add-context');
      await chatTap(page.getByRole('button', { name: /上下文已用/ }), 'chat-context');
    }
  } catch (e) { console.log('探索步骤失败:', String(e?.message || e).slice(0, 200)); await dump('explore-failure'); }
  const seen = new Set();
  for (const line of console_) { const k = line.slice(0, 120); if (seen.has(k) || /client\/configs|ERR_FAILED|createRoot/.test(line)) continue; seen.add(k); console.log('CONSOLE', line.replace(/\n/g, ' ⏎ ').slice(0, 900)); }
  console.log('UNHANDLED:', JSON.stringify([...new Set(stack.state.unhandled)]));
  await browser.close();
  await stack.stop();
};
try { await main(); } catch (e) { console.log('FATAL', String(e?.message || e).slice(0, 300)); await browser.close(); await stack.stop(); }
