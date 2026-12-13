// R20 hub 侧行为测试：设备命名（B）、目标解析/窗口策略/resolve（C）、跨设备隔离（T05/T11）、
// 权限与无泄漏（T12）。direct 侧行为在 test/device-direct.test.mjs；两处共同覆盖 §9 的验收项。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFakeDesktopRelay } from './fixtures/fake-desktop-relay.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const headers = token => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const getJson = (baseUrl, token, pathname) => fetch(baseUrl + pathname, { headers: headers(token) }).then(async r => ({ status: r.status, body: await r.json() }));
const postJson = (baseUrl, token, pathname, body, tokenOverride = null) => fetch(baseUrl + pathname, {
  method: 'POST', headers: headers(tokenOverride ?? token), body: body === undefined ? undefined : JSON.stringify(body),
}).then(async r => ({ status: r.status, body: await r.json() }));

const tasksFor = (prefix, workspacePath) => [
  { taskId: `sess_${prefix}-a`, title: `${prefix} 的任务甲`, workspacePath, pinned: false, updatedAt: Date.now() - 1000 },
];
const channelsWithTasks = tasks => ({ state }) => createFixtureChannels({ state, overrides: { tasks } });

const deviceA = { sid: 'dev-a-sid', mid: 'dev-a-mid', name: '夹具桌面 A', workspacePath: '/tmp/proj-a',
  workspaces: [{ workspacePath: '/tmp/proj-a', label: 'proj-a' }], channelsFactory: channelsWithTasks(tasksFor('A', '/tmp/proj-a')) };
const deviceB = { sid: 'dev-b-sid', mid: 'dev-b-mid', name: '夹具桌面 B', workspacePath: '/tmp/proj-b',
  workspaces: [{ workspacePath: '/tmp/proj-b', label: 'proj-b' }], channelsFactory: channelsWithTasks(tasksFor('B', '/tmp/proj-b')) };

// ---------- R20-B：rename 路由（T02/T03/T04/T12 hub 半） ----------

test('R20-B/T03：rename 只改元数据——target ref 与默认顺序不变；中文名/emoji 接受；HTML 名是纯文本', async () => {
  const stack = await startControlledStack({ devices: [deviceA, deviceB] });
  try {
    const [a, b] = stack.devices;
    const refsBefore = (await getJson(stack.baseUrl, stack.tokens.admin, '/v1/admin/status')).body.targets.map(t => t.ref);
    // codex 令牌命名（不要求 admin token）：中文+emoji
    const rename = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename',
      { device: a.mid, name: '甲 🖥 工作室' });
    assert.equal(rename.status, 200, JSON.stringify(rename.body));
    assert.equal(rename.body.scope, 'hub');
    assert.equal(rename.body.device.alias, '甲 🖥 工作室');
    assert.equal(rename.body.device.revision, 1);
    assert.equal(rename.body.device.device_mid, a.mid);
    assert.match(rename.body.device.device_ref, /^dev_[0-9a-f]{64}$/);
    assert.equal(rename.body.device.display_name, '甲 🖥 工作室', 'alias 优先于原名');

    // 列表行：alias/display_name/name_source；B 不受影响
    const devices = (await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices')).body.devices;
    const rowA = devices.find(d => d.device_mid === a.mid);
    const rowB = devices.find(d => d.device_mid === b.mid);
    assert.deepEqual([rowA.alias, rowA.display_name, rowA.name_source, rowA.is_selected],
      ['甲 🖥 工作室', '甲 🖥 工作室', 'alias', false]);
    assert.equal(rowB.alias, null);
    assert.equal(rowB.display_name, '夹具桌面 B');

    // HTML 名：按纯文本存储与返回（接口是 JSON，渲染方按纯文本处理——此处验证不报错、原样回读）
    const html = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename',
      { device: a.mid, name: '<script>alert(1)</script> & 名称' });
    assert.equal(html.status, 200);
    assert.equal(html.body.device.alias, '<script>alert(1)</script> & 名称');

    // rename 不改变 target ref / 默认顺序（T03）
    const refsAfter = (await getJson(stack.baseUrl, stack.tokens.admin, '/v1/admin/status')).body.targets.map(t => t.ref);
    assert.deepEqual(refsAfter, refsBefore);
    const defaultSessions = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10');
    assert.deepEqual(defaultSessions.body.sessions.map(s => s.sessionId).sort(), ['sess_A-a'], '默认目标仍是 A');

    // 幂等重写：相同 alias revision 不变；不同 alias 递增
    const again = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: a.mid, name: '甲 🖥 工作室' });
    assert.equal(again.body.device.revision, 3, 'HTML 写入(2)后再写回(3)——每次实质变更 +1');
    assert.equal(again.body.device.unchanged, false);
    const same = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: a.mid, name: '甲 🖥 工作室' });
    assert.deepEqual([same.body.device.revision, same.body.device.unchanged], [3, true]);
  } finally { await stack.stop(); }
});

