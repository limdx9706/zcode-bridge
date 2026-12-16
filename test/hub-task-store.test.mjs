import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { taskStore, hash } from '../lib/collaboration/store.mjs';
import { fileStore } from '../lib/collaboration/task-files.mjs';
import { handleTask } from '../lib/collaboration/service.mjs';
import { createExecutionWait } from '../lib/execution-wait.mjs';
import { createTaskCollector } from '../hub/task-evidence.mjs';
import { createHubWaitEngine } from '../hub/hub-wait-engine.mjs';

const session_id = 'sess_hub-fixture', workspace = '/tmp/hub-fixture';
const contract = { task:'fix', self_test:'npm test', acceptance:'verify behavior',
  baseline: { workspace, branch: 'main', head: 'abcdef1', dirty: false } };
const ownerOf = mid => ['hub', 'ref-1', mid, 'codex'];
const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tasks-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true })); return dir; };
const sha = text => createHash('sha256').update(text).digest('hex');
const legacy = (dir, owner) => path.join(dir, 'tasks-' + hash(owner) + '.json');
const published = (dir, owner) => legacy(dir, owner).slice(0, -5) + '.d';
const bigRecord = id => ({ task_id: id, session_id, workspace, contract, status: 'ready_for_review',
  attempt: 2, version: 4, command_id: 'cmd-' + id, created_at: 1, frozen: { pack: 'x'.repeat(400000) },
  attempts: [{ ...contract, task: 'y'.repeat(300000), digest: 'old' }], evidence: { history: [] } });
// 统计对某个任务文件的读取：list、摘要和其他任务的读写不应打开大任务。
function watch(file) {
  const reads = { count: 0 }; const original = fs.readFileSync;
  fs.readFileSync = (target, ...rest) => { if (String(target) === file) reads.count++; return original(target, ...rest); };
  return { reads, stop: () => { fs.readFileSync = original; } };
}

test('Hub task store migrates the old array once, keeps it for review and reopens with every field', t => {
  const dir = temp(t), owner = ownerOf('mid-a');
  const rows = [bigRecord('BIG'), { ...bigRecord('RUN'), status: 'running', attempts: [] },
    { task_id: 'SMALL', session_id, workspace, contract, status: 'accepted', attempt: 1, version: 2, created_at: 3 }];
  const before = JSON.stringify(rows);
  fs.writeFileSync(legacy(dir, owner), before);
  // 中断的迁移只留下临时目录：重开即重试，原文件不受影响。
  const staging = published(dir, owner) + '.migrating-abandoned';
  fs.mkdirSync(path.join(staging, 'tasks'), { recursive: true });
  const store = taskStore(dir, owner);
  assert.deepEqual(store.get('BIG'), rows[0]);
  assert.deepEqual(store.get('RUN'), rows[1]);
  assert.deepEqual(store.list().map(t => t.task_id), ['BIG', 'RUN', 'SMALL']);
  assert.equal(store.has('SMALL'), true); assert.equal(store.has('NOPE'), false);
  assert.equal(fs.readFileSync(legacy(dir, owner), 'utf8'), before);
  assert.equal(fs.existsSync(staging), true);
  assert.deepEqual(taskStore(dir, owner).get('BIG'), rows[0]);
  // 同名任务在另一台设备上互不可见。
  assert.equal(taskStore(dir, ownerOf('mid-b')).list().length, 0);
});

