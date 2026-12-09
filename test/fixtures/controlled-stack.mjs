// 受控栈编排（DEV-17）：假桌面 relay + 真实 hub 子进程（上游指夹具）+ 真实候选页静态资源。
// 支持多设备（DEV-04）：每个设备一个夹具桌面 relay、一套配对；首个登记的设备为默认目标。
// 用法（Playwright spec 内）：
//   const stack = await startControlledStack({ channelsFactory });              // 单设备（兼容）
//   const stack = await startControlledStack({ devices: [{ sid, mid, name, workspacePath, channelsFactory? }, ...] });
//   ... 用 stack.pageUrl / stack.devices[i].state / stack.admin() 断言 ...
//   await stack.stop();
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createFakeDesktopRelay } from './fake-desktop-relay.mjs';
import { createFixtureChannels } from './fixture-services.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const randomToken = () => crypto.randomBytes(24).toString('base64url');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 有界停子进程：SIGTERM → 等退出 graceMs → SIGKILL → 再等 2s → 仍不退则抛错。
 *  H06 教训（2026-12-09）：restartHub 换代后的 hub 卡死在同步段不响应 SIGTERM，
 *  旧 stop() 固定 sleep(150) 就返回——孤儿 hub 拽着 runner 的 stdio 管道把整批挂死。
 *  收尾的每一段等待必须有界，杀不死就大声失败，绝不静默留孤儿。 */
