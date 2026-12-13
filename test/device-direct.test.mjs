// R20 direct 侧行为测试（T05/T06/T07/T08/T09/T10 的 direct 半）：
// 真实协议（vendored withRelay）指向受控夹具桌面（deps 注入改指本地夹具），
// 账号级发现经 deviceProbe 注入（官方 probeRelayDevices 的形状）。
// 覆盖：多设备 list→read→send→wait 隔离、选择优先级与实例隔离、无 link 发现、
// 多窗口歧义、等待按句柄目标、按目标队列并发。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge } from '../lib/bridge.mjs';
import { withRelay } from '../lib/terminal.mjs';
import { createFakeDesktopRelay } from './fixtures/fake-desktop-relay.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const tasksFor = (prefix, workspacePath) => [
  { taskId: `sess_${prefix}0001`, title: `${prefix} 的任务`, workspacePath, pinned: false, updatedAt: Date.now() - 1000 },
];

/** 夹具 deps：把 vendored 协议对 zcode.z.ai 的 HTTP/WS 请求改指本地夹具（与 hub relayDepsFor 同构）。 */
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

/** 起一组夹具桌面（每个 def 一个 relay），返回 bridge 所需的全部注入。 */
async function startFixtureDevices({ specs, linkDef = null } = {}) {
  const devices = [];
  for (const spec of specs) {
    const relay = createFakeDesktopRelay({
      sid: spec.sid, mid: spec.mid, name: spec.name, workspacePath: spec.workspacePath,
      workspaces: [{ workspacePath: spec.workspacePath, label: spec.prefix }],
      online: spec.online ?? true,
      channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: tasksFor(spec.prefix, spec.workspacePath) } }),
    });
    const httpOrigin = (await relay.listen()).httpOrigin;
    devices.push({ online: spec.online ?? true, ...spec, relay, httpOrigin, state: relay.state });
  }
  const bySid = new Map(devices.map(d => [d.sid, d]));
  // 账号行动态读取（relay.setOnline 同步标志——探测行反映当前在线证据）
  const accountRows = () => devices.map(d => ({ device_sid: d.sid, device_mid: d.mid, online: Boolean(d.online), name: d.name }));
  let connects = 0;
  const config = {
    loadAuth: () => ({ jwt: 'fixture-jwt-direct', provider: 'zai', name: '直连账号', expiresAt: Date.now() + 600_000 }),
    authSummary: () => ({ loggedIn: true, provider: 'zai', name: '直连账号' }),
    loadLink: () => linkDef
      ? `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(linkDef.sid)}&mid=${encodeURIComponent(linkDef.mid)}&name=${encodeURIComponent(linkDef.name ?? '')}`
      : null,
    loadHub: () => null, loadCodexToken: () => null,
    home: () => homeDir,
  };
  const bridgeOf = ({ env = {}, link = linkDef } = {}) => createBridge({
    transport: 'direct', env,
    config: { ...config, loadLink: () => (link
      ? `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(link.sid)}&mid=${encodeURIComponent(link.mid)}&name=${encodeURIComponent(link.name ?? '')}`
      : null) },
    deviceProbe: async () => accountRows(),
    // R20-D：远端设备在账号列表验证 SID+MID 后合成官方 URL——deps 按链接 sid 路由到对应夹具
    connect: (options, run) => {
      connects += 1;
      const sid = new URL(options.link).searchParams.get('sid');
      const device = bySid.get(sid);
      assert.ok(device, `connect 的 sid 必须是已发现的设备：${sid}`);
      return withRelay({ ...options, deps: makeDeps(device.httpOrigin) }, run);
    },
  });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r20-direct-'));
  return {
    devices, config, bridgeOf,
    setOnline: (device, value) => { device.online = value; device.relay.setOnline(value); },
    connects: () => connects,
    homeDir,
    async stop() {
      for (const device of devices) device.relay.close();
      try { fs.rmSync(homeDir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
    },
  };
}

test('T05（direct）：三台设备 list→read→send→wait 隔离——list 不建 WS；发送只落所选设备', async () => {
  const fx = await startFixtureDevices({ specs: [
    { prefix: 'DA11', sid: 'd1-sid', mid: 'd1-mid', name: '直连甲', workspacePath: 'C:\\demo\\proj-1' },
    { prefix: 'DB22', sid: 'd2-sid', mid: 'd2-mid', name: '直连乙', workspacePath: '/tmp/proj-2' },
    { prefix: 'DC33', sid: 'd3-sid', mid: 'd3-mid', name: '直连丙', workspacePath: '/tmp/proj-3' },
  ] });
  try {
    const bridge = fx.bridgeOf();
    // list：账号级发现，不需要 saved link、不建 WS
    const listed = await bridge.call('zcode_list_devices');
    assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 200));
    assert.deepEqual(listed.devices.map(d => d.device_mid).sort(), ['d1-mid', 'd2-mid', 'd3-mid']);
    assert.equal(listed.discovery_status, 'ok');
    assert.ok(listed.devices.every(d => /^dev_[0-9a-f]{64}$/.test(d.device_ref)));
    assert.equal(fx.connects(), 0, '发现不建立 WS 连接');

    // 逐设备 read/send/wait（显式 device 参数）
    for (const device of fx.devices) {
      const sessionId = `sess_${device.prefix}0001`;
      const read = await bridge.call('zcode_read_session', { session_id: sessionId, limit: 5, device: device.mid });
      assert.equal(read.ok, true, JSON.stringify(read).slice(0, 300));
      assert.equal(read.device.device_mid, device.mid, '回执附实际设备');
      const send = await bridge.call('zcode_send_message', { session_id: sessionId, text: `DIRECT_${device.name}`, mode: 'send', wait_seconds: 0, device: device.mid });
      assert.equal(send.ok, true, JSON.stringify(send).slice(0, 300));
      assert.equal(send.device.device_mid, device.mid);
      const wait = await bridge.call('zcode_wait', { operation_id: send.operation_id, timeout_ms: 30000 });
      assert.equal(wait.status, 'completed', JSON.stringify(wait).slice(0, 300));
    }
    // 发送计数隔离
    assert.deepEqual(fx.devices[0].state.commands.filter(c => c?.type === 'sendText').map(c => c.payload?.text), ['DIRECT_直连甲']);
    assert.deepEqual(fx.devices[1].state.commands.filter(c => c?.type === 'sendText').map(c => c.payload?.text), ['DIRECT_直连乙']);
    assert.deepEqual(fx.devices[2].state.commands.filter(c => c?.type === 'sendText').map(c => c.payload?.text), ['DIRECT_直连丙']);
    // Windows 工作区路径原样透传
    const list1 = await bridge.call('zcode_list_sessions', { limit: 10, device: 'd1-mid' });
    assert.equal(list1.ok, true);
    assert.equal(list1.sessions[0].workspacePath, 'C:\\demo\\proj-1');
    assert.equal(list1.device.device_mid, 'd1-mid');
    await bridge.close();
  } finally { await fx.stop(); }
});

