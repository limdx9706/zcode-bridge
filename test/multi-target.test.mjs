// 多目标（DEV-04）：按账号/设备 MID/窗口 SID 分组的多套配对，各有一 条上游与 broker。
// - 设备列表：真实身份与 relay 设备名，在线状态来自 relay 探测
// - Codex/旧 API 沿用默认目标；显式 ?target=<ref> 绑定；未知目标 404（不落默认）
// - 页面 ticket 绑定所选设备；在该连接上不能开别的设备的工作区（目标隔离）
// - 手机选择不改变 Codex 默认目标；删除/更新配对后行为正确
// - 旧版单凭据文件自动迁移
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFakeDesktopRelay } from './fixtures/fake-desktop-relay.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';
import { createWs2Client } from './helpers/ws2-client.mjs';
import { createTargetStore, validateCredentials, identityOfCredentials } from '../hub/target-store.mjs';

const tasksFor = (prefix, workspacePath) => [
  { taskId: `sess_${prefix}-a`, title: `${prefix} 的任务甲`, workspacePath, pinned: false, updatedAt: Date.now() - 1000 },
  { taskId: `sess_${prefix}-b`, title: `${prefix} 的任务乙`, workspacePath, pinned: false, updatedAt: Date.now() - 2000 },
];
const channelsWithTasks = tasks => ({ state }) => createFixtureChannels({ state, overrides: { tasks } });
const linkOf = (sid, mid) => `https://zcode.z.ai/remote/v4?sid=${sid}&mid=${mid}`;

const deviceA = { sid: 'dev-a-sid', mid: 'dev-a-mid', name: '夹具桌面 A', workspacePath: '/tmp/proj-a', workspaces: [{ workspacePath: '/tmp/proj-a', label: 'proj-a' }], channelsFactory: channelsWithTasks(tasksFor('A', '/tmp/proj-a')) };
const deviceB = { sid: 'dev-b-sid', mid: 'dev-b-mid', name: '夹具桌面 B', workspacePath: '/tmp/proj-b', workspaces: [{ workspacePath: '/tmp/proj-b', label: 'proj-b' }], channelsFactory: channelsWithTasks(tasksFor('B', '/tmp/proj-b')) };

const headers = token => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const getJson = (baseUrl, token, pathname) => fetch(baseUrl + pathname, { headers: headers(token) }).then(async r => ({ status: r.status, body: await r.json() }));

test('DEV-04：两台设备——列表真实身份、Codex 默认目标与显式绑定、ticket 绑定与目标隔离', async () => {
  const stack = await startControlledStack({ devices: [deviceA, deviceB] });
  try {
    const [a, b] = stack.devices;
    assert.equal(a.ref, 'zai:fixture-account::dev-a-mid::dev-a-sid', '目标身份 = account::mid::sid');
    assert.notEqual(a.ref, b.ref);

    // 设备列表：两台都在，身份/名称来自配对与 relay
    const devices = await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices');
    assert.equal(devices.status, 200);
    assert.deepEqual(devices.body.devices.map(d => [d.device_sid, d.device_mid, d.meta.name, d.online]).sort(),
      [['dev-a-sid', 'dev-a-mid', '夹具桌面 A', true], ['dev-b-sid', 'dev-b-mid', '夹具桌面 B', true]]);

    // Codex 旧 API：不带 target → 默认目标（首个登记的 A）
    const byDefault = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10');
    assert.deepEqual(byDefault.body.sessions.map(s => s.sessionId).sort(), ['sess_A-a', 'sess_A-b'], '默认目标是 A');
    // 显式绑定 B
    const byB = await getJson(stack.baseUrl, stack.tokens.codex, `/v1/sessions?limit=10&target=${encodeURIComponent(b.ref)}`);
    assert.deepEqual(byB.body.sessions.map(s => s.sessionId).sort(), ['sess_B-a', 'sess_B-b'], '显式 target 取 B 的会话');
    assert.ok((await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10&target=acct::nope::nope')).status === 404, '未知目标 404');

    // 页面选了 B：ticket 绑定 B；bootstrap 是 B 的工作区；不能在 B 的连接上开 A 的工作区
    const ticket = await getJson(stack.baseUrl, stack.tokens.phone, '/v1/ws-ticket?sid=dev-b-sid&mid=dev-b-mid');
    assert.equal(ticket.body.ref, b.ref);
    const ws = createWs2Client(`ws://127.0.0.1:${new URL(stack.baseUrl).port}/ws2/terminal?token=${encodeURIComponent(ticket.body.token)}`);
    await ws.open();
    ws.sendJson({ type: 'auth_init', device_sid: 'dev-b-sid' });
    assert.equal((await ws.next(m => m.type === 'auth_ack')).pair_status, 'matched');
    ws.sendJson({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: 'b1' } });
    const boot = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'bootstrap-response');
    assert.deepEqual(boot.payload.result.workspaces.map(w => w.workspacePath), ['/tmp/proj-b']);
    ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: 'b2', bridgeSessionId: '00000000-0000-4000-8000-0000000000b1', workspaceKey: '/tmp/proj-a' } });
    const rejected = await ws.next(m => m.type === 'data' && m.payload?.zcode_type === 'workspace-bridge-error');
    assert.equal(rejected.payload.reason, 'workspace-closed');
    // 未登记设备：不落默认
    assert.equal((await getJson(stack.baseUrl, stack.tokens.phone, '/v1/ws-ticket?sid=ghost&mid=ghost')).body.error, 'target-not-found');
    ws.close();

    // 手机选了 B 之后，Codex 默认目标仍是 A
    const afterPhone = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10');
    assert.deepEqual(afterPhone.body.sessions.map(s => s.sessionId).sort(), ['sess_A-a', 'sess_A-b']);

    // 观察报告：两个目标、各自队列
    const observe = await getJson(stack.baseUrl, stack.tokens.admin, '/v1/admin/observe');
    assert.deepEqual(observe.body.targets.map(t => t.deviceSid).sort(), ['dev-a-sid', 'dev-b-sid']);
    assert.equal(Object.keys(observe.body.queue.byTarget).length, 2);
  } finally {
    await stack.stop();
  }
});

