// 受控栈编排（DEV-17）：假桌面 relay + 真实 hub 子进程（上游指夹具）+ 真实候选页静态资源。
// 用法（Playwright spec 内）：
//   const stack = await startControlledStack({ channelsFactory, bootstrapExtras });
//   ... 用 stack.pageUrl / stack.hubBaseUrl / stack.relay.state 断言 ...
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

export async function startControlledStack({
  sid = 'fixture-sid-1', mid = 'fixture-mid-1', name = '夹具桌面',
  workspacePath = '/tmp/fixture-workspace',
  channelsFactory,
  bootstrapExtras = {},
  webDist = path.join(ROOT, 'hub/web-dist'),
  hubEnv = {},
} = {}) {
  const state = { received: [], subscribes: [], unsubscribes: [], resyncs: [], commands: [], bridgesOpened: 0, bridgeDisposes: [], frameListenArgs: [], kicked: false };
  const relay = createFakeDesktopRelay({
    sid, mid, name, workspacePath, bootstrapExtras,
    // workspacePathOf 供夹具按桥工作区推导默认值；channelsFactory 可完全替换服务面
    channelsFactory: ctx => channelsFactory
      ? channelsFactory({ ...ctx, state })
      : createFixtureChannels({ state, workspacePathOf: () => ctx.workspacePath }),
    log: m => hubLog.push(`[fixture-relay] ${m}\n`),
  });
  const { httpOrigin } = await relay.listen();

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'controlled-hub-'));
  const tokens = { admin: randomToken(), codex: randomToken(), phone: randomToken() };
  const port = 19000 + Math.floor(Math.random() * 2000);
  const hub = spawn(process.execPath, [path.join(ROOT, 'hub/server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      ZCODE_HUB_DATA: dataDir,
      ZCODE_HUB_PORT: String(port),
      ZCODE_HUB_ADMIN_TOKEN: tokens.admin,
      ZCODE_HUB_CODEX_TOKEN: tokens.codex,
      ZCODE_HUB_PHONE_TOKEN: tokens.phone,
      ZCODE_RELAY_FIXTURE_ORIGIN: httpOrigin,
      ZCODE_HUB_WEB: webDist, // 页面构建目录（验收用 hub/web-dist；调试可指向 development 模式包）
      BROKER_DEBUG: process.env.BROKER_DEBUG ?? '',
      ZCODE_HUB_DEBUG: process.env.ZCODE_HUB_DEBUG ?? '',
      ...hubEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const hubLog = [];
  hub.stderr.on('data', chunk => hubLog.push(chunk.toString()));

  const baseUrl = `http://127.0.0.1:${port}`;
  // 等 healthz
  let healthy = false;
  for (let i = 0; i < 40 && !healthy; i += 1) {
    await sleep(250);
    healthy = await fetch(`${baseUrl}/healthz`).then(r => r.ok).catch(() => false);
  }
  if (!healthy) {
    relay.close();
    hub.kill();
    throw new Error(`受控 hub 未就绪：${hubLog.slice(-10).join('')}`);
  }
  // 推凭据（link 形状对齐 parseLink：zcode.z.ai/remote/v4?sid&mid）
  const link = `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(sid)}&mid=${encodeURIComponent(mid)}&name=${encodeURIComponent(name)}`;
  await fetch(`${baseUrl}/v1/admin/credentials`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${tokens.admin}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jwt: 'fixture-jwt-' + randomToken(), provider: 'zai', name: 'fixture-account', link }),
  });
  // 触发上游连接（sessions 调用 → getUpstream().call → connect），随后轮询状态
  await fetch(`${baseUrl}/v1/sessions?limit=1`, {
    headers: { authorization: `Bearer ${tokens.codex}` },
  }).catch(() => {});
  // 等上游连上夹具（ticket→ws→bridge→handshake）
  let connected = false;
  for (let i = 0; i < 60 && !connected; i += 1) {
    await sleep(250);
    const status = await fetch(`${baseUrl}/v1/admin/status`, {
      headers: { authorization: `Bearer ${tokens.admin}` },
    }).then(r => r.json()).catch(() => null);
    connected = status?.upstream?.connected === true;
  }
  if (!connected) {
    relay.close(); hub.kill();
    throw new Error(`受控上游未连上夹具：${hubLog.slice(-15).join('')}`);
  }

  return {
    relay, hub, baseUrl, tokens, state, dataDir, workspacePath, sid, mid,
    pageUrl: `${baseUrl}/`,
    logs: () => hubLog.join(''),
    async stop() {
      hub.kill('SIGTERM');
      relay.close();
      await sleep(150);
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
    },
  };
}