test('T06（direct）：显式 device > 实例 select > 启动配置（ZCODE_DEVICE>ZCODE_HUB_DEVICE）> link 默认；两实例互不影响；无效目标不回落', async () => {
  const fx = await startFixtureDevices({ specs: [
    { prefix: 'PA11', sid: 'p1-sid', mid: 'p1-mid', name: '本机默认', workspacePath: '/tmp/proj-p1' },
    { prefix: 'PB22', sid: 'p2-sid', mid: 'p2-mid', name: '另一台', workspacePath: '/tmp/proj-p2' },
    { prefix: 'PC33', sid: 'p3-sid', mid: 'p3-mid', name: '第三台', workspacePath: '/tmp/proj-p3' },
  ], linkDef: { sid: 'p1-sid', mid: 'p1-mid', name: '本机默认' } });
  try {
    // 默认：saved link 设备
    const base = fx.bridgeOf();
    const d0 = await base.call('zcode_list_sessions', { limit: 5 });
    assert.equal(d0.device.device_mid, 'p1-mid', '无参数走 link 默认');
    // 启动配置：ZCODE_DEVICE 优先于 ZCODE_HUB_DEVICE
    const envBridge = fx.bridgeOf({ env: { ZCODE_DEVICE: 'p2-mid', ZCODE_HUB_DEVICE: 'p3-mid' } });
    const d1 = await envBridge.call('zcode_list_sessions', { limit: 5 });
    assert.equal(d1.device.device_mid, 'p2-mid', 'ZCODE_DEVICE 优先');
    const hubEnvBridge = fx.bridgeOf({ env: { ZCODE_HUB_DEVICE: 'p3-mid' } });
    const d2 = await hubEnvBridge.call('zcode_list_sessions', { limit: 5 });
    assert.equal(d2.device.device_mid, 'p3-mid', 'ZCODE_HUB_DEVICE 兜底');
    // 实例 select：改本实例默认；另一实例不受影响
    const selected = await envBridge.call('zcode_select_device', { device: 'p3-mid' });
    assert.equal(selected.ok, true, JSON.stringify(selected).slice(0, 200));
    assert.equal(selected.scope, 'mcp-instance');
    const d3 = await envBridge.call('zcode_list_sessions', { limit: 5 });
    assert.equal(d3.device.device_mid, 'p3-mid', 'select 后成为本实例默认');
    const d4 = await base.call('zcode_list_sessions', { limit: 5 });
    assert.equal(d4.device.device_mid, 'p1-mid', '另一实例不受影响');
    // 显式参数优先于 select
    const d5 = await envBridge.call('zcode_list_sessions', { limit: 5, device: 'p1-mid' });
    assert.equal(d5.device.device_mid, 'p1-mid', '显式 device 最高优先');
    // status 报实际 selected 与能力
    const status = await envBridge.call('zcode_status');
    assert.equal(status.ok, true);
    assert.equal(status.selected.device_mid, 'p3-mid');
    assert.equal(status.capabilities.processDeviceSelection, true);
    assert.equal(status.capabilities.deviceRename, true);
    assert.equal(status.capabilities.deviceRoutingV2, true);
    // 无效目标不回落：明确 device-not-found
    const ghost = await envBridge.call('zcode_list_sessions', { limit: 5, device: '99999999-9999-4999-8999-999999999999' });
    assert.equal(ghost.error, 'device-not-found');
    // select 无效目标：失败不改原选择
    const badSelect = await envBridge.call('zcode_select_device', { device: '88888888-8888-4888-8888-888888888888' });
    assert.equal(badSelect.ok, false);
    assert.equal(badSelect.error, 'device-not-found');
    const d6 = await envBridge.call('zcode_list_sessions', { limit: 5 });
    assert.equal(d6.device.device_mid, 'p3-mid', '失败的 select 不改原选择');
    for (const bridge of [base, envBridge, hubEnvBridge]) await bridge.close();
  } finally { await fx.stop(); }
});

