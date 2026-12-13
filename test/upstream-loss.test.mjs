// DEF-021：上游被动断开（桌面关远控 / 断网 / 被顶替）后的主动恢复。
// - hub 对上游连接的断连回调有感应：瞬间作废该目标的页面桥并同步配对状态（不再依赖外部调用触发）
// - 下发顺序：bridge-degraded 先于 waiting（waiting 态的官方页面传输层会丢弃应用帧）
// - 有页面连接在等这台设备时后台持续重连；恢复后主动推 matched，页面不等下一次心跳
// - 没有页面连接时保持按需连接（空闲不探测）
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';
import { createWs2Client } from './helpers/ws2-client.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const headers = token => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const getJson = (stack, token, pathname) => fetch(stack.baseUrl + pathname, { headers: headers(token) }).then(r => r.json());
const until = async (read, predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error(`${label}：${timeoutMs}ms 内未满足，末次读数 ${JSON.stringify(value)?.slice(0, 300)}`);
    await sleep(100);
  }
};

/** 页面连接：ticket → auth → bootstrap → 开桥，拿到 ready。 */
async function openPageSession(stack) {
  const device = stack.devices[0];
  const ticket = await getJson(stack, stack.tokens.phone, `/v1/ws-ticket?sid=${device.sid}&mid=${device.mid}`);
  const ws = createWs2Client(`ws://127.0.0.1:${new URL(stack.baseUrl).port}/ws2/terminal?token=${encodeURIComponent(ticket.token)}`);
  await ws.open();
  ws.sendJson({ type: 'auth_init', device_sid: device.sid });
  await ws.next(m => m.type === 'auth_ack');
  ws.sendJson({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'boot-1' } });
  await ws.next(m => m.payload?.zcode_type === 'bootstrap-response');
  const bridgeSessionId = crypto.randomUUID();
  ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'open-1', bridgeSessionId, workspaceKey: device.workspacePath } });
  const ready = await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready');
  return { ws, bridgeSessionId, ready };
}

const indexOf = (ws, predicate, from = 0) => ws.messages.findIndex((message, index) => index >= from && predicate(message));

test('DEF-021：上游被动断开——页面桥立即降级、配对状态同步 waiting，hub 自行重连后推 matched', async () => {
  const stack = await startControlledStack({ channelsFactory: ({ state }) => createFixtureChannels({ state }) });
  try {
    const { ws, bridgeSessionId } = await openPageSession(stack);
    assert.equal((await getJson(stack, stack.tokens.admin, '/v1/admin/status')).upstream.connected, true, '前提：上游已连');

    // 被动断开（对应桌面关远控 / 被新终端顶替）；设备 3s 后回到在线
    stack.devices[0].relay.setOnline(false);
    const before = ws.messages.length;
    stack.devices[0].relay.kick();
    await sleep(3000);
    stack.devices[0].relay.setOnline(true);

    // 瞬间作废页面桥，并同步配对状态；顺序必须是先 degraded 后 waiting
    const degradedAt = await until(() => indexOf(ws, m => m.payload?.zcode_type === 'bridge-degraded', before), v => v >= 0, 3000, 'bridge-degraded 下发');
    const degraded = ws.messages[degradedAt].payload;
    assert.equal(degraded.bridgeSessionId, bridgeSessionId);
    assert.equal(degraded.reason, 'terminal-owner-ended');
    const waitingAt = await until(() => indexOf(ws, m => m.type === 'pair_status_ack' && m.pair_status === 'waiting', before), v => v >= 0, 3000, 'waiting 同步');
    assert.ok(degradedAt < waitingAt, 'bridge-degraded 必须先于 waiting 送达（waiting 态页面丢弃应用帧）');
    assert.equal(ws.messages.filter((m, i) => i >= before && m.type === 'pair_status_ack' && m.pair_status === 'waiting').length, 1, 'waiting 只同步一次');
    const status = await getJson(stack, stack.tokens.admin, '/v1/admin/status');
    assert.equal(status.upstream.connected, false, 'hub 立即感知上游断开');
    assert.deepEqual((await getJson(stack, stack.tokens.admin, '/v1/admin/observe')).bridges, [], '该目标的页面桥已全部作废');

    // hub 自行重连（本段不发任何触发连接的 HTTP 调用），恢复后主动推 matched
    const matchedAt = await until(() => indexOf(ws, m => m.type === 'pair_status_ack' && m.pair_status === 'matched', waitingAt + 1), v => v >= 0, 30_000, 'matched 推送');
    assert.ok(matchedAt > waitingAt);
    await until(async () => (await getJson(stack, stack.tokens.admin, '/v1/admin/status')).upstream.connected, Boolean, 5000, '上游恢复');

    // 页面在同一连接上重建桥即可用
    ws.sendJson({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'boot-2' } });
    await ws.next(m => m.payload?.zcode_type === 'bootstrap-response' && m.payload.requestId === 'boot-2');
    ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'open-2', bridgeSessionId: crypto.randomUUID(), workspaceKey: stack.devices[0].workspacePath } });
    await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready' && m.payload.requestId === 'open-2', 10_000);
    ws.close();
  } finally {
    await stack.stop();
  }
});

