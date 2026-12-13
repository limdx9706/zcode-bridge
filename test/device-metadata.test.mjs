// R20-A：设备身份/名称算法与别名持久化的行为测试。
// 覆盖 T01（alias 校验全边界、重名不参与路由）、T02（跨进程/重启保持、JWT 轮换与账号改名不覆盖）、
// T03（两账号同 MID 隔离）、T04（并行写无丢失、if_revision 冲突、损坏/写失败/锁超时不损文件）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalAccountId, deviceRefOf, parseDeviceIdentifier, normalizeAliasInput,
  resolveDisplayName, normalizeProbeRow, buildDeviceUniverse, resolveInUniverse, selectWindowForSession,
} from '../lib/device-directory.mjs';
import { createDeviceMetadata } from '../lib/device-metadata.mjs';

// 形如真实 JWT 的测试令牌（base64url 三段；payload 可控）
const makeJwt = payload =>
  ['e30', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'sig'].join('.');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'devmeta-'));

// ---------- canonical accountId 与 device_ref ----------

test('R20-A canonical accountId：user_id 优先、sub 兜底、缺字段回退 legacy', () => {
  const withUserId = canonicalAccountId({ provider: 'zai_cn', jwt: makeJwt({ user_id: 'u-123', sub: 'u-123' }) });
  assert.deepEqual(withUserId, { accountId: JSON.stringify(['zai_cn', 'u-123']), source: 'canonical' });

  const subOnly = canonicalAccountId({ provider: 'zai', jwt: makeJwt({ sub: 'abc' }) });
  assert.deepEqual(subOnly, { accountId: JSON.stringify(['zai', 'abc']), source: 'canonical' });

  // 稳定整数 sub 接受；浮点/空串拒绝
  assert.equal(canonicalAccountId({ provider: 'zai', jwt: makeJwt({ sub: 42 }) }).source, 'canonical');
  assert.equal(canonicalAccountId({ provider: 'zai', jwt: makeJwt({ sub: 4.5 }) }).source, 'legacy');
  assert.equal(canonicalAccountId({ provider: 'zai', jwt: makeJwt({ user_id: '  ' }) }).source, 'legacy');

  // 旧凭据（不可解码）回退 legacy：provider:name
  const legacy = canonicalAccountId({ provider: 'zai', jwt: 'fixture-jwt-xxx', legacyName: 'legacy-user' });
  assert.deepEqual(legacy, { accountId: 'zai:legacy-user', source: 'legacy' });

  // JSON 元组避免分隔符碰撞：账号字段含 `:` 也不歧义
  const a = canonicalAccountId({ provider: 'zai', jwt: makeJwt({ user_id: 'x:y' }) }).accountId;
  const b = canonicalAccountId({ provider: 'zai', jwt: makeJwt({ user_id: 'x', sub: 'y' }) }).accountId; // 只取 user_id
  assert.notEqual(a, JSON.stringify(['zai', 'x']) + ':y');
  assert.equal(a, JSON.stringify(['zai', 'x:y']));
});

test('R20-A device_ref：稳定、含账号（同 MID 不同账号不同 ref）', () => {
  const r1 = deviceRefOf('zai:me', 'mid-1');
  assert.match(r1, /^dev_[0-9a-f]{64}$/);
  assert.equal(deviceRefOf('zai:me', 'mid-1'), r1, '同输入同 ref');
  assert.notEqual(deviceRefOf('zai:other', 'mid-1'), r1, '不同账号同 MID → 不同 ref');
  assert.notEqual(deviceRefOf('zai:me', 'mid-2'), r1);
});