test('T07（direct）：无 saved link 可发现；单在线自动选、多台要求选择、零台离线；过期 JWT/探测失败/账号外各自明确', async () => {
  // 1) 无 link：恰好一台在线 → 自动选它
  const single = await startFixtureDevices({ specs: [
    { prefix: 'SA11', sid: 's1-sid', mid: 's1-mid', name: '唯一在线', workspacePath: '/tmp/proj-s1' },
    { prefix: 'SB22', sid: 's2-sid', mid: 's2-mid', name: '离线那台', workspacePath: '/tmp/proj-s2', online: false },
  ] });
  try {
    const bridge = single.bridgeOf(); // linkDef=null
    const listed = await bridge.call('zcode_list_devices');
    assert.equal(listed.ok, true);
    assert.equal(listed.devices.length, 2, '无 link 也能列账号设备（含离线行）');
    const d1 = await bridge.call('zcode_list_sessions', { limit: 5 });
    assert.equal(d1.ok, true, JSON.stringify(d1).slice(0, 200));
    assert.equal(d1.device.device_mid, 's1-mid', '无 link + 单在线设备自动选它');
    // 账号外目标：device-not-found（不猜、不落默认）
    const ghost = await bridge.call('zcode_read_session', { session_id: 'sess_SA110001', device: 'f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0' });
    assert.equal(ghost.error, 'device-not-found');
    // 多台在线 → device-selection-required（候选列出），不偷偷取第一台
    single.setOnline(single.devices[1], true);
    const listed2 = await bridge.call('zcode_list_devices');
    assert.equal(listed2.devices.filter(d => d.online).length, 2);
    const multi = await bridge.call('zcode_list_sessions', { limit: 5 });
    assert.equal(multi.error, 'device-selection-required');
    assert.match(multi.message, /device_select|候选|选择/s, '报错指引用 agent 选择');
    // 全离线 → device-offline（探测有明确答案）
    single.setOnline(single.devices[0], false);
    single.setOnline(single.devices[1], false);
    const none = await bridge.call('zcode_list_sessions', { limit: 5 });
    assert.equal(none.error, 'device-offline');
    await bridge.close();

    // 2) 探测失败：明确 discovery_status/error + 已知设备缓存；不当在线证明
    let probeOk = true;
    const flaky = createBridge({ transport: 'direct', env: {}, config: { ...single.config, loadLink: () => null },
      deviceProbe: async () => {
        if (!probeOk) { const e = new Error('http-failed'); e.code = 'http-failed'; throw e; }
        return [{ device_sid: 's1-sid', device_mid: 's1-mid', online: true, name: '唯一在线' }];
      },
      connect: async () => { throw new Error('must not connect for list'); } });
    const okList = await flaky.call('zcode_list_devices');
    assert.equal(okList.discovery_status, 'ok');
    probeOk = false;
    const failedList = await flaky.call('zcode_list_devices');
    assert.equal(failedList.ok, true, '探测失败不吞成错误——返回失败标记与缓存');
    assert.equal(failedList.discovery_status, 'failed');
    assert.equal(failedList.discovery_error, 'http-failed');
    assert.ok(Array.isArray(failedList.known_devices) && failedList.known_devices.length === 1, '附已知设备缓存');
    assert.equal(failedList.known_devices[0].jwt, undefined, '缓存无敏感字段');
    await flaky.close();

    // 3) 过期 JWT → auth-required（不连网、不空列表）
    const expired = createBridge({ transport: 'direct', env: {}, config: {
      ...single.config, loadAuth: () => ({ jwt: 'x', provider: 'zai', name: 'n', expiresAt: Date.now() - 1000 }), loadLink: () => null },
    deviceProbe: async () => { throw new Error('must not probe'); } });
    assert.equal((await expired.call('zcode_list_devices')).error, 'auth-required');
    assert.equal((await expired.call('zcode_list_sessions', { limit: 5 })).error, 'auth-required');
    await expired.close();
  } finally { await single.stop(); }
});

