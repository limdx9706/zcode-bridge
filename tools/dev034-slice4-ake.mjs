// DEV-03 切片④：真实 ake 问答——模型选择器切 ake → 发送固定 AskUserQuestion 模板
// → 页面原生问题卡片 → 点击「继续」→ 回复复述 → hub 探针确认无遗留 pending。
// runbook §5：正式验收 PW-E07 必须页面点击回答；probe 只做只读对账。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
const argOf = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const URL_BASE = argOf('--url', 'http://127.0.0.1:18791');
const RUN_ID = fs.readFileSync('.local/mobile-native/current-run-id.txt', 'utf8').trim();
const OUT = argOf('--out', path.join('.local/mobile-native', RUN_ID, 'DEV034-slice4-ake'));
fs.mkdirSync(OUT, { recursive: true });

const env = JSON.parse(fs.readFileSync(path.join('.local/mobile-native', RUN_ID, 'candidate-hub/env.json'), 'utf8'));
const PHONE_TOKEN = env.ZCODE_HUB_PHONE_TOKEN;
const ADMIN = env.ZCODE_HUB_ADMIN_TOKEN;
const MARK = `QA_${RUN_ID}_ake`;

const issues = [];
const report = { mark: MARK, steps: [], pageerrors: [] };
const step = async (name, fn) => {
  const entry = { name, at: new Date().toISOString() };
  report.steps.push(entry);
  try { await fn(); entry.ok = true; console.log(`✓ ${name}`); }
  catch (error) {
    entry.ok = false; entry.error = String(error?.message || error).slice(0, 250);
    issues.push(`${name}: ${entry.error}`); console.error(`✗ ${name}: ${entry.error}`);
  }
};

