// DEV-03 切片③：断线恢复契约——context 离线 → 官方断线状态 → 恢复在线 → 同会话继续。
// 对应 PW-H01 的真实桌面子场景受控前半：真实 hub+真实桌面，故障经 Playwright context 网络注入。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
const argOf = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const URL_BASE = argOf('--url', 'http://127.0.0.1:18791');
const RUN_ID = fs.readFileSync('.local/mobile-native/current-run-id.txt', 'utf8').trim();
const OUT = argOf('--out', path.join('.local/mobile-native', RUN_ID, 'DEV034-slice3-offline'));
fs.mkdirSync(OUT, { recursive: true });

const env = JSON.parse(fs.readFileSync(path.join('.local/mobile-native', RUN_ID, 'candidate-hub/env.json'), 'utf8'));
const PHONE_TOKEN = env.ZCODE_HUB_PHONE_TOKEN;

const issues = [];
const report = { steps: [], console: [], pageerrors: [] };
const step = async (name, fn) => {
  const entry = { name, at: new Date().toISOString() };
  report.steps.push(entry);
  try { await fn(); entry.ok = true; console.log(`✓ ${name}`); }
  catch (error) {
    entry.ok = false; entry.error = String(error?.message || error).slice(0, 250);
    issues.push(`${name}: ${entry.error}`); console.error(`✗ ${name}: ${entry.error}`);
  }
};

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
});
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    locale: 'zh-CN', deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  page.on('pageerror', err => report.pageerrors.push(String(err).slice(0, 200)));
  const shot = name => page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const dump = async name => {
    const a11y = await page.locator('body').ariaSnapshot().catch(() => 'n/a');
    fs.writeFileSync(path.join(OUT, `${name}.a11y.yml`), String(a11y).slice(0, 120_000));
  };
  const bodyText = () => page.locator('body').innerText().catch(() => '');

  await step('登录→桥接→首页', async () => {
    await page.goto(`${URL_BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('input', { timeout: 15_000 });
    await page.fill('input', PHONE_TOKEN);
    await page.getByRole('button', { name: /连接/ }).click();
    await page.waitForSelector('text=本机（经 hub）', { timeout: 30_000 });
    await page.getByText('本机（经 hub）').first().click();
    await page.waitForSelector('text=任务列表', { timeout: 60_000 });
    await page.waitForTimeout(3000);
    await shot('20-home-online');
  });

  await step('打开已有任务（进入会话）', async () => {
    // 桌面自动生成的任务标题形如"QA确认收到…"（取首条消息开头），不保留 QA_ 前缀
    await page.getByText('QA确认', { exact: false }).first().click();
    await page.waitForTimeout(6000);
    await shot('21-chat-online');
    await dump('21-chat-online');
    const text = await bodyText();
    report.chatTextSnippet = text.slice(0, 300);
    if (!/发送/.test(text)) throw new Error('会话页未出现 composer');
  });

  await step('context 离线 → 官方断线反馈（≤60s 内出现；心跳预算内）', async () => {
    await context.setOffline(true);
    let sawOfflineMarker = false;
    let markerText = '';
    // 心跳 ACK 超时最长 ~45s 才判死连接；观察窗 60s（有界，不改产品预算）
    for (let i = 0; i < 30; i += 1) {
      await page.waitForTimeout(2000);
      const text = await bodyText();
      report.offlineSamples = report.offlineSamples ?? [];
      if (i % 5 === 0) report.offlineSamples.push({ i, len: text.length, head: text.slice(0, 120) });
      // 官方断线状态文案候选（transport state → Root 横幅/加载页；OCR 实证"正在自动重连.."）
      const m = text.match(/(正在自动重连|重新连接|重连|连接断开|离线|已断开|连接中断|未连接|reconnecting)/);
      if (m) { sawOfflineMarker = true; markerText = m[1]; break; }
      if (i === 4) await shot('22-offline-mid');
    }
    await shot('23-offline-detected');
    await dump('23-offline-detected');
    report.offlineMarker = markerText;
    if (!sawOfflineMarker) throw new Error('60s 内未观察到断线反馈');
  });

  await step('恢复在线 → 自动恢复连接（≤60s，无假在线）', async () => {
    await context.setOffline(false);
    let recovered = false;
    for (let i = 0; i < 30; i += 1) {
      await page.waitForTimeout(2000);
      const text = await bodyText();
      const stillOffline = /(正在自动重连|重新连接|重连|连接断开|离线|已断开|连接中断|未连接|reconnecting)/.test(text);
      const composerBack = /发送/.test(text);
      if (!stillOffline && composerBack) { recovered = true; break; }
      if (i === 5 || i === 15) await shot(`24-recovering-${i}`);
    }
    await shot('25-recovered');
    await dump('25-recovered');
    report.recovered = recovered;
    if (!recovered) throw new Error('60s 内未恢复可操作状态');
  });

  await step('恢复后同会话可继续（发送框在、无重载丢失）', async () => {
    const text = await bodyText();
    report.afterRecoverySnippet = text.slice(0, 300);
    if (!/QA/.test(text)) throw new Error('恢复后会话内容丢失（可能整页重载）');
    await shot('26-after-recovery');
  });

  await context.close();
} finally {
  await browser.close();
  fs.writeFileSync(path.join(OUT, 'slice3-report.json'), JSON.stringify(report, null, 2));
  console.log(`报告：${OUT}/slice3-report.json`);
  console.log(`pageerror=${report.pageerrors.length}`);
  if (issues.length) { console.log('未通过步骤：'); for (const i of issues) console.log(` - ${i}`); process.exitCode = 1; }
}