test('DEV-04：删除配对后该目标消失且不影响其余目标；更新配对凭据后重连可用', async () => {
  const stack = await startControlledStack({ devices: [deviceA, deviceB] });
  try {
    const [, b] = stack.devices;
    // 让 B 连上（ticket 触发连接）
    await getJson(stack.baseUrl, stack.tokens.phone, '/v1/ws-ticket?sid=dev-b-sid&mid=dev-b-mid');
    await new Promise(r => setTimeout(r, 1500));

    // 删除 B
    const removed = await stack.admin(`/v1/admin/credentials?target=${encodeURIComponent(b.ref)}`, { method: 'DELETE' });
    assert.equal(removed.ok, true);
    const devices = await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices');
    assert.deepEqual(devices.body.devices.map(d => d.device_sid), ['dev-a-sid'], 'B 已不在列表');
    assert.equal((await getJson(stack.baseUrl, stack.tokens.phone, '/v1/ws-ticket?sid=dev-b-sid&mid=dev-b-mid')).status, 404);
    assert.equal((await getJson(stack.baseUrl, stack.tokens.codex, `/v1/sessions?target=${encodeURIComponent(b.ref)}`)).status, 404);
    // A 不受影响
    const aSessions = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10');
    assert.deepEqual(aSessions.body.sessions.map(s => s.sessionId).sort(), ['sess_A-a', 'sess_A-b']);

    // 更新 A 的凭据（同一目标再推送）：默认目标不变，旧连接作废后重连可用
    const a = stack.devices[0];
    const rePush = await stack.admin('/v1/admin/credentials', {
      method: 'PUT', body: { jwt: 'fixture-jwt-rotated-' + Date.now(), provider: 'zai', name: 'fixture-account', link: linkOf('dev-a-sid', 'dev-a-mid') },
    });
    assert.equal(rePush.ok, true);
    assert.equal(rePush.target, a.ref);
    assert.equal(rePush.defaultTarget, a.ref, '更新凭据不改变默认目标');
    const again = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10');
    assert.deepEqual(again.body.sessions.map(s => s.sessionId).sort(), ['sess_A-a', 'sess_A-b'], '新凭据重连后可用');
  } finally {
    await stack.stop();
  }
});