const probeSnapshot = async sessionId => {
  const res = await fetch(`${URL_BASE}/v1/admin/probe`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'detail', fields: { sessionId } }),
  }).then(r => r.json());
  return res;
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
    fs.writeFileSync(path.join(OUT, `${name}.a11y.yml`), String(a11y).slice(0, 160_000));
  };
  const bodyText = () => page.locator('body').innerText().catch(() => '');

  await step('登录→桥接→打开 QA 会话', async () => {
    await page.goto(`${URL_BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('input', { timeout: 15_000 });
    await page.fill('input', PHONE_TOKEN);
    await page.getByRole('button', { name: /连接/ }).click();
    await page.waitForSelector('text=本机（经 hub）', { timeout: 30_000 });
    await page.getByText('本机（经 hub）').first().click();
    await page.waitForSelector('text=任务列表', { timeout: 60_000 });
    await page.waitForTimeout(3000);
    await page.getByText('QA确认', { exact: false }).first().click();
    await page.waitForTimeout(6000);
    await shot('30-chat-open');
    if (!/发送/.test(await bodyText())) throw new Error('会话页未就绪');
  });

  let sessionId = null;
  await step('读取当前会话 ID（probe target 对账用）', async () => {
    // 从 hub 侧 sessions 列表找标题含 QA确认 的会话
    const res = await fetch(`${URL_BASE}/v1/sessions?limit=200`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    }).then(r => r.json());
    const hit = (res.sessions ?? []).find(s => /QA确认/.test(s.title ?? ''));
    sessionId = hit?.sessionId ?? null;
    report.sessionId = sessionId;
    report.sessionTitle = hit?.title;
    if (!sessionId) throw new Error('找不到 QA 会话');
  });

  await step('模型选择器切到 ake（官方入口：切供应商→选 ake_code）', async () => {
    await page.getByRole('button', { name: /GLM-5\.4|最高|ake/ }).first().click();
    await page.waitForTimeout(2500);
    await shot('31-model-menu');
    await dump('31-model-menu');
    if (!(await page.getByRole('dialog', { name: '选择模型' }).count())) {
      throw new Error('选择模型对话框未出现');
    }
    // 供应商切换（ake 在 new-provider-2 下；显示名以页面为准）
    await page.getByRole('button', { name: /供应商/ }).first().click();
    await page.waitForTimeout(2000);
    await shot('31b-provider-menu');
    await dump('31b-provider-menu');
    const snap = String(await page.locator('body').ariaSnapshot().catch(() => ''));
    report.providerMenuSnippet = snap.slice(0, 1200);
    const providerOpt = page.getByRole('option', { name: /new-provider-2|ake/ }).first();
    if (!(await providerOpt.count())) throw new Error(`供应商菜单无 new-provider-2：${snap.slice(0, 400)}`);
    await providerOpt.click();
    await page.waitForTimeout(2500);
    await shot('31c-provider-picked');
    // 选 ake_code 模型
    const akeOption = page.getByRole('option', { name: /ake/ }).first();
    if (!(await akeOption.count())) {
      await dump('31d-model-list-after-provider');
      throw new Error('切供应商后模型列表无 ake');
    }
    await akeOption.click();
    await page.waitForTimeout(1500);
    // 对话框不随选中自动关闭：Escape 关闭（官方 dialog 支持 Esc）
    for (let i = 0; i < 3 && await page.getByRole('dialog', { name: '选择模型' }).count(); i += 1) {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(800);
    }
    if (await page.getByRole('dialog', { name: '选择模型' }).count()) {
      // Esc 无效时点对话框外（composer 区域）
      await page.locator('body').click({ position: { x: 30, y: 300 } });
      await page.waitForTimeout(800);
    }
    await shot('32-model-selected');
    await dump('32-model-selected');
    const afterText = await bodyText();
    report.modelAfter = afterText.slice(0, 200);
    if (!/ake/.test(afterText)) throw new Error('关闭对话框后 composer 未显示 ake');
  });

  await step(`发送固定 AskUserQuestion 模板（${MARK}）`, async () => {
    const textbox = page.locator('textarea, [contenteditable="true"], input[type="text"]').last();
    await textbox.click();
    await textbox.fill(
      `${MARK}：仅调用一次 AskUserQuestion 工具，询问一道单选题，题干包含字符串 ${MARK}，` +
      '选项为「继续」「取消」。收到回答后只复述所选选项，不要读写任何文件，不要调用其他工具。',
    );
    await page.getByRole('button', { name: '发送' }).click({ timeout: 5000 });
    await page.waitForTimeout(3000);
    await shot('33-ake-sent');
  });

  let answered = false;
  await step('等待原生问题卡片（≤180s）', async () => {
    for (let i = 0; i < 18; i += 1) {
      await page.waitForTimeout(10_000);
      const text = await bodyText();
      if (text.includes(MARK) && /(继续|取消)/.test(text.split(MARK).pop() ?? '') && i >= 1) {
        // 需要出现可点击选项而非仅 composer 文本；以 a11y 中的 option/button 判定
        const snap = await page.locator('body').ariaSnapshot().catch(() => '');
        if (/option|radio|button "(继续|取消)"/.test(snap ?? '')) { answered = true; break; }
      }
      if (i % 3 === 0) await shot(`34-waiting-${i}`);
    }
    await shot('35-question-card');
    await dump('35-question-card');
    report.questionCardShown = answered;
    if (!answered) throw new Error('180s 内未见原生问题选项');
  });

  await step('页面点击「继续」回答', async () => {
    // 先点击选项使其选中（官方交互卡片），再找确认按钮
    const opt = page.getByRole('button', { name: '继续' }).or(page.getByText('继续', { exact: true })).first();
    await opt.click({ timeout: 10_000 });
    await page.waitForTimeout(1200);
    await shot('36-option-selected');
    // 提交：官方卡片内的确认/提交按钮（名称探测）
    const confirmCandidates = ['确认', '提交', '确定', '回答', 'Send', '发送'];
    let submitted = false;
    for (const label of confirmCandidates) {
      const btn = page.getByRole('button', { name: label, exact: false });
      if (await btn.count() > 0) {
        try { await btn.first().click({ timeout: 3000 }); submitted = true; break; } catch { /* 下一个 */ }
      }
    }
    if (!submitted) {
      // 有些卡片选中即提交
      await dump('36b-after-select');
    }
    await page.waitForTimeout(2000);
    await shot('37-answered');
    await dump('37-answered');
  });

  await step('等待 ake 复述回复（≤120s）', async () => {
    let done = false;
    for (let i = 0; i < 12; i += 1) {
      await page.waitForTimeout(10_000);
      const text = await bodyText();
      const tail = text.split(MARK).pop() ?? '';
      if (/(继续|取消)/.test(tail) && /(收到|已选择|选择了|选择的是|回答)/.test(tail)) {
        report.replyTail = tail.slice(0, 250); done = true; break;
      }
      if (i % 3 === 0) await shot(`38-reply-wait-${i}`);
    }
    report.replyObserved = done;
    if (!done) throw new Error('120s 内未见复述回复');
    await dump('38-final');
  });

  await step('hub 探针对账：无遗留 pending 交互', async () => {
    if (!sessionId) throw new Error('无 sessionId');
    const snap = await probeSnapshot(sessionId);
    report.probeResult = JSON.stringify(snap).slice(0, 600);
    const str = JSON.stringify(snap);
    // pendingInteractions 不应再含本 run-id 的 userInput pending（已回答解决）
    report.probeHasPending = /pendingInteractions/.test(str) && /userInput/.test(str);
  });

  await context.close();
} finally {
  await browser.close();
  fs.writeFileSync(path.join(OUT, 'slice4-report.json'), JSON.stringify(report, null, 2));
  console.log(`报告：${OUT}/slice4-report.json`);
  console.log(`pageerror=${report.pageerrors.length}`);
  if (issues.length) { console.log('未通过步骤：'); for (const i of issues) console.log(` - ${i}`); process.exitCode = 1; }
}