test('Hub task store serves summaries, other tasks and new dispatches without reading a large task', async t => {
  const dir = temp(t), owner = ownerOf('mid-a');
  fs.writeFileSync(legacy(dir, owner), JSON.stringify([bigRecord('BIG')]));
  const store = taskStore(dir, owner);
  const bigFile = path.join(published(dir, owner), 'tasks', sha('BIG') + '.json');
  const guard = watch(bigFile); t.after(guard.stop);
  assert.equal(store.list()[0].status, 'ready_for_review');
  assert.equal(store.has('BIG'), true);
  assert.equal(store.guard('sess_other'), null);
  assert.equal(store.sync('op_missing', { state: 'completed' }), null);
  const sent = await store.submit({ task_id: 'T1', session_id, contract, auto_compact: true },
    async () => ({ operation_id: 'op_1', inputId: 'input-1' }));
  assert.equal(sent.operation_id, 'op_1');
  assert.equal(store.update({ task_id: 'T1', version: sent.version }, live => { live.note = 1 }).ok, true);
  assert.equal(store.list().map(t => t.task_id).join(), 'BIG,T1');
  assert.equal(store.get('T1').note, 1);
  assert.equal(guard.reads.count, 0);
  // 重开时逐条读出摘要，之后恢复按需读取。
  assert.deepEqual(taskStore(dir, owner).get('T1'), store.get('T1'));
  assert.equal(guard.reads.count, 1);
  guard.reads.count = 0;
  // 只有大任务自己被读时才打开它的文件。
  assert.equal(store.get('BIG').frozen.pack.length, 400000);
  assert.equal(guard.reads.count, 1);
});

test('Hub task store keeps dispatch order, idempotent replay, dependencies and review lock', async t => {
  const dir = temp(t), owner = ownerOf('mid-a'), store = taskStore(dir, owner);
  const send = async () => ({ operation_id: 'op_x' });
  const a = await store.submit({ task_id: 'A', session_id, contract, policy: 'guided' }, send);
  await store.submit({ task_id: 'B', session_id: 'sess_hub-other', contract, policy: 'guided', depends_on: ['A'] }, send);
  const c = await store.submit({ task_id: 'C', session_id: 'sess_hub-third', contract, depends_on: ['A'] }, send);
  assert.equal(c.error, 'dependency-pending');
  assert.equal((await store.submit({ task_id: 'A', session_id, contract, policy: 'guided' }, send)).replayed, true);
  // A 重新派单后移到列表末尾，上一条尝试完整保留。
  store.update({ task_id: 'A', version: store.list().find(x => x.task_id === 'A').version },
    live => { live.status = 'interrupted'; });
  const again = await store.submit({ task_id: 'A', session_id, contract, policy: 'guided',
    version: store.get('A').version }, send);
  assert.equal(again.ok, true);
  const saved = taskStore(dir, owner);
  assert.deepEqual(saved.list().map(x => x.task_id), ['B', 'A']);
  assert.equal(saved.get('A').attempt, 2);
  assert.equal(saved.get('A').attempts.length, 1);
  assert.equal(saved.get('A').attempts[0].operation_id, 'op_x');
  assert.equal(saved.get('A').depends_on.length, 0);
  const strict = taskStore(dir, ownerOf('mid-c'));
  await strict.submit({ task_id: 'S', session_id, contract }, send);
  assert.equal(strict.guard(session_id).error, 'review-required');
});

