// 生产链接真实浏览器体检（只读流程：私密链接→设备→首页→打开 QA 会话；不发消息）。
// 采集：导航时序、逐步耗时、资源瀑布（transferSize 判断 gzip）、console 错误。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const TOKEN = process.argv[2];
if (!TOKEN) { console.error('用法：node tools/prod-browser-check.mjs <phone-token>'); process.exit(1); }
const OUT = '.local/prod-browser-check';
fs.mkdirSync(OUT, { recursive: true });
const steps = [];
const report = { steps, console: [], netSummary: {} };
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on('pageerror', e => report.console.push(`[pageerror] ${String(e).slice(0, 200)}`));
  page.on('console', m => { if (m.type() === 'error') report.console.push(`[console.error] ${m.text().slice(0, 200)}`); });
  const shot = n => page.screenshot({ path: path.join(OUT, `${n}.png`) });
  const mark = (name, since) => { const ms = Date.now() - since; steps.push({ name, ms }); return ms; };

  let t0 = Date.now();
  await page.goto(`https://zcode-bridge.ldx9706.cloud/#token=${TOKEN}`, { waitUntil: 'domcontentloaded' });
  report.nav = await page.evaluate(() => {
    const n = performance.getEntriesByType('navigation')[0];
    return n ? { htmlTransferBytes: n.transferSize, htmlEncodedBytes: n.encodedBodySize, dclMs: Math.round(n.domContentLoadedEventEnd), loadMs: Math.round(n.loadEventEnd || 0) } : null;
  });
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 60_000 });
  mark('打开链接→设备列表', t0); t0 = Date.now();
  // 设备卡片经 hub 探测 relay 后渲染（账号级探测 ~1-3s）：等加载态消失再采集
  await page.locator('body').getByText(/正在加载设备/).waitFor({ state: 'detached', timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(600);
  report.deviceListA11y = String(await page.locator('body').ariaSnapshot().catch(() => '')).slice(0, 2000);
  report.deviceTileNames = (await page.getByRole('button').allInnerTexts().catch(() => []))
    .map(t => t.replace(/\s+/g, ' ').trim()).filter(t => t && t !== '刷新' && t !== '切换');
  await shot('01-device-list');

  await page.getByRole('listitem').getByRole('button', { name: /jylbnq89/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 60_000 });
  mark('选设备→首页任务列表', t0); t0 = Date.now();
  await shot('02-home');

  // 打开会话（只读：只进入渲染，不发送）。argv[3]=标题正则：直接开匹配行（诊断用）；
  // 否则优先小型 QA 会话，「已置顶」区的定时任务行点击无导航（与 PW-C07 同型），禁止 tap 置顶区。
  const TITLE_RX = process.argv[3] ? new RegExp(process.argv[3]) : null;
  let row;
  if (TITLE_RX) {
    row = page.getByText(TITLE_RX, { exact: false }).first();
    for (let r = 0; r < 40 && !(await row.count()); r += 1) {
      const more = page.getByRole('button', { name: /显示更多/ }).first();
      if (!(await more.count())) break;
      await more.tap(); await page.mouse.move(0, 0); await page.waitForTimeout(250);
    }
    report.openedTarget = `标题匹配 ${process.argv[3]}`;
  } else {
    const qaRow = page.getByText(/QA.*确认收到测试/, { exact: false }).first();
    for (let r = 0; r < 40 && !(await qaRow.count()); r += 1) {
      const more = page.getByRole('button', { name: /显示更多/ }).first();
      if (!(await more.count())) break;
      await more.tap(); await page.mouse.move(0, 0); await page.waitForTimeout(250);
    }
    row = qaRow;
    if (!(await row.count())) {
      row = page.getByRole('region', { name: '项目' }).getByRole('listitem').filter({ has: page.getByRole('paragraph') }).first();
      report.openedTarget = '项目区首行';
    } else { report.openedTarget = 'QA小会话'; }
  }
  let budget = 120_000;
  let tRow = Date.now();
  try { await row.waitFor({ timeout: 60_000 }); } catch (e) {
    report.homeA11y = String(await page.locator('body').ariaSnapshot().catch(() => '')).slice(0, 1500);
    await shot('02b-home-no-rows');
    throw new Error('目标行 60s 未出现');
  }
  steps.push({ name: '目标行出现', ms: Date.now() - tRow }); t0 = Date.now();
  await row.tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(1500);
  report.postTapA11y = String(await page.locator('body').ariaSnapshot().catch(() => '')).slice(0, 1200);
  await shot('03a-after-tap-1.5s');
  try {
    await page.getByRole('textbox').first().waitFor({ timeout: budget });
  } catch (e) {
    report.sessionA11y = String(await page.locator('body').ariaSnapshot().catch(() => '')).slice(0, 1500);
    await shot('03-session-stuck');
    throw e;
  }
  mark('打开会话→输入框就绪', t0);
  await page.waitForTimeout(2500);
  await shot('03-session');
  report.fragmentCleared = !page.url().includes('token=');

  report.topResources = await page.evaluate(() => performance.getEntriesByType('resource')
    .map(r => ({ url: r.name.split('/').slice(3).join('/').slice(0, 80), type: r.initiatorType, ms: Math.round(r.duration), encoded: r.encodedBodySize, decoded: r.decodedBodySize }))
    .sort((a, b) => b.ms - a.ms).slice(0, 20));
  const all = await page.evaluate(() => performance.getEntriesByType('resource'));
  report.netSummary = {
    requests: all.length,
    totalEncodedKB: Math.round(all.reduce((s, r) => s + (r.encodedBodySize || 0), 0) / 1024),
    totalDecodedKB: Math.round(all.reduce((s, r) => s + (r.decodedBodySize || 0), 0) / 1024),
    compressedResponses: all.filter(r => (r.decodedBodySize || 0) > 1024 && (r.encodedBodySize || 0) > 0 && r.encodedBodySize < r.decodedBodySize * 0.9).length,
    uncompressedOver10KB: all.filter(r => (r.decodedBodySize || 0) > 10240 && (r.encodedBodySize || 0) >= (r.decodedBodySize || 1) * 0.9).map(r => r.name.split('/').pop().slice(0, 60)).slice(0, 10),
  };
} catch (error) { report.error = String(error?.message || error).slice(0, 300); } finally {
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  console.log(JSON.stringify(report, null, 1));
  await browser.close();
}
