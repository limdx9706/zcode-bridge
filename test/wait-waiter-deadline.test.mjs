// R21 同句柄并发等待：挂起 waiter 的预算必须独立于驱动者。
// 此前挂起者只等 driver.promise（驱动者按自己的预算读取，长等待可达小时级），短预算 waiter 会被拖到驱动者收口。
// 驱动者到点：中止自己的驱动并立即交还句柄；驱动在中止后的同一轮微任务里把已读进展写回——
// 调用方（含 sweeper 的指纹比较）拿到的永远是本轮读取之后的状态。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait } from '../lib/execution-wait.mjs';

const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });

test('R21 长预算 waiter 的读取挂起时，短预算 waiter 按自己的预算回执 working+timed_out', async () => {
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 20, pollMaxMs: 40 });
  const op = engine.register({ session_id: 'sess_r21_waiter', workspace: '/w', input_id: 'cmd-r21', confirmed: true });
  // history 永不返回：驱动者只能在 readTimer（自己的预算）到点时收口
  const readers = {
    readHistory: () => new Promise(() => {}),
    readState: async () => ({ running: true, phase: null, lastError: null, pending: [] }),
  };
  const long = engine.wait(readers, op.operation_id, { budgetMs: 3000 });
  await new Promise(resolve => setTimeout(resolve, 100));
  const startedAt = Date.now();
  const short = await engine.wait(readers, op.operation_id, { budgetMs: 300 });
  const shortElapsed = Date.now() - startedAt;
  assert.equal(short.status, 'working');
  assert.equal(short.wait_timed_out, true);
  assert.ok(shortElapsed < 1500, `短预算 waiter 不得被长预算驱动者拖住（实际 ${shortElapsed}ms，预算 300ms）`);
  const longOutcome = await long;
  assert.equal(longOutcome.wait_timed_out, true, '长预算 waiter 按自己的预算收口');
});

test('R21 驱动者到点：读取挂起也按预算返回，句柄立即交还扫描面，迟到的读取结果不被采用', async () => {
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10 });
  const op = engine.register({ session_id: 'sess_r21_driver', workspace: '/w', input_id: 'cmd-r21d', confirmed: true });
  let release = () => {};
  const gate = new Promise(resolve => { release = resolve; });
  const readers = {
    // 读取挂起到放行为止；放行后的内容形似「已完成」——被中止的驱动不得据此结算
    readHistory: () => gate.then(() => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'cmd-r21d' }),
      row('a', 'assistant', '做完了', { completed: 2 }),
    ] })),
    readState: async () => ({ running: false, phase: 'completedSuccess', lastError: null, pending: [] }),
  };
  const startedAt = Date.now();
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 300 });
  const elapsed = Date.now() - startedAt;
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, true);
  assert.ok(elapsed < 1500, `驱动者的读取挂起也要按预算返回（实际 ${elapsed}ms，预算 300ms）`);
  assert.deepEqual(engine.inflightOperationIds(), [], 'waiter 返回时驱动已收口');
  assert.deepEqual(engine.workingOperationIds(), [op.operation_id], '句柄立即交还扫描面');
  release();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(engine.get(op.operation_id).state, 'working', '被中止的驱动不采用迟到的读取结果');
});

test('R21 分片返回时本轮读到的进展已写回：指纹不落后一轮（sweeper no-progress 不误判）', async () => {
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10 });
  const op = engine.register({ session_id: 'sess_r21_chunk', workspace: '/w', input_id: 'cmd-r21c', confirmed: true });
  let reads = 0;
  const readers = {
    readHistory: async () => {
      reads += 1;
      const messages = [row('u', 'user', '长任务', { sourceCommandId: 'cmd-r21c' })];
      for (let i = 1; i <= reads; i += 1) messages.push(row(`a-${i}`, 'assistant', `第 ${i} 段`, { completed: 2 }));
      return { ok: true, messages };
    },
    readState: async () => ({ running: true, phase: null, lastError: null, pending: [] }),
  };
  let previous = 0;
  // 分片取 200ms：满载时事件循环偶有几十毫秒停顿，分片太短可能一轮读取都没完成，与被测不变量无关
  for (let chunk = 0; chunk < 3; chunk += 1) {
    const out = await engine.wait(readers, op.operation_id, { budgetMs: 200 });
    assert.equal(out.status, 'working');
    const entry = engine.get(op.operation_id);
    assert.ok(entry._freshCount > previous,
      `第 ${chunk + 1} 个分片返回时本轮读取的进展已对扫描面可见（fresh ${previous} → ${entry._freshCount}）`);
    previous = entry._freshCount;
  }
});