test('DEF-021：设备离线期间持续重连，页面等待态不终结；设备回来即恢复', async () => {
  const stack = await startControlledStack({ channelsFactory: ({ state }) => createFixtureChannels({ state }) });
  try {
    const { ws } = await openPageSession(stack);
    stack.devices[0].relay.setOnline(false);
    const before = ws.messages.length;
    stack.devices[0].relay.kick();
    // 超过官方页面"桥重建重试预算"（1s+2s+5s）的离线时长：期间 hub 没有可成功的连接
    await sleep(12_000);
    stack.devices[0].relay.setOnline(true);
    const matchedAt = await until(() => indexOf(ws, m => m.type === 'pair_status_ack' && m.pair_status === 'matched', before), v => v >= 0, 40_000, '设备回来后 matched');
    assert.ok(matchedAt >= 0);
    assert.ok(!stack.hubLog.join('').includes('后台重连停止'), '等待期间后台重连不停止');
    ws.close();
  } finally {
    await stack.stop();
  }
});

test('0.8.2 U1：没有页面连接时被动断开 → hub 后台自主重连，设备在线时 ≤10s 自动连上', async () => {
  const stack = await startControlledStack({
    channelsFactory: ({ state }) => createFixtureChannels({ state }),
    hubEnv: { ZCODE_HUB_RECONNECT_BUDGET_MS: '3000' }, // 缩短 device-offline 单轮建连预算，便于观察退避字段
  });
  try {
    const first = await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => s.upstream.connected === true, 15000, '首连（首个业务调用触发）');
    assert.equal(first.upstream.reconnectAttempts, 0, '连上后重连计数归零');
    assert.equal(first.upstream.nextRetryAt, null);

    // 被动断开；期间只发状态查询，不发任何业务调用——重连必须由 hub 自主完成。
    // kick 后立即重连的断开窗口（<100ms）轮询未必采样到：感知断开用 lastLostAt（同步落档）断言。
    stack.devices[0].relay.kick();
    const kickAt = Date.now();
    const reconnected = await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => s.upstream.connected === true && (s.upstream.lastLostAt ?? 0) >= kickAt - 50,
      10_000, '断开被感知且已自主重连');
    assert.ok(reconnected.upstream.lastLostReason, `断开原因入档：${reconnected.upstream.lastLostReason}`);
    assert.ok(Date.now() - kickAt <= 10_000, `断开到重连成功 ≤10s（实际 ${Date.now() - kickAt}ms）`);
    assert.equal(reconnected.upstream.lastError, null, '连上后 lastError 清空');
    assert.equal(reconnected.upstream.reconnectAttempts, 0);
    assert.ok(reconnected.upstream.lastLostReason, 'lastLost* 保留为历史事实');
    assert.ok(typeof reconnected.upstream.lastLostAt === 'number');
  } finally {
    await stack.stop();
  }
});

