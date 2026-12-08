// R11 hub 面接线行为测试（受控栈：真实 hub 进程 + 带 detail 能力的慢夹具）。
// 夹具 readSession（service.inspect 的 detail 读取来源）注入 4s 延迟：
// operations/wait(timeout 3000) 必须按预算收口（working + wait_timed_out，elapsed≈预算）——
// 修复前 hub 面 readState 不透传 budgetMs，inspectOnly 无界等待，classify 完成即 ~4s+，任务被判 completed。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const post = (baseUrl, path, token, body) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(60_000),
}).then(res => res.json());

test('R11 hub 面：慢 detail（4s）下 operations/wait 按预算收口（working+timed_out，elapsed≤预算+容差）', async () => {
  let detailCalls = 0;
  const stack = await startControlledStack({
    channelsFactory: ctx => {
      const inner = createFixtureChannels({ state: ctx.state, workspacePathOf: () => ctx.workspacePath });
      const wrapped = {};
      for (const [channelName, handler] of Object.entries(inner)) {
        wrapped[channelName] = {
          ...handler,
          // 只包 ZCodeAgent 通道的 call：readSession 是 inspect 的 detail 读取来源
          call: async (callCtx, command, args) => {
            if (command === 'readSession') {
              detailCalls += 1;
              await sleep(4000);
            }
            return handler.call(callCtx, command, args);
          },
        };
      }
      return wrapped;
    },
  });
  try {
    // send(wait=0) → 句柄
    const send = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', stack.tokens.codex, {
      text: 'R11_hub_慢detail', wait_seconds: 0 });
    assert.equal(send.ok, true);
    assert.match(send.operation_id, /^op_[0-9a-f]{24}$/);

    // operations/wait：预算 3000。修复后：classify 的 readState 受剩余预算约束，
    // bound 超时 → 放弃本轮分类 → working + wait_timed_out，elapsed≈预算。
    const startedAt = Date.now();
    const wait = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex, {
      operation_id: send.operation_id, timeout_ms: 3000 });
    const elapsed = Date.now() - startedAt;
    assert.equal(wait.ok, true);
    assert.equal(wait.status, 'working', `预算内未结算应返回 working：${JSON.stringify(wait).slice(0, 200)}`);
    assert.equal(wait.wait_timed_out, true);
    assert.ok(elapsed < 3600 + 500, `elapsed 应≈预算（实际 ${elapsed}ms vs 3000ms；无界时会是 ≥4000ms）`);
    assert.ok(detailCalls >= 1, '慢 detail 至少被读取一次（证明走了 inspectOnly 路径）');

    // 对照：预算加大到远超读取成本（每次 readSession 读 4s + 调度/attach 开销 ≈7s/次，
    // R14 后兜底门控在 cap 到顶，权威路径要走完 2000→4000→8000 阶梯 ≈22s）→ 正常 completed
    // 且走权威判据（verdict_source 为空，不再依赖弱判据兜底）
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex, {
      operation_id: send.operation_id, timeout_ms: 45000 });
    assert.equal(done.status, 'completed', `加大预算后应结算：${JSON.stringify(done).slice(0, 200)}`);
    assert.equal(done.result?.text, '夹具回复：已收到并处理。');
    assert.equal(done.verdict_source, undefined, 'R14：对照轮必须走权威判据结算（cap 阶梯内拿到 inspect 结果）');
  } finally { await stack.stop(); }
});
