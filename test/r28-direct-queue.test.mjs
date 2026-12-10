// R28-A：direct 传输的排队/等待只走已配对且同设备的 hub；send/guide 保持直连。
// 用受控 hub + 夹具桌面做真实 HTTP/协议链路（不连生产、不占生产 direct 上游）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge } from '../lib/bridge.mjs';
import { createSessionService } from '../lib/session-service.mjs';
import { withRelay } from '../lib/terminal.mjs';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const SESSION = 'sess_fixture-a';
const makeDeps = origin => ({
  fetcher: async (input, init) => {
    const url = typeof input === 'string' ? new URL(input) : input;
    return fetch(origin + url.pathname, init);
  },
  createSocket: url => {
    const parsed = new URL(url);
    return new WebSocket(origin.replace(/^http/, 'ws') + parsed.pathname + parsed.search);
  },
});

test('R28-A：direct 显式 queue/auto 入 hub deferred；wait 按句柄走 hub，跨进程仍可续等', { timeout: 120_000 }, async () => {
  const stack = await startControlledStack({});
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r28-direct-queue-'));
  let connects = 0;
  const configFor = hub => ({
    loadAuth: () => ({ jwt: 'fixture-jwt-direct', provider: 'zai', name: '直连账号', expiresAt: Date.now() + 600_000 }),
    authSummary: () => ({ loggedIn: true, provider: 'zai', name: '直连账号' }),
    loadLink: () => `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(stack.sid)}&mid=${encodeURIComponent(stack.mid)}`,
    loadHub: () => hub, loadCodexToken: () => stack.tokens.codex,
    home: () => homeDir,
  });
  const bridgeOf = hub => createBridge({
    transport: 'direct', env: {}, config: configFor(hub),
    deviceProbe: async () => [{ device_sid: stack.sid, device_mid: stack.mid, online: true, name: stack.name }],
    connect: (options, run) => {
      connects += 1;
      return withRelay({ ...options, deps: makeDeps(stack.devices[0].httpOrigin) }, run);
    },
  });
  try {
    stack.state.setPhase(SESSION, 'running');
    const bridge = bridgeOf({ url: stack.baseUrl });
    const queued = await bridge.call('zcode_send_message',
      { session_id: SESSION, text: 'R28A_direct_queue', mode: 'queue', wait_seconds: 0 });
    assert.equal(queued.ok, true, JSON.stringify(queued).slice(0, 400));
    assert.equal(queued.delivery, 'deferred');
    assert.ok(queued.operation_id);
    assert.equal(connects, 0, '排队不应建立 direct 上游');
    assert.equal(stack.state.commands.filter(c => c?.payload?.text === 'R28A_direct_queue').length, 0);
    const listed = await fetch(`${stack.baseUrl}/v1/hub-queue`, { headers: { authorization: `Bearer ${stack.tokens.codex}` } }).then(r => r.json());
    assert.ok(listed.items.some(item => item.operation_id === queued.hub_operation_id));

    const held = await bridge.call('zcode_wait', { operation_id: queued.operation_id, timeout_ms: 1000 });
    assert.equal(held.status, 'working', JSON.stringify(held).slice(0, 300));
    assert.equal(connects, 0, '等待 hub 句柄不应建 direct 上游');

    stack.state.setPhase(SESSION, 'completedSuccess');
    const done = await bridge.call('zcode_wait', { operation_id: queued.operation_id, timeout_ms: 30_000 });
    assert.equal(done.status, 'completed', JSON.stringify(done).slice(0, 300));
    assert.equal(stack.state.commands.filter(c => c?.payload?.text === 'R28A_direct_queue').length, 1);
    await bridge.close();

    // 跨进程：同一 home 的新 bridge 按落盘句柄继续走 hub，不打开 direct 上游
    const restarted = bridgeOf({ url: stack.baseUrl });
    const again = await restarted.call('zcode_wait', { operation_id: queued.operation_id, timeout_ms: 3000 });
    assert.equal(again.status, 'completed', JSON.stringify(again).slice(0, 300));
    assert.equal(connects, 0);

    // auto 有 hub 时由 hub 按会话快照判定：夹具运行中且路由=guide，故保持插话语义；
    // 无论判定成哪种，都不由 direct 侧凭猜测决定、也不打开 direct 上游。
    stack.state.setPhase(SESSION, 'running');
    const auto = await restarted.call('zcode_send_message',
      { session_id: SESSION, text: 'R28A_direct_auto', mode: 'auto', wait_seconds: 0 });
    assert.equal(auto.ok, true, JSON.stringify(auto).slice(0, 300));
    assert.equal(auto.delivery, 'guide', JSON.stringify(auto).slice(0, 300));
    assert.equal(connects, 0);

    await restarted.close();
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    await stack.stop();
  }
});

