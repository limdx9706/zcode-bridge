// R23：驱动接管后的预算核算与监听器清理。
// 真实事故（2026-12-09 hub 0.9.2，CPU 采样实证）：wait() 创建驱动时传 budget: remaining（已扣已耗时间）
// 又传 startedAt，驱动内部再扣一遍。权威分类超时会让驱动提前返回（{settled:false}）；接管发生在预算
// 过半之后时，新驱动一算「剩余 ≤ 0」立即返回，外层循环无休眠地反复接管——每圈往调用方 signal 多挂一个
// 监听器，增删是线性扫描，CPU 二次方增长，事件循环被占死到预算耗尽（三次实测 21–29 秒），期间三台设备
// 的上游心跳同时超时、HTTP 应答停摆。四次卡死都在分片到点的那一秒恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { createExecutionWait } from '../lib/execution-wait.mjs';

const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });

test('R23 分类持续超时且已过半预算：接管后继续正常轮询分类，不空转；结束后不残留监听器', async () => {
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10,
    classifyStartMs: 20, classifyMaxMs: 40 });
  const op = engine.register({ session_id: 'sess_r23', workspace: '/w', input_id: 'cmd-r23', confirmed: true });
  const controller = new AbortController();
  const startedAt = Date.now();
  const stateReads = [];
  const readers = {
    readHistory: async () => ({ ok: true, messages: [
      row('u', 'user', '做', { sourceCommandId: 'cmd-r23' }),
      row('a', 'assistant', '跑着', { completed: 2 }),
    ] }),
    // 权威状态永远不返回（桌面忙）：每次分类都超时，驱动每次都提前交还
    readState: () => { stateReads.push(Date.now() - startedAt); return new Promise(() => {}); },
  };
  const budget = 1200;
  const out = await engine.wait(readers, op.operation_id, { budgetMs: budget, signal: controller.signal });
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, true);
  const late = stateReads.filter(elapsed => elapsed > budget / 2);
  assert.ok(late.length >= 3, `预算过半后仍在正常分类（过半后分类 ${late.length} 次；空转时为 0）`);
  assert.ok(Math.max(...stateReads) > budget - 200, `分类持续到预算末段（最后一次在 ${Math.max(...stateReads)}ms）`);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, '等待结束后调用方 signal 上不残留监听器');
});

