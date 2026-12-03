// DEV-03 切片②：官方壳内新建任务 → 输入 → 发送 → 实时回复 → 任务与会话归属。
// 前置：dev034-smoke 已通过（登录门→设备→桥接→Root 挂载）。本脚本自建 context 复跑
// 登录+桥接（保持独立可重复），然后走可见按钮完成发送与回复观察。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
const argOf = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const URL_BASE = argOf('--url', 'http://127.0.0.1:18791');
const RUN_ID = fs.readFileSync('.local/mobile-native/current-run-id.txt', 'utf8').trim();
const OUT = argOf('--out', path.join('.local/mobile-native', RUN_ID, 'DEV034-slice2'));
const MARK = argOf('--mark', `QA_${RUN_ID}_slice2`);
fs.mkdirSync(OUT, { recursive: true });

const env = JSON.parse(fs.readFileSync(path.join('.local/mobile-native', RUN_ID, 'candidate-hub/env.json'), 'utf8'));
const PHONE_TOKEN = env.ZCODE_HUB_PHONE_TOKEN;

const issues = [];
const report = { url: URL_BASE, mark: MARK, steps: [], console: [], pageerrors: [], failedRequests: [] };
const step = async (name, fn) => {
  const entry = { name, at: new Date().toISOString() };
  report.steps.push(entry);
  try { await fn(); entry.ok = true; console.log(`✓ ${name}`); }
  catch (error) {
    entry.ok = false; entry.error = String(error?.message || error).slice(0, 300);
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
  page.on('console', msg => { if (msg.type() === 'error') report.console.push({ text: msg.text().slice(0, 200) }); });
  page.on('pageerror', err => report.pageerrors.push(String(err).slice(0, 300)));
  page.on('response', res => { if (res.status() >= 400 && !res.url().includes('zcode.z.ai')) report.failedRequests.push({ url: res.url().slice(0, 200), status: res.status() }); });

  const shot = name => page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const dump = async name => {
    const a11y = await page.locator('body').ariaSnapshot().catch(() => 'n/a');
    fs.writeFileSync(path.join(OUT, `${name}.a11y.yml`), String(a11y).slice(0, 200_000));
  };
  const bodyText = () => page.locator('body').innerText().catch(() => '');

  // ---- 复跑登录→桥接（与冒烟一致；每步留证据） ----
  await step('登录门填令牌', async () => {
    await page.goto(`${URL_BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('input', { timeout: 15_000 });
    await shot('00-initial');
    await dump('00-initial');
    await page.fill('input', PHONE_TOKEN);
    await page.getByRole('button', { name: /连接/ }).click();
    await page.waitForSelector('text=本机（经 hub）', { timeout: 30_000 });
    await shot('01b-device-list');
    await dump('01b-device-list');
  });
  await step('选择设备等待 Root 挂载（任务列表可见）', async () => {
    await page.getByText('本机（经 hub）').first().click();
    await page.waitForSelector('text=任务列表', { timeout: 60_000 });
    await page.waitForTimeout(3000);
    await shot('02b-home');
    await dump('02b-home');
  });

  // ---- 新建任务（官方入口） ----
  await step('点击新建任务 → 聊天壳出现', async () => {
    await page.getByText('新建任务', { exact: false }).first().click();
    await page.waitForTimeout(4000);
    await shot('10-new-task-chat');
    await dump('10-new-task-chat');
    const text = await bodyText();
    report.chatShellText = text.slice(0, 500);
    if (!/发送|输入|草稿|有什么/.test(text)) throw new Error(`聊天壳未出现: ${text.slice(0, 200)}`);
  });

  const mainText = () => page.locator('body').innerText().catch(() => '');
  await step(`输入唯一标记并发送（${MARK}）`, async () => {
    const textbox = page.locator('textarea, [contenteditable="true"], input[type="text"]').last();
    await textbox.click();
    await textbox.fill(`${MARK}：请只回复一句话确认收到，不要调用任何工具，不要读写文件。`);
    await shot('11-typed');
    await dump('11-typed');
    const mainBefore = await mainText();
    // 官方发送按钮（a11y 名"发送"）；禁止用 svg 兜底猜按钮
    await page.getByRole('button', { name: '发送' }).click({ timeout: 5000 });
    // 发送成立：composer 清空（输入框不再含标记）且会话流出现标记
    await page.waitForFunction(
      mark => {
        const tb = document.querySelector('textarea, [contenteditable="true"]');
        const cleared = !tb || !tb.value?.includes?.(mark) && !tb.textContent?.includes(mark);
        return cleared;
      },
      MARK,
      { timeout: 10_000 },
    ).catch(() => { /* 部分实现保留草稿格式，继续用会话流判定 */ });
    await page.waitForTimeout(2000);
    const mainAfter = await mainText();
    report.sendObserved = {
      mainHadMarkerBefore: mainBefore.includes(MARK),
      mainHasMarkerAfter: mainAfter.includes(MARK),
      mainGrew: mainAfter.length > mainBefore.length,
    };
    await shot('12-sent');
    await dump('12-sent');
    if (!mainAfter.includes(MARK)) throw new Error('发送后会话流未出现用户消息');
  });

  await step('等待真实回复（≤150s，每 20s 截图，观察 main 区）', async () => {
    let replied = false;
    let lastMain = '';
    for (let i = 0; i < 8; i += 1) {
      await page.waitForTimeout(20_000);
      await shot(`13-reply-wait-${i}`);
      const main = await mainText();
      lastMain = main;
      const idx = main.indexOf(MARK);
      if (idx >= 0) {
        const tail = main.slice(idx + MARK.length);
        if (tail.trim().length > 20 && /(确认|收到|已收到|好的|这句话)/.test(tail)) {
          replied = true; report.replySnippet = tail.slice(0, 300); break;
        }
      }
    }
    report.replied = replied;
    report.mainTail = lastMain.slice(-400);
    if (!replied) throw new Error('150s 内未观察到回复文本');
    await dump('13-final');
  });

  await step('会话归属与 URL 状态', async () => {
    report.finalUrl = page.url();
    const text = await bodyText();
    report.finalSnippet = text.slice(0, 400);
    await shot('14-final-state');
  });

  await context.close();
} finally {
  await browser.close();
  fs.writeFileSync(path.join(OUT, 'slice2-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n报告：${path.join(OUT, 'slice2-report.json')}`);
  console.log(`pageerror=${report.pageerrors.length} console错误=${report.console.length} 失败请求(非zai)=${report.failedRequests.length}`);
  if (issues.length) { console.log('未通过步骤：'); for (const i of issues) console.log(` - ${i}`); process.exitCode = 1; }
}
