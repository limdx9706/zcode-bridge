// P1 hub 面：真实 hub 子进程继承 ZCODE_WAIT_MAX_MS，operations/wait 的 timeout_ms 被夹到该上限
//（wait_budget_ms 回显夹后的预算）。句柄登记、send 走受控夹具。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const post = (baseUrl, path, token, body) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(45_000),
}).then(res => res.json());

test('P1 hub 面：operations/wait 预算夹到 ZCODE_WAIT_MAX_MS（wait_budget_ms=15000），正常结算不受影响', async () => {
  // 上限取 15000：受控夹具从唤醒到落定需数秒（见 controlled-send），太小会先超预算再等下轮
  process.env.ZCODE_WAIT_MAX_MS = '15000';
  const stack = await startControlledStack({});
  try {
    const token = stack.tokens.codex;
    const send = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', token,
      { text: 'QA_P1_上限', wait_seconds: 0 });
    assert.equal(send.ok, true);
    const wait = await post(stack.baseUrl, '/v1/operations/wait', token,
      { operation_id: send.operation_id, timeout_ms: 999_999 });
    assert.equal(wait.ok, true, `wait 失败：${JSON.stringify(wait).slice(0, 200)}`);
    assert.equal(wait.wait_budget_ms, 15000, `999999 必须被夹到 ZCODE_WAIT_MAX_MS=15000：${JSON.stringify(wait).slice(0, 200)}`);
    assert.equal(wait.status, 'completed', '夹预算不影响正常结算（夹具即时回复）');
    assert.equal(wait.result?.text, '夹具回复：已收到并处理。');
  } finally {
    delete process.env.ZCODE_WAIT_MAX_MS;
    await stack.stop();
  }
});