test('0.8.2 U3-a：状态查询是只读的——重连关闭时查询不触发任何建连（deviceLookups 不增）', async () => {
  process.env.ZCODE_HUB_ALWAYS_RECONNECT = '0'; // 本栈关闭常驻重连（旧按需行为），恢复于 finally
  const stack = await startControlledStack({
    channelsFactory: ({ state }) => createFixtureChannels({ state }),
    hubEnv: { ZCODE_HUB_RECONNECT_BUDGET_MS: '3000' },
  });
  try {
    // 首连由业务调用触发（状态查询不建连——此刻就能验证）
    const sessions = await fetch(`${stack.baseUrl}/v1/sessions?limit=1`, { headers: headers(stack.tokens.codex) })
      .then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(sessions.status, 200);
    await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => s.upstream.connected === true, 15000, '首连');
    const relayState = stack.devices[0].relay.state; // 夹具内部状态（含 deviceLookups 计数）
    const lookupsBefore = relayState.deviceLookups;

    stack.devices[0].relay.kick();
    const kickAt = Date.now();
    await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => (s.upstream.lastLostAt ?? 0) >= kickAt - 50, 5000, '感知断开');
    const baseline = relayState.deviceLookups;

    // 只发状态查询（重连已关）：断开期间 deviceLookups 不得增加——查询是只读的，不隐式建连
    for (let i = 0; i < 5; i += 1) {
      await getJson(stack, stack.tokens.admin, '/v1/admin/status');
      await getJson(stack, stack.tokens.codex, '/v1/status');
      await sleep(150);
    }
    assert.equal(relayState.deviceLookups, baseline,
      `状态查询不得触发建连（baseline ${baseline} → ${relayState.deviceLookups}）`);
    assert.ok(relayState.deviceLookups >= lookupsBefore, '首连确实探测过设备');
  } finally {
    delete process.env.ZCODE_HUB_ALWAYS_RECONNECT;
    await stack.stop();
  }
});

test('0.8.2 U3-b：被动断开后首个业务调用不白等——设备在线时 ≤3s 返回 200', async () => {
  const stack = await startControlledStack({ channelsFactory: ({ state }) => createFixtureChannels({ state }) });
  try {
    await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => s.upstream.connected === true, 15000, '首连');
    stack.devices[0].relay.kick();
    const kickAt = Date.now();
    // 断开 2s 后才来调用（后台重连此刻应已在途或已恢复）；感知断开用 lastLostAt 断言
    await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => (s.upstream.lastLostAt ?? 0) >= kickAt - 50, 5000, '感知断开');
    await sleep(2000);
    const t0 = Date.now();
    const sessions = await fetch(`${stack.baseUrl}/v1/sessions?limit=1`, { headers: headers(stack.tokens.codex) })
      .then(async r => ({ status: r.status, body: await r.json() }));
    const took = Date.now() - t0;
    assert.equal(sessions.status, 200, `业务调用成功：${JSON.stringify(sessions.body).slice(0, 200)}`);
    assert.ok(took <= 3000, `首个业务调用 ≤3s（实际 ${took}ms）`);
  } finally {
    await stack.stop();
  }
});

