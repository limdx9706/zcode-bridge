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

// OBS-03：桌面繁忙时官方动作回执超时（Main 等 Renderer 的 30s 上限先到），动作稍后才生效。
// hub 对超时类失败按任务树读回对账：生效 → success + reconciled；窗口内未生效 → success:false + unconfirmed。
const busyDesktop = (stack, { applied, applyDelayMs = 800 }) => {
  stack.relay.state.actionHandler = async request => {
    if (applied.some(taskId => taskId === request.taskId)) {
      setTimeout(() => stack.devices[0].state.applyTaskAction(request), applyDelayMs);
    }
    return { success: false, error: 'Web remote control action timed out.' };
  };
};

test('OBS-03：超时回执后动作生效——读回对账确认成功（reconciled=readback）', async () => {
  const stack = await startControlledStack({ hubEnv: { ZCODE_HUB_ACTION_READBACK_WINDOW_MS: '8000', ZCODE_HUB_ACTION_READBACK_INTERVAL_MS: '500' } });
  try {
    busyDesktop(stack, { applied: ['sess_fixture-a'] });
    const pinned = await post(stack.baseUrl, '/v1/sessions/pin', stack.tokens.codex, { session_id: 'sess_fixture-a', pinned: false });
    assert.deepEqual([pinned.ok, pinned.session_id, pinned.success, pinned.pinned, pinned.reconciled],
      [true, 'sess_fixture-a', true, false, 'readback']);
    assert.match(pinned.device?.device_ref ?? '', /^dev_[0-9a-f]{64}$/, '回执附实际设备（R20-C）');
    const listed = await fetch(`${stack.baseUrl}/v1/sessions?limit=10`, { headers: { authorization: `Bearer ${stack.tokens.codex}` } }).then(r => r.json());
    assert.equal(listed.sessions.find(session => session.sessionId === 'sess_fixture-a').pinned, false, '任务树读回与回执一致');
  } finally {
    await stack.stop();
  }
});

test('OBS-03：批量里一条延迟生效、一条始终未生效——回执逐条定论，保持入参顺序', async () => {
  const stack = await startControlledStack({ hubEnv: { ZCODE_HUB_ACTION_READBACK_WINDOW_MS: '2500', ZCODE_HUB_ACTION_READBACK_INTERVAL_MS: '500' } });
  try {
    busyDesktop(stack, { applied: ['sess_fixture-a'], applyDelayMs: 1200 });
    const started = Date.now();
    const archived = await post(stack.baseUrl, '/v1/sessions/archive', stack.tokens.codex,
      { session_ids: ['sess_fixture-b', 'sess_fixture-a', 'sess_missing-0000'], archived: true });
    const [pending, confirmed, missing] = archived.results;
    assert.equal(archived.ok, false, '有未确认条目时 ok=false');
    assert.deepEqual([confirmed.session_id, confirmed.success, confirmed.archived, confirmed.reconciled], ['sess_fixture-a', true, true, 'readback']);
    assert.deepEqual([pending.session_id, pending.success, pending.unconfirmed], ['sess_fixture-b', false, true]);
    assert.equal(pending.error, 'Web remote control action timed out.');
    assert.match(pending.note, /读回确认/);
    assert.deepEqual([missing.session_id, missing.success, missing.error], ['sess_missing-0000', false, 'session-not-found']);
    assert.ok(Date.now() - started < 8000, '一批只用一个对账窗口');
  } finally {
    await stack.stop();
  }
});

test('OBS-03：非超时类失败不触发读回对账，原样回执', async () => {
  const stack = await startControlledStack({ hubEnv: { ZCODE_HUB_ACTION_READBACK_WINDOW_MS: '60000' } });
  try {
    stack.relay.state.actionHandler = async () => ({ success: false, error: 'Task pin is unavailable on this desktop.' });
    const started = Date.now();
    const pinned = await post(stack.baseUrl, '/v1/sessions/pin', stack.tokens.codex, { session_id: 'sess_fixture-a', pinned: false });
    assert.deepEqual([pinned.ok, pinned.session_id, pinned.success, pinned.error],
      [false, 'sess_fixture-a', false, 'Task pin is unavailable on this desktop.']);
    assert.match(pinned.device?.device_ref ?? '', /^dev_[0-9a-f]{64}$/, '业务错误回执也附实际设备');
    assert.ok(Date.now() - started < 5000, '不进入读回窗口');
  } finally {
    await stack.stop();
  }
});