test('DEV-04：离线设备在列表中标记为离线（relay 探测），不为其建立连接', async () => {
  const stack = await startControlledStack({ devices: [deviceA, { ...deviceB, online: false }] });
  try {
    const devices = await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices');
    const offline = devices.body.devices.find(d => d.device_sid === 'dev-b-sid');
    assert.equal(offline.online, false);
    assert.deepEqual(offline.connections, []);
    stack.devices[1].relay.setOnline(true);
    await new Promise(r => setTimeout(r, 100));
    const back = (await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices')).body.devices.find(d => d.device_sid === 'dev-b-sid');
    assert.equal(back.online, true, 'relay 恢复在线后列表随之更新');
  } finally {
    await stack.stop();
  }
});

test('DEF-019：中继报离线后列表以探测答案为准——仍连着的上游连接不把设备算作在线；恢复在线后随之更新', async () => {
  const stack = await startControlledStack({ devices: [deviceA, deviceB] });
  try {
    const rowOf = async sid => (await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices')).body.devices.find(d => d.device_sid === sid);
    assert.equal((await rowOf('dev-a-sid')).online, true);
    // 默认目标 A 的中继报离线；hub 到它的上游连接自启动起保持连通（与桌面刚关远控、连接尚未回收同型）
    stack.devices[0].relay.setOnline(false);
    await new Promise(r => setTimeout(r, 100));
    assert.equal((await stack.admin('/v1/admin/status')).upstream.connected, true, '前提：上游连接仍连着');
    const offline = await rowOf('dev-a-sid');
    assert.equal(offline.online, false, '中继已报离线：在线状态取探测答案');
    assert.deepEqual(offline.connections, []);
    // 中继恢复在线：列表随之更新（未受影响的 B 全程在线）
    stack.devices[0].relay.setOnline(true);
    await new Promise(r => setTimeout(r, 100));
    assert.equal((await rowOf('dev-a-sid')).online, true);
    assert.equal((await rowOf('dev-b-sid')).online, true);
  } finally {
    await stack.stop();
  }
});

test('DEV-04+：账号级设备列表（官方语义）——未登记的账号设备可见，ticket 按需自动登记', async () => {
  // 默认目标（A）的 relay 额外返回账号下另一台设备丙（无登记目标）——模拟官方"账号下全部配对设备"。
  // 生产实证（2026-12-06）：单目标登记时同一 jwt 账号级探测实有 6 行，旧实现只显示 1 台。
  const stack = await startControlledStack({
    devices: [
      { ...deviceA, extraDeviceRows: [{ device_sid: 'dev-c-sid', device_mid: 'dev-c-mid', online: true, name: '账号级设备丙' }] },
      deviceB,
    ],
  });
  try {
    const devices = await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices');
    assert.equal(devices.body.devices.length, 3, '账号级行补齐未登记设备');
    const c = devices.body.devices.find(d => d.device_mid === 'dev-c-mid');
    assert.deepEqual([c.device_sid, c.meta.name, c.online], ['dev-c-sid', '账号级设备丙', true]);

    // 页面点设备丙：ticket 触发按需自动登记（不落默认目标）
    const ticket = await getJson(stack.baseUrl, stack.tokens.phone, '/v1/ws-ticket?sid=dev-c-sid&mid=dev-c-mid');
    assert.equal(ticket.body.ok, true);
    assert.ok(ticket.body.ref.includes('dev-c-mid'), '自动登记目标绑定设备丙');
    assert.notEqual(ticket.body.ref, stack.devices[0].ref, '绝不落到默认目标');

    // 登记后列表仍正确、默认目标不变、账号外设备不可登记
    const again = await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices');
    assert.equal(again.body.devices.length, 3);
    assert.deepEqual(again.body.devices.map(d => d.device_sid).sort(), ['dev-a-sid', 'dev-b-sid', 'dev-c-sid']);
    const codex = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10');
    assert.deepEqual(codex.body.sessions.map(s => s.sessionId).sort(), ['sess_A-a', 'sess_A-b'], '默认目标不变');
    assert.equal(
      (await getJson(stack.baseUrl, stack.tokens.phone, '/v1/ws-ticket?sid=ghost-sid&mid=dev-c-mid')).status,
      404, '账号外设备不可登记',
    );
  } finally {
    await stack.stop();
  }
});

test('设备选择（S2）：?device=<mid|sid> 直接选目标；未登记自动登记、账号外 404；列表标 is_default', async () => {
  const stack = await startControlledStack({
    devices: [
      { ...deviceA, extraDeviceRows: [{ device_sid: 'dev-c-sid', device_mid: 'dev-c-mid', online: true, name: '账号级设备丙' }] },
      deviceB,
    ],
  });
  try {
    const [a, b] = stack.devices;
    // is_default：首个登记（A）为默认，B 不是
    const devices = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices');
    assert.equal(devices.body.devices.find(d => d.device_mid === 'dev-a-mid').is_default, true);
    assert.equal(devices.body.devices.find(d => d.device_mid === 'dev-b-mid').is_default, false);

    // ?device=<mid> / <sid> 命中 B
    for (const key of ['dev-b-mid', 'dev-b-sid']) {
      const byDevice = await getJson(stack.baseUrl, stack.tokens.codex, `/v1/sessions?limit=10&device=${key}`);
      assert.deepEqual(byDevice.body.sessions.map(s => s.sessionId).sort(), ['sess_B-a', 'sess_B-b'], `device=${key} 取 B 的会话`);
    }
    // 显式 target 优先于 device
    const byTarget = await getJson(stack.baseUrl, stack.tokens.codex,
      `/v1/sessions?limit=10&device=dev-b-mid&target=${encodeURIComponent(a.ref)}`);
    assert.deepEqual(byTarget.body.sessions.map(s => s.sessionId).sort(), ['sess_A-a', 'sess_A-b']);

    // /v1/status?device= 返回该设备上下文与 capabilities
    const status = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/status?device=dev-b-mid');
    assert.equal(status.body.device.deviceMid, 'dev-b-mid');
    assert.equal(status.body.device.ref, b.ref);
    assert.equal(status.body.device.isDefault, false);
    assert.equal(status.body.capabilities.deviceSelection, true);
    assert.equal(status.body.capabilities.interactions, true);

    // 账号内未登记设备：?device= 触发自动登记（不落默认）
    const auto = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/status?device=dev-c-mid');
    assert.equal(auto.status, 200, JSON.stringify(auto.body));
    assert.equal(auto.body.device.deviceMid, 'dev-c-mid');
    assert.ok(auto.body.device.ref.includes('dev-c-mid'));
    assert.notEqual(auto.body.device.ref, a.ref);

    // 账号外：404 device-not-found，不落默认
    const ghost = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?device=ghost-mid');
    assert.equal(ghost.status, 404);
    assert.equal(ghost.body.error, 'device-not-found');
  } finally {
    await stack.stop();
  }
});

test('设备换窗口（SID）后按 mid 选设备：取账号行的在线窗口并自动登记，不卡在离线的旧登记上', async () => {
  // B 的旧窗口仍登记着但已离线；账号行显示 B 换了新窗口（在线）
  const fresh = createFakeDesktopRelay({ sid: 'dev-b-sid-new', mid: 'dev-b-mid', name: '夹具桌面 B（新窗口）', workspacePath: '/tmp/proj-b',
    channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: [
      { taskId: 'sess_bbbbbbbb-2222', title: 'B 新窗口的任务', workspacePath: '/tmp/proj-b', pinned: false, updatedAt: Date.now() },
    ] } }) });
  const { httpOrigin } = await fresh.listen();
  const stack = await startControlledStack({ devices: [
    { ...deviceA, extraDeviceRows: [{ device_sid: 'dev-b-sid-new', device_mid: 'dev-b-mid', online: true, name: '夹具桌面 B（新窗口）' }] },
    { ...deviceB, sid: 'dev-b-sid-old', name: '夹具桌面 B（旧窗口）', online: false },
  ] });
  try {
    const [a] = stack.devices;
    // hub 启动时未知新窗口：登记其夹具源（仅夹具模式存在的管理端点）
    await stack.admin('/v1/admin/fixture-origin', { method: 'PUT', body: { sid: 'dev-b-sid-new', origin: httpOrigin } });
    const rowB = (await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices')).body.devices.find(d => d.device_mid === 'dev-b-mid');
    assert.deepEqual([rowB.device_sid, rowB.online], ['dev-b-sid-new', true]);

    // 按 mid：命中在线的新窗口（自动登记），取到的是新窗口的会话
    const byMid = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10&device=dev-b-mid');
    assert.equal(byMid.status, 200, JSON.stringify(byMid.body));
    assert.deepEqual(byMid.body.sessions.map(s => s.sessionId), ['sess_bbbbbbbb-2222']);
    const status = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/status?device=dev-b-mid');
    assert.deepEqual([status.body.device.deviceSid, status.body.upstream.connected], ['dev-b-sid-new', true]);
    assert.equal(status.body.device.isDefault, false);

    // devices?device= 标注所选设备（R20-C：device 对象含规范身份 + is_selected）；账号外 404
    const marked = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices?device=dev-b-mid');
    assert.deepEqual(marked.body.device, { deviceMid: 'dev-b-mid', deviceSid: 'dev-b-sid-new', isDefault: false,
      device_ref: marked.body.device.device_ref, display_name: marked.body.device.display_name, is_selected: true });
    assert.match(marked.body.device.device_ref, /^dev_[0-9a-f]{64}$/);
    const ghost = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices?device=ghost-mid');
    assert.equal(ghost.status, 404); assert.equal(ghost.body.error, 'device-not-found');
    const plain = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/status');
    assert.deepEqual(plain.body.device, { ref: a.ref, deviceMid: 'dev-a-mid', deviceSid: 'dev-a-sid', isDefault: true,
      device_ref: plain.body.device.device_ref, display_name: plain.body.device.display_name,
      name_source: plain.body.device.name_source, alias: plain.body.device.alias, account_id: plain.body.device.account_id,
      device_mid: plain.body.device.device_mid, device_sid: plain.body.device.device_sid });
  } finally {
    await stack.stop(); fresh.close();
  }
});

