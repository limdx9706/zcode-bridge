// 归档/置顶（MCP 第 4 项）：codex 角色经 hub 新路由复用官方 action 通道；
// admin 批量归档路由行为保持不变（DEF-018 回归）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const post = (baseUrl, path, token, body) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(45_000),
}).then(res => res.json());

test('归档：批量逐条回执（成功/缺失会话），桌面收到 task-archive-request', async () => {
  const stack = await startControlledStack({});
  try {
    const archived = await post(stack.baseUrl, '/v1/sessions/archive', stack.tokens.codex,
      { session_ids: ['sess_fixture-a', 'sess_missing-0000'], archived: true });
    assert.equal(archived.ok, false, '部分失败时 ok=false');
    const [okRow, missing] = archived.results;
    assert.deepEqual([okRow.session_id, okRow.success, okRow.archived], ['sess_fixture-a', true, true]);
    assert.deepEqual([missing.session_id, missing.success], ['sess_missing-0000', false]);
    assert.equal(missing.error, 'session-not-found');
    const request = stack.relay.state.actionRequests.filter(row => row.kind === 'archive').at(-1);
    assert.deepEqual(request, { kind: 'archive', taskId: 'sess_fixture-a', workspacePath: '/tmp/fixture-workspace', value: true });

    // 取消归档
    const restored = await post(stack.baseUrl, '/v1/sessions/archive', stack.tokens.codex,
      { session_ids: ['sess_fixture-a'], archived: false });
    assert.equal(restored.ok, true);
    assert.equal(restored.results[0].archived, false);
    assert.equal(stack.relay.state.actionRequests.filter(row => row.kind === 'archive').at(-1).value, false);

    // 参数校验
    assert.equal((await post(stack.baseUrl, '/v1/sessions/archive', stack.tokens.codex, { session_ids: [] })).error, 'invalid-sessions');
    assert.equal((await post(stack.baseUrl, '/v1/sessions/archive', stack.tokens.codex, { session_ids: ['nope'] })).error, 'invalid-sessions');
  } finally {
    await stack.stop();
  }
});

test('置顶：pin/unpin 走 task-pin-request；未知会话 404', async () => {
  const stack = await startControlledStack({});
  try {
    const pinned = await post(stack.baseUrl, '/v1/sessions/pin', stack.tokens.codex,
      { session_id: 'sess_fixture-a', pinned: true });
    assert.equal(pinned.ok, true, JSON.stringify(pinned));
    assert.deepEqual([pinned.session_id, pinned.success, pinned.pinned], ['sess_fixture-a', true, true]);
    assert.deepEqual(stack.relay.state.actionRequests.filter(row => row.kind === 'pin').at(-1),
      { kind: 'pin', taskId: 'sess_fixture-a', workspacePath: '/tmp/fixture-workspace', value: true });

    const unpinned = await post(stack.baseUrl, '/v1/sessions/pin', stack.tokens.codex,
      { session_id: 'sess_fixture-a', pinned: false });
    assert.equal(unpinned.ok, true);
    assert.equal(unpinned.pinned, false);
    assert.equal(stack.relay.state.actionRequests.filter(row => row.kind === 'pin').at(-1).value, false);

    const missing = await post(stack.baseUrl, '/v1/sessions/pin', stack.tokens.codex,
      { session_id: 'sess_missing-0000' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'session-not-found');
  } finally {
    await stack.stop();
  }
});

test('admin 批量归档路由回归（DEF-018）：回执字段与行为不变', async () => {
  const stack = await startControlledStack({});
  try {
    const result = await stack.admin('/v1/admin/task-archive', { method: 'POST', body: {
      tasks: [
        { taskId: 'sess_fixture-a', workspacePath: '/tmp/fixture-workspace' },
        { taskId: null, workspacePath: null },
      ],
    } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.results[0], { taskId: 'sess_fixture-a', success: true, archived: true });
    assert.deepEqual(result.results[1], { taskId: null, success: false, error: 'invalid-task' });
    assert.equal(stack.relay.state.actionRequests.at(-1).kind, 'archive');
  } finally {
    await stack.stop();
  }
});