export async function killHub(child, { graceMs = 3000 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', () => resolve(true)));
  child.kill('SIGTERM');
  let dead = await Promise.race([exited, sleep(graceMs).then(() => false)]);
  if (!dead) {
    child.kill('SIGKILL');
    dead = await Promise.race([exited, sleep(2000).then(() => false)]);
  }
  if (!dead) throw new Error(`受控 hub 进程未随 SIGTERM/SIGKILL 退出（pid=${child.pid}）`);
}
const newState = () => ({
  received: [], subscribes: [], unsubscribes: [], resyncs: [], commands: [], bridgesOpened: 0,
  bridgeDisposes: [], frameListenArgs: [], kicked: false, unhandled: [], unsupported: [],
});

export async function startControlledStack({
  sid = 'fixture-sid-1', mid = 'fixture-mid-1', name = '夹具桌面',
  workspacePath = '/tmp/fixture-workspace',
  channelsFactory,
  bootstrapExtras = {},
  webDist = path.join(ROOT, 'hub/web-dist'),
  hubEnv = {},
  accountName = 'fixture-account',
  /** 多设备定义（给出则忽略上面的单设备参数）：[{ sid, mid, name, workspacePath, channelsFactory?, bootstrapExtras?, online? }] */
  devices = null,
} = {}) {
  const defs = devices ?? [{ sid, mid, name, workspacePath, channelsFactory, bootstrapExtras }];
  const hubLog = [];
  const deviceEntries = [];

  const startRelay = def => {
    const state = newState();
    const relay = createFakeDesktopRelay({
      sid: def.sid, mid: def.mid, name: def.name, workspacePath: def.workspacePath,
      workspaces: def.workspaces ?? null,
      online: def.online ?? true,
      bootstrapExtras: def.bootstrapExtras ?? {},
      extraDeviceRows: def.extraDeviceRows ?? [],
      platformHandlers: def.platformHandlers ?? {},
      channelsFactory: ctx => (def.channelsFactory
        ? def.channelsFactory({ ...ctx, state })
        : channelsFactory
          ? channelsFactory({ ...ctx, state })
          : createFixtureChannels({ state, workspacePathOf: () => ctx.workspacePath })),
      log: message => hubLog.push(`[fixture-relay:${def.mid}] ${message}\n`),
    });
    const entry = { def, state, relay, httpOrigin: null, jwt: 'fixture-jwt-' + randomToken(), ref: null };
    deviceEntries.push(entry);
    return entry;
  };

  for (const def of defs) {
    const entry = startRelay(def);
    entry.httpOrigin = (await entry.relay.listen()).httpOrigin;
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'controlled-hub-'));
  const tokens = { admin: randomToken(), codex: randomToken(), phone: randomToken() };
  const port = 19000 + Math.floor(Math.random() * 2000);
  const originsBySid = () => JSON.stringify(Object.fromEntries(deviceEntries.map(entry => [entry.def.sid, entry.httpOrigin])));
  let hub = null;
  const spawnHub = () => {
    const child = spawn(process.execPath, [path.join(ROOT, 'hub/server.mjs')], {
      cwd: ROOT,
      env: {
        ...process.env,
        ZCODE_HUB_DATA: dataDir,
        ZCODE_HUB_PORT: String(port),
        ZCODE_HUB_ADMIN_TOKEN: tokens.admin,
        ZCODE_HUB_CODEX_TOKEN: tokens.codex,
        ZCODE_HUB_PHONE_TOKEN: tokens.phone,
        ZCODE_RELAY_FIXTURE_ORIGIN: deviceEntries[0].httpOrigin,
        ZCODE_RELAY_FIXTURE_ORIGINS: originsBySid(),
        ZCODE_HUB_WEB: webDist, // 页面构建目录（验收用 hub/web-dist；调试可指向 development 模式包）
        BROKER_DEBUG: process.env.BROKER_DEBUG ?? "1",
        ZCODE_HUB_DEBUG: process.env.ZCODE_HUB_DEBUG ?? '',
        ...hubEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', chunk => hubLog.push(chunk.toString()));
    return child;
  };
  hub = spawnHub();

  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = token => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
  // 等 healthz
  let healthy = false;
  for (let i = 0; i < 40 && !healthy; i += 1) {
    await sleep(250);
    healthy = await fetch(`${baseUrl}/healthz`).then(r => r.ok).catch(() => false);
  }
  if (!healthy) {
    for (const entry of deviceEntries) entry.relay.close();
    hub.kill();
    throw new Error(`受控 hub 未就绪：${hubLog.slice(-10).join('')}`);
  }

  const pairingLink = def => `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(def.sid)}&mid=${encodeURIComponent(def.mid)}&name=${encodeURIComponent(def.name)}`;
  /** 向 hub 登记一个设备的配对（PUT /v1/admin/credentials）；首个登记的即默认目标。 */
  const pushPairing = async entry => {
    const res = await fetch(`${baseUrl}/v1/admin/credentials`, {
      method: 'PUT', headers: headers(tokens.admin),
      body: JSON.stringify({ jwt: entry.jwt, provider: 'zai', name: accountName, link: pairingLink(entry.def) }),
    }).then(r => r.json());
    if (!res.ok) throw new Error(`配对推送失败：${JSON.stringify(res)}`);
    entry.ref = res.target;
    return res;
  };
  for (const entry of deviceEntries) await pushPairing(entry);

  // 触发默认目标首连（sessions 调用 → call → connect），随后轮询状态
  await fetch(`${baseUrl}/v1/sessions?limit=1`, { headers: headers(tokens.codex) }).catch(() => {});
  let connected = false;
  for (let i = 0; i < 60 && !connected; i += 1) {
    await sleep(250);
    const status = await fetch(`${baseUrl}/v1/admin/status`, { headers: headers(tokens.admin) }).then(r => r.json()).catch(() => null);
    connected = status?.upstream?.connected === true;
  }
  if (!connected) {
    for (const entry of deviceEntries) entry.relay.close();
    hub.kill();
    throw new Error(`受控上游未连上夹具：${hubLog.slice(-15).join('')}`);
  }

  const publicDevice = entry => ({
    sid: entry.def.sid, mid: entry.def.mid, name: entry.def.name, ref: entry.ref,
    workspacePath: entry.def.workspacePath, httpOrigin: entry.httpOrigin,
    workspaces: entry.def.workspaces ?? null,
    relay: entry.relay, state: entry.state,
  });

  const stack = {
    /** 当前代 hub 子进程。读写都落到闭包变量：h-recovery 手工换代时会直接
     *  stack.hub = 新进程，stop()/killHub 必须拿得到最新一代（旧实现闭包与属性
     *  脱节，teardown 把 SIGTERM 打在已死的 pid 上，新一代 hub 成孤儿挂死整批）。 */
    get hub() { return hub; },
    set hub(child) { hub = child; },
    baseUrl, tokens, dataDir, hubLog,
    devices: deviceEntries.map(publicDevice),
    /** 运行中新增一台设备：起夹具桌面 + 登记配对（不改默认目标）。
     *  顺序约束：先登记夹具源再推配对——PUT credentials 的回执经 targetsSummary 为新目标
     *  建上游（contextFor 缓存 relayDeps），届时 override 必须已存在，否则上游被缓存到
     *  默认夹具源上（device-not-owned 死循环）。 */
    async addDevice(def) {
      const entry = startRelay(def);
      entry.httpOrigin = (await entry.relay.listen()).httpOrigin;
      // hub 进程启动时未知此设备：登记其夹具源（仅夹具模式存在的管理端点）
      await fetch(`${baseUrl}/v1/admin/fixture-origin`, {
        method: 'PUT', headers: headers(tokens.admin),
        body: JSON.stringify({ sid: def.sid, origin: entry.httpOrigin }),
      }).catch(() => {});
      await pushPairing(entry);
      const device = publicDevice(entry);
      stack.devices.push(device);
      return device;
    },
    /** 删除一台设备的配对并关闭其夹具桌面。 */
    async removeDevice(targetSid) {
      const index = deviceEntries.findIndex(entry => entry.def.sid === targetSid);
      if (index < 0) return false;
      const entry = deviceEntries[index];
      await fetch(`${baseUrl}/v1/admin/credentials?target=${encodeURIComponent(entry.ref)}`, { method: 'DELETE', headers: headers(tokens.admin) }).catch(() => {});
      entry.relay.close();
      deviceEntries.splice(index, 1);
      stack.devices = deviceEntries.map(publicDevice);
      return true;
    },
    admin: (pathname, { method = 'GET', body } = {}) => fetch(baseUrl + pathname, {
      method, headers: headers(tokens.admin), body: body === undefined ? undefined : JSON.stringify(body),
    }).then(r => r.json()),
    /** Codex 通道调用（旧 API：不带 target 即默认目标）。 */
    codex: (pathname, { method = 'GET', body, target } = {}) => fetch(baseUrl + pathname + (target ? `?target=${encodeURIComponent(target)}` : ''), {
      method, headers: headers(tokens.codex), body: body === undefined ? undefined : JSON.stringify(body),
    }).then(r => r.json()),
    pageUrl: `${baseUrl}/`,
    logs: () => hubLog.join(''),
    async stop() {
      await killHub(hub);
      for (const entry of deviceEntries) entry.relay.close();
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
    },
    /** F8（0.8.3）：只重启 hub 进程（凭据落盘的 dataDir 与 relay 都不动）——
     *  用来验证「hub 起来后对已登记目标主动建连」。返回新的 healthz 等待由用例自己做。 */
    async restartHub() {
      await killHub(hub); // 等旧进程确认退出再拉起，避免端口/数据目录被上一代占着
      hub = spawnHub();
      let healthy = false;
      for (let i = 0; i < 40 && !healthy; i += 1) {
        await sleep(250);
        healthy = await fetch(`${baseUrl}/healthz`).then(r => r.ok).catch(() => false);
      }
      if (!healthy) throw new Error(`重启后的 hub 未就绪：${hubLog.slice(-10).join('')}`);
    },
  };
  // 单设备兼容字段（首个 = 默认设备）
  const primary = stack.devices[0];
  Object.assign(stack, {
    relay: primary.relay, state: primary.state, workspacePath: primary.workspacePath,
    sid: primary.sid, mid: primary.mid, name: primary.name,
  });
  return stack;
}
