// DEF-015 定位脚本（只读诊断，不是验收用例）：受控栈上复现 PW-H02（reload → 重进同一会话），
// CDP 抓页面全部 ws2 帧 + hub 调试日志 + 夹具订阅台账，定位会话页空白卡在哪一帧。
//
// 用法：ZCODE_HUB_DEBUG=1 node tools/def015-trace.mjs [--no-second-tab] [--no-reload]
// 产物：.local/def015-trace/{trace.json, hub.log, *.png, *.a11y.yml}
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildBasicRows } from '../test/fixtures/snapshot-builders.mjs';
import { createFixtureChannels } from '../test/fixtures/fixture-services.mjs';
import { startControlledStack } from '../test/fixtures/controlled-stack.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const argv = new Set(process.argv.slice(2));
const USE_SECOND_TAB = !argv.has('--no-second-tab');
const DO_RELOAD = !argv.has('--no-reload');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = path.resolve('.local/def015-trace');
fs.mkdirSync(OUT, { recursive: true });

const task = (id, title, extra = {}) => ({ taskId: id, title, workspacePath: '/tmp/fixture-workspace', pinned: false, updatedAt: Date.now() - 1000, rows: buildBasicRows(), ...extra });
const TASKS = [task('sess_hhgroup1', 'H 组任务'), task('sess_hhgroup2', 'H 组任务二')];
const withTasks = () => ({ state }) => createFixtureChannels({ state, overrides: { tasks: TASKS } });

const report = { phases: [], frames: [], console: [], pageerrors: [] };
const t0 = Date.now();
const mark = label => { report.phases.push({ label, t: Date.now() - t0, frameIndex: report.frames.length }); console.log(`[phase] +${String(Date.now() - t0).padStart(6)}ms ${label}`); };

const stack = await startControlledStack({ channelsFactory: withTasks() });
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
let exitCode = 0;
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 2 });
  const attach = (page, label) => {
    page.on('console', msg => { if (report.console.length < 600) report.console.push({ page: label, type: msg.type(), text: msg.text().slice(0, 400) }); });
    page.on('pageerror', err => report.pageerrors.push({ page: label, text: String(err?.stack || err).slice(0, 800) }));
    const cdp = context.newCDPSession(page);
    return cdp.then(async session => {
      await session.send('Network.enable');
      const wsUrls = new Map();
      session.on('Network.webSocketCreated', e => { wsUrls.set(e.requestId, e.url); });
      session.on('Network.webSocketClosed', e => { report.frames.push({ dir: 'x', page: label, t: Date.now() - t0, ws: wsUrls.get(e.requestId) }); });
      const push = (dir, e) => report.frames.push({ dir, page: label, t: Date.now() - t0, ws: wsUrls.get(e.requestId), raw: e.response?.payloadData });
      session.on('Network.webSocketFrameSent', e => push('→', e));
      session.on('Network.webSocketFrameReceived', e => push('←', e));
      session.on('Network.webSocketFrameError', e => report.frames.push({ dir: '!', page: label, t: Date.now() - t0, error: e.errorMessage }));
    });
  };
  const page = await context.newPage();
  await attach(page, 'p1');
  const shot = async (name) => { await page.screenshot({ path: path.join(OUT, `${name}.png`) }); fs.writeFileSync(path.join(OUT, `${name}.a11y.yml`), String(await page.locator('body').ariaSnapshot().catch(() => ''))); };
  const textOf = async () => (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);

  await page.goto(`${stack.baseUrl}/#token=${stack.tokens.phone}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
  mark('设备列表');
  await page.getByRole('listitem').getByRole('button', { name: /夹具桌面/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
  mark('首页');

  await page.getByText('H 组任务', { exact: true }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByRole('textbox').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  mark(`首次进入会话：${await textOf()}`);

  stack.state.appendRows('sess_hhgroup1', [
    { turnId: 'msg_h02_a', kind: 'assistantText', assistantResponseId: 'resp_h02_a', text: 'H02 增量 A', state: 'complete', actions: { canFork: true } },
  ]);
  await page.getByText('H02 增量 A', { exact: true }).waitFor({ timeout: 15_000 });
  mark('增量 A 可见');

  if (USE_SECOND_TAB) {
    const page2 = await context.newPage();
    await attach(page2, 'p2');
    await page2.goto(`${stack.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page2.waitForTimeout(3000);
    mark(`第二 tab 打开：${(await page2.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120)}`);
    await page2.close();
    mark('第二 tab 关闭');
  }

  if (DO_RELOAD) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox').or(page.getByText('任务列表', { exact: true })).first().waitFor({ timeout: 40_000 });
    await page.waitForTimeout(2500);
    mark(`reload 后落点：${await textOf()}`);
    await shot('01-after-reload');

    const onHome = (await page.getByText('任务列表', { exact: true }).count()) > 0;
    if (!onHome) {
      await page.getByRole('button', { name: /返回任务首页|切换设备/ }).first().tap().catch(() => {});
      await page.mouse.move(0, 0);
      await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 40_000 });
      mark('返回任务首页');
    }
    await page.getByText('H 组任务', { exact: true }).first().tap();
    await page.mouse.move(0, 0);
    await page.getByRole('textbox').waitFor({ timeout: 30_000 });
    await page.waitForTimeout(2500);
    mark(`重进会话：${await textOf()}`);
    await shot('02-reentered');
  }

  stack.state.appendRows('sess_hhgroup1', [
    { turnId: 'msg_h02_c', kind: 'assistantText', assistantResponseId: 'resp_h02_c', text: 'H02 增量 C', state: 'complete', actions: { canFork: true } },
  ]);
  const liveC = await page.getByText('H02 增量 C', { exact: true }).waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
  mark(`增量 C 是否渲染：${liveC}`);
  await shot('03-final');
  report.liveC = liveC;
} catch (error) {
  exitCode = 1;
  report.error = String(error?.stack || error).slice(0, 1200);
  console.error(report.error);
} finally {
  fs.writeFileSync(path.join(OUT, 'hub.log'), stack.logs());
  fs.writeFileSync(path.join(OUT, 'fixture-state.json'), JSON.stringify({
    subscribes: stack.state.subscribes, unsubscribes: stack.state.unsubscribes, resyncs: stack.state.resyncs,
    commands: stack.state.commands, subscriptionIdBySession: Object.fromEntries(Object.entries(stack.state.subscriptionIdBySession ?? {}).map(([k, v]) => [k, [...v]])),
    receivedCount: stack.state.received?.length,
  }, null, 1));
  fs.writeFileSync(path.join(OUT, 'trace.json'), JSON.stringify(report, null, 1));
  await browser.close();
  await stack.stop();
  const bytes = report.frames.reduce((n, f) => n + (f.raw?.length ?? 0), 0);
  console.log(`\n帧数 ${report.frames.length}（${(bytes / 1024).toFixed(0)} KB），产物 ${OUT}`);
  for (const ph of report.phases) console.log(`  +${String(ph.t).padStart(6)}ms  @frame#${ph.frameIndex}  ${ph.label}`);
  process.exit(exitCode);
}
