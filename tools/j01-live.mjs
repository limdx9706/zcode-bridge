// J01 附件：真实 file chooser 选文件 → 预览 → 发送 → 消息关联。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const RUN_ID = fs.readFileSync('.local/mobile-native/current-run-id.txt', 'utf8').trim();
const env = JSON.parse(fs.readFileSync(`.local/mobile-native/${RUN_ID}/candidate-hub/env.json`, 'utf8'));
const OUT = `.local/mobile-native/${RUN_ID}/PW-J01/attempt-live`;
fs.mkdirSync(OUT, { recursive: true });
// 测试附件
const attachPath = '/tmp/j01-attachment.txt';
fs.writeFileSync(attachPath, 'J01 附件内容验证 ' + new Date().toISOString());
const report = { steps: [] };
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
  const page = await context.newPage();
  const shot = async n => page.screenshot({ path: path.join(OUT, `${n}.png`) });
  await page.goto('http://127.0.0.1:18791/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input', { timeout: 20_000 });
  await page.fill('input', env.ZCODE_HUB_PHONE_TOKEN);
  await page.getByRole('button', { name: /连接/ }).tap();
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
  await page.getByRole('listitem').getByRole('button', { name: /jylbnq89/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 60_000 });
  // 打开会话——只允许专用 QA 会话（约束：真实模型回合只用精确 ake 模型+专用 QA 会话）。
  // 2026-12-05 曾误按标题「继续执行 sess_c93f6c07 会话」打开监督会话并发送附件（触发一次非 ake
  // 真实回合），已根治：目标默认 QA_ 前缀、可经 argv 覆盖，硬性拒绝监督/执行会话标题。
  const TARGET_QUERY = process.argv[2] ?? 'QA_J01_live';
  if (/继续执行|监督/.test(TARGET_QUERY)) throw new Error('禁止把监督/执行会话作为测试目标');
  const row = page.getByText(TARGET_QUERY, { exact: false }).first();
  for (let round = 0; round < 10 && !(await row.count()); round += 1) {
    const more = page.getByRole('button', { name: /显示更多/ }).first();
    if (!(await more.count())) break;
    await more.tap();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(400);
  }
  await row.waitFor({ timeout: 20_000 });
  await row.tap();
  await page.waitForTimeout(6000);
  report.steps.push('session-open');
  // 附件入口（+按钮）
  const addBtn = page.getByRole('button', { name: /添加上下文|添加|附件/ }).first();
  const hasAdd = await addBtn.count();
  report.attachmentEntry = hasAdd > 0;
  if (!hasAdd) { report.note = '无附件入口'; } else {
    await addBtn.tap();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(800);
    await shot('00-add-menu');
    // 菜单里的「附件」子项触发 file chooser
    const attachItem = page.getByText('附件', { exact: true }).first();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 10_000 }).catch(() => null),
      attachItem.tap(),
    ]);
    if (chooser) {
      await chooser.setFiles(attachPath);
      report.steps.push('file-selected');
      await page.waitForTimeout(1500);
      await shot('01-attached');
      await a11yShot();
      async function a11yShot() {
        try { fs.writeFileSync(path.join(OUT, '01-attached.a11y.yml'), String(await page.locator('body').ariaSnapshot())); } catch {}
      }
      // 等附件上传完成（发送按钮从禁用恢复为可用；上限 60s）
      const send = page.getByRole('button', { name: '发送', exact: true });
      const sendReady = await page.waitForFunction(
        () => { const b = [...document.querySelectorAll('button')].find(x => x.getAttribute('aria-label') === '发送'); return b && !b.disabled; },
        { timeout: 60_000 },
      ).then(() => true).catch(() => false);
      report.uploadCompleted = sendReady;
      if (sendReady) {
        await send.tap();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(8000);
        await shot('02-sent');
        report.sent = true;
        report.bodyHasAttachment = (await page.locator('body').innerText().catch(() => '')).includes('j01-attachment');
      } else {
        report.sendStillDisabled = true;
        await shot('02-send-disabled');
      }
    } else {
      report.noChooser = true; // 移动端附件可能走非 filechooser 路径
      await shot('01-no-chooser');
    }
  }
} catch (error) {
  report.error = String(error?.message || error).slice(0, 250);
} finally {
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  await browser.close();
  console.log(JSON.stringify(report, null, 1));
}