test('目标存储：凭据校验、身份推导、旧版单凭据迁移、默认目标顺序', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'target-store-'));
  try {
    const file = path.join(dir, 'targets.json');
    const legacyFile = path.join(dir, 'credentials.json');
    fs.writeFileSync(legacyFile, JSON.stringify({ jwt: 'legacy-jwt', provider: 'zai', name: 'me', link: linkOf('s1', 'm1'), savedAt: 1 }));
    const store = createTargetStore({ file, legacyFile });
    const migrated = store.list();
    assert.equal(migrated.length, 1);
    assert.equal(migrated[0].ref, 'zai:me::m1::s1');
    assert.equal(store.defaultRef(), 'zai:me::m1::s1');
    assert.ok(fs.existsSync(file), '迁移后落盘 targets.json');

    const second = store.put({ jwt: 'j2', provider: 'zai_cn', name: 'me', link: linkOf('s2', 'm1') });
    assert.equal(second.ref, 'zai_cn:me::m1::s2', '同 MID 不同 SID 是不同目标');
    assert.equal(second.defaultRef, 'zai:me::m1::s1', '新目标不抢默认');
    assert.equal(store.findByDevice('s2', 'm1').ref, second.ref);
    assert.equal(store.findByDevice('s2', 'm9'), null, 'mid 不匹配不算同一设备');
    assert.equal(store.findByDevice('s9', 'm1'), null);
    assert.equal(store.put({ jwt: 'j1-new', provider: 'zai', name: 'me', link: linkOf('s1', 'm1') }).isNew, false, '同身份为更新');
    assert.equal(store.list().length, 2);

    assert.deepEqual(validateCredentials({ jwt: 'x', provider: 'nope', link: linkOf('s', 'm') }), { error: 'invalid-credentials' });
    assert.equal(validateCredentials({ jwt: 'x', provider: 'zai', link: 'https://evil.example/remote/v4?sid=s&mid=m' }).error, 'invalid-link');
    assert.equal(identityOfCredentials({ provider: 'zai', link: 'https://zcode.z.ai/remote/v4?sid=s' }), null, '缺 mid 的链接无身份');

    // 重新加载：顺序与默认保持
    const reloaded = createTargetStore({ file, legacyFile });
    assert.equal(reloaded.defaultRef(), 'zai:me::m1::s1');
    assert.equal(reloaded.list().length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// F2（0.8.3）：zcode_list_devices 的兼容性——逐行读桌面版本（meta.version 同源的
// snap.desktopAppVersion），顶层取所选设备（device 参数命中）否则 is_default 行。
test('F2 devices 兼容性：A 有版本 → supported；B 无版本 → unknown；顶层随所选/is_default 行', async () => {
  const stack = await startControlledStack({ devices: [
    { ...deviceA, bootstrapExtras: { desktopAppVersion: '4.2.0' } },
    { ...deviceB }, // 未带版本：compatibility 应为 unknown（不再恒 unknown 的是有版本那台）
  ] });
  try {
    const all = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices');
    assert.equal(all.status, 200);
    const rowA = all.body.devices.find(d => d.device_mid === 'dev-a-mid');
    const rowB = all.body.devices.find(d => d.device_mid === 'dev-b-mid');
    assert.equal(rowA.compatibility, 'supported', `A 行（4.2.0）：${JSON.stringify(rowA.meta)}`);
    assert.equal(rowB.compatibility, 'unknown', 'B 行从未连上/无版本 → unknown');
    assert.equal(all.body.compatibility, 'supported', '顶层 = is_default 行（A 先登记）');
    // 显式选 B：顶层随所选行 → unknown
    const byB = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices?device=dev-b-mid');
    assert.equal(byB.status, 200);
    assert.equal(byB.body.device?.deviceMid, 'dev-b-mid');
    assert.equal(byB.body.compatibility, 'unknown', '顶层 = 所选设备行（B）');
  } finally { await stack.stop(); }
});
