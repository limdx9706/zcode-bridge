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

/** 有界等待：promise 超时即抛错（带段名）。用于用例预算之外的每一段等待——
 *  H08 教训（2026-12-09）：browser.newContext 卡死 14 分钟发生在用例预算定时器
 *  创建之前，预算根本没开始计时；teardown 段同理，卡死会把整批 runner 挂住。 */
const withTimeout = async (promise, ms, label) => {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`等待超时 ${ms}ms：${label}`)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
};

export const gitSha = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
/** 页面源码提交：最后一次改动 web/ 的提交。buildId 前 12 位取自构建时的 HEAD，
 *  但只有 web/ 变了才需要重建——与页面无关的提交不影响「生产构建是否最新」的判定。 */
export const pageSourceSha = () => execFileSync('git', ['log', '-1', '--format=%H', '--', 'web'], { cwd: ROOT, encoding: 'utf8' }).trim();
/** web/ 有未提交改动时，无法按提交判定生产构建是否最新。 */
export const pageSourceDirty = () => execFileSync('git', ['status', '--porcelain', '--', 'web'], { cwd: ROOT, encoding: 'utf8' }).trim().length > 0;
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
  // 证据文件名统一为 "序号-名称"；用例传入的名称若自带序号前缀则去掉，避免 "01-01-xxx"
  const clean = name => String(name).replace(/^\d+-/, '');
  const shot = async (name, { fullPage = false } = {}) => {
    const file = ev.file(`${clean(name)}.png`);
    await page.screenshot({ path: file, fullPage });
    ev.record.screenshots.push({ label, name, file: path.relative(ROOT, file) });
    return file;
  };
  const a11y = async name => {
    const snapshot = String(await page.locator('body').ariaSnapshot().catch(error => `ariaSnapshot 失败: ${error?.message}`));
    const file = ev.file(`${clean(name)}.a11y.yml`);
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
    gitSha: gitSha(), pageSourceSha: pageSourceSha(), pageSourceDirty: pageSourceDirty(),
    buildId: buildInfo().buildId, mode,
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
    // 启动段每段单独有界（用例预算定时器在 setup 前才创建，罩不住这里的等待）
    browser = await withTimeout(chromium.launch({ executablePath: CHROME, headless: true }), 60_000, 'chromium.launch');
    record.browser = {
      version: browser.version(), viewport: MOBILE.viewport, isMobile: MOBILE.isMobile,
      hasTouch: MOBILE.hasTouch, locale: MOBILE.locale, theme: meta.theme ?? 'dark（官方默认，跟随系统）',
    };
    if (mode === 'controlled' && !noStack) {
      stack = await withTimeout(startControlledStack(stackOptions ?? {}), 60_000, 'startControlledStack');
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
    const primary = await withTimeout(newPage('phone-1'), 60_000, 'newPage');

    // 触屏语义：tap 后把鼠标移开——Playwright 的 click 会把鼠标留在元素上触发 hover 提示框，
    // 真机触屏没有这一步（窄屏下提示框会被挤成一列压住列表）。
    const tapOn = async (target, locator, label) => {
      await locator.tap();
      await target.page.mouse.move(0, 0);
      ev.action(`tap ${label}`);
    };

    const t = {
      id, mode, runId, stack, baseUrl, loginToken, ev, record, dir,
      browser, newPage,
      setTarget(patch) { Object.assign(record.target ??= {}, patch); },
      page: primary.page, shot: primary.shot, a11y: primary.a11y, bodyText: primary.bodyText,
      /** 当前用例默认操作的设备（受控栈：默认目标；live：真实桌面设备名） */
      device: stack?.devices?.[0] ?? { name: 'jylbnq89', mid: null, sid: null },
      /** 登录门 → 输入手机令牌 → 连接 → 官方设备列表出现 */
      async login(target = primary, { token: override = loginToken, expectDevice = true } = {}) {
        await target.page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
        // 已登录（刷新/回跳场景）没有登录门：等登录门、设备入口或首页任务列表其一
        await target.page.waitForSelector('input', { timeout: 8_000 }).catch(() => {});
        if (!(await target.page.locator('input').count())) {
          ev.action('页面已登录（无登录门）');
          await target.page.getByText('任务列表', { exact: true }).first().waitFor({ timeout: 40_000 }).catch(async () => {
            if (expectDevice) await target.page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
          });
          return;
        }
        // live 刷新/回跳可能已登录——无登录门且 override=null 时视为正常（直接进首页）
        if (override !== null) await target.page.fill('input', override);
        ev.action('打开站点，观察登录门');
        if (override !== null) {
          ev.action('输入手机令牌并点击连接');
          await target.page.getByRole('button', { name: /连接/ }).click();
          await target.page.mouse.move(0, 0);
        }
        if (expectDevice) {
          await target.page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 30_000 });
          ev.action('等待官方设备列表出现');
        }
      },
      /** 点击设备卡片 → 配对 → 桥接 → 官方 Root（首页） */
      async openDevice(device = t.device, target = primary, { waitHome = true } = {}) {
        if (!device) throw new Error('openDevice 需要设备（stack.devices[i]）');
        ev.action(`点击设备卡片「${device.name}」`);
        // 设备卡在 listitem 内；顶部"切换设备：xxx"按钮同文本，必须范围限定
        const card = target.page.getByRole('listitem').getByRole('button', { name: new RegExp(device.name) }).first()
          .or(target.page.getByRole('list').getByRole('button', { name: new RegExp(device.name) }).first());
        await card.waitFor({ timeout: 20_000 });
        await card.tap();
        await target.page.mouse.move(0, 0);
        t.setTarget({ mid: device.mid, sid: device.sid, taskId: null });
        if (waitHome) await t.waitHome(target);
      },
      /** 等官方首页（任务列表）可见 */
      async waitHome(target = primary, timeout = 40_000) {
        await target.page.getByText('任务列表', { exact: true }).waitFor({ timeout });
        ev.action('首页任务列表已显示');
      },
      /** tap 一个元素（触屏语义） */
      async tap(locator, label, target = primary) { await tapOn(target, locator, label); },
      /** 首页点任务标题进入会话，等会话页（输入框）出现 */
      async openTask(title, target = primary, { textTimeout = mode === 'live-desktop' ? 90_000 : 30_000 } = {}) {
        // 首页任务多时折叠（每页 5 条 + 显示更多）：逐页展开直到目标可见
        for (let round = 0; round < 20 && !(await target.page.getByText(title, { exact: true }).count()); round += 1) {
          const more = target.page.getByRole('button', { name: /显示更多/ }).first();
          if (!(await more.count())) break;
          await more.tap();
          await target.page.mouse.move(0, 0);
          await target.page.waitForTimeout(mode === 'live-desktop' ? 800 : 400);
        }
        ev.action(`tap 任务「${title}」`);
        await target.page.getByText(title, { exact: true }).first().tap();
        await target.page.mouse.move(0, 0);
        await target.page.getByRole('textbox').waitFor({ timeout: textTimeout });
        // 等页面订阅 tap 就绪（输入框出现后 UI 还要 handshake+attach+register tap；
        // 此前注入交互的 delta 因 tap 未就绪被丢弃——E01 教训）
        await target.page.waitForTimeout(mode === 'live-desktop' ? 3000 : 1200);
        ev.action('会话页输入框已出现');
      },
      /** 返回任务首页 */
      async backHome(target = primary) {
        const back = target.page.getByRole('button', { name: /返回任务首页/ });
        if (await back.count()) { await tapOn(target, back.first(), '返回任务首页'); await t.waitHome(target); }
      },
      composer: (target = primary) => target.page.getByRole('textbox').last(),
      /** 输入正文（逐字，触屏聚焦） */
      async type(text, target = primary) {
        await tapOn(target, t.composer(target), '输入框');
        await target.page.keyboard.type(text, { delay: 12 });
        ev.action(`输入 ${JSON.stringify(text.slice(0, 40))}${text.length > 40 ? '…' : ''}`);
      },
      async send(target = primary) { await tapOn(target, target.page.getByRole('button', { name: '发送', exact: true }), '发送'); },
      /** 断言文本可见 */
      async seeText(text, target = primary, timeout = 15_000) {
        await target.page.getByText(text, { exact: false }).first().waitFor({ timeout });
        ev.observe(`seen:${text.slice(0, 30)}`, true);
      },
      async count(locator) { return locator.count(); },
      sleep: ms => new Promise(r => setTimeout(r, ms)),
      /** 等待条件成立（轮询），超时抛错 */
      async until(check, { timeout = 15_000, interval = 200, what = '条件' } = {}) {
        const deadline = Date.now() + timeout;
        for (;;) {
          const value = await check();
          if (value) return value;
          if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
          await new Promise(r => setTimeout(r, interval));
        }
      },
      // 默认 GET（列表/历史多为 GET）；带 body 时自动 POST（与 CLI/hub API 语义一致）
      async codex(pathname, body, { method, target } = {}) {
        if (!stack) throw new Blocked('codex() 仅受控栈可用');
        const effective = method ?? (body !== undefined ? 'POST' : 'GET');
        const res = await fetch(stack.baseUrl + pathname + (target ? `?target=${encodeURIComponent(target)}` : ''), {
          method: effective, headers: { authorization: `Bearer ${stack.tokens.codex}`, 'content-type': 'application/json' },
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

    // 预算罩住 setup + fn 两段（此前 setup 在预算外：prepare/登录门卡死会无限等）。
    let budgetReject;
    const budget = new Promise((_, reject) => { budgetReject = reject; });
    budget.catch(() => {}); // 超时后无人再消费它，避免悬挂 rejection
    const budgetTimer = setTimeout(
      () => budgetReject(Object.assign(new Error(`用例超时 ${timeoutMs}ms`), { code: 'case-timeout' })),
      timeoutMs,
    );
    try {
      await Promise.race([
        (async () => { if (setup) await setup(t); await fn(t); })(),
        budget,
      ]);
    } finally { clearTimeout(budgetTimer); }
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
    record.evidenceDir = path.relative(ROOT, dir);
    // teardown 的每一段等待都有界（H06/H08 教训：清理段卡死会把整批 runner 挂死）；
    // 超时不吞掉——记录 fault，PASS 降级为 FAIL，record/hub.log 照常落盘留证。
    const teardownFaults = [];
    try { await withTimeout(Promise.all(contexts.map(c => c.close().catch(() => {}))), 15_000, 'context.close'); }
    catch (error) { teardownFaults.push(String(error.message)); }
    try { await withTimeout(browser?.close().catch(() => {}) ?? Promise.resolve(), 15_000, 'browser.close'); }
    catch (error) {
      teardownFaults.push(String(error.message));
      try { browser?.process()?.kill('SIGKILL'); } catch { /* 兜底强杀浏览器 */ }
    }
    if (stack) {
      try { await withTimeout(stack.stop(), 20_000, 'stack.stop'); }
      catch (error) {
        teardownFaults.push(String(error.message));
        try { stack.hub?.kill('SIGKILL'); } catch { /* 兜底强杀 hub */ }
      }
    }
    if (teardownFaults.length) {
      record.teardownFaults = teardownFaults;
      if (record.status === 'PASS') {
        record.status = 'FAIL';
        record.error = { name: 'TeardownTimeout', message: teardownFaults.join('；').slice(0, 1200) };
      }
    }
    fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify(record, null, 2));
    fs.writeFileSync(path.join(dir, 'hub.log'), stack ? stack.logs() : '');
    fs.writeFileSync(path.join(dir, 'fixture-state.json'), JSON.stringify({
      mutations: stack?.state?.mutations ?? [], taskMutations: stack?.state?.taskMutations ?? [],
      commands: stack?.state?.commands?.filter(Boolean).map(c => c.type) ?? [],
      unhandled: stack?.state?.unhandled ?? [], unsupported: stack?.state?.unsupported ?? [],
      controllerCalls: stack?.state?.controllerCalls ?? [],
      commandDetails: stack?.state?.commands?.filter(Boolean).map(c => ({ type: c.type, sessionId: c.sessionId, payloadSessionId: c.payload?.sessionId, hasText: Boolean(c.payload?.text) })) ?? [],
    }, null, 2));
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