test('R20-B/T02：hub 重启、JWT 轮换、账号显示名变化都不丢别名；清除别名回退原名', async () => {
  const stack = await startControlledStack({ devices: [deviceA] });
  try {
    const a = stack.devices[0];
    await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: a.mid, name: '持久别名' });
    // hub 重启（dataDir 不动）
    await stack.restartHub();
    let row = (await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices')).body.devices.find(d => d.device_mid === a.mid);
    assert.deepEqual([row.alias, row.display_name], ['持久别名', '持久别名'], '重启后别名保持');

    // JWT 轮换（同账号重新推送凭据）
    const rePush = await stack.admin('/v1/admin/credentials', { method: 'PUT',
      body: { jwt: 'fixture-jwt-rotated-' + Date.now(), provider: 'zai', name: 'fixture-account',
        link: `https://zcode.z.ai/remote/v4?sid=${a.sid}&mid=${a.mid}` } });
    assert.equal(rePush.ok, true);
    row = (await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices')).body.devices.find(d => d.device_mid === a.mid);
    assert.deepEqual([row.alias, row.display_name], ['持久别名', '持久别名'], 'JWT 轮换不覆盖别名');

    // 账号显示名变化（legacy 命名空间会变——canonical 场景不变；此处验证显示名不被账号名污染）
    assert.notEqual(row.display_name, 'fixture-account');

    // 清除别名：display 回退 relay 原名
    const clear = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: a.mid, name: '' });
    assert.equal(clear.status, 200);
    assert.deepEqual([clear.body.device.alias, clear.body.device.display_name], [null, '夹具桌面 A']);
    row = (await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices')).body.devices.find(d => d.device_mid === a.mid);
    assert.deepEqual([row.alias, row.display_name, row.name_source], [null, '夹具桌面 A', 'relay']);
  } finally { await stack.stop(); }
});

test('R20-B/T04/T12：if_revision 冲突 409 带当前值；未知设备 404；未认证 401；三角色可用；非法字符 400', async () => {
  const stack = await startControlledStack({ devices: [deviceA] });
  try {
    // 未认证 401
    const unauth = await postJson(stack.baseUrl, null, '/v1/devices/rename', { device: 'dev-a-mid', name: 'x' }, 'wrong-token');
    assert.equal(unauth.status, 401);
    // phone/admin/codex 三角色（顺序执行，最后写入者是 admin）
    const roleAliases = [];
    for (const token of [stack.tokens.phone, stack.tokens.admin, stack.tokens.codex]) {
      const alias = `角色-${roleAliases.length}`;
      const ok = await postJson(stack.baseUrl, token, '/v1/devices/rename', { device: 'dev-a-mid', name: alias });
      assert.equal(ok.status, 200, `角色 token 应可命名：${JSON.stringify(ok.body)}`);
      roleAliases.push(alias);
    }
    // if_revision 乐观锁：当前 revision=3（上面三次成功写入）
    const conflict = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename',
      { device: 'dev-a-mid', name: '并发覆盖', if_revision: 1 });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, 'metadata-conflict');
    assert.equal(conflict.body.current.revision, 3);
    assert.equal(conflict.body.current.alias, roleAliases.at(-1), '冲突带当前值（最后写入者）');
    const good = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename',
      { device: 'dev-a-mid', name: '基于当前值', if_revision: 3 });
    assert.equal(good.status, 200);
    assert.equal(good.body.device.revision, 4);

    // 未知设备（不在账号内）404
    const unknown = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: '99999999-9999-4999-8999-999999999999', name: 'x' });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error, 'device-not-found');
    // 探测失败 + 未登记：不凭任意 MID 建记录（隐藏全部账号设备 → 宇宙只剩登记行）
    const hidden = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: '88888888-8888-4888-8888-888888888888', name: 'x' });
    assert.equal(hidden.status, 404);

    // 非法输入 400：控制字符 / 非字符串 / 超长
    assert.equal((await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'dev-a-mid', name: 'bad\nname' })).status, 400);
    assert.equal((await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'dev-a-mid', name: null })).status, 400);
    assert.equal((await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'dev-a-mid', name: 'x'.repeat(65) })).status, 400);
    assert.equal((await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: '', name: 'x' })).status, 400);
    // 名称/短码不可作为 device
    assert.equal((await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: '夹具桌面 A', name: 'x' })).status, 404);
    assert.equal((await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'dev-a-m', name: 'x' })).status, 404);
  } finally { await stack.stop(); }
});

