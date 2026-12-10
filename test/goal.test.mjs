// R28-B：Goal 五工具走真实 hub 会话路由 —— 快照投影读取、结构化 V4 ACK/CAS、
// 默认不覆盖、原生 clear 的 unsupported 与忙/目标替换错误；不发送 slash 文本、不停会话。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const SESSION = 'sess_fixture-a';
const post = (baseUrl, path, token, body) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(45_000),
}).then(res => res.json());

const goalCall = (stack, operation, body = {}) => post(stack.baseUrl, `/v1/sessions/${SESSION}/goal`, stack.tokens.codex, { operation, ...body });

test('Goal：读取标注快照来源；set 默认不覆盖、replace 才替换；V4 ACK 与目标绑定', async () => {
  const stack = await startControlledStack({});
  try {
    const status = await fetch(`${stack.baseUrl}/v1/status`, { headers: { authorization: `Bearer ${stack.tokens.codex}` } }).then(r => r.json());
    assert.equal(status.capabilities.goals, true);

    const empty = await goalCall(stack, 'get');
    assert.equal(empty.ok, true);
    assert.equal(empty.goal, null);
    assert.equal(empty.source, 'snapshot-projection');
    assert.match(empty.note, /verified/);

    const created = await goalCall(stack, 'set', { expected_goal_id: '', objective: '完成 R28 验收' });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.operation, 'set');
    assert.equal(created.source, 'native-command-ack');
    const command = stack.state.goalCommands?.at(-1);
    assert.equal(command.envelope.type, 'sendGoalCommand');
    assert.equal(command.envelope.payload.text, '完成 R28 验收');
    assert.equal(JSON.stringify(command.envelope).includes('/goal'), false, '不能把 Goal 操作降级成 slash 文本');

    const current = await goalCall(stack, 'get');
    assert.equal(current.ok, true);
    assert.equal(current.goal.status, 'active');
    assert.equal(current.goal.source, 'snapshot-projection');
    const targetId = current.goal.targetId;
    assert.ok(targetId);

    const exists = await goalCall(stack, 'set', { expected_goal_id: targetId, objective: '覆盖尝试' });
    assert.equal(exists.ok, false);
    assert.equal(exists.error, 'goal-exists');
    const replaced = await goalCall(stack, 'set', { expected_goal_id: targetId, objective: '替换后的目标', replace: true });
    assert.equal(replaced.ok, true, JSON.stringify(replaced));
    const changed = await goalCall(stack, 'set', { expected_goal_id: 'goal-stale', objective: '旧目标视图' });
    assert.equal(changed.error, 'goal-changed');

    // 忙会话 / 计划模式：不向桌面发命令（带替换后的当前 targetId，避免先撞目标绑定检查）
    const replacedId = (await goalCall(stack, 'get')).goal.targetId;
    stack.state.setPhase(SESSION, 'running');
    const busy = await goalCall(stack, 'set', { expected_goal_id: replacedId, objective: '忙时设置', replace: true });
    assert.equal(busy.error, 'goal-busy');
    stack.state.setPhase(SESSION, 'completedSuccess');
  } finally {
    await stack.stop();
  }
});

test('Goal：pause/resume 带官方 CAS 字段；陈旧 revision 与替换目标被拒', async () => {
  const stack = await startControlledStack({});
  try {
    const created = await goalCall(stack, 'set', { expected_goal_id: '', objective: 'R28 暂停恢复' });
    assert.equal(created.ok, true, JSON.stringify(created));
    const before = await goalCall(stack, 'get');
    const targetId = before.goal.targetId;
    stack.state.goalRevisionFor = () => 42;

    const paused = await goalCall(stack, 'pause', { expected_goal_id: targetId, revision: 42, log_epoch: before.goal.logEpoch });
    assert.equal(paused.ok, true, JSON.stringify(paused));
    const pauseCommand = stack.state.goalCommands.at(-1);
    assert.equal(pauseCommand.envelope.type, 'pauseGoal');
    assert.equal(pauseCommand.envelope.baseRevision, 42);
    assert.equal(pauseCommand.envelope.baseLogEpoch, before.goal.logEpoch);
    assert.equal((await goalCall(stack, 'get')).goal.status, 'paused');

    const stale = await goalCall(stack, 'resume', { expected_goal_id: targetId, revision: 41, log_epoch: before.goal.logEpoch });
    assert.equal(stale.ok, false);
    assert.equal(stale.error, 'goal-not-applied');
    assert.equal(stack.state.goalCommands.at(-1).reasonCode, 'goal-revision-conflict');
    assert.equal((await goalCall(stack, 'get')).goal.status, 'paused', '失败不能改变目标状态');

    const resumed = await goalCall(stack, 'resume', { expected_goal_id: targetId, revision: 42, log_epoch: before.goal.logEpoch });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(stack.state.goalCommands.at(-1).envelope.type, 'resumeGoal');
    assert.equal((await goalCall(stack, 'get')).goal.status, 'active');

    const wrongTarget = await goalCall(stack, 'pause', { expected_goal_id: 'goal-replaced', revision: 42 });
    assert.equal(wrongTarget.error, 'goal-changed');
    const pausedAgain = await goalCall(stack, 'pause', { expected_goal_id: targetId, revision: 42 });
    assert.equal(pausedAgain.ok, true, JSON.stringify(pausedAgain));
    const conflict = await goalCall(stack, 'pause', { expected_goal_id: targetId, revision: 42 });
    assert.equal(conflict.error, 'goal-state-conflict', '已 paused 的 Goal 不能重复暂停');
  } finally {
    await stack.stop();
  }
});

test('Goal：clear 走原生通道、CAS 绑定；缺少原生能力返回 unsupported 且不停会话', async () => {
  const stack = await startControlledStack({});
  try {
    await goalCall(stack, 'set', { expected_goal_id: '', objective: 'R28 清理' });
    const before = await goalCall(stack, 'get');

    const cleared = await goalCall(stack, 'clear', { expected_goal_id: before.goal.targetId });
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.equal(cleared.operation, 'clear');
    assert.equal(stack.state.goalSessionCalls?.at(-1)?.action, 'clear');
    assert.ok(Number.isInteger(stack.state.goalSessionCalls.at(-1).expectedRevision), 'clear 必须带原生 revision');
    assert.equal((await goalCall(stack, 'get')).goal, null);
    assert.equal(stack.state.commands.filter(envelope => envelope?.type === 'stop').length, 0, 'clear 不能停会话');

    await goalCall(stack, 'set', { expected_goal_id: '', objective: 'R28 缺少原生能力' });
    const again = await goalCall(stack, 'get');
    stack.state.goalSessionUnavailable = true;
    const unsupported = await goalCall(stack, 'clear', { expected_goal_id: again.goal.targetId });
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.error, 'goal-native-unsupported');
    assert.match(unsupported.message, /goalSession/);
    assert.ok((await goalCall(stack, 'get')).goal, 'unsupported 不能变更目标');
    assert.equal(stack.state.commands.filter(envelope => envelope?.type === 'stop').length, 0);
  } finally {
    await stack.stop();
  }
});