test('Hub task store reports damaged records and leaves them as they are', t => {
  const dir = temp(t), owner = ownerOf('mid-a');
  fs.writeFileSync(legacy(dir, owner), '[{"task_id":');
  assert.throws(() => taskStore(dir, owner), error => error.code === 'task-store-corrupt');
  assert.equal(fs.readFileSync(legacy(dir, owner), 'utf8'), '[{"task_id":');
  assert.equal(fs.readdirSync(dir).some(name => name.startsWith('tasks-') && name.endsWith('.d')), false);
  const broken = published(dir, ownerOf('mid-b'));
  fs.mkdirSync(path.join(broken, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(broken, 'tasks', sha('X') + '.json'), '{oops');
  assert.throws(() => taskStore(dir, ownerOf('mid-b')), error => error.code === 'task-store-corrupt');
  assert.equal(fs.readFileSync(path.join(broken, 'tasks', sha('X') + '.json'), 'utf8'), '{oops');
});

// 桌面历史里本次输入的行带派单的 command_id。
const messages = command => [
  { info: { id: 'u', role: 'user', metadata: { inputIntent: { sourceCommandId: command } } } },
  { info: { id: 'a', role: 'assistant', parentID: 'u' }, parts: [{ type: 'tool', tool: 'Bash', state: {
    status: 'completed', input: { command: 'npm test' }, exitCode: 0, output: 'ok' } }] },
];
function rig(t) {
  const engine = new Map(); const compacted = [];
  const services = () => ({ getRun: id => engine.get(id), send: async () => ({ operation_id: 'op_ignored' }),
    history: async (_id, task) => ({ messages: messages(task.command_id) }), compact: async (task, id) => { compacted.push(id); return 'accepted'; } });
  let collector;
  const store = taskStore(temp(t), ownerOf('mid-a'), { onRunning: task => collector?.onRunning('ref-1', task) });
  collector = createTaskCollector({ entries: () => [{ ref: 'ref-1', store }], storeFor: ref => ref === 'ref-1' ? store : null,
    engine: { get: id => engine.get(id) }, services, warn: code => { throw Error('unexpected ' + code); } });
  // 每个任务各用一个会话：strict 策略下同会话只允许一个未验收的任务。
  const dispatch = (task_id = 'T1', extra = {}) => store.submit({ task_id, session_id: 'sess_hubtask' + task_id, contract, auto_compact: true, ...extra },
    async () => { const operation_id = 'op_' + task_id; engine.set(operation_id, { state: 'working' }); return { operation_id, inputId: 'input-1' }; });
  const row = (task_id = 'T1') => store.list().find(x => x.task_id === task_id);
  return { store, engine, compacted, collector, dispatch, row, services, tick };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a finished execution is collected with no one waiting, once, and a failed one is not', async t => {
  const r = rig(t); await r.dispatch();
  await r.collector.onTerminal('op_T1'); await r.tick();
  assert.equal(r.row().status, 'running', '执行未结束不采集');
  r.engine.set('op_T1', { state: 'completed', result: { text: 'done' } });
  await Promise.all([r.collector.onTerminal('op_T1'), r.collector.onTerminal('op_T1'), r.collector.reconcile()]);
  await r.collector.onTerminal('op_T1');
  assert.equal(r.row().status, 'ready_for_review');
  assert.equal(r.compacted.length, 1);
  assert.equal(r.store.get('T1').frozen.events[0].exit, 0);
  await r.dispatch('T2'); r.engine.set('op_T2', { state: 'failed', last_error: { code: 'exit-1' } });
  await r.collector.onTerminal('op_T2');
  assert.equal(r.row('T2').status, 'blocked');
  assert.equal(r.row('T2').last_error.code, 'exit-1');
  assert.equal(r.compacted.length, 1);
});

test('a foreground wait that settled first, a restart and a late registration each collect exactly once', async t => {
  const r = rig(t); await r.dispatch();
  const entry = { state: 'completed', result: { text: 'done' } }; r.engine.set('op_T1', entry);
  r.store.settle('op_T1', entry, { status: 'completed' });
  assert.equal(r.row().status, 'evidence_incomplete');
  await Promise.all([r.collector.onTerminal('op_T1'), r.collector.reconcile()]);
  assert.equal(r.compacted.length, 1); assert.equal(r.row().status, 'ready_for_review');

  // 重启：任务仍是 running，执行在重启前已结束。
  await r.dispatch('T3'); r.engine.set('op_T3', { state: 'completed' });
  await r.collector.reconcile();
  assert.equal(r.row('T3').status, 'ready_for_review'); assert.equal(r.compacted.length, 2);

  // 执行先于登记结束：事件到达时还没有任务持有该句柄，对账登记后补查。
  r.engine.set('op_late', { state: 'completed' });
  await r.collector.onTerminal('op_late');
  // 送达未确认的任务停在 prepared，对账后才持有这个句柄。
  const pending = await r.store.submit({ task_id: 'T4', session_id: 'sess_hubtaskT4', contract, auto_compact: true },
    async () => { throw Error('connection lost'); });
  assert.equal(pending.status, 'prepared');
  const receipt = await r.store.reconcile({ command_id: pending.command_id, session_id: 'sess_hubtaskT4' }, { operation_id: 'op_late' });
  assert.equal(receipt.task.status, 'running');
  await r.collector.reconcile();
  assert.equal(r.row('T4').status, 'ready_for_review'); assert.equal(r.compacted.length, 3);
});

