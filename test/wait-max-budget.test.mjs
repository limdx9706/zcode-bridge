// P1：等待上限可配（ZCODE_WAIT_MAX_MS，默认 10_800_000=3 小时）。
// 三处同步共用 lib/execution-wait.mjs 的 waitMaxBudgetMs()：引擎 clamp、validateTool、hub 路由。
// hub 路由行为测试走受控栈（真实 hub 子进程继承环境变量）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait, waitMaxBudgetMs, WAIT_MAX_MS_DEFAULT } from '../lib/execution-wait.mjs';
import { createBridge } from '../lib/bridge.mjs';

const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });
const withEnv = (value, fn) => {
  const previous = process.env.ZCODE_WAIT_MAX_MS;
  if (value === null) delete process.env.ZCODE_WAIT_MAX_MS; else process.env.ZCODE_WAIT_MAX_MS = value;
  return Promise.resolve().then(fn).finally(() => {
    if (previous === undefined) delete process.env.ZCODE_WAIT_MAX_MS; else process.env.ZCODE_WAIT_MAX_MS = previous;
  });
};

test('P1 waitMaxBudgetMs：默认 3 小时；整数环境变量生效；非法值回退默认', () => {
  return withEnv(null, () => {
    assert.equal(waitMaxBudgetMs(), WAIT_MAX_MS_DEFAULT);
    assert.equal(WAIT_MAX_MS_DEFAULT, 10_800_000);
    return withEnv('7200000', () => {
      assert.equal(waitMaxBudgetMs(), 7_200_000);
      return withEnv('not-a-number', () => assert.equal(waitMaxBudgetMs(), WAIT_MAX_MS_DEFAULT))
        .then(() => withEnv('100', () => assert.equal(waitMaxBudgetMs(), WAIT_MAX_MS_DEFAULT, '低于 250 的值不生效')));
    });
  });
});

test('P1 validateTool：默认上限内的大预算放行、超上限拒绝；收紧 ZCODE_WAIT_MAX_MS 后边界随之移动', () => {
  const bridge = createBridge({ env: {}, connect: () => { throw Error('must not connect'); } });
  const opId = 'op_' + 'a'.repeat(24);
  return withEnv(null, async () => {
    const accepted = await bridge.call('zcode_wait', { operation_id: opId, timeout_ms: 10_800_000 });
    assert.equal(accepted.error, 'operation-unknown', '10_800_000 通过参数校验（到达句柄查询才失败）');
    const rejected = await bridge.call('zcode_wait', { operation_id: opId, timeout_ms: 10_800_001 });
    assert.equal(rejected.error, 'invalid-arguments', '超过默认上限被拒');
    assert.match(rejected.message, /ZCODE_WAIT_MAX_MS/);
    return withEnv('5000', async () => {
      const ok = await bridge.call('zcode_wait', { operation_id: opId, timeout_ms: 5000 });
      assert.equal(ok.error, 'operation-unknown', '收紧后的上限值本身放行');
      const bad = await bridge.call('zcode_wait', { operation_id: opId, timeout_ms: 5001 });
      assert.equal(bad.error, 'invalid-arguments', '收紧后超限被拒');
    });
  });
});

test('P1 引擎 clamp：预算被夹到配置上限；overrides 显式 maxBudgetMs 仍然优先', () => {
  return withEnv('3000', () => {
    const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 20, pollMaxMs: 40 });
    const handle = engine.register({ session_id: 'sess_p1', input_id: 'c-p1', confirmed: true });
    const readers = {
      readHistory: async () => ({ ok: true, messages: [
        row('u', 'user', '做', { sourceCommandId: 'c-p1' }),
        row('a', 'assistant', '进行中', { completed: null, tools: [{ tool: 'Bash', status: 'running' }] })] }),
      readState: async () => ({ running: true, pending: [] }),
    };
    return engine.wait(readers, handle.operation_id, { budgetMs: 999_999 }).then(out => {
      assert.equal(out.wait_budget_ms, 3000, '999999 被夹到 ZCODE_WAIT_MAX_MS=3000');
      const overridden = createExecutionWait({ load: () => [], persist: () => {}, maxBudgetMs: 600_000 });
      assert.equal(overridden._config.maxBudgetMs, 600_000, '显式 overrides 优先于环境变量');
    });
  });
});