test('R20-A 标识解析：device_ref/完整 MID/SID 可解析；名称与短码不作查找键（查找=全等，永不命中）', () => {
  assert.deepEqual(parseDeviceIdentifier(`dev_${'a'.repeat(64)}`), { kind: 'ref', value: `dev_${'a'.repeat(64)}` });
  const mid = '4642f753-e6b8-4ee2-9835-644090494251';
  assert.deepEqual(parseDeviceIdentifier(mid.toUpperCase()), { kind: 'id', value: mid.toUpperCase() });
  // 旧登记/夹具的不透明串同样作为 id（按全等查找）
  assert.deepEqual(parseDeviceIdentifier('dev-b-mid'), { kind: 'id', value: 'dev-b-mid' });
  // 名称与短码形状上也能进查找，但全等永不命中（resolveInUniverse → device-not-found）
  assert.deepEqual(parseDeviceIdentifier('设备 甲'), { kind: 'id', value: '设备 甲' });
  assert.equal(parseDeviceIdentifier(''), null);
  assert.equal(parseDeviceIdentifier(undefined), null);
});

// ---------- alias 输入校验（T01） ----------

test('T01 alias 输入：中文/emoji/64 码点接受；65 码点/控制字符/双向控制/非字符串拒绝；空串=清除', () => {
  assert.deepEqual(normalizeAliasInput('工作室电脑'), { alias: '工作室电脑' });
  assert.deepEqual(normalizeAliasInput('  台式机  '), { alias: '台式机' });
  assert.deepEqual(normalizeAliasInput('👨‍👩‍👧‍👦 home'), { alias: '👨‍👩‍👧‍👦 home' }, 'emoji（含 ZWJ 连接符）允许');
  assert.deepEqual(normalizeAliasInput('x'.repeat(64)), { alias: 'x'.repeat(64) }, '恰好 64 码点');
  assert.equal(normalizeAliasInput('x'.repeat(65)).error, 'invalid-arguments', '65 码点拒绝');

  assert.equal(normalizeAliasInput('bad\nname').error, 'invalid-characters', '换行拒绝');
  assert.equal(normalizeAliasInput('bad\tname').error, 'invalid-characters', '制表符拒绝');
  assert.equal(normalizeAliasInput('bad\u007f').error, 'invalid-characters', 'DEL 拒绝');
  assert.equal(normalizeAliasInput('bad\u009f').error, 'invalid-characters', 'C1 拒绝');
  assert.equal(normalizeAliasInput('bad\u202elink').error, 'invalid-characters', 'RLO 双向控制拒绝');
  assert.equal(normalizeAliasInput('bad\u200f').error, 'invalid-characters', 'RLM 拒绝');
  assert.deepEqual(normalizeAliasInput(''), { alias: null }, '空串=清除别名');
  assert.deepEqual(normalizeAliasInput('   '), { alias: null }, '纯空白=清除别名');
  assert.equal(normalizeAliasInput(null).error, 'invalid-arguments', 'null 拒绝');
  assert.equal(normalizeAliasInput(42).error, 'invalid-arguments', '数字拒绝');
});

test('T01 展示名优先级：alias > relay 原名 > 保存链接 name 参数 > MID 短码；不回退账号名', () => {
  assert.deepEqual(resolveDisplayName({ alias: '甲', originalName: 'DESKTOP-1', savedLinkName: 'link名', deviceMid: 'abcdefgh-1234' }),
    { name: '甲', source: 'alias' });
  assert.deepEqual(resolveDisplayName({ alias: null, originalName: 'DESKTOP-1', savedLinkName: 'link名', deviceMid: 'abcdefgh-1234' }),
    { name: 'DESKTOP-1', source: 'relay' });
  assert.deepEqual(resolveDisplayName({ alias: null, originalName: null, savedLinkName: 'link名', deviceMid: 'abcdefgh-1234' }),
    { name: 'link名', source: 'saved-link' });
  assert.deepEqual(resolveDisplayName({ deviceMid: 'abcdefgh-1234-5678-90ab-cdef' }),
    { name: '设备 abcdefgh', source: 'mid-short' });
  assert.deepEqual(resolveDisplayName({ alias: '', originalName: '', savedLinkName: '', deviceMid: 'abcdefgh' }),
    { name: '设备 abcdefgh', source: 'mid-short' });
});

// ---------- 元数据存储：revision / 幂等 / 持久化（T01+T02） ----------