test('R28-A：direct 显式 queue 遇空闲会话 → hub 直接 startNow 发出，回执文案与实际投递一致', { timeout: 120_000 }, async () => {
  const stack = await startControlledStack({});
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r28-direct-idle-'));
  let connects = 0;
  const configFor = hub => ({
    loadAuth: () => ({ jwt: 'fixture-jwt-direct', provider: 'zai', name: '直连账号', expiresAt: Date.now() + 600_000 }),
    authSummary: () => ({ loggedIn: true, provider: 'zai', name: '直连账号' }),
    loadLink: () => `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(stack.sid)}&mid=${encodeURIComponent(stack.mid)}`,
    loadHub: () => hub, loadCodexToken: () => stack.tokens.codex,
    home: () => homeDir,
  });
  const bridge = createBridge({
    transport: 'direct', env: {}, config: configFor({ url: stack.baseUrl }),
    deviceProbe: async () => [{ device_sid: stack.sid, device_mid: stack.mid, online: true, name: stack.name }],
    connect: (options, run) => {
      connects += 1;
      return withRelay({ ...options, deps: makeDeps(stack.devices[0].httpOrigin) }, run);
    },
  });
  try {
    stack.state.setPhase(SESSION, 'completedSuccess');
    const sent = await bridge.call('zcode_send_message',
      { session_id: SESSION, text: 'R28A_direct_idle_queue', mode: 'queue', wait_seconds: 0 });
    assert.equal(sent.ok, true, JSON.stringify(sent).slice(0, 400));
    assert.equal(sent.delivery, 'startNow', JSON.stringify(sent).slice(0, 400));
    assert.equal(sent.queue_position, undefined, '空闲直发没有排队位置');
    assert.match(sent.message, /立即发送（startNow）/, '空闲回执应写实际投递方式');
    assert.doesNotMatch(sent.message, /已由 hub 排队/);
    assert.equal(connects, 0, '空闲直发也不应建立 direct 上游（由 hub 派发）');
    assert.equal(stack.state.commands.filter(c => c?.payload?.text === 'R28A_direct_idle_queue').length, 1);
    const done = await bridge.call('zcode_wait', { operation_id: sent.operation_id, timeout_ms: 30_000 });
    assert.equal(done.status, 'completed', JSON.stringify(done).slice(0, 300));
    await bridge.close();
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    await stack.stop();
  }
});

test('R28-A：direct 无 hub 时显式 queue 明确不可用；hub 设备不匹配也不静默回退', { timeout: 120_000 }, async () => {
  const stack = await startControlledStack({});
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r28-direct-no-hub-'));
  const bridgeOf = (hub, probe) => createBridge({
    transport: 'direct', env: {},
    config: {
      loadAuth: () => ({ jwt: 'fixture-jwt-direct', provider: 'zai', name: '直连账号', expiresAt: Date.now() + 600_000 }),
      authSummary: () => ({ loggedIn: true, provider: 'zai', name: '直连账号' }),
      loadLink: () => `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(stack.sid)}&mid=${encodeURIComponent(stack.mid)}`,
      loadHub: () => hub, loadCodexToken: () => stack.tokens.codex, home: () => homeDir,
    },
    deviceProbe: async () => probe,
    connect: () => { throw new Error('不得建立 direct 上游'); },
  });
  try {
    const missing = await bridgeOf(null, [{ device_sid: stack.sid, device_mid: stack.mid, online: true, name: stack.name }])
      .call('zcode_send_message', { session_id: SESSION, text: 'R28A_无hub', mode: 'queue' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'hub-required-for-queue');
    assert.match(missing.message, /不静默回退|不回退/);

    const mismatch = await bridgeOf({ url: stack.baseUrl },
      [{ device_sid: 'other-sid', device_mid: 'other-mid', online: true, name: '另一台' }])
      .call('zcode_send_message', { session_id: SESSION, text: 'R28A_设备不匹配', mode: 'queue', device: 'other-mid' });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.error, 'hub-device-mismatch');
    assert.equal(stack.state.commands.filter(c => c?.payload?.text?.startsWith('R28A_')).length, 0);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    await stack.stop();
  }
});

test('R28-A：direct guide 保持原生直连，不经 hub 排队', { timeout: 30_000 }, async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r28-direct-guide-'));
  const calls = [];
  let connects = 0;
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'send') return { status: 'accepted', result: { inputId: 'input-guide' } };
    return {};
  } });
  const bridge = createBridge({
    transport: 'direct', env: {}, service,
    config: {
      loadAuth: () => ({ jwt: 'fixture-jwt-direct', provider: 'zai', name: '直连账号', expiresAt: Date.now() + 600_000 }),
      authSummary: () => ({ loggedIn: true, provider: 'zai', name: '直连账号' }),
      loadLink: () => 'https://zcode.z.ai/remote/v4?sid=guide-sid&mid=guide-mid',
      loadHub: () => ({ url: 'http://must-not-be-used' }), loadCodexToken: () => 'token',
      home: () => homeDir,
    },
    deviceProbe: async () => [{ device_sid: 'guide-sid', device_mid: 'guide-mid', online: true, name: '直连设备' }],
    connect: async (_options, run) => {
      connects += 1;
      return run({ environment: { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } }, relay: {} });
    },
    fetcher: () => { throw new Error('guide 不应请求 hub'); },
  });
  try {
    const guide = await bridge.call('zcode_send_message',
      { session_id: SESSION, text: 'R28A_direct_guide', mode: 'guide', wait_seconds: 0 });
    assert.equal(guide.ok, true, JSON.stringify(guide).slice(0, 300));
    assert.equal(guide.mode, 'guide');
    assert.equal(connects, 1, 'guide 必须走 direct 原生通道');
    assert.equal(calls.filter(call => call.action === 'send').length, 1);
    assert.equal(calls.find(call => call.action === 'send').body.mode, 'steer');
  } finally {
    await bridge.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