test('T08（direct）：同 MID 多在线窗口——会话操作歧义列候选；显式 SID 精确；元数据操作无窗口要求', async () => {
  const fx = await startFixtureDevices({ specs: [
    { prefix: 'WA11', sid: 'w1-sid', mid: 'w-mid', name: '双窗口甲', workspacePath: '/tmp/proj-w1' },
    { prefix: 'WB22', sid: 'w2-sid', mid: 'w-mid', name: '双窗口乙', workspacePath: '/tmp/proj-w2' },
  ], linkDef: { sid: 'w1-sid', mid: 'w-mid', name: '双窗口甲' } });
  try {
    const bridge = fx.bridgeOf();
    const ambiguous = await bridge.call('zcode_list_sessions', { limit: 5, device: 'w-mid' });
    assert.equal(ambiguous.error, 'device-window-ambiguous');
    assert.deepEqual((ambiguous.candidates ?? []).map(c => c.device_sid).sort(), ['w1-sid', 'w2-sid']);
    const bySid = await bridge.call('zcode_list_sessions', { limit: 5, device: 'w2-sid' });
    assert.equal(bySid.ok, true, JSON.stringify(bySid).slice(0, 200));
    assert.equal(bySid.device.device_sid, 'w2-sid', '显式 SID 精确到窗口');
    // 元数据 rename 不要求窗口唯一
    const rename = await bridge.call('zcode_rename_device', { device: 'w-mid', name: '双窗口机器' });
    assert.equal(rename.ok, true, JSON.stringify(rename).slice(0, 200));
    assert.equal(rename.scope, 'local');
    assert.equal(rename.device.display_name, '双窗口机器');
    // 显式离线 SID → device-offline
    fx.setOnline(fx.devices[1], false);
    const offline = await bridge.call('zcode_list_sessions', { limit: 5, device: 'w2-sid' });
    assert.equal(offline.error, 'device-offline');
    await bridge.close();
  } finally { await fx.stop(); }
});