test('the outcome of an earlier attempt never reaches the resubmitted one', async t => {
  const r = rig(t); await r.dispatch();
  r.engine.set('op_T1', { state: 'completed' });
  await r.collector.onTerminal('op_T1');
  const first = await handleTask(r.store, 'zcode_task_inspect', { task_id: 'T1', view: 'evidence' }, r.services());
  const rework = await handleTask(r.store, 'zcode_task_review', { task_id: 'T1', review_id: first.review_id,
    decision: 'changes_requested', review: 'needs work', rework: true, fix: 'redo it' },
    { ...r.services(), send: async () => { r.engine.set('op_2', { state: 'working' }); return { operation_id: 'op_2', inputId: 'input-1' }; } });
  assert.equal(rework.operation_id, 'op_2');
  await r.collector.onTerminal('op_T1');
  assert.equal(r.row().operation_id, 'op_2'); assert.equal(r.row().status, 'running');
  assert.equal(r.row().attempt, 2);
  r.engine.set('op_2', { state: 'completed' });
  await r.collector.onTerminal('op_2');
  assert.equal(r.row().status, 'ready_for_review');
  const saved = r.store.get('T1');
  assert.equal(saved.attempts.length, 1);
  assert.equal(saved.attempts[0].operation_id, 'op_T1');
  assert.equal(saved.frozen.events[0].cmd, 'npm test');
});

test('the Hub wait engine reports a terminal outcome from a foreground wait and from the sweeper', async () => {
  const outcomes = { op_fg: { status: 'completed' }, op_bg: { status: 'completed' }, op_w: { status: 'working', wait_timed_out: true } };
  const driven = [];
  const waitEngine = { inflightOperationIds: () => [], workingOperationIds: () => ['op_bg', 'op_w'],
    get: id => ({ operation_id: id, target: 'ref', created_at: Date.now() }), markUntracked() {},
    wait: async (_readers, id) => { driven.push(id); return outcomes[id]; } };
  const hub = createHubWaitEngine({ waitEngine, service: {}, getContextByRef: () => ({}) });
  const seen = [];
  hub.onTerminal(async (id, outcome) => { seen.push(outcome.status === 'completed' ? id : 'bad'); });
  await hub.wait(null, 'op_fg', { budgetMs: 250 });
  await hub.sweepOnce({ chunkMs: 250 });
  assert.deepEqual(seen.sort(), ['op_bg', 'op_fg']);
  assert.deepEqual(driven.sort(), ['op_bg', 'op_fg', 'op_w']);
});

test('sharded records keep array order on restart, hold position on update and move only on re-dispatch', async t => {
  const dir = temp(t), owner = ownerOf('mid-order');
  const base = id => ({ task_id: id, session_id, workspace, contract, policy: 'guided', status: 'prepared',
    attempt: 1, version: 1, created_at: 1000 });
  fs.writeFileSync(legacy(dir, owner), JSON.stringify([base('A'), base('B'), base('C')]));
  const store = taskStore(dir, owner);
  const open = () => taskStore(dir, owner).list().map(x => x.task_id).join();
  assert.equal(open(), 'A,B,C');
  store.update({ task_id: 'A', version: 1 }, live => { live.status = 'blocked'; });
  assert.equal(open(), 'A,B,C', '普通更新不挪位');
  const send = async () => ({ operation_id: 'op_order' });
  await store.submit({ task_id: 'D', session_id: 'sess_hubtaskD', contract, policy: 'guided' }, send);
  assert.equal(open(), 'A,B,C,D', '新派进队尾');
  store.update({ task_id: 'A', version: store.list().find(x => x.task_id === 'A').version },
    live => { live.status = 'interrupted'; });
  const again = await store.submit({ task_id: 'A', session_id, contract, policy: 'guided',
    version: store.get('A').version }, send);
  assert.equal(again.ok, true);
  assert.equal(open(), 'B,C,D,A', '重新派发才进队尾，重启后顺序一致');
});