test('R20-A revision：未保存=0、首写=1、递增、相同 alias 幂等不变；清除也是一次变更', async () => {
  const dir = tmpDir();
  try {
    const store = createDeviceMetadata({ file: path.join(dir, 'device-metadata.json') });
    assert.equal(store.get('acct', 'mid-1'), null, '从未保存 → 无条目');
    const first = await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '甲' });
    assert.deepEqual([first.revision, first.unchanged], [1, false]);
    const again = await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '甲' });
    assert.deepEqual([again.revision, again.unchanged], [1, true], '相同 alias 幂等，revision 不变');
    const second = await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '乙' });
    assert.deepEqual([second.revision, second.unchanged], [2, false]);
    const cleared = await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: null });
    assert.deepEqual([cleared.revision, cleared.alias], [3, null], '清除别名也是一次写入');
    // if_revision 乐观锁
    const stale = await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '丙', ifRevision: 1 }).catch(e => e);
    assert.equal(stale.code, 'metadata-conflict');
    assert.deepEqual(stale.current, { alias: null, revision: 3 }, '冲突带当前值');
    const good = await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '丙', ifRevision: 3 });
    assert.equal(good.revision, 4);
    const conflict0 = await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '丁', ifRevision: 0 }).catch(e => e);
    assert.equal(conflict0.code, 'metadata-conflict');
    assert.equal((await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '丁', ifRevision: -1 }).catch(e => e)).code, 'invalid-arguments');
    assert.equal((await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '丁', ifRevision: 1.5 }).catch(e => e)).code, 'invalid-arguments');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T02 重启/换进程后名称保持；文件权限与原子性（目录 0700、文件 0600）', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'device-metadata.json');
    const first = createDeviceMetadata({ file });
    await first.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '工作室' });
    // 新实例 = 新进程语义：从文件重建
    const second = createDeviceMetadata({ file });
    assert.equal(second.get('acct', 'mid-1')?.alias, '工作室');
    assert.equal(second.get('acct', 'mid-1')?.revision, 1, 'revision 跨进程保持');
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, '目录 0700');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, '文件 0600');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T02 JWT 轮换/账号改显示名不覆盖 alias（canonical 稳定）；legacy 凭据按 provider:name 稳定', async () => {
  const dir = tmpDir();
  try {
    const store = createDeviceMetadata({ file: path.join(dir, 'device-metadata.json') });
    const acct1 = canonicalAccountId({ provider: 'zai_cn', jwt: makeJwt({ user_id: 'u-1', sub: 'u-1' }) }).accountId;
    await store.setAlias({ accountId: acct1, deviceMid: 'mid-9', alias: '不变的别名' });
    // JWT 轮换（新 token，同 user_id）与账号显示名变化
    const acct2 = canonicalAccountId({ provider: 'zai_cn', jwt: makeJwt({ user_id: 'u-1' }), legacyName: '新显示名' }).accountId;
    assert.equal(acct2, acct1, 'canonical 不含显示名');
    assert.equal(store.get(acct2, 'mid-9')?.alias, '不变的别名');
    // legacy：显示名变化 → 命名空间变化（如实：legacy 凭据本就无法区分）
    const legacyA = canonicalAccountId({ provider: 'zai', jwt: 'old', legacyName: '旧名' }).accountId;
    const legacyB = canonicalAccountId({ provider: 'zai', jwt: 'new', legacyName: '新名' }).accountId;
    assert.notEqual(legacyA, legacyB);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T03 两账号同 MID 隔离：别名互不影响，device_ref 不同', async () => {
  const dir = tmpDir();
  try {
    const store = createDeviceMetadata({ file: path.join(dir, 'device-metadata.json') });
    const acctA = canonicalAccountId({ provider: 'zai', jwt: makeJwt({ user_id: 'user-a' }) }).accountId;
    const acctB = canonicalAccountId({ provider: 'zai', jwt: makeJwt({ user_id: 'user-b' }) }).accountId;
    const refA = await store.setAlias({ accountId: acctA, deviceMid: 'same-mid', alias: 'A 的工作机' });
    const refB = await store.setAlias({ accountId: acctB, deviceMid: 'same-mid', alias: 'B 的工作机' });
    assert.notEqual(refA.device_ref, refB.device_ref);
    assert.equal(store.get(acctA, 'same-mid')?.alias, 'A 的工作机');
    assert.equal(store.get(acctB, 'same-mid')?.alias, 'B 的工作机');
    // getByRef 双向命中
    assert.equal(store.getByRef(refA.device_ref)?.accountId, acctA);
    assert.equal(store.getByRef(refB.device_ref)?.alias, 'B 的工作机');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- 并发 / 冲突 / 损坏 / 锁（T04） ----------

test('T04 并行 CLI 修改不同设备：无丢更新（两进程交错写都落盘）', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'device-metadata.json');
    const procA = createDeviceMetadata({ file });
    const procB = createDeviceMetadata({ file });
    await Promise.all([
      procA.setAlias({ accountId: 'acct', deviceMid: 'mid-A', alias: '来自 A' }),
      procB.setAlias({ accountId: 'acct', deviceMid: 'mid-B', alias: '来自 B' }),
      procA.setAlias({ accountId: 'acct', deviceMid: 'mid-C', alias: '来自 A2' }),
      procB.setAlias({ accountId: 'acct', deviceMid: 'mid-D', alias: '来自 B2' }),
    ]);
    const check = createDeviceMetadata({ file });
    for (const [mid, alias] of [['mid-A', '来自 A'], ['mid-B', '来自 B'], ['mid-C', '来自 A2'], ['mid-D', '来自 B2']]) {
      assert.equal(check.get('acct', mid)?.alias, alias, `${mid} 的写入未丢`);
    }
    // 同设备交错写：锁内串行化，两次成功写入各 +1（后写者胜出）
    await Promise.all([
      procA.setAlias({ accountId: 'acct', deviceMid: 'mid-A', alias: 'A 再写' }),
      procB.setAlias({ accountId: 'acct', deviceMid: 'mid-A', alias: 'B 再写' }),
    ]);
    const after = check.get('acct', 'mid-A');
    assert.ok(['A 再写', 'B 再写'].includes(after.alias));
    assert.equal(after.revision, 3, '首写(1)+串行化的两次成功写入(各+1)=3');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T04 锁：活锁等待超时 metadata-busy 不删活锁；崩溃遗留锁（PID 不存在）可回收；缺 owner 超宽限回收', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'device-metadata.json');
    // 1) 活锁：owner 是存活进程（本进程）——只能等，超时 metadata-busy
    const slow = createDeviceMetadata({ file, lockWaitMs: 200, noOwnerGraceMs: 30_000 });
    fs.mkdirSync(`${file}.lock`);
    fs.writeFileSync(path.join(`${file}.lock`, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'other', createdAt: Date.now() }));
    const busy = await slow.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: 'x' }).catch(e => e);
    assert.equal(busy.code, 'metadata-busy');
    assert.ok(fs.existsSync(`${file}.lock`), '活锁不被删除');
    fs.rmSync(`${file}.lock`, { recursive: true, force: true });

    // 2) 崩溃遗留：owner PID 不存在 → 回收后写入成功
    const deadPid = 4_000_000 + process.pid % 1_000_000; // 几乎必然不存在的 PID
    fs.mkdirSync(`${file}.lock`);
    fs.writeFileSync(path.join(`${file}.lock`, 'owner.json'), JSON.stringify({ pid: deadPid, token: 'dead', createdAt: Date.now() }));
    const store = createDeviceMetadata({ file, lockWaitMs: 2_000, noOwnerGraceMs: 30_000 });
    const ok = await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '崩溃后仍可写' });
    assert.equal(ok.revision, 1);

    // 3) 缺 owner：锁目录存在但无 owner 文件——宽限后回收（宽限注入为 150ms 加速测试）
    fs.mkdirSync(`${file}.lock`);
    const tolerant = createDeviceMetadata({ file, lockWaitMs: 5_000, noOwnerGraceMs: 150 });
    const reclaimed = await tolerant.setAlias({ accountId: 'acct', deviceMid: 'mid-2', alias: '宽限后回收' });
    assert.equal(reclaimed.revision, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T04 损坏文件：metadata-corrupt、原文件保留；写失败：metadata-write-failed 不提前成功', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'device-metadata.json');
    fs.writeFileSync(file, '{broken json');
    const store = createDeviceMetadata({ file });
    const corrupt = await store.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: 'x' }).catch(e => e);
    assert.equal(corrupt.code, 'metadata-corrupt');
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken json', '原文件保留，未静默清空');

    // 写失败：目录只读（0500）→ 临时文件写不进 → metadata-write-failed
    const goodDir = tmpDir();
    const goodFile = path.join(goodDir, 'device-metadata.json');
    const store2 = createDeviceMetadata({ file: goodFile });
    await store2.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '初值' });
    fs.chmodSync(goodDir, 0o500);
    try {
      const failed = await store2.setAlias({ accountId: 'acct', deviceMid: 'mid-1', alias: '改不动' }).catch(e => e);
      assert.equal(failed.code, 'metadata-write-failed');
    } finally { fs.chmodSync(goodDir, 0o700); }
    assert.equal(store2.get('acct', 'mid-1')?.alias, '初值', '写失败后原值完好');
    assert.equal(fs.readdirSync(goodDir).filter(n => n.endsWith('.tmp')).length, 0, '临时文件已清理');
    fs.rmSync(goodDir, { recursive: true, force: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- 宇宙构建与解析（R20-C 共享算法） ----------

test('宇宙：不同账号同 MID 不合并；探测失败保留登记行并标 discovery_status/unknown', () => {
  const rows = mid => [
    { device_sid: `${mid}-sid`, device_mid: mid, online: true, name: `设备-${mid}` },
  ];
  const universe = buildDeviceUniverse({
    accounts: [
      { accountId: 'acct-A', accountSource: 'canonical', probe: { rows: rows('mid-shared'), error: null }, targets: [] },
      { accountId: 'acct-B', accountSource: 'canonical', probe: { rows: rows('mid-shared'), error: null }, targets: [] },
      { accountId: 'acct-C', accountSource: 'legacy', probe: { rows: [], error: 'http-failed' },
        targets: [{ ref: 'zai:c::mid-c::sid-c', deviceMid: 'mid-c', deviceSid: 'sid-c', linkName: null, isDefault: true }] },
    ],
  });
  const shared = universe.filter(g => g.device_mid === 'mid-shared');
  assert.equal(shared.length, 2, '不同账号同 MID 不合并');
  assert.notEqual(shared[0].device_ref, shared[1].device_ref);
  const c = universe.find(g => g.device_mid === 'mid-c');
  assert.deepEqual([c.discovery_status, c.online_state, c.online],
    ['failed', 'unknown', false], '探测失败保留登记行：未知状态不冒充在线');
  assert.equal(c.name_source, 'mid-short');
  assert.ok(c.display_name.startsWith('设备 '), `离线登记行的展示名回退短码（实际 ${c.display_name}）`);
  assert.equal(c.discovery_error, 'http-failed');
});

test('解析与窗口：ref 唯一命中；同 SID 多账号歧义；多在线窗口歧义；显式 SID 离线报 device-offline', () => {
  // 完整 MID/SID 都是 UUID 形状（真实标识如此）；短码/名称不作为查找键
  const MID1 = '11111111-1111-4111-8111-111111111111';
  const MID2 = '22222222-2222-4222-8222-222222222222';
  const MID3 = '33333333-3333-4333-8333-333333333333';
  const SID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const SID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const SID_SHARED = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const SID_D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const mk = (accountId, mid, sids) => ({
    accountId, accountSource: 'canonical',
    probe: { rows: sids.map(sid => ({ device_sid: sid, device_mid: mid, online: true, name: `${mid}-name` })), error: null },
    targets: [],
  });
  const universe = buildDeviceUniverse({
    accounts: [mk('acct-A', MID1, [SID_A, SID_B]), mk('acct-B', MID2, [SID_SHARED])],
  });
  // ref 命中
  const byRef = resolveInUniverse({ universe, device: universe[0].device_ref });
  assert.equal(byRef.group.device_mid, MID1);
  // MID 命中；名称/短码不作查找键（全等永不命中 → device-not-found）；夹具风格不透明 id 按全等命中
  const syncCatch = fn => { try { return fn(); } catch (error) { return error; } };
  assert.equal(syncCatch(() => resolveInUniverse({ universe, device: MID1 })).matched, 'mid');
  assert.equal(syncCatch(() => resolveInUniverse({ universe, device: `${MID1}-name` })).code, 'device-not-found');
  assert.equal(syncCatch(() => resolveInUniverse({ universe, device: MID1.slice(0, 8) })).code, 'device-not-found', '短码不可查找');
  const fixtureUniverse = buildDeviceUniverse({
    accounts: [{ accountId: 'acct-F', accountSource: 'legacy',
      probe: { rows: [{ device_sid: 'dev-f-sid', device_mid: 'dev-f-mid', online: true, name: '夹具风格' }], error: null }, targets: [] }],
  });
  assert.equal(syncCatch(() => resolveInUniverse({ universe: fixtureUniverse, device: 'dev-f-mid' })).matched, 'mid');
  // 同 SID 多账号 → 歧义（候选带 device_ref/MID/SID/display_name）
  const dup = buildDeviceUniverse({
    accounts: [mk('acct-B', MID2, [SID_SHARED]), mk('acct-C', MID3, [SID_SHARED])],
  });
  const amb = syncCatch(() => resolveInUniverse({ universe: dup, device: SID_SHARED }));
  assert.equal(amb?.code, 'device-ambiguous');
  assert.equal(amb.candidates.length, 2);
  assert.ok(amb.candidates.every(c => /^dev_[0-9a-f]{64}$/.test(c.device_ref)));
  // 未知 device_ref：不回退按字符串当 MID 再猜
  const unknownRef = syncCatch(() => resolveInUniverse({ universe, device: `dev_${'0'.repeat(64)}` }));
  assert.equal(unknownRef?.code, 'device-not-found');
  // 未知 UUID：device-not-found
  const unknownId = syncCatch(() => resolveInUniverse({ universe, device: '99999999-9999-4999-8999-999999999999' }));
  assert.equal(unknownId?.code, 'device-not-found');

  // 多在线窗口：会话操作歧义（列 SID 候选）；显式 SID 精确选择
  const g1 = universe.find(g => g.device_mid === MID1);
  const multi = syncCatch(() => selectWindowForSession({ group: g1, matched: 'mid' }));
  assert.equal(multi?.code, 'device-window-ambiguous');
  assert.deepEqual(multi.candidates.map(c => c.device_sid).sort(), [SID_A, SID_B]);
  assert.equal(selectWindowForSession({ group: g1, matched: 'sid', sid: SID_B }), SID_B, '显式 SID 精确选择');

  // 离线：显式 SID 不在线 → device-offline；MID 无在线窗口 → device-offline
  const offline = buildDeviceUniverse({
    accounts: [{ accountId: 'acct-D', accountSource: 'canonical',
      probe: { rows: [{ device_sid: SID_D, device_mid: MID3, online: false, name: 'D' }], error: null }, targets: [] }],
  });
  const gd = offline[0];
  assert.equal(gd.online_state, 'offline');
  assert.equal(syncCatch(() => selectWindowForSession({ group: gd, matched: 'sid', sid: SID_D }))?.code, 'device-offline');
  assert.equal(syncCatch(() => selectWindowForSession({ group: gd, matched: 'mid' }))?.code, 'device-offline');
  // 单在线窗口可选
  const g2 = universe.find(g => g.device_mid === MID2);
  assert.equal(selectWindowForSession({ group: g2, matched: 'mid' }), SID_SHARED);
});

test('探测行规范化：未知形状字段剔除、非布尔 online 变 null', () => {
  assert.deepEqual(normalizeProbeRow({ device_sid: 's', device_mid: 'm', online: 1, name: ' x ', jwt: 'secret' }),
    { device_sid: 's', device_mid: 'm', name: 'x', online: null });
  assert.deepEqual(normalizeProbeRow({ device_sid: '', device_mid: 'm', online: true }), { device_sid: null, device_mid: 'm', name: null, online: true });
});
