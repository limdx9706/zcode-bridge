// Playwright 验收 harness（计划 6.1/8.1）：独立 Playwright（项目化 1.65.2 + 系统 Chrome），
// 手机仿真（390×844 / isMobile / hasTouch / zh-CN），受控栈或真实候选两种 mode。
// 每条用例：独立 attempt 目录、零重试、8.1 模板字段 record.json、截图+结构树+console+网络+ws 事件。
// 正式用例内只做可见 UI 操作：不注入 store、不调内部 handler、不 force 点击。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { startControlledStack } from '../fixtures/controlled-stack.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const LOCAL = path.join(ROOT, '.local/mobile-native');
// 计划 4.2 指定手机尺寸
export const MOBILE = Object.freeze({
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', deviceScaleFactor: 2,
});
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export class Blocked extends Error {
  constructor(reason, recovery = '') {
    super(reason);
    this.name = 'Blocked';
    this.recovery = recovery;
  }
}

export const gitSha = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
export const buildInfo = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'hub/web-dist/build-info.json'), 'utf8'));

/** 当前受控 PW 批次 run-id（指针文件；不存在则新建）。真实窗口批次用各自的 run-id。 */
export function currentRunId() {
  const pointer = path.join(LOCAL, 'pw-current-run.txt');
  fs.mkdirSync(LOCAL, { recursive: true });
  if (fs.existsSync(pointer)) return fs.readFileSync(pointer, 'utf8').trim();
  const id = `pwc-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 12)}-${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(pointer, id);
  return id;
}
export const runDir = runId => path.join(LOCAL, runId);

export function readIndex(runId) {
  const file = path.join(runDir(runId), 'index.json');
  if (!fs.existsSync(file)) return { runId, cases: {} };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
export function writeIndex(runId, index) {
  fs.mkdirSync(runDir(runId), { recursive: true });
  fs.writeFileSync(path.join(runDir(runId), 'index.json'), JSON.stringify(index, null, 2));
}

/** 页面采集器：console / pageerror / 失败请求 / ≥400 响应 / ws 帧元数据。 */
function attachCollectors(page, sink) {
  page.on('console', msg => {
    if (sink.console.length < 400) sink.console.push({ type: msg.type(), text: msg.text().slice(0, 500) });
  });
  page.on('pageerror', err => sink.pageerrors.push(String(err?.stack || err).slice(0, 600)));
  page.on('requestfailed', req => {
    if (sink.network.length < 300) sink.network.push({ kind: 'requestfailed', url: req.url().slice(0, 200), failure: req.failure()?.errorText ?? null });
  });
  page.on('response', res => {
    if (res.status() >= 400 && sink.network.length < 300) {
      sink.network.push({ kind: 'http>=400', url: res.url().slice(0, 200), status: res.status() });
    }
  });
  page.on('websocket', ws => {
    const meta = { url: ws.url().slice(0, 160), sent: 0, received: 0, types: {} };
    sink.websockets.push(meta);
    const tally = (dir, payload) => {
      meta[dir] += 1;
      const type = payload?.zcode_type ?? payload?.type ?? (payload?.kind ? `logical:${payload.kind}` : 'unknown');
      const key = `${dir}:${type}`;
      meta.types[key] = (meta.types[key] ?? 0) + 1;
    };
    ws.on('framesent', frame => { try { tally('sent', JSON.parse(String(frame.payload))); } catch { /* 非 JSON */ } });
    ws.on('framereceived', frame => { try { tally('received', JSON.parse(String(frame.payload))); } catch { /* 非 JSON */ } });
    ws.on('close', () => { meta.closed = true; });
  });
}

/** 带采集与证据落盘的页面包装。 */
function wrapPage(page, ev, label) {
  const shot = async (name, { fullPage = false } = {}) => {
    const file = ev.file(`${name}.png`);
    await page.screenshot({ path: file, fullPage });
    ev.record.screenshots.push({ label, name, file: path.relative(ROOT, file) });
    return file;
  };
  const a11y = async name => {
    const snapshot = String(await page.locator('body').ariaSnapshot().catch(error => `ariaSnapshot 失败: ${error?.message}`));
    const file = ev.file(`${name}.a11y.yml`);
    fs.writeFileSync(file, snapshot);
    ev.record.structureEvidence.push({ label, name, file: path.relative(ROOT, file) });
    return snapshot;
  };
  return { shot, a11y, bodyText: () => page.locator('body').innerText().catch(() => '') };
}

/**
 * 运行一条用例的 attempt。
 * opts: { id, mode: 'controlled'|'live-desktop', meta, stackOptions, noStack, url, token, timeoutMs,
 *         setup: (t) => Promise<void>, fn: (t) => Promise<void> }
 */
export async function runAttempt({ id, mode = 'controlled', meta = {}, stackOptions, noStack = false, url, token, timeoutMs = 120_000, setup, fn }) {
  const runId = meta.runId ?? currentRunId();
  const index = readIndex(runId);
  const entry = index.cases[id] ?? { id, modes: {} };
  const modeEntry = entry.modes[mode] ?? { attempts: [] };
  const attempt = modeEntry.attempts.length + 1;
  const dir = path.join(runDir(runId), id, `attempt-${String(attempt).padStart(2, '0')}`);
  fs.mkdirSync(dir, { recursive: true });

  const record = {
    caseId: id, featureId: meta.featureId ?? null, devId: meta.devId ?? null,
    status: 'RUNNING', attempt, runId, time: new Date().toISOString(),
    gitSha: gitSha(), buildId: buildInfo().buildId, mode,
    liveSubscenario: meta.liveSubscenario ?? null, modelSource: meta.modelSource ?? (mode === 'controlled' ? 'scripted-QA' : 'not-applicable'),
    browser: null, actor: meta.actor ?? 'phone', target: meta.target ?? null, generation: null,
    setup: meta.setup ?? null, visibleActions: [], expected: meta.expected ?? null, observed: {},
    commandId: null, inputId: null, dispatchOrder: null, subscriptionOrLeaseFacts: null,
    screenshots: [], structureEvidence: [], trace: null, console: [], pageerrors: [], network: [], websockets: [],
    screenshotsActuallyViewed: false, viewedScreenshots: [],
    defectId: null, cause: null, fixCommit: null, rerunResult: null,
  };
  let counter = 0;
  const ev = {
    record,
    dir,
    file: name => path.join(dir, `${String(++counter).padStart(2, '0')}-${name}`),
    action: text => record.visibleActions.push(text),
    observe: (key, value) => { record.observed[key] = value; },
  };

  let browser = null;
  let stack = null;
  const contexts = [];
  const started = Date.now();
  try {
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
    record.browser = {
      version: browser.version(), viewport: MOBILE.viewport, isMobile: MOBILE.isMobile,
      hasTouch: MOBILE.hasTouch, locale: MOBILE.locale, theme: meta.theme ?? 'dark（官方默认，跟随系统）',
    };
    if (mode === 'controlled' && !noStack) {
      stack = await startControlledStack(stackOptions ?? {});
      url ??= stack.pageUrl; // 以 / 结尾；下方统一去尾斜杠
      token ??= stack.tokens.phone;
      record.actor = meta.actor ?? 'phone';
      record.target = { mid: stack.mid, sid: stack.sid, workspaceIdentity: null, taskId: meta.taskId ?? null };
    }
    const baseUrl = String(url).replace(/\/+$/, '');
    const loginToken = token;

    const newPage = async (label, { contextOptions = {} } = {}) => {
      const context = await browser.newContext({ ...MOBILE, ...contextOptions });
      contexts.push(context);
      const page = await context.newPage();
      attachCollectors(page, record);
      const wrapped = wrapPage(page, ev, label);
      return { context, page, ...wrapped };
    };
    const primary = await newPage('phone-1');

    const t = {
      id, mode, runId, stack, baseUrl, loginToken, ev, record, dir,
      browser, newPage, page: primary.page, shot: primary.shot, a11y: primary.a11y, bodyText: primary.bodyText,
      /** 登录门 → 输入手机令牌 → 连接 → 官方设备列表出现 */
      async login(target = primary, { token: override = loginToken, expectDevice = true } = {}) {
        await target.page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
        await target.page.waitForSelector('input', { timeout: 20_000 });
        if (override !== null) await target.page.fill('input', override);
        ev.action('打开站点，观察登录门');
        if (override !== null) {
          ev.action(`输入手机令牌并点击连接`);
          await target.page.getByRole('button', { name: /连接/ }).click();
        }
        if (expectDevice) {
          await target.page.waitForSelector('text=本机（经 hub）', { timeout: 30_000 });
          ev.action('等待官方设备列表出现');
        }
      },
      /** 点击设备 → 配对 → 桥接 → 官方 Root */
      async openDevice(target = primary) {
        ev.action('点击设备卡片');
        await target.page.getByText('本机（经 hub）', { exact: true }).first().click();
      },
      setTarget(patch) { Object.assign(record.target ??= {}, patch); },
      sleep: ms => new Promise(r => setTimeout(r, ms)),
      async codex(pathname, body, { method = 'POST' } = {}) {
        if (!stack) throw new Blocked('codex() 仅受控栈可用');
        const res = await fetch(stack.baseUrl + pathname, {
          method, headers: { authorization: `Bearer ${stack.tokens.codex}`, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(45_000),
        });
        return res.json();
      },
      async adminObserve() {
        if (!stack) return null;
        return fetch(stack.baseUrl + '/v1/admin/observe', { headers: { authorization: `Bearer ${stack.tokens.admin}` } }).then(r => r.json());
      },
    };

    if (setup) await setup(t);
    await Promise.race([
      fn(t),
      new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error(`用例超时 ${timeoutMs}ms`), { code: 'case-timeout' })), timeoutMs)),
    ]);
    record.status = 'PASS';
  } catch (error) {
    if (error?.name === 'Blocked') {
      record.status = 'BLOCKED';
      record.error = { message: String(error.message).slice(0, 600), recovery: error.recovery };
    } else {
      record.status = 'FAIL';
      record.error = { name: error?.name, message: String(error?.message || error).slice(0, 1200), stack: String(error?.stack || '').slice(0, 1500) };
    }
    // 失败现场：尽力留一张末态截图与结构树
    try {
      const page = contexts[0]?.pages()[0];
      if (page && !page.isClosed()) {
        const file = path.join(dir, `${String(counter + 1).padStart(2, '0')}-failure-final.png`);
        await page.screenshot({ path: file }).catch(() => {});
        const snapshot = await page.locator('body').ariaSnapshot().catch(() => '（不可用）');
        fs.writeFileSync(path.join(dir, 'failure-final.a11y.yml'), String(snapshot).slice(0, 200_000));
        record.failureFinal = { screenshot: path.relative(ROOT, file), bodyText: (await page.locator('body').innerText().catch(() => '')).slice(0, 3000) };
      }
    } catch { /* 现场采集失败不影响结论 */ }
  } finally {
    record.durationMs = Date.now() - started;
    for (const context of contexts) await context.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (stack) await stack.stop();
    fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify(record, null, 2));
    fs.writeFileSync(path.join(dir, 'hub.log'), stack ? stack.logs() : '');
    modeEntry.attempts.push({ attempt, status: record.status, time: record.time, dir: path.relative(ROOT, dir), error: record.error?.message ?? null });
    modeEntry.latest = { status: record.status, attempt, dir: path.relative(ROOT, dir) };
    entry.modes[mode] = modeEntry;
    entry.summary = meta.summary ?? entry.summary ?? null;
    entry.env = meta.env ?? entry.env ?? null;
    index.cases[id] = entry;
    fs.mkdirSync(runDir(runId), { recursive: true });
    fs.writeFileSync(path.join(runDir(runId), 'index.json'), JSON.stringify(index, null, 2));
  }
  return record;
}