test('R20-B/T04：并行 rename 不同设备都落盘（hub API 并发）', async () => {
  const stack = await startControlledStack({ devices: [deviceA, deviceB] });
  try {
    const results = await Promise.all([
      postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'dev-a-mid', name: '并行甲' }),
      postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'dev-b-mid', name: '并行乙' }),
      postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'dev-a-mid', name: '并行甲2' }),
    ]);
    assert.ok(results.every(r => r.status === 200), results.map(r => JSON.stringify(r.body)).join('; '));
    const devices = (await getJson(stack.baseUrl, stack.tokens.phone, '/v1/devices')).body.devices;
    // 并发同设备两次写都落盘（锁内串行，顺序不定→最终是其一）；不同设备互不丢失
    assert.ok(['并行甲', '并行甲2'].includes(devices.find(d => d.device_mid === 'dev-a-mid').alias),
      JSON.stringify(devices.find(d => d.device_mid === 'dev-a-mid')));
    assert.equal(devices.find(d => d.device_mid === 'dev-b-mid').alias, '并行乙');
  } finally { await stack.stop(); }
});

test('R20-B：离线已登记设备允许命名（元数据操作无窗口歧义）；仅账号发现未登记设备可命名', async () => {
  const stack = await startControlledStack({
    devices: [
      { ...deviceA, extraDeviceRows: [{ device_sid: 'dev-c-sid', device_mid: 'dev-c-mid', online: true, name: '账号级丙' }] },
      { ...deviceB, online: false },
    ],
  });
  try {
    // B 离线（无在线窗口）：rename 不要求窗口
    const offlineRename = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'dev-b-mid', name: '离线也改名' });
    assert.equal(offlineRename.status, 200, JSON.stringify(offlineRename.body));
    assert.equal(offlineRename.body.device.alias, '离线也改名');
    // 会话操作对离线设备 → device-offline（httpError 的 HINTS 通道：409 + hint）
    const offlineSession = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10&device=dev-b-mid');
    assert.equal(offlineSession.status, 409, JSON.stringify(offlineSession.body));
    assert.equal(offlineSession.body.error, 'device-offline');
    // 仅账号发现、未登记的丙：经只读归属核实后可命名（不为它建上游/登记目标）
    const targetsBefore = (await getJson(stack.baseUrl, stack.tokens.admin, '/v1/admin/status')).body.targets;
    const c = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'dev-c-mid', name: '丙的别名' });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.device.device_mid, 'dev-c-mid');
    const targetsAfter = (await getJson(stack.baseUrl, stack.tokens.admin, '/v1/admin/status')).body.targets;
    assert.equal(targetsAfter.length, targetsBefore.length, 'rename 不为账号发现设备建登记目标');
  } finally { await stack.stop(); }
});

// ---------- R20-C：resolve 路由与窗口策略（T08） ----------

