// R22：空正文的已完成助手行也是稳定样本。
// 真实事故（2026-12-09 19:40，hub 0.9.1）：ZCode 回合以错误结束——助手行 completed、正文为空、
// 无工具、会话 phase=error。quiescenceStamp 要求正文非空 → 稳定样本恒不产生 → 权威分类从未触发
// → 句柄无限期 working，调用方拿不到 failed 回执。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait, quiescenceStamp } from '../lib/execution-wait.mjs';

const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });
const INPUT = 'cmd-r22';
const erroredTurn = () => [
  row('u', 'user', '做复审', { sourceCommandId: INPUT }),
  row('a', 'assistant', '', { completed: 1796816708109 }), // 正文为空、已完成、无工具
];

test('R22 静默判据：已完成且正文为空的助手行产生稳定样本；工具未收尾/未完成/非助手行仍不产生', () => {
  assert.equal(quiescenceStamp([row('a', 'assistant', '', { completed: 2 })]), 'a:0');
  assert.equal(quiescenceStamp([row('a', 'assistant', '做完了', { completed: 2 })]), 'a:3');
  assert.equal(quiescenceStamp([row('a', 'assistant', '', { completed: null })]), null, '流式中（未完成）不算稳定');
  assert.equal(quiescenceStamp([row('a', 'assistant', '', { completed: 2, tools: [{ tool: 'Bash', status: 'running' }] })]),
    null, '工具仍在跑不算稳定');
  assert.equal(quiescenceStamp([row('u', 'user', '做')]), null, '末条不是助手行');
});

test('R22 错误回合：助手行空正文 + 权威 phase=error → wait 结算 failed 并带 last_error', async () => {
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10 });
  const op = engine.register({ session_id: 'sess_r22_err', workspace: '/w', input_id: INPUT, confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: erroredTurn() }),
    readState: async () => ({ running: false, phase: 'error', lastError: '模型请求失败（上游超时）', pending: [] }),
  };
  const startedAt = Date.now();
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 1500 });
  assert.equal(out.status, 'failed', `错误回合必须结算 failed（实际 ${out.status}）`);
  assert.equal(out.wait_timed_out, false);
  assert.equal(out.last_error, '模型请求失败（上游超时）');
  assert.ok(Date.now() - startedAt < 1500, '不得拖到预算耗尽');
  assert.equal(engine.get(op.operation_id).state, 'failed');
  // 终态缓存：续等立即返回同一结论，不重新执行
  const again = await engine.wait(readers, op.operation_id, { budgetMs: 1000 });
  assert.equal(again.status, 'failed');
});

test('R22 空正文但会话仍在运行：权威分类判 running → 不结算，按预算回执 working', async () => {
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10 });
  const op = engine.register({ session_id: 'sess_r22_run', workspace: '/w', input_id: INPUT, confirmed: true });
  const readers = {
    readHistory: async () => ({ ok: true, messages: erroredTurn() }),
    readState: async () => ({ running: true, phase: null, lastError: null, pending: [] }),
  };
  const out = await engine.wait(readers, op.operation_id, { budgetMs: 400 });
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, true);
  assert.equal(engine.get(op.operation_id).state, 'working');
});

