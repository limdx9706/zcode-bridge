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

test('DEF-021：没有页面连接时保持按需连接——空闲不探测，下一次调用照常建连', async () => {
  const stack = await startControlledStack({ channelsFactory: ({ state }) => createFixtureChannels({ state }) });
  try {
    stack.devices[0].relay.kick();
    const status = await until(async () => getJson(stack, stack.tokens.admin, '/v1/admin/status'), s => s.upstream.connected === false, 5000, '感知断开');
    assert.equal(status.upstream.connecting, false, '无页面等待时不后台重连');
    // 按需：下一次 Codex 调用照常建连（夹具对被顶替后的新连接回 matched）
    const sessions = await fetch(`${stack.baseUrl}/v1/sessions?limit=1`, { headers: headers(stack.tokens.codex) }).then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(sessions.status, 200, `按需建连后调用成功：${JSON.stringify(sessions.body).slice(0, 200)}`);
  } finally {
    await stack.stop();
  }
});