test('R20-C/T08：同 MID 多在线窗口——列表合并 connections；会话操作 device-window-ambiguous；显式 SID 精确；resolve 多窗口 selected_sid=null', async () => {
  // 同一物理设备（mid-b）两个在线窗口：两个夹具 relay、同一 mid
  const win1 = { ...deviceA, sid: 'win-1-sid', mid: 'mid-both', name: '双窗口设备', workspacePath: '/tmp/proj-w',
    workspaces: [{ workspacePath: '/tmp/proj-w', label: 'proj-w' }],
    channelsFactory: channelsWithTasks([{ taskId: 'sess_w1', title: '窗口一的任务', workspacePath: '/tmp/proj-w', pinned: false, updatedAt: Date.now() }]) };
  const win2 = { ...deviceB, sid: 'win-2-sid', mid: 'mid-both', name: '双窗口设备', workspacePath: '/tmp/proj-w',
    workspaces: [{ workspacePath: '/tmp/proj-w', label: 'proj-w' }],
    channelsFactory: channelsWithTasks([{ taskId: 'sess_w2', title: '窗口二的任务', workspacePath: '/tmp/proj-w', pinned: false, updatedAt: Date.now() }]) };
  const stack = await startControlledStack({ devices: [win1, win2] });
  try {
    const devices = (await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices')).body.devices;
    const group = devices.filter(d => d.device_mid === 'mid-both');
    assert.equal(group.length, 1, '同账号同 MID 合并为一行');
    assert.deepEqual(group[0].connections.map(c => c.device_sid).sort(), ['win-1-sid', 'win-2-sid']);

    // 会话操作按 MID → 歧义（列 SID 候选），绝不任选窗口
    const ambiguous = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10&device=mid-both');
    assert.equal(ambiguous.status, 409);
    assert.equal(ambiguous.body.error, 'device-window-ambiguous');
    assert.deepEqual(ambiguous.body.candidates.map(c => c.device_sid).sort(), ['win-1-sid', 'win-2-sid']);

    // 显式 SID 精确（各自窗口自己的会话）
    const bySid1 = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10&device=win-1-sid');
    assert.deepEqual(bySid1.body.sessions.map(s => s.sessionId), ['sess_w1']);
    const bySid2 = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10&device=win-2-sid');
    assert.deepEqual(bySid2.body.sessions.map(s => s.sessionId), ['sess_w2']);

    // resolve：MID 多窗口 → selected_sid=null；显式 SID → selected_sid=该窗口；不建上游
    const resMid = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/resolve?device=mid-both');
    assert.equal(resMid.status, 200);
    assert.equal(resMid.body.selected_sid, null);
    assert.equal(resMid.body.connections.length, 2);
    assert.equal(resMid.body.device.device_ref, group[0].device_ref);
    const resSid = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/resolve?device=win-2-sid');
    assert.equal(resSid.body.selected_sid, 'win-2-sid');

    // 元数据 rename 不要求唯一窗口
    const rename = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'mid-both', name: '双窗口机器' });
    assert.equal(rename.status, 200, JSON.stringify(rename.body));

    // 离线 SID 显式定位 → device-offline（不自动换窗口）
    stack.devices[1].relay.setOnline(false);
    await new Promise(r => setTimeout(r, 100));
    const offlineSid = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10&device=win-2-sid');
    assert.equal(offlineSid.status, 409);
    assert.equal(offlineSid.body.error, 'device-offline');
  } finally { await stack.stop(); }
});

