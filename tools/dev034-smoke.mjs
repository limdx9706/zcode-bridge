// DEV-03④ 候选页冒烟：手机仿真（390x844/isMobile/hasTouch/zh-CN）走
// 登录门 → 官方设备列表 → 选择设备 → transport 配对 → bootstrap → workspace-bridge-open
// → 官方 Root 渲染。每阶段截图 + a11y 结构 + console/pageerror/失败请求采集。
// 用法：node tools/dev034-smoke.mjs [--url http://127.0.0.1:18791] [--out <证据目录>]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
const argOf = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const URL_BASE = argOf('--url', 'http://127.0.0.1:18791');
const RUN_ID = fs.readFileSync('.local/mobile-native/current-run-id.txt', 'utf8').trim();
const OUT = argOf('--out', path.join('.local/mobile-native', RUN_ID, 'DEV034-smoke'));
fs.mkdirSync(OUT, { recursive: true });

const env = JSON.parse(fs.readFileSync(
  path.join('.local/mobile-native', RUN_ID, 'candidate-hub/env.json'), 'utf8'));
const PHONE_TOKEN = env.ZCODE_HUB_PHONE_TOKEN;
if (!PHONE_TOKEN) { console.error('env.json 缺 ZCODE_HUB_PHONE_TOKEN'); process.exit(2); }

const issues = [];
const report = { url: URL_BASE, steps: [], console: [], pageerrors: [], failedRequests: [] };
const step = async (name, fn) => {
  const entry = { name, at: new Date().toISOString() };
  report.steps.push(entry);
  try {
    await fn();
    entry.ok = true;
    console.log(`✓ ${name}`);
  } catch (error) {
    entry.ok = false;
    entry.error = String(error?.message || error).slice(0, 300);
    issues.push(`${name}: ${entry.error}`);
    console.error(`✗ ${name}: ${entry.error}`);
  }
};

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
});
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    locale: 'zh-CN',
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  page.on('console', msg => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      report.console.push({ type: msg.type(), text: msg.text().slice(0, 300) });
    }
  });
  page.on('pageerror', err => report.pageerrors.push(String(err).slice(0, 300)));
  page.on('requestfailed', req => report.failedRequests.push({
    url: req.url().slice(0, 200), failure: req.failure()?.errorText,
  }));
  page.on('response', res => {
    if (res.status() >= 400) report.failedRequests.push({
      url: res.url().slice(0, 200), status: res.status(),
    });
  });

  const shot = name => page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
  const dump = async name => {
    // Playwright ≥1.49：ariaSnapshot（YAML 结构树）；1.65 已移除 page.accessibility
    const a11y = await page.locator('body').ariaSnapshot().catch(() => 'ariaSnapshot 不可用');
    fs.writeFileSync(path.join(OUT, `${name}.a11y.yml`), String(a11y).slice(0, 200_000));
    fs.writeFileSync(path.join(OUT, `${name}.html`),
      (await page.content()).slice(0, 400_000));
  };

  await step('打开候选页（未登录应显示登录门）', async () => {
    await page.goto(`${URL_BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('input', { timeout: 15_000 });
    await shot('01-login-gate');
    await dump('01-login-gate');
  });

  await step('输入手机令牌并连接', async () => {
    await page.fill('input', PHONE_TOKEN);
    await page.getByRole('button', { name: /连接/ }).click();
    await page.waitForTimeout(1500);
    await shot('02-after-connect');
  });

  await step('官方设备列表出现', async () => {
    // 官方 DeviceListPage：有"设备"语义的标题或 hub-local 设备名
    await page.waitForSelector('text=本机（经 hub）', { timeout: 30_000 });
    await shot('03-device-list');
    await dump('03-device-list');
  });

  await step('点击设备 → 配对 → 桥接（官方 Root 渲染）', async () => {
    await page.getByText('本机（经 hub）').first().click();
    // 配对 → bootstrap → bridge-open → Root 挂载可能较慢；轮询观察阶段截图
    const stages = ['04-pairing', '05-bootstrap', '06-root-mount'];
    for (let i = 0; i < stages.length; i += 1) {
      await page.waitForTimeout(4000);
      await shot(stages[i]);
    }
    await dump('06-root-mount');
  });

  await step('页面状态判定', async () => {
    const bodyText = (await page.locator('body').innerText().catch(() => '')).slice(0, 4000);
    fs.writeFileSync(path.join(OUT, '07-body-text.txt'), bodyText);
    report.hasRootMarkers = /任务|会话|聊天|ZCode/.test(bodyText);
    report.bodySnippet = bodyText.slice(0, 600);
  });

  await context.close();
} finally {
  await browser.close();
  fs.writeFileSync(path.join(OUT, 'smoke-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n报告：${path.join(OUT, 'smoke-report.json')}`);
  console.log(`pageerror=${report.pageerrors.length} console错误=${report.console.filter(c => c.type === 'error').length} 失败请求=${report.failedRequests.length}`);
  if (issues.length) { console.log('未通过步骤：'); for (const i of issues) console.log(` - ${i}`); process.exitCode = 1; }
}
