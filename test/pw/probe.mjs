// 探针（非正式用例）：对受控栈走页面纵向切片，逐步落 a11y/截图/正文，摸清官方页面结构。
// 用法：node test/pw/probe.mjs <probe-id> [steps...]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startControlledStack } from '../fixtures/controlled-stack.mjs';
import { MOBILE, ROOT, LOCAL, currentRunId } from './harness.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const probeId = process.argv[2] ?? 'probe';
const OUT = path.join(LOCAL, currentRunId(), 'probes', probeId);
fs.mkdirSync(OUT, { recursive: true });

const stack = await startControlledStack(process.env.PW_DEBUG_WEB ? { webDist: path.join(LOCAL, 'web-dist-debug') } : {});
stack.state.unhandled = []; stack.state.unsupported = [];
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const console_ = [];
const wsLog = []; // ws 帧元数据（按序）
try {
  const context = await browser.newContext(MOBILE);
  const page = await context.newPage();
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console_.push(`[${m.type()}] ${m.text().slice(0, 300)}`); });
  page.on('pageerror', e => console_.push(`[pageerror] ${String(e).slice(0, 300)}`));
  // ws 帧序列（只记元数据，按序）——定位桥/帧层故障
  page.on('websocket', ws => {
    wsLog.push({ t: Date.now(), dir: 'open', url: ws.url().replace(/token=[^&]+/, 'token=***') });
    const describe = payload => {
      try {
        const p = JSON.parse(payload);
        const inner = p?.payload?.dataBase64 ? '(b64 ' + p.payload.dataBase64.length + ')' : '';
        return `${p?.type ?? ''}${p?.payload?.zcode_type ? ' ' + p.payload.zcode_type : ''}${p?.zcode_type ? ' ' + p.zcode_type : ''}${p?.reason ? ' reason=' + p.reason : ''}${p?.code ? ' code=' + p.code : ''}${inner}`;
      } catch { return '(binary ' + String(payload).length + ')'; }
    };
    ws.on('framesent', f => {
      wsLog.push({ t: Date.now(), dir: 'sent', s: describe(f.payload) });
      // 诊断/非 rpc 帧保留原文（小），用于定位桥层故障
      try { const p = JSON.parse(f.payload); if (p?.type === 'data' && !String(p?.payload?.zcode_type).startsWith('rpc-frame')) wsLog.at(-1).raw = p.payload; } catch { /* 二进制 */ }
    });
    ws.on('framereceived', f => {
      wsLog.push({ t: Date.now(), dir: 'recv', s: describe(f.payload) });
      // 调试：保留 hub→页面 rpc-frame 的 base64（受 PW_RAW_FRAMES 限制条数），供离线解码
      try { const p = JSON.parse(f.payload); if (p?.payload?.zcode_type === 'rpc-frame' && (globalThis.__rawCount = (globalThis.__rawCount ?? 0) + 1) <= Number(process.env.PW_RAW_FRAMES ?? 0)) wsLog.at(-1).b64 = p.payload.dataBase64; } catch { /* 二进制 */ }
    });
    ws.on('close', () => wsLog.push({ t: Date.now(), dir: 'close' }));
  });
  let n = 0;
  const dump = async name => {
    n += 1;
    const prefix = String(n).padStart(2, '0');
    await page.screenshot({ path: path.join(OUT, `${prefix}-${name}.png`) }).catch(() => {});
    const a11y = await page.locator('body').ariaSnapshot().catch(e => `ariaSnapshot 失败: ${e.message}`);
    fs.writeFileSync(path.join(OUT, `${prefix}-${name}.a11y.yml`), String(a11y));
    fs.writeFileSync(path.join(OUT, `${prefix}-${name}.txt`), await page.locator('body').innerText().catch(() => ''));
    console.log(`\n===== ${prefix}-${name} url=${page.url().replace(/token=[^&]+/, 'token=***')} =====`);
    console.log(String(a11y).slice(0, 3500));
  };
  const responses = [];
  page.on('response', r => { if (r.status() >= 400) responses.push(`${r.status()} ${r.request().method()} ${r.url().slice(0, 160)}`); });
  page.on('requestfailed', r => responses.push(`FAILED ${r.url().slice(0, 160)} ${r.failure()?.errorText ?? ''}`));
  const base = stack.pageUrl;
  await page.goto(base.replace(/\/+$/, ''), { waitUntil: 'load' });
  await page.waitForTimeout(2500);
  await dump('after-goto');
  console.log('>=400/失败请求:', JSON.stringify(responses, null, 1));
  await page.waitForSelector('input', { timeout: 8_000 });
  await dump('login-gate');
  await page.fill('input', stack.tokens.phone);
  await page.getByRole('button', { name: /连接/ }).click();
  await page.waitForSelector('text=本机（经 hub）', { timeout: 30_000 });
  await dump('device-list');
  await page.getByText('本机（经 hub）', { exact: true }).first().click();
  for (const [ms, name] of [[2500, 'after-device-2.5s'], [4000, 'after-device-6.5s']]) {
    await page.waitForTimeout(ms);
    await dump(name);
  }
  // ---- 纵向切片继续：tap 打开置顶任务 → 聊天页 → 输入 → 发送 → 回复 ----
  const tap = async (locator, label) => {
    await locator.tap();
    await page.mouse.move(0, 0); // 触屏仿真不留鼠标悬浮（避免 hover 提示框遮挡）
    console.log(`  (tap) ${label}`);
  };
  try {
    await tap(page.getByText('夹具任务一（置顶）', { exact: true }).first(), '置顶任务');
    await page.waitForTimeout(3500);
    await dump('chat-opened');
    const composer = page.getByRole('textbox').last();
    await composer.tap();
    await page.waitForTimeout(600);
    await dump('composer-focused');
    await page.keyboard.type('QA_probe：请回复一句话', { delay: 20 });
    await page.waitForTimeout(400);
    await dump('composer-typed');
    const sendButton = page.getByRole('button', { name: /发送|Send/ }).last();
    if (process.env.PW_INSPECT) {
      const { inspectComponentProps } = await import('./debug/inspect-fiber.mjs');
      const rows = await inspectComponentProps(sendButton, { propNames: ['disabled', 'pending', 'submissionReady', 'modelSelectionPending', 'isWebRemoteControl', 'mode', 'runtimeBlocked', 'canSend', 'snapshot'] });
      for (const row of rows) console.log('   FIBER', row.slice(0, 420));
    }
    console.log('发送按钮数:', await page.getByRole('button', { name: /发送|Send/ }).count());
    await tap(sendButton, '发送');
    await page.waitForTimeout(1500);
    await dump('after-send-1.5s');
    const expand = page.getByRole('button', { name: '展开详情' });
    if (await expand.count()) { await tap(expand.first(), '展开详情'); await page.waitForTimeout(500); await dump('send-error-detail'); }
    for (const [ms, name] of [[3000, 'after-send-4.5s'], [4000, 'after-send-8.5s']]) {
      await page.waitForTimeout(ms);
      await dump(name);
    }
  } catch (error) {
    console.log('切片步骤失败:', String(error?.message || error).slice(0, 300));
    await dump('slice-failure');
  }
  // 页面实际调用的服务序列（去重保序）与未处理成员
  const seen = [];
  for (const r of stack.state.received) if (!seen.includes(r)) seen.push(r);
  console.log('\n===== 页面调用过的服务成员（去重保序，共 ' + seen.length + '）=====');
  console.log(seen.join('\n'));
  console.log('\n===== window-controller 调用参数 =====');
  for (const c of (stack.state.controllerCalls ?? []).slice(0, 12)) console.log('  ', c.command, JSON.stringify(c.args).slice(0, 260));
  console.log('\n===== unhandled（夹具无实现：返回 undefined）=====');
  console.log([...new Set(stack.state.unhandled ?? [])].join('\n') || '（无）');
  console.log('\n===== unsupported（官方 home-only 语义：抛 not available）=====');
  console.log([...new Set(stack.state.unsupported ?? [])].join('\n') || '（无）');
} finally {
  fs.writeFileSync(path.join(OUT, 'console.json'), JSON.stringify(console_, null, 2));
  fs.writeFileSync(path.join(OUT, 'hub.log'), stack.logs());
  fs.writeFileSync(path.join(OUT, 'ws.json'), JSON.stringify(wsLog, null, 1));
  console.log(`\nconsole 条数: ${console_.length}`);
  for (const line of console_.slice(0, 25)) console.log('  ', line);
  await browser.close();
  await stack.stop();
}