test('R20-C：跨账号同 MID → device-ambiguous（候选含 device_ref）；resolve 未知 404；device_ref 精确命中', async () => {
  const stack = await startControlledStack({ devices: [deviceA] });
  try {
    // 第二账号（不同 provider:name → legacy 命名空间不同）登记同 MID 的另一台"设备"
    const relayB = createFakeDesktopRelay({ sid: 'acct-b-sid', mid: 'dev-a-mid', name: 'B 账号的同 MID',
      workspacePath: '/tmp/proj-b2', channelsFactory: ({ state }) => createFixtureChannels({ state, overrides: { tasks: tasksFor('B2', '/tmp/proj-b2') } }) });
    const { httpOrigin } = await relayB.listen();
    await stack.admin('/v1/admin/fixture-origin', { method: 'PUT', body: { sid: 'acct-b-sid', origin: httpOrigin } });
    const pushed = await stack.admin('/v1/admin/credentials', { method: 'PUT',
      body: { jwt: 'fixture-jwt-acct-b-' + Date.now(), provider: 'zai', name: 'account-b',
        link: 'https://zcode.z.ai/remote/v4?sid=acct-b-sid&mid=dev-a-mid' } });
    assert.equal(pushed.ok, true);
    // B 账号目标触发建连（活窗口证据）
    await getJson(stack.baseUrl, stack.tokens.codex, `/v1/sessions?limit=1&target=${encodeURIComponent(pushed.target)}`).catch(() => {});
    await new Promise(r => setTimeout(r, 800));

    // 裸 MID 命中两个账号 → 409 歧义 + 候选（device_ref/MID/display_name）
    const amb = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=5&device=dev-a-mid');
    assert.equal(amb.status, 409);
    assert.equal(amb.body.error, 'device-ambiguous');
    assert.equal(amb.body.candidates.length, 2);
    assert.ok(amb.body.candidates.every(c => /^dev_[0-9a-f]{64}$/.test(c.device_ref) && c.device_mid === 'dev-a-mid'));
    assert.ok(new Set(amb.body.candidates.map(c => c.device_ref)).size === 2, '两候选 device_ref 不同');

    // rename 同样歧义拒绝
    const ambRename = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/rename', { device: 'dev-a-mid', name: 'x' });
    assert.equal(ambRename.status, 409);
    assert.equal(ambRename.body.error, 'device-ambiguous');

    // device_ref 精确命中其一；显式 SID 精确
    const devices = (await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices')).body.devices;
    const refA = devices.find(d => d.display_name === '夹具桌面 A').device_ref;
    const byRef = await getJson(stack.baseUrl, stack.tokens.codex, `/v1/sessions?limit=5&device=${refA}`);
    assert.equal(byRef.status, 200);
    assert.deepEqual(byRef.body.sessions.map(s => s.sessionId), ['sess_A-a']);
    assert.equal(byRef.body.device.device_ref, refA, '回执附实际设备 device_ref');
    const bySid = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=5&device=acct-b-sid');
    assert.deepEqual(bySid.body.sessions.map(s => s.sessionId), ['sess_B2-a'], '显式 SID 精确到 B 账号设备');

    // resolve 未知 → 404
    const unknown = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/devices/resolve?device=77777777-7777-4777-8777-777777777777');
    assert.equal(unknown.status, 404);
    relayB.close();
  } finally { await stack.stop(); }
});

// ---------- T05（hub 半）：三设备 list→read→send→wait，独立 marker，另两台计数为 0 ----------

test('T05（hub）：三台设备各自 list/read/send/wait 隔离——发送只落所选设备的桌面', async () => {
  const mk = (prefix, sid, mid, name, workspacePath) => ({
    sid, mid, name, workspacePath,
    workspaces: [{ workspacePath, label: prefix }],
    channelsFactory: channelsWithTasks(tasksFor(prefix, workspacePath)),
  });
  const specs = [
    { prefix: 'XX441100', sid: 'iso-x-sid', mid: 'iso-x-mid', name: '设备 X', workspacePath: 'C:\\Users\\demo\\proj-x' }, // Windows 工作区路径（远端不透明字符串）
    { prefix: 'YY552200', sid: 'iso-y-sid', mid: 'iso-y-mid', name: '设备 Y', workspacePath: '/tmp/proj-y' },
    { prefix: 'ZZ663300', sid: 'iso-z-sid', mid: 'iso-z-mid', name: '设备 Z', workspacePath: '/tmp/proj-z' },
  ];
  const defs = specs.map(spec => ({
    sid: spec.sid, mid: spec.mid, name: spec.name, workspacePath: spec.workspacePath,
    workspaces: [{ workspacePath: spec.workspacePath, label: spec.prefix }],
    channelsFactory: channelsWithTasks(tasksFor(spec.prefix, spec.workspacePath)),
  }));
  const stack = await startControlledStack({ devices: defs });
  try {
    const byMid = mid => stack.devices.find(d => d.mid === mid);
    for (let index = 0; index < specs.length; index += 1) {
      const device = stack.devices[index];
      const prefix = specs[index].prefix;
      const sessionId = `sess_${prefix}-a`;
      // list：只见自己的会话（marker 在标题里）；回执附实际 device
      const list = await getJson(stack.baseUrl, stack.tokens.codex, `/v1/sessions?limit=10&device=${device.mid}`);
      assert.equal(list.status, 200, JSON.stringify(list.body));
      assert.deepEqual(list.body.sessions.map(s => s.sessionId), [`sess_${prefix}-a`],
        `${device.name} 只列自己的会话`);
      assert.equal(list.body.device.device_mid, device.mid);
      assert.match(list.body.device.device_ref, /^dev_[0-9a-f]{64}$/);
      // read：标题 marker
      const read = await postJson(stack.baseUrl, stack.tokens.codex, `/v1/sessions/sess_${prefix}-a/history`,
        { limit: 5, device: device.mid });
      assert.equal(read.status, 200);
      assert.equal(read.body.device.device_mid, device.mid);
      // send + wait
      const send = await postJson(stack.baseUrl, stack.tokens.codex, `/v1/sessions/sess_${prefix}-a/send`,
        { text: `QA_R20_${device.name}`, mode: 'send', wait_seconds: 0, device: device.mid });
      assert.equal(send.body.ok, true, JSON.stringify(send.body).slice(0, 300));
      assert.match(send.body.operation_id, /^op_[0-9a-f]{24}$/);
      assert.equal(send.body.device.device_mid, device.mid, 'send 回执附实际设备');
      const wait = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/operations/wait',
        { operation_id: send.body.operation_id, timeout_ms: 20000 });
      assert.equal(wait.body.status, 'completed', JSON.stringify(wait.body).slice(0, 300));
      // 句柄带目标快照（R20-E）
      const snapshot = await getJson(stack.baseUrl, stack.tokens.codex, `/v1/operations/${send.body.operation_id}`);
      assert.equal(snapshot.body.target_snapshot.transport, 'hub');
      assert.equal(snapshot.body.target_snapshot.device_mid, device.mid);
      assert.equal(snapshot.body.target_snapshot.device_sid, device.sid);
      assert.match(snapshot.body.target_snapshot.device_ref, /^dev_[0-9a-f]{64}$/);
      assert.ok(snapshot.body.target_snapshot.account_id, '快照含 canonical 账号');
    }
    // 发送计数隔离：每台桌面只收到自己的那条
    assert.deepEqual(byMid('iso-x-mid').state.commands.filter(c => c?.type === 'sendText').map(c => c.payload?.text),
      ['QA_R20_设备 X']);
    assert.deepEqual(byMid('iso-y-mid').state.commands.filter(c => c?.type === 'sendText').map(c => c.payload?.text),
      ['QA_R20_设备 Y']);
    assert.deepEqual(byMid('iso-z-mid').state.commands.filter(c => c?.type === 'sendText').map(c => c.payload?.text),
      ['QA_R20_设备 Z']);
    // Windows 工作区路径原样透传（不经本机 path 处理）
    const listX = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=10&device=iso-x-mid');
    assert.equal(listX.body.sessions[0].workspacePath, 'C:\\Users\\demo\\proj-x');
  } finally { await stack.stop(); }
});