test('T09（direct）：A 发送→select B→wait A 仍等 A；显式 B 报 mismatch；MID 核对不受新窗口影响；跨进程续等与旧句柄保守处理', async () => {
  const fx = await startFixtureDevices({ specs: [
    { prefix: 'QA11', sid: 'q1-sid', mid: 'q1-mid', name: '设备A', workspacePath: '/tmp/proj-q1' },
    { prefix: 'QB22', sid: 'q2-sid', mid: 'q2-mid', name: '设备B', workspacePath: '/tmp/proj-q2' },
  ], linkDef: { sid: 'q1-sid', mid: 'q1-mid', name: '设备A' } });
  try {
    const bridge = fx.bridgeOf();
    const send = await bridge.call('zcode_send_message', { session_id: 'sess_QA110001', text: '发给A', mode: 'send', wait_seconds: 0 });
    assert.equal(send.ok, true, JSON.stringify(send).slice(0, 200));
    assert.equal(send.device.device_mid, 'q1-mid');
    // 切到 B
    assert.equal((await bridge.call('zcode_select_device', { device: 'q2-mid' })).ok, true);
    // wait 不带 device：完全按句柄目标（A），不受 select 影响
    const wait = await bridge.call('zcode_wait', { operation_id: send.operation_id, timeout_ms: 30000 });
    assert.equal(wait.status, 'completed', JSON.stringify(wait).slice(0, 300));
    // 显式 B → mismatch；显式 A 的 MID/ref/SID → 通过（send2 显式指回 A——select 已切到 B）
    const send2 = await bridge.call('zcode_send_message', { session_id: 'sess_QA110001', text: '再发A', mode: 'send', wait_seconds: 0, device: 'q1-mid' });
    assert.equal(send2.ok, true);
    const mismatch = await bridge.call('zcode_wait', { operation_id: send2.operation_id, timeout_ms: 5000, device: 'q2-mid' });
    assert.equal(mismatch.error, 'operation-device-mismatch');
    const okMid = await bridge.call('zcode_wait', { operation_id: send2.operation_id, timeout_ms: 30000, device: 'q1-mid' });
    assert.equal(okMid.status, 'completed', 'MID 核对通过');
    const okRef = await bridge.call('zcode_wait', { operation_id: send2.operation_id, timeout_ms: 5000, device: send.device.device_ref });
    assert.equal(okRef.status, 'completed', 'device_ref 核对通过');
    // 跨进程：新 bridge 实例（同 home）按落盘句柄续等
    const fresh = fx.bridgeOf({ env: { ZCODE_DEVICE: 'q2-mid' } }); // 环境默认指向 B——也不影响句柄
    const send3 = await bridge.call('zcode_send_message', { session_id: 'sess_QA110001', text: '三发A', mode: 'send', wait_seconds: 0, device: 'q1-mid' });
    const crossProcess = await fresh.call('zcode_wait', { operation_id: send3.operation_id, timeout_ms: 30000 });
    assert.equal(crossProcess.status, 'completed', '新进程按句柄目标续等（忽略环境默认）');
    assert.equal(crossProcess.device?.device_mid ?? send3.device.device_mid, 'q1-mid');
    // 旧句柄（无快照）：本机有 saved link → 按链接证明原绑定继续
    const legacy = bridge.waitEngine.register({ session_id: 'sess_QA110001', input_id: 'legacy-input-1', mode: 'send', confirmed: false });
    const legacyWait = await bridge.call('zcode_wait', { operation_id: legacy.operation_id, timeout_ms: 60000 });
    assert.equal(legacyWait.status, 'unknown', 'confirmed=false 的旧句柄：快速 unknown 回执（不驱动、不猜测）');
    // 无 saved link 的旧句柄：无法证明原绑定 → operation-target-unknown
    const noLink = fx.bridgeOf({ link: null });
    const unknownTarget = await noLink.call('zcode_wait', { operation_id: legacy.operation_id, timeout_ms: 5000 });
    assert.equal(unknownTarget.error, 'operation-target-unknown');
    await bridge.close(); await fresh.close(); await noLink.close();
  } finally { await fx.stop(); }
});

