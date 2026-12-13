// R29-6：排队位置登记即有值 + 取消/重排即时生效。
// 派发 tick 拉长到 30s（用例期间不可能轮到），位置值只能来自登记/取消路径本身——
// 排队回执（queue_position / queue_item.queue_position）与列表必须首屏就带正确位置。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';

const post = (baseUrl, path, token, body, timeoutMs = 90_000) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(timeoutMs),
}).then(res => res.json());
const get = (baseUrl, path, token) => fetch(baseUrl + path, {
  headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
}).then(res => res.json());
const SESSION = 'sess_fixture-a';
const startStack = () => startControlledStack({
  channelsFactory: ({ state }) => createFixtureChannels({ state }),
  hubEnv: { ZCODE_HUB_DEFER_FLUSH_MS: '30000' },
});

test('R29-6：排队回执登记即有 queue_position；取消后剩余项位置即时重排（不等派发 tick）', async () => {
  const stack = await startStack();
  try {
    // 会话忙 → mode=queue 落 hub deferred 队列（空闲会直接发出，不排队）
    stack.state.setPhase(SESSION, 'running');
    const queued = [];
    for (const text of ['R296_排队一', 'R296_排队二', 'R296_排队三']) {
      const receipt = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.phone,
        { text, mode: 'queue', wait_seconds: 0 });
      assert.equal(receipt.ok, true, JSON.stringify(receipt).slice(0, 300));
      assert.equal(receipt.delivery, 'deferred');
      // 登记即有值：回执顶层与 queue_item 都带位置（此时派发 tick 还没跑过）
      assert.equal(receipt.queue_position, queued.length + 1,
        `第 ${queued.length + 1} 条排队项登记回执应有位置：${JSON.stringify(receipt)}`);
      assert.equal(receipt.queue_item?.queue_position, queued.length + 1);
      queued.push(receipt);
    }

    // 列表同源：位置与登记一致
    const listed = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.phone);
    assert.deepEqual(listed.items.map(item => item.queue_position), [1, 2, 3],
      JSON.stringify(listed.items.map(item => ({ text: item.text, position: item.queue_position }))));
    // 等待快照（GET /v1/operations/:id）同源：登记即有位置，不是 tick 写进去的
    const snapshot = await get(stack.baseUrl, `/v1/operations/${queued[2].operation_id}`, stack.tokens.phone);
    assert.equal(snapshot.waiting_on, 'deferred');
    assert.equal(snapshot.queue_position, 3);

    // 取消中间项 → 剩余项位置即时重排（flush 拉长到 30s，重排只能来自取消路径）
    const cancelled = await post(stack.baseUrl, '/v1/hub-queue/cancel', stack.tokens.phone,
      { operation_id: queued[1].operation_id, session_id: SESSION });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    const after = await get(stack.baseUrl, `/v1/hub-queue?session_id=${SESSION}`, stack.tokens.phone);
    assert.deepEqual(after.items.map(item => item.operation_id),
      [queued[0].operation_id, queued[2].operation_id], '取消项从列表消失');
    assert.deepEqual(after.items.map(item => item.queue_position), [1, 2],
      `剩余项位置应即时重排：${JSON.stringify(after.items.map(item => ({ text: item.text, position: item.queue_position })))}`);

    // 位置即时性对等待端同样成立
    const snapshotAfter = await get(stack.baseUrl, `/v1/operations/${queued[2].operation_id}`, stack.tokens.phone);
    assert.equal(snapshotAfter.queue_position, 2);
  } finally { await stack.stop(); }
});
