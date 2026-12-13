// 停止（MCP 第 3 项）：受控栈上走真实 hub 路由 —— 空闲 not-running、running 时 stop 落到桌面、
// 桌面转 completedInterrupted 后不可再停；capabilities.stop 声明。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const post = (baseUrl, path, token, body) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(45_000),
}).then(res => res.json());
const get = (baseUrl, path, token) => fetch(baseUrl + path, {
  headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000),
}).then(res => res.json());

test('停止：running 会话 stop 落到桌面并转已中断；空闲会话 not-running', async () => {
  const stack = await startControlledStack({});
  try {
    const status = await get(stack.baseUrl, '/v1/status', stack.tokens.codex);
    assert.equal(status.capabilities.stop, true);

    // 默认 completedSuccess（空闲）→ not-running，且桌面收不到 stop 命令
    const idle = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/stop', stack.tokens.codex, {});
    assert.equal(idle.ok, false);
    assert.equal(idle.error, 'not-running');
    assert.equal(stack.state.commands.filter(envelope => envelope?.type === 'stop').length, 0);

    // 切 running → stop accepted；桌面收到与快照一致的 foregroundExecutionId
    stack.state.setPhase('sess_fixture-a', 'running');
    const stopped = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/stop', stack.tokens.codex, {});
    assert.equal(stopped.ok, true, `stop 失败：${JSON.stringify(stopped)}`);
    const command = stack.state.commands.filter(envelope => envelope?.type === 'stop').at(-1);
    assert.equal(command.payload.expectedForegroundExecutionId, 'fixture-exec-1');
    assert.ok(command.commandId);

    // 夹具将其转为 completedInterrupted：状态不可停，重复 stop → not-running
    const after = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/state', stack.tokens.codex, {});
    assert.equal(after.ok, true);
    assert.equal(after.canStop, false);
    assert.equal(after.activeWorks.length, 0);
    const again = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/stop', stack.tokens.codex, {});
    assert.equal(again.error, 'not-running');
  } finally {
    await stack.stop();
  }
});