test('T10（direct）：A 长等待期间 B 读/发可完成；rename/select 立即用；同目标串行不互踢', async () => {
  const fx = await startFixtureDevices({ specs: [
    { prefix: 'LA11', sid: 'l1-sid', mid: 'l1-mid', name: '长任务机', workspacePath: '/tmp/proj-l1' },
    { prefix: 'LB22', sid: 'l2-sid', mid: 'l2-mid', name: '空闲机', workspacePath: '/tmp/proj-l2' },
  ] });
  try {
    fx.devices[0].state.replyDelayMs = 1200; // A 的回复慢
    const bridge = fx.bridgeOf();
    const send = await bridge.call('zcode_send_message', { session_id: 'sess_LA110001', text: '长任务', mode: 'send', wait_seconds: 0, device: 'l1-mid' });
    assert.equal(send.ok, true);
    const waitPromise = bridge.call('zcode_wait', { operation_id: send.operation_id, timeout_ms: 30000 });
    // A 等待期间：B 的读与发都能完成（按目标队列——B 不排 A 的长 wait）
    const readB = await bridge.call('zcode_read_session', { session_id: 'sess_LB220001', limit: 5, device: 'l2-mid' });
    assert.equal(readB.ok, true, 'A 长等待不阻塞 B 读');
    const sendB = await bridge.call('zcode_send_message', { session_id: 'sess_LB220001', text: 'B 的消息', mode: 'send', wait_seconds: 0, device: 'l2-mid' });
    assert.equal(sendB.ok, true, 'A 长等待不阻塞 B 发');
    // 元数据操作不占 WS 队列：立即可用
    const renameStart = Date.now();
    const rename = await bridge.call('zcode_rename_device', { device: 'l2-mid', name: '等待期改名' });
    assert.equal(rename.ok, true);
    assert.ok(Date.now() - renameStart < 3000, 'rename 在长等待期间立即可用');
    assert.equal((await bridge.call('zcode_select_device', { device: 'l2-mid' })).ok, true);
    const waitOutcome = await waitPromise;
    assert.equal(waitOutcome.status, 'completed', JSON.stringify(waitOutcome).slice(0, 200));
    // 同目标不互踢：A 上串行第二次读也成功（队列复用同一 key）
    const againA = await bridge.call('zcode_read_session', { session_id: 'sess_LA110001', limit: 5, device: 'l1-mid' });
    assert.equal(againA.ok, true);
    // 发送计数：各设备各自一条 + B 一条
    assert.deepEqual(fx.devices[0].state.commands.filter(c => c?.type === 'sendText').map(c => c.payload?.text), ['长任务']);
    assert.deepEqual(fx.devices[1].state.commands.filter(c => c?.type === 'sendText').map(c => c.payload?.text), ['B 的消息']);
    // close：取消排队/在途等待，不遗留（桌面执行不受影响——夹具回复已落台账）
    const send2 = await bridge.call('zcode_send_message', { session_id: 'sess_LA110001', text: 'close前', mode: 'send', wait_seconds: 0, device: 'l1-mid' });
    const waitPromise2 = bridge.call('zcode_wait', { operation_id: send2.operation_id, timeout_ms: 30000 });
    await bridge.close();
    const aborted = await waitPromise2;
    assert.ok(aborted.aborted === true || aborted.status === 'completed'
      || ['connection-cancelled', 'bridge-closed'].includes(aborted.error),
      `关闭取消等待（或已先完成/排队任务被拒/连接被取消）：${JSON.stringify(aborted).slice(0, 200)}`);
    await sleep(1500); // 夹具回复仍会落（桌面执行不受取消影响）
    assert.ok(fx.devices[0].state.commands.filter(c => c?.type === 'sendText').length === 2, 'close 不取消桌面已受理的执行');
  } finally { await fx.stop(); }
});