test('shard metadata is whitelisted and dependency checks never open a large shard', async t => {
  const dir = temp(t), owner = ownerOf('mid-meta');
  fs.writeFileSync(legacy(dir, owner), JSON.stringify([bigRecord('BIG'),
    { ...bigRecord('DEP'), status: 'accepted', created_at: 2 }]));
  const store = taskStore(dir, owner);
  const bigFile = path.join(published(dir, owner), 'tasks', sha('DEP') + '.json');
  const guard = watch(bigFile); t.after(guard.stop);
  const sent = await store.submit({ task_id: 'NEW', session_id: 'sess_hubtaskM', contract, depends_on: ['DEP'] },
    async () => ({ operation_id: 'op_meta' }));
  assert.equal(sent.ok, true);
  assert.equal(guard.reads.count, 0, '依赖状态来自摘要');
  const meta = fileStore(dir, owner).meta('NEW');
  assert.ok(!('frozen' in meta) && !('attempts' in meta) && !('contract' in meta), '摘要不含大对象');
  assert.equal(typeof meta.order, 'number');
  assert.equal(meta.policy, 'strict');
});

test('shard key mismatch and duplicate legacy ids are reported as corrupt without publishing', t => {
  const dir = temp(t), owner = ownerOf('mid-dup');
  fs.writeFileSync(legacy(dir, owner), JSON.stringify([bigRecord('X'), bigRecord('X')]));
  assert.throws(() => taskStore(dir, owner), error => error.code === 'task-store-corrupt');
  assert.equal(fs.existsSync(published(dir, owner)), false);
  const other = ownerOf('mid-key'), publishedDir = published(dir, other);
  fs.mkdirSync(path.join(publishedDir, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(publishedDir, 'tasks', sha('Y') + '.json'),
    JSON.stringify({ key: sha('Z'), order: 0, task: { task_id: 'Y' } }));
  assert.throws(() => taskStore(dir, other), error => error.code === 'task-store-corrupt');
});

test('terminal before registration is collected on the first running write without a manual reconcile', async t => {
  const r = rig(t);
  r.engine.set('op_early', { state: 'completed', target: 'ref-1', result: { text: 'done' } });
  const pending = await r.store.submit({ task_id: 'T5', session_id: 'sess_hubtaskT5', contract, auto_compact: true },
    async () => { throw Error('connection lost'); });
  assert.equal(pending.status, 'prepared');
  await r.store.reconcile({ command_id: pending.command_id, session_id: 'sess_hubtaskT5' }, { operation_id: 'op_early' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(r.row('T5').status, 'ready_for_review');
  assert.equal(r.compacted.length, 1);
  assert.ok(r.store.get('T5').digest && r.store.get('T5').evidence, '采证由同次事务的 digest + evidence 标识');
  assert.equal(r.row('T5').evidence_collected, undefined, '摘要不再对外暴露采集标记');
});

test('a running notice and repeated terminal events still collect exactly once', async t => {
  const r = rig(t); await r.dispatch();
  r.engine.set('op_T1', { state: 'completed', target: 'ref-1', result: { text: 'done' } });
  await Promise.all([r.collector.onTerminal('op_T1'), r.collector.onRunning('ref-1', r.row()),
    r.collector.onTerminal('op_T1'), r.collector.onRunning('ref-1', r.row())]);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(r.row().status, 'ready_for_review');
  assert.equal(r.compacted.length, 1);
});

test('driver settle notifies once through the wait engine even after repeated waits', async t => {
  const notices = [];
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10,
    onSettled: (id, outcome) => notices.push([id, outcome.status]) });
  const fakeEnv = {};
  const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });
  const hub = createHubWaitEngine({ waitEngine: engine, service: {
    history: async () => ({ ok: true, messages: [
      row('u1', 'user', '做', { sourceCommandId: 'cmd-notice' }), row('a1', 'assistant', '完成') ],
      session: { sessionId: 'sess_notice' } }),
    inspect: async () => ({ running: false, phase: null, lastError: null, pending: [] }),
  }, getContextByRef: () => ({ up: {
    callRead: async (_key, _priority, task) => task(fakeEnv),
    call: async (_priority, task) => task(fakeEnv),
  } }) });
  const op = hub.register({ session_id: 'sess_notice', workspace: '/w', input_id: 'cmd-notice',
    confirmed: true, target: 'ref-1' });
  await hub.wait(null, op.operation_id, { budgetMs: 3000 });
  await hub.wait(null, op.operation_id, { budgetMs: 3000 });
  assert.deepEqual(notices, [[op.operation_id, 'completed']]);
});