test('0.8.2 U3-c：不可重试错误（device-not-owned）停止后台重连；error 保留；请求到来 resume 再报同样错误', async () => {
  const stack = await startControlledStack({
    channelsFactory: ({ state }) => createFixtureChannels({ state }),
    hubEnv: { ZCODE_HUB_RECONNECT_BUDGET_MS: '3000' },
  });
  try {
    await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => s.upstream.connected === true, 15000, '首连');
    // 隐藏设备 → 握手 matches.length!==1 → device-not-owned（不可重试）
    stack.devices[0].relay.setHidden(true);
    stack.devices[0].relay.kick();
    const stopped = await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => s.upstream.lastError === 'device-not-owned' && (s.upstream.reconnectAttempts ?? 0) >= 1
        && s.upstream.nextRetryAt === null,
      15000, '后台重连停在 device-not-owned');
    assert.equal(stopped.upstream.error, 'device-not-owned', 'state.error 保留（只表示当前未连接）');
    const attemptsAtStop = stopped.upstream.reconnectAttempts;
    await sleep(1200); // 观察窗口：后台重连已停，不再消耗尝试次数
    const quiet = await getJson(stack, stack.tokens.admin, '/v1/admin/status');
    assert.equal(quiet.upstream.reconnectAttempts, attemptsAtStop, '停止期间 attempts 不再递增');
    assert.equal(quiet.upstream.nextRetryAt, null, '不可重试不排退避计划');

    // 下一次请求到来 → resume：同样错误再次冒泡，且重连尝试重新计过
    const sessions = await fetch(`${stack.baseUrl}/v1/sessions?limit=1`, { headers: headers(stack.tokens.codex) })
      .then(async r => ({ status: r.status, body: await r.json() }));
    assert.notEqual(sessions.status, 200, '上游不可用，业务调用失败');
    assert.match(JSON.stringify(sessions.body), /device-not-owned/, '同一错误再次报出');
    const resumed = await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => (s.upstream.reconnectAttempts ?? 0) > attemptsAtStop, 8000, 'resume 后重连尝试重新开始');
    assert.equal(resumed.upstream.lastError, 'device-not-owned');
    assert.equal(resumed.upstream.nextRetryAt, null, '仍不可重试：不排退避');
  } finally {
    await stack.stop();
  }
});

test('0.8.2 U3-d：可重试错误连续失败时 reconnectAttempts 递增、nextRetryAt 存在（退避计划可见）', async () => {
  const stack = await startControlledStack({
    channelsFactory: ({ state }) => createFixtureChannels({ state }),
    hubEnv: {
      // 传输超时 4s：设备离线时 waitForDevice 轮询在 4s 被掐 → 单轮尝试快速失败
      ZCODE_HUB_CONNECT_TIMEOUT_MS: '4000',
      ZCODE_HUB_RECONNECT_BUDGET_MS: '1500',
    },
  });
  try {
    await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => s.upstream.connected === true, 15000, '首连');
    stack.devices[0].relay.setOnline(false);
    const kickAt = Date.now();
    stack.devices[0].relay.kick();
    const backoff = await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => (s.upstream.reconnectAttempts ?? 0) >= 2 && typeof s.upstream.nextRetryAt === 'number'
        && s.upstream.nextRetryAt > Date.now(),
      30000, '退避计划可见（≥2 次尝试 + nextRetryAt）');
    assert.ok(backoff.upstream.lastError, `失败原因入档：${backoff.upstream.lastError}`);
    assert.ok(backoff.upstream.lastLostAt >= kickAt - 50, '断开已感知');
    // 恢复设备：即便在退避等待中，到了重试点也会连上
    stack.devices[0].relay.setOnline(true);
    await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => s.upstream.connected === true, 140_000, '退避后重连成功（受 120s 上限退避约束）');
    const done = await getJson(stack, stack.tokens.admin, '/v1/admin/status');
    assert.equal(done.upstream.nextRetryAt, null);
  } finally {
    await stack.stop();
  }
}, { timeout: 200_000 });

test('0.8.3 F8：hub 重启后对已登记目标主动建连——无任何业务请求即 connected', async () => {
  const stack = await startControlledStack({ channelsFactory: ({ state }) => createFixtureChannels({ state }),
    bootstrapExtras: { desktopAppVersion: '4.2.0' } });
  try {
    // 第一段：登记凭据（落盘 targets.json），随后只重启 hub（relay 与 dataDir 不动）
    await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => s.upstream.connected === true, 15000, '首轮连接');
    await stack.restartHub();

    // 第二段：只发只读状态查询（U3-a 已证明查询不建连）——connected 必须来自启动时的主动建连
    const startedAt = Date.now();
    const status = await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'),
      s => s.upstream.connected === true, 15000, '重启后无业务请求即 connected');
    assert.ok(Date.now() - startedAt <= 15000, `启动建连及时（${Date.now() - startedAt}ms）`);
    assert.equal(status.upstream.desktopAppVersion, '4.2.0', '上游已连上桌面');
    assert.equal(status.upstream.reconnectAttempts, 0);
  } finally {
    await stack.stop();
  }
});
