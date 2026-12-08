// hub 面等待引擎接线测试（R11 hub 面残留修复）：readState 必须把剩余预算透传 service.inspect。
// 评审要求：用单元测试直接断言 service.inspect 收到的 budgetMs 参数（受控夹具无 detail 处理器，
// 端到端测不到这条路径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait } from '../lib/execution-wait.mjs';
import { createHubWaitEngine } from '../hub/hub-wait-engine.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], ...extra });

/** hub 引擎 + 可注入的 service 桩：inspect 记录收到的 budgetMs；history 行可定制、可慢。 */
function makeHub({ historyDelayMs = 0 } = {}) {
  const inspected = [];
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 20, pollMaxMs: 40 });
  const fakeEnv = {};
  const hubEngine = createHubWaitEngine({
    waitEngine: engine,
    service: {
      history: async (_env, args) => {
        if (historyDelayMs) await sleep(historyDelayMs);
        return { ok: true, messages: [
          row('u1', 'user', '做', { sourceCommandId: 'cmd-hub' }),
          row('a1', 'assistant', 'hub 面结果', { completed: 2 }),
        ], session: { sessionId: args.session_id } };
      },
      inspect: async (_env, args) => {
        inspected.push({ budgetMs: args.budgetMs ?? null, sessionId: args.session_id });
        return { running: false, phase: null, lastError: null, pending: [] };
      },
    },
    getContextByRef: () => ({ up: {
      callRead: async (_key, _priority, task) => task(fakeEnv),
      call: async (_priority, task) => task(fakeEnv),
    } }),
  });
  return { hubEngine, inspected };
}

test('R11 hub 面：readState 把剩余预算透传 service.inspect（budgetMs ∈ (0, 预算]），正常结算', async () => {
  const { hubEngine, inspected } = makeHub();
  const op = hubEngine.register({ session_id: 'sess_hub_r11', workspace: '/w', input_id: 'cmd-hub', confirmed: true });
  const out = await hubEngine.wait(null, op.operation_id, { budgetMs: 3000 });
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, 'hub 面结果');
  assert.ok(inspected.length >= 1, 'readState 走到了 service.inspect');
  const budgets = inspected.map(row => row.budgetMs);
  assert.ok(budgets.every(b => Number.isInteger(b) && b > 0 && b <= 3000),
    `hub 面必须把预算（≤ wait 预算 3000）透传给 inspect：实际 ${JSON.stringify(budgets)}`);
});

test('R11 hub 面：readHistory 慢（1.5s）耗尽预算 → working+timed_out 且 elapsed≈预算（不撑爆）', async () => {
  const { hubEngine, inspected } = makeHub({ historyDelayMs: 1500 });
  const op = hubEngine.register({ session_id: 'sess_hub_slow', workspace: '/w', input_id: 'cmd-slow', confirmed: true });
  const budget = 2000;
  const startedAt = Date.now();
  const out = await hubEngine.wait(null, op.operation_id, { budgetMs: budget });
  const elapsed = Date.now() - startedAt;
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, true);
  assert.ok(elapsed < budget + 800, `elapsed 应≈预算（实际 ${elapsed}ms vs ${budget}ms；无界时 readHistory 1.5s/次 + classify 会明显超出）`);
  // classify 若被调用，其 readState 预算不得超出剩余（≤ 预算）
  assert.ok(inspected.every(b => b === null || b <= budget),
    `classify 的 readState 预算不得超出剩余：${JSON.stringify(inspected)}`);
});
