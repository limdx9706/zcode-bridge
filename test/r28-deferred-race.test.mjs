// R28-A：hub 排队取消与派发的竞争、来源/完整 wire 参数的落盘与清除（纯引擎，不触桌面）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionWait } from '../lib/execution-wait.mjs';

const makeEngine = (entries = []) => {
  let disk = [...entries];
  return {
    engine: createExecutionWait({ load: () => disk, persist: () => { disk = [...disk]; } }),
    disk: () => disk,
  };
};

test('R28-A：登记保留来源角色与完整 wire 参数；重启后同一句柄仍可读', () => {
  const { engine } = makeEngine();
  const deferred_command = {
    workspacePath: '/tmp/proj',
    envelope: { commandId: 'cmd-a', sessionId: 'sess_a', type: 'sendText',
      payload: { text: '带附件', requestedDelivery: 'queue', attachments: [{ id: 'a1' }] } },
  };
  const entry = engine.register({ session_id: 'sess_a', input_id: 'cmd-a', mode: 'queue', delivery: 'deferred',
    confirmed: true, target: 'acct::mid::sid', deferred_text: '带附件', deferred_command,
    deferred_payload: { text: '带附件', attachments: [{ id: 'a1' }] }, source_role: 'phone' });
  const { engine: reloaded } = makeEngine([{ ...entry }]);
  const restored = reloaded.get(entry.operation_id);
  assert.equal(restored.source_role, 'phone');
  assert.deepEqual(restored.deferred_command, deferred_command, 'attachments 等字段不得丢失');
  assert.equal(restored.deferred_text, '带附件');
  assert.deepEqual(reloaded.deferredOperationIds(), [entry.operation_id]);
});

test('R28-A：先取消则派发/失败归位一律拒绝，正文不落盘；状态是 cancelled 不是 unknown', () => {
  const { engine } = makeEngine();
  const entry = engine.register({ session_id: 'sess_a', input_id: 'cmd-c', mode: 'queue', delivery: 'deferred',
    confirmed: true, target: 'acct::mid::sid', deferred_text: '待取消',
    deferred_command: { envelope: { payload: { text: '待取消' } } },
    deferred_payload: { text: '待取消' }, source_role: 'phone' });
  const cancelled = engine.cancelDeferred(entry.operation_id, { reason: '用户在手机取消' });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.cancel_reason, '用户在手机取消');
  assert.equal(cancelled.waiting_on, null);
  assert.equal(cancelled.queue_position, null);
  for (const key of ['deferred_text', 'deferred_command', 'deferred_payload']) assert.equal(key in cancelled, false);
  assert.equal(engine.adoptDeferred(entry.operation_id, { input_id: 'cmd-c' }), null, '取消后不得被派发归位');
  assert.equal(engine.failDeferred(entry.operation_id, { code: 'late' }), null, '取消后不得被迟到失败覆盖');
  assert.equal(engine.cancelDeferred(entry.operation_id), null, '重复取消不是第二次成功');
  assert.equal(engine.get(entry.operation_id).state, 'cancelled');
  assert.deepEqual(engine.deferredOperationIds(), [], '取消后不再出现在待派发队列');
});

test('R28-A：先派发则取消失败（不重复发送），归位清掉正文与位置', () => {
  const { engine } = makeEngine();
  const entry = engine.register({ session_id: 'sess_a', input_id: 'cmd-d', mode: 'queue', delivery: 'deferred',
    confirmed: true, target: 'acct::mid::sid', deferred_text: '已派发',
    deferred_command: { envelope: { payload: { text: '已派发' } } }, source_role: 'codex' });
  const adopted = engine.adoptDeferred(entry.operation_id, { input_id: 'cmd-d', after_message_id: 'm1' });
  assert.equal(adopted.delivery, 'startNow');
  assert.equal(adopted.state, 'working');
  assert.equal(adopted.waiting_on, null);
  assert.equal('deferred_text' in adopted, false);
  assert.equal('deferred_command' in adopted, false);
  assert.equal(engine.cancelDeferred(entry.operation_id), null, '已派发项不可再取消');
  assert.deepEqual(engine.deferredOperationIds(), []);
});
