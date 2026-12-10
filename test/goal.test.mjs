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

test('Goal：pause/resume 带官方 CAS 字段；绑定以本次读到的快照值为准，调用方过期 revision 被换绑', async () => {
  const stack = await startControlledStack({});
  try {
    const created = await goalCall(stack, 'set', { expected_goal_id: '', objective: 'R28 暂停恢复' });
    assert.equal(created.ok, true, JSON.stringify(created));
    const before = await goalCall(stack, 'get');
    const targetId = before.goal.targetId;
    // 桌面当前 revision = 工具读到的快照 revision（对齐形态，重读不涨——增量帧不带 revision）：
    // 绑定快照值即命中，一次成功
    stack.state.goalRevisionFor = () => before.goal.revision;

    const paused = await goalCall(stack, 'pause', { expected_goal_id: targetId, revision: 42, log_epoch: before.goal.logEpoch });
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(paused.revision_retries, undefined, '绑定快照值即命中，无需重试');
    const pauseCommand = stack.state.goalCommands.at(-1);
    assert.equal(pauseCommand.envelope.type, 'pauseGoal');
    assert.notEqual(pauseCommand.envelope.baseRevision, 42, '调用方 revision 与快照不符时换绑快照值，不照发');
    assert.ok(Number.isSafeInteger(pauseCommand.envelope.baseRevision));
    assert.equal(pauseCommand.envelope.baseLogEpoch, before.goal.logEpoch);
    assert.equal((await goalCall(stack, 'get')).goal.status, 'paused');

    // 调用方带来过期 revision：同样换绑快照值，一次成功、零 stale 行（身份仍由 expected_goal_id 绑定）
    const staleRowsBefore = stack.state.goalCommands.filter(row => row.status === 'stale').length;
    stack.state.setPhase(SESSION, 'completedSuccess'); // resume 受忙约束（渲染层）：先结束回合
    const resumed = await goalCall(stack, 'resume', { expected_goal_id: targetId, revision: 41, log_epoch: 'stale-epoch' });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.revision_retries, undefined);
    assert.equal(stack.state.goalCommands.filter(row => row.status === 'stale').length, staleRowsBefore, '零 stale 行');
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

test('R29-3（0.11.2）：流式竞速建模——revision 每秒推进、单命令 250ms 往返，省略 revision 连续 5 次调用全部 ≤3 秒成功', { timeout: 60_000 }, async () => {
  const stack = await startControlledStack({});
  try {
    const created = await goalCall(stack, 'set', { expected_goal_id: '', objective: '0.11.2 流式竞速' });
    assert.equal(created.ok, true, JSON.stringify(created));
    const targetId = (await goalCall(stack, 'get')).goal.targetId;
    // 流式建模：桌面 revision 从快照值 +1 起每秒 +1（输出行间约 1 秒安静），单命令往返 250ms。
    // 快照 revision 是夹具静态值——首次发送注定落后一步，重发必须靠 revisionAtDecision 快追。
    const snapshot = await goalCall(stack, 'get');
    const snapRev = snapshot.goal.revision;
    const t0 = Date.now();
    stack.state.goalRevisionFor = () => snapRev + 1 + Math.floor((Date.now() - t0) / 1000);
    stack.state.goalLatencyMs = 250;
    stack.state.setPhase(SESSION, 'running');
    for (let i = 0; i < 5; i++) {
      const op = i % 2 === 0 ? 'pause' : 'resume';
      stack.state.setPhase(SESSION, op === 'pause' ? 'running' : 'completedSuccess');
      const started = Date.now();
      const out = await goalCall(stack, op, { expected_goal_id: targetId });
      const elapsed = Date.now() - started;
      assert.equal(out.ok, true, `第 ${i + 1} 次 ${op}：${JSON.stringify(out)}`);
      assert.ok(elapsed < 3000, `第 ${i + 1} 次 ${op} 耗时 ${elapsed}ms，应 ≤3 秒`);
      assert.ok((out.revision_retries ?? 0) <= 10, `第 ${i + 1} 次 ${op} 重发 ${out.revision_retries ?? 0} 次，应 ≤10`);
    }
    assert.equal((await goalCall(stack, 'get')).goal.status, 'paused', '5 次后状态与最后一次 pause 一致');
  } finally {
    await stack.stop();
  }
});

test('R29-3：流式 stale 自动重试——省略 revision 与调用方过期 revision 都一次调用达成；耗尽回 goal-stale-revision；clear 不看桌面队列；goal_get 只读带 workspace', async () => {
  const stack = await startControlledStack({});
  try {
    const created = await goalCall(stack, 'set', { expected_goal_id: '', objective: 'R29-3 流式暂停' });
    assert.equal(created.ok, true, JSON.stringify(created));
    const targetId = (await goalCall(stack, 'get')).goal.targetId;
    const staleRows = () => stack.state.goalCommands.filter(row => row.status === 'stale' && row.reasonCode === 'proto.staleRevision').length;

    stack.state.setPhase(SESSION, 'running'); // 流式输出期间暂停：不因忙被拒

    // ① 省略 revision，桌面判定比工具读到的快照新一步（流式输出持续推进的形态）：判过期后立刻用
    //    stale ACK 的 revisionAtDecision 重发，同一次调用内成功（总预算约 3 秒）。
    const running = await goalCall(stack, 'get'); // 流式期间读到的快照 revision
    stack.state.goalRevisionFor = () => running.goal.revision + 1;
    const paused = await goalCall(stack, 'pause', { expected_goal_id: targetId });
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(paused.revision_retries, 1, '判过期后自动重发一次成功');
    assert.equal(staleRows(), 1, '首次命令判过期一次（真机 stale ACK 形状）');
    assert.equal((await goalCall(stack, 'get')).goal.status, 'paused');

    // ② 调用方带来过期 revision：绑定换成本次读到的快照值（不照发注定过期的绑定），一次成功、零 stale 行
    const aligned = await goalCall(stack, 'get'); // 桌面当前 = 工具将读到的快照 revision
    stack.state.goalRevisionFor = () => aligned.goal.revision;
    stack.state.setPhase(SESSION, 'completedSuccess'); // resume 受忙约束（渲染层）：流式直停是 pause 专属
    const staleRowsBefore = staleRows();
    const resumed = await goalCall(stack, 'resume', { expected_goal_id: targetId, revision: 987654321 });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.revision_retries, undefined, '换绑快照值即命中，零重试');
    assert.equal(staleRows(), staleRowsBefore, '一次成功，零 stale 行');
    assert.equal((await goalCall(stack, 'get')).goal.status, 'active');

    // ③ 判定永远追不上（每判定一次推进一步，流式输出快于任何重发）：重试耗尽 → goal-stale-revision
    //    （恰好 11 次命令：首次 + 10 次重发，3 秒预算内无退避），回执 current 带当前 revision/logEpoch/
    //    targetId，状态不变
    let drift = 0;
    stack.state.goalRevisionFor = () => aligned.goal.revision + 1 + (drift += 1);
    const exhausted = await goalCall(stack, 'pause', { expected_goal_id: targetId });
    assert.equal(exhausted.ok, false);
    assert.equal(exhausted.error, 'goal-stale-revision');
    assert.equal(exhausted.current?.targetId, targetId);
    assert.ok(Number.isSafeInteger(exhausted.current?.revision), '回执带当前 revision');
    assert.equal(exhausted.current?.logEpoch, 'fixture-epoch-1', '回执带当前 logEpoch');
    assert.equal(exhausted.ack?.status, 'stale', '末次 ACK 为真机 stale 形状');
    assert.equal(exhausted.ack?.reasonCode, 'proto.staleRevision');
    assert.ok(Number.isSafeInteger(exhausted.ack?.revisionAtDecision), 'stale ACK 带判定时 revision');
    assert.equal(staleRows(), staleRowsBefore + 11, '首次 + 10 次重发共 11 次命令');
    assert.equal((await goalCall(stack, 'get')).goal.status, 'active', '失败不改变目标状态');

    // ④ clear 的忙检查不看桌面队列：队列非空仍可清（清后队列输入自动发出）；原生 CAS 不注入冲突（R28 基线）
    // 队列项形状对齐官方 strict schema（ND：queueItemId/clientId/text/delivery/order/steer 必填、拒绝未知键）
    stack.state.goalRevisionFor = null;
    stack.state.setQueueItems(SESSION, [{ sourceCommandId: 'cmd-q-1', queueItemId: 'qitem-cmd-q-1', clientId: 'client-fixture',
      kind: 'sendText', text: 'R29-3 排队输入', delivery: { requested: 'queue', admitted: 'queue' },
      order: { admissionSeq: 1 }, steer: { state: 'notRequested' }, dispatch: { state: 'queued' }, admittedAt: Date.now() }]);
    const cleared = await goalCall(stack, 'clear', { expected_goal_id: targetId });
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.equal((await goalCall(stack, 'get')).goal, null);
    stack.state.setQueueItems(SESSION, []);

    // ⑤ goal_get 只读：非 yolo 会话不触发 ensureYolo（无 access 命令），workspace 用解析值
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
