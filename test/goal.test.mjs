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

    // 陈旧 CAS：自动重试耗尽 → goal-stale-revision（带当前 revision/logEpoch/targetId），状态不变
    const stale = await goalCall(stack, 'resume', { expected_goal_id: targetId, revision: 41, log_epoch: before.goal.logEpoch });
    assert.equal(stale.ok, false);
    assert.equal(stale.error, 'goal-stale-revision');
    assert.equal(stale.current?.targetId, targetId, 'goal-stale-revision 回执带当前 targetId');
    assert.ok(Number.isSafeInteger(stale.current?.revision), '回执带当前 revision');
    assert.equal(stale.current?.logEpoch, before.goal.logEpoch, '回执带当前 logEpoch');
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

test('R29-3：流式 stale 自动重试成功（运行中暂停一次调用达成）；耗尽回 goal-stale-revision；clear 不看桌面队列；goal_get 只读带 workspace', async () => {
  const stack = await startControlledStack({});
  try {
    const created = await goalCall(stack, 'set', { expected_goal_id: '', objective: 'R29-3 流式暂停' });
    assert.equal(created.ok, true, JSON.stringify(created));
    const targetId = (await goalCall(stack, 'get')).goal.targetId;
    const failedConflicts = () => stack.state.goalCommands.filter(row => row.status === 'failed' && row.reasonCode === 'goal-revision-conflict').length;

    // ① 流式推进建模：state.updated 推高快照 revision（官方 store 顶层字段整体替换），
    // 桌面 CAS 同步前移——读到的 revision 到命令时刻已过期（流式输出持续推进的形态），
    // 工具内自动重读重试后成功（运行中的会话直接暂停）。
    stack.state.setPhase(SESSION, 'running'); // 流式输出期间暂停：不因忙被拒
    const before = await goalCall(stack, 'get');
    const bumped = before.goal.revision + 1;
    stack.state.updateState(SESSION, { revision: bumped });
    stack.state.goalRevisionFor = () => bumped;
    const paused = await goalCall(stack, 'pause', { expected_goal_id: targetId, revision: before.goal.revision, log_epoch: before.goal.logEpoch });
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(paused.revision_retries, 1, '自动重试一次后成功');
    assert.equal((await goalCall(stack, 'get')).goal.status, 'paused');
    const conflictsAfterRetry = failedConflicts();
    assert.equal(conflictsAfterRetry, 1, '首次命令判过期一次');

    // ② CAS 永远追不上：重试耗尽 → goal-stale-revision，回执 current 带当前 revision/logEpoch/targetId；恰好重试 3 次
    stack.state.goalRevisionFor = () => 10 ** 9;
    stack.state.setPhase(SESSION, 'completedSuccess'); // resume 受忙约束（渲染层）：流式直停是 pause 专属
    const resumed = await goalCall(stack, 'resume', { expected_goal_id: targetId });
    assert.equal(resumed.ok, false);
    assert.equal(resumed.error, 'goal-stale-revision');
    assert.equal(resumed.current?.targetId, targetId);
    assert.ok(Number.isSafeInteger(resumed.current?.revision));
    assert.equal(resumed.current?.logEpoch, 'fixture-epoch-1');
    assert.equal(failedConflicts(), conflictsAfterRetry + 4, '首次 + 3 次重试共 4 次命令');
    assert.equal((await goalCall(stack, 'get')).goal.status, 'paused', '失败不改变目标状态');

    // ③ clear 的忙检查不看桌面队列：队列非空仍可清（清后队列输入自动发出）；原生 CAS 不注入冲突（R28 基线）
    // 队列项形状对齐官方 strict schema（ND：queueItemId/clientId/text/delivery/order/steer 必填、拒绝未知键）
    stack.state.goalRevisionFor = null;
    stack.state.setPhase(SESSION, 'completedSuccess');
    stack.state.setQueueItems(SESSION, [{ sourceCommandId: 'cmd-q-1', queueItemId: 'qitem-cmd-q-1', clientId: 'client-fixture',
      kind: 'sendText', text: 'R29-3 排队输入', delivery: { requested: 'queue', admitted: 'queue' },
      order: { admissionSeq: 1 }, steer: { state: 'notRequested' }, dispatch: { state: 'queued' }, admittedAt: Date.now() }]);
    const cleared = await goalCall(stack, 'clear', { expected_goal_id: targetId });
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.equal((await goalCall(stack, 'get')).goal, null);
    stack.state.setQueueItems(SESSION, []);

    // ④ goal_get 只读：非 yolo 会话不触发 ensureYolo（无 access 命令），workspace 用解析值
    stack.state.setSessionMode(SESSION, 'agent');
    const accessBefore = stack.state.commands.filter(envelope => envelope?.type === 'access').length;
    const got = await goalCall(stack, 'get');
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.session.workspace, '/tmp/fixture-workspace');
    assert.equal(stack.state.commands.filter(envelope => envelope?.type === 'access').length, accessBefore,
      'goal_get 不得顺带切换协作模式');
  } finally {
    await stack.stop();
  }
});