test('T11：同 session_id + 同 workspace 字符串在两台设备上完全隔离；读错设备不自动改投', async () => {
  // 两台设备、同名会话（≥8 字符）、同一工作区字符串
  const shared = (prefix, sid, mid) => ({
    sid, mid, name: prefix, workspacePath: '/tmp/identical-ws',
    workspaces: [{ workspacePath: '/tmp/identical-ws', label: 'identical' }],
    channelsFactory: channelsWithTasks([{ taskId: 'sess_shared00', title: `${prefix} 的共享会话`, workspacePath: '/tmp/identical-ws', pinned: false, updatedAt: Date.now() }]),
  });
  const stack = await startControlledStack({ devices: [shared('甲', 'same-sid-a', 'same-mid-a'), shared('乙', 'same-sid-b', 'same-mid-b')] });
  try {
    // 只向甲发送
    const sendA = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions/sess_shared00/send',
      { text: '只给甲', mode: 'send', wait_seconds: 0, device: 'same-mid-a' });
    assert.equal(sendA.body.ok, true, JSON.stringify(sendA.body).slice(0, 200));
    // 甲收到、乙零发送
    assert.equal(stack.devices[0].state.commands.filter(c => c?.type === 'sendText').length, 1);
    assert.equal(stack.devices[1].state.commands.filter(c => c?.type === 'sendText').length, 0, '同名会话不跨设备改投');
    // 同一 session_id 在两台设备上是两个会话：各自的列表标题不同（marker 隔离）
    const readB = await postJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions/sess_shared00/history',
      { limit: 5, device: 'same-mid-b' });
    assert.equal(readB.status, 200);
    assert.equal(readB.body.device.device_mid, 'same-mid-b');
    const listB = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=5&device=same-mid-b');
    assert.deepEqual(listB.body.sessions.map(s => s.title), ['乙 的共享会话']);
    const listA = await getJson(stack.baseUrl, stack.tokens.codex, '/v1/sessions?limit=5&device=same-mid-a');
    assert.deepEqual(listA.body.sessions.map(s => s.title), ['甲 的共享会话']);
  } finally { await stack.stop(); }
});

test('R20-A 修正：自动登记复用账号名（设备名不再写进 creds.name）', async () => {
  const stack = await startControlledStack({
    devices: [{ ...deviceA, extraDeviceRows: [{ device_sid: 'dev-c-sid', device_mid: 'dev-c-mid', online: true, name: '丙的原名' }] }],
  });
  try {
    // 页面 ticket 触发按需登记
    await getJson(stack.baseUrl, stack.tokens.phone, '/v1/ws-ticket?sid=dev-c-sid&mid=dev-c-mid');
    const targets = (await getJson(stack.baseUrl, stack.tokens.admin, '/v1/admin/status')).body.targets;
    const auto = targets.find(t => t.deviceMid === 'dev-c-mid');
    assert.ok(auto, '丙已自动登记');
    assert.equal(auto.name, 'fixture-account', 'creds.name=账号名（设备名不污染账号身份）');
  } finally { await stack.stop(); }
});
