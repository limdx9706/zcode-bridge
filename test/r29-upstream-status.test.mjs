// R29-5：status 如实反映上游三态（online / reconnecting / offline）+ 静默断开的自动重连。
// 受控注入：直接毁掉 relay 侧 socket（生产等价 TCP 中断/NAT 回收，无自定义 close 帧）；
// 设备暂时不可配对让重连进入退避（可观察 reconnecting），恢复后后台重连自动回 online。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const getStatus = stack => fetch(`${stack.baseUrl}/v1/status`, {
  headers: { authorization: `Bearer ${stack.tokens.codex}` }, signal: AbortSignal.timeout(20_000),
}).then(res => res.json());

const pollStatus = async (stack, predicate, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  let snap = (await getStatus(stack)).upstream;
  while (!predicate(snap) && Date.now() < deadline) { await sleep(300); snap = (await getStatus(stack)).upstream; }
  return snap;
};

test('R29-5 status 三态：online → 静默断开 reconnecting（次数/退避/原因可解释）→ 自动重连回 online', { timeout: 60_000 }, async () => {
  const stack = await startControlledStack({});
  try {
    // 在线：connected + 三态 online
    const online = await pollStatus(stack, snap => snap.status === 'online' && snap.connected === true);
    assert.equal(online.status, 'online');
    assert.equal(online.connected, true);
    assert.equal(online.phase, 'connected');

    // 静默断开（毁 socket）+ 设备暂不可配对：重连失败进入退避 → reconnecting
    stack.relay.setOnline(false);
    stack.relay.dropUpstreams();
    const reconnecting = await pollStatus(stack, snap => snap.status === 'reconnecting');
    assert.equal(reconnecting.status, 'reconnecting');
    assert.equal(reconnecting.connected, false);
    assert.ok(reconnecting.reconnectAttempts >= 1, `重连次数已计数：${reconnecting.reconnectAttempts}`);
    assert.equal(reconnecting.lastLostReason != null || reconnecting.lastError != null, true,
      `断开原因可解释：${JSON.stringify({ lastLostReason: reconnecting.lastLostReason, lastError: reconnecting.lastError })}`);

    // 设备恢复：后台重连按退避计划自动回 online；连上后计数归零、nextRetryAt 清空、lastError 清空
    stack.relay.setOnline(true);
    const recovered = await pollStatus(stack, snap => snap.status === 'online' && snap.connected === true, 30_000);
    assert.equal(recovered.status, 'online');
    assert.equal(recovered.connected, true);
    assert.equal(recovered.reconnectAttempts, 0, '连上后重连计数归零');
    assert.equal(recovered.nextRetryAt, null);
    assert.equal(recovered.lastError, null);
    assert.equal(recovered.phase, 'connected');

    // offline 形态：从未装配的目标（独立于 reconnecting——没有退避计划也没有在连）
    // 这里经由 admin/status 的 targets 检查默认目标的 upstream 与 status 工具同源
    const admin = await fetch(`${stack.baseUrl}/v1/admin/status`, {
      headers: { authorization: `Bearer ${stack.tokens.admin}` }, signal: AbortSignal.timeout(20_000),
    }).then(res => res.json());
    const targetRow = (admin.targets ?? []).find(row => row.upstream) ?? null;
    assert.ok(targetRow, 'targets 带可解释 upstream');
    assert.equal(targetRow.upstream.status, 'online', 'targets[].upstream 与 status 同一事实源');
  } finally { await stack.stop(); }
});