test('R20-B（direct）：rename 本机文件持久化；新进程（新 bridge 实例）别名保持；离线已核实设备可命名', async () => {
  const fx = await startFixtureDevices({ specs: [
    { prefix: 'NA11', sid: 'n1-sid', mid: 'n1-mid', name: '别名机', workspacePath: '/tmp/proj-n1' },
    { prefix: 'NB22', sid: 'n2-sid', mid: 'n2-mid', name: '稍后离线', workspacePath: '/tmp/proj-n2' },
  ] });
  try {
    const bridge = fx.bridgeOf();
    const rename = await bridge.call('zcode_rename_device', { device: 'n1-mid', name: '我的笔记本 💻' });
    assert.equal(rename.ok, true);
    assert.deepEqual([rename.scope, rename.device.revision], ['local', 1]);
    // 新实例（=新进程语义）读取同一文件
    const fresh = fx.bridgeOf();
    const listed = await fresh.call('zcode_list_devices');
    const row = listed.devices.find(d => d.device_mid === 'n1-mid');
    assert.deepEqual([row.alias, row.display_name, row.name_source], ['我的笔记本 💻', '我的笔记本 💻', 'alias']);
    // 离线后仍可命名（已核实归属——探测行里有它）
    fx.devices[1].relay.setOnline(false);
    const offlineRename = await fresh.call('zcode_rename_device', { device: 'n2-mid', name: '离线别名' });
    assert.equal(offlineRename.ok, true, JSON.stringify(offlineRename).slice(0, 200));
    // if_revision 冲突
    const conflict = await fresh.call('zcode_rename_device', { device: 'n1-mid', name: 'x', if_revision: 0 });
    assert.equal(conflict.error, 'metadata-conflict');
    assert.equal(conflict.current.revision, 1);
    // 未核实归属（探测失败）+ 未知标识 → 不建记录
    const ghost = await fresh.call('zcode_rename_device', { device: 'abababab-abab-4bab-8bab-abababababab', name: 'x' });
    assert.equal(ghost.error, 'device-not-found');
    await bridge.close(); await fresh.close();
  } finally { await fx.stop(); }
});

test('Bridge Spec direct dispatch binds workspace and routes optional Goal once',async t=>{
  const fx=await startFixtureDevices({specs:[{prefix:'DA11',sid:'d1-sid',mid:'d1-mid',name:'direct',workspacePath:'/tmp/project'}]});
  const b=fx.bridgeOf();
  t.after(async()=>{b.close(); await fx.stop();});
  const session_id='sess_DA110001';
  const stage={task_id:'direct1',session_id,goal:true,device:'d1-mid',contract:{
    baseline:{workspace:'/tmp/project',branch:'main',head:'1234567',dirty:false},
    facts:'fixture',requirements:'implement',scope:'lib',goal:'test',tests:'npm test',checks:[{id:'A',title:'one Goal'}]}};
  const receipt=await b.call('zcode_task_submit',stage);
  assert.equal(receipt.status,'running',JSON.stringify(receipt));
  assert.equal((await b.call('zcode_task_submit',stage)).operation_id,receipt.operation_id);
  assert.equal(fx.devices[0].state.goalCommands.length,1);
  assert.equal(fx.devices[0].state.commands.filter(x=>x.type==='sendText').length,0);
  // A log report reaches the record of the task in the store of this machine.
  const early=await b.attest({task_id:'direct1',operation_id:receipt.operation_id,device:'d1-mid',
    reports:[{ref:'log_0123456789ab',command:'npm test',result:'passed',summary:['# fail 0'],written_at:Date.now()}]});
  assert.deepEqual([early.error,early.status],['task-not-finished','running'],JSON.stringify(early).slice(0,200));
  for(const mode of ['send','queue','guide']){
    const blocked=await b.call('zcode_send_message',{session_id,device:'d1-mid',text:'another',mode});
    assert.equal(blocked.error,'review-required');
  }
  assert.equal((await b.call('zcode_goal_set',{session_id,device:'d1-mid',objective:'new',expected_goal_id:''})).error,'review-required');
});