test('a corrupt target at startup is diagnosed and other targets still collect', async t => {
  const dir = temp(t);
  const entry = { state: 'completed', target: 'ref-ok', session_id: 'sess_hubtaskOK' };
  const engine = new Map([['op_ok', entry]]);
  const good = taskStore(dir, ownerOf('mid-ok'));
  const sent = await good.submit({ task_id: 'OK', session_id: entry.session_id, contract, auto_compact: true },
    async () => { engine.set('op_ok', entry); return { operation_id: 'op_ok', inputId: 'input-1' }; });
  assert.equal(sent.operation_id, 'op_ok');
  // 坏目标：打开 store 即报损坏（等价于已发布分片里 key 与文件名不符）。
  const badDir = published(dir, ownerOf('mid-bad'));
  fs.mkdirSync(path.join(badDir, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(badDir, 'tasks', sha('BAD') + '.json'),
    JSON.stringify({ key: sha('OTHER'), order: 0, task: { task_id: 'BAD' } }));
  const warnings = [];
  const stores = new Map([['ref-bad', () => taskStore(dir, ownerOf('mid-bad'))], ['ref-ok', () => good]]);
  const collector = createTaskCollector({
    entries: () => [...stores.keys()].map(ref => ({ ref })),
    storeFor: ref => stores.get(ref)?.(),
    engine: { get: id => engine.get(id) },
    services: () => ({ getRun: id => engine.get(id), send: async () => ({}),
      history: async (_id, task) => ({ messages: messages(task.command_id) }),
      compact: async () => 'accepted' }),
    warn: code => warnings.push(code),
  });
  await collector.reconcile();
  assert.equal(warnings.includes('task-store-corrupt'), true);
  assert.equal(good.get('OK').status, 'ready_for_review', '其他目标照常收口');
});

test('Direct legacy array keeps updates in place and moves a re-dispatch to the tail', async t => {
  const dir = temp(t), owner = 'direct-order';
  const base = id => ({ task_id: id, session_id, workspace, contract, policy: 'guided', status: 'prepared',
    attempt: 1, version: 1, created_at: 1000 });
  fs.writeFileSync(legacy(dir, owner), JSON.stringify([base('A'), base('B'), base('C')]));
  const store = taskStore(dir, owner);
  const open = () => taskStore(dir, owner).list().map(x => x.task_id).join();
  assert.equal(open(), 'A,B,C');
  const send = async () => ({ operation_id: 'op_direct' });
  await store.submit({ task_id: 'D', session_id: 'sess_hubtaskD', contract, policy: 'guided' }, send);
  assert.equal(open(), 'A,B,C,D');
  store.update({ task_id: 'A', version: 1 }, live => { live.status = 'blocked'; });
  assert.equal(open(), 'A,B,C,D', '普通更新不挪位');
  store.update({ task_id: 'A', version: store.list().find(x => x.task_id === 'A').version },
    live => { live.status = 'interrupted'; });
  const again = await store.submit({ task_id: 'A', session_id, contract, policy: 'guided',
    version: store.get('A').version }, send);
  assert.equal(again.ok, true);
  assert.equal(open(), 'B,C,D,A', '重新派发移到队尾');
});
