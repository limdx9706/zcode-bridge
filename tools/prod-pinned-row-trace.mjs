// 置顶定时任务行点击诊断（只读）：CDP 抓取点击前后页面全部 ws2 帧，
// 定位点击后页面与 hub 的分叉点（页面构建与官方相同，差异在 hub 应答）。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const TOKEN = process.argv[2];
const ROW_TEXT = process.argv[3] ?? '1104肥鱼运营';
if (!TOKEN) { console.error('用法：node tools/prod-pinned-row-trace.mjs <phone-token> [行文本]'); process.exit(1); }
const OUT = '.local/prod-pinned-row-trace';
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const report = { rowText: ROW_TEXT, frames: [], console: [], a11yAfter: '' };
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', e => report.console.push(`[pageerror] ${String(e).slice(0, 200)}`));

  // CDP：抓 ws2 帧（页面所有 WebSocket 连接收发）
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  let wsUrlSeq = 0;
  const wsUrls = new Map();
  cdp.on('Network.webSocketCreated', e => { wsUrls.set(e.requestId, e.url); });
  const clip = s => {
    if (typeof s !== 'string') return String(s).slice(0, 120);
    try {
      const j = JSON.parse(s);
      const p = j.payload && typeof j.payload === 'object' ? j.payload : {};
      const brief = { type: j.type, zcode_type: j.zcode_type, zcode_type_in: p.zcode_type, requestId: j.requestId,
        requestId_in: p.requestId, method: j.method ?? p.method, channel: j.channel ?? j.channelName ?? p.channel ?? p.channelName,
        kind: j.kind ?? p.kind, success: j.success ?? p.success, reason: j.reason ?? p.reason, error: j.error ?? p.error,
        pair_status: j.pair_status ?? p.pair_status, workspaceKey: j.workspaceKey ?? p.workspaceKey,
        bridgeSessionId: (j.bridgeSessionId ?? p.bridgeSessionId)?.slice?.(0, 8) };
      for (const k of Object.keys(brief)) if (brief[k] === undefined) delete brief[k];
      const inner = Object.keys(p).filter(k => !['requestId', 'zcode_type', 'method', 'channel', 'channelName', 'kind', 'success', 'reason', 'error', 'pair_status', 'workspaceKey', 'bridgeSessionId'].includes(k)).slice(0, 8);
      return JSON.stringify({ ...brief, payloadKeys: inner }).slice(0, 340);
    } catch { return s.slice(0, 120); }
  };
  cdp.on('Network.webSocketFrameSent', e => report.frames.push({ dir: '→', ws: (wsUrls.get(e.requestId) ?? '').replace(/^wss:\/\/[^/]+/, '').slice(0, 40), t: Date.now(), f: clip(e.response?.payloadData) }));
  cdp.on('Network.webSocketFrameReceived', e => report.frames.push({ dir: '←', ws: (wsUrls.get(e.requestId) ?? '').replace(/^wss:\/\/[^/]+/, '').slice(0, 40), t: Date.now(), f: clip(e.response?.payloadData) }));
  cdp.on('Network.webSocketFrameError', e => report.frames.push({ dir: '!', ws: '', t: Date.now(), f: String(e.errorMessage).slice(0, 120) }));

  const shot = n => page.screenshot({ path: path.join(OUT, `${n}.png`) });
  await page.goto(`https://zcode-bridge.ldx9706.cloud/#token=${TOKEN}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 60_000 });
  await page.locator('body').getByText(/正在加载设备/).waitFor({ state: 'detached', timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(500);
  report.frames.length = 0; // 登录段帧不关心
  await page.getByRole('listitem').or(page.getByRole('button')).filter({ hasText: /jylbnq89/ }).first().tap();
  await page.mouse.move(0, 0);
  await page.getByText('任务列表', { exact: true }).waitFor({ timeout: 60_000 });
  report.frames.length = 0; // 进首页段帧不关心，只看点击后
  await page.waitForTimeout(1500); // 等任务行开始渲染
  const row = page.getByText(ROW_TEXT, { exact: false }).first();
  await row.waitFor({ timeout: 60_000 });
  const t0 = Date.now();
  await row.tap();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(12_000);
  report.tapToLastFrameMs = report.frames.length ? report.frames.at(-1).t - t0 : null;
  report.frames = report.frames.map(f => ({ ...f, dt: f.t - t0 }));
  report.a11yAfter = String(await page.locator('body').ariaSnapshot().catch(() => '')).slice(0, 1200);
  await shot('01-after-tap');
  report.urlAfter = page.url();
} catch (error) { report.error = String(error?.message || error).slice(0, 300); } finally {
  fs.writeFileSync(path.join(OUT, 'trace.json'), JSON.stringify(report, null, 1));
  console.log('error:', report.error ?? '无');
  console.log('帧数:', report.frames.length, '| 末帧距点击:', report.tapToLastFrameMs, 'ms');
  for (const f of report.frames.slice(0, 40)) console.log(`${String(f.dt).padStart(6)}ms ${f.dir} ${f.ws} ${f.f}`);
  console.log('--- 点击后页面顶部 ---');
  console.log((report.a11yAfter || '').splitlines ? report.a11yAfter.split('\n').slice(0, 12).join('\n') : report.a11yAfter.split('\n').slice(0, 12).join('\n'));
  await browser.close();
}
