// R29-2：permission 审批可见、可代答、默认自动批准、显式接管为完全访问。
// 验收基准（docs/R29-ACCEPTANCE-202611.md R29-2 行）：应用控制入口的 build 会话触发工具审批 →
// 默认自动批准后继续并 completed；auto_approve=false 时审批以 input_required 可见、
// zcode_resolve_interaction 代答后续等；接管路径实测；只给 deny/custom 时不动交还调用方。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { createExecutionWait } from '../lib/execution-wait.mjs';

const SESSION = 'sess_fixture-a';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const post = (baseUrl, path, token, body) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(60_000),
}).then(res => res.json());

/** 官方 permission 交互载荷（shared/zcode-protocol-v4：detail 必填、选项带 kind）。 */
const permissionPayload = (overrides = {}) => ({ kind: 'permission', toolCallId: 'call-r292', toolName: 'Bash',
  summary: '运行 npm test', detail: { command: 'npm test' },
  options: [
    { optionId: 'allow', label: '允许一次', kind: 'allowOnce' },
    { optionId: 'allowAlways', label: '本会话总是允许', kind: 'allowAlways' },
    { optionId: 'deny', label: '拒绝', kind: 'deny' },
  ], ...overrides });

/** 回合停在输出流进行中（holdReply），发送并进入运行中——给审批注入留出稳定窗口。 */
async function sendThenRun(stack, text, { autoApprove } = {}) {
  const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
    { text, mode: 'send', wait_seconds: 0, ...(autoApprove === undefined ? {} : { auto_approve: autoApprove }) });
  assert.equal(send.ok, true, JSON.stringify(send).slice(0, 300));
  await sleep(900); // 用户行落历史（replyDelayMs 120 + 余量）
  // 前台工作带本次输入的 sourceCommandId：审批归属判定走确定性口径（R24 优先比 sourceCommandId）
  stack.state.setPhase(SESSION, 'running', { activeWorks: [{ kind: 'primaryTurn',
    foregroundExecutionId: 'fixture-exec-1', sourceCommandId: send.inputId, startedAt: Date.now() }] });
  return send;
}

/** 批准后放回合收口：回复落历史、相位收口。 */
const completeTurn = stack => {
  stack.state.holdReply = false;
  stack.state.appendWakeReply(SESSION, '批准后继续完成的回复。');
  stack.state.setPhase(SESSION, 'completedSuccess');
};

test('R29-2 默认自动批准：运行中弹出的审批被自动点「允许」，等待继续并 completed（回执 auto_approved）', async () => {
  const stack = await startControlledStack({});
  try {
    stack.state.holdReply = true; // 回合停在输出流进行中（用户行已落、回复不完成）
    const send = await sendThenRun(stack, 'QA_R292_自动批准');
    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 45_000 });
    await sleep(1500); // 订阅建立、驱动挂等（投影=运行中）

    stack.state.addInteraction(SESSION, { interactionId: 'it-r292-auto', kind: 'permission',
      anchorRowId: null, createdAt: Date.now(), payload: permissionPayload() });

    // 等引擎自动批准：resolveInteraction 命令到达夹具且答案命中 allowOnce 选项
    let approved = null;
    for (let i = 0; i < 40 && !approved; i += 1) {
      await sleep(250);
      approved = (stack.state.resolvedInteractions ?? []).find(row => row.interactionId === 'it-r292-auto');
    }
    assert.ok(approved, '引擎应自动批准注入的审批');
    assert.equal(approved.status, 'accepted');
    assert.equal(approved.optionId, 'allow', '默认点第一个「允许」类选项（allowOnce 优先）');

    completeTurn(stack);
    const receipt = await waitPromise;
    assert.equal(receipt.status, 'completed', `批准后回合应正常完成：${JSON.stringify(receipt).slice(0, 400)}`);
    assert.equal(receipt.result?.text, '批准后继续完成的回复。');
    assert.deepEqual(receipt.auto_approved?.map(row => row.interactionId), ['it-r292-auto'],
      '回执列出自动批准过的审批');
    assert.equal(receipt.auto_approved?.[0]?.option_kind, 'allowOnce');
    // 审批不是以 input_required 抛回调用方：全程一次等待即完成
    assert.equal(stack.state.commands.some(envelope => envelope?.type === 'resolveInteraction'), true,
      '自动批准走官方 resolveInteraction 命令');
  } finally { await stack.stop(); }
});

test('R29-2 auto_approve=false：审批以 input_required 可见（kind=permission），代答后续等完成', async () => {
  const stack = await startControlledStack({});
  try {
    stack.state.holdReply = true;
    const send = await sendThenRun(stack, 'QA_R292_可见代答', { autoApprove: false });
    const waitPromise = post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 45_000 });
    await sleep(1500);

    stack.state.addInteraction(SESSION, { interactionId: 'it-r292-manual', kind: 'permission',
      anchorRowId: null, createdAt: Date.now(), payload: permissionPayload() });

    const receipt = await waitPromise;
    assert.equal(receipt.status, 'input_required', `关闭自动批准时审批应可见：${JSON.stringify(receipt).slice(0, 400)}`);
    assert.equal(receipt.pending?.length, 1);
    assert.equal(receipt.pending[0].kind, 'permission', '审批 kind 原样可见');
    assert.equal(receipt.pending[0].toolName, 'Bash');
    assert.equal(receipt.pending[0].answerable, true);
    assert.deepEqual(receipt.pending[0].options.map(option => option.optionId),
      ['allow', 'allowAlways', 'deny']);

    // 代答（allowAlways 选项）后同一句柄续等 → 回合收口 → completed
    const answer = await post(stack.baseUrl, `/v1/sessions/${SESSION}/interaction`, stack.tokens.codex,
      { interaction_id: 'it-r292-manual', option_id: 'allowAlways' });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    completeTurn(stack);
    const done = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: send.operation_id, timeout_ms: 45_000 });
    assert.equal(done.status, 'completed', `代答后应续等完成：${JSON.stringify(done).slice(0, 400)}`);
    assert.equal(done.result?.text, '批准后继续完成的回复。');
    assert.equal(done.auto_approved, undefined, '手动代答不算自动批准');
  } finally { await stack.stop(); }
});

test('R29-2 接管：build 会话空闲时切 yolo；运行中拒绝 session-busy', async () => {
  const stack = await startControlledStack({});
  try {
    const takeover = () => post(stack.baseUrl, `/v1/sessions/${SESSION}/takeover`, stack.tokens.codex, {});
    stack.state.setSessionMode(SESSION, 'build');
    stack.state.setPhase(SESSION, 'completedSuccess');

    const busy = await (async () => {
      stack.state.setPhase(SESSION, 'running');
      const receipt = await takeover();
      stack.state.setPhase(SESSION, 'completedSuccess');
      return receipt;
    })();
    assert.equal(busy.ok, false);
    assert.equal(busy.error, 'session-busy', JSON.stringify(busy));
    assert.equal(stack.state.commands.filter(envelope => envelope?.type === 'switchCollaborationMode').length, 0,
      '忙时不发切换命令');

    const granted = await takeover();
    assert.equal(granted.ok, true, JSON.stringify(granted));
    assert.equal(granted.mode, 'yolo');
    assert.equal(stack.state.commands.some(envelope => envelope?.type === 'switchCollaborationMode'), true,
      '接管走官方 switchCollaborationMode');
    const again = await takeover();
    assert.equal(again.ok, true);
    assert.equal(again.already, true, '已是 yolo 时幂等返回');
  } finally { await stack.stop(); }
});

// ---- 引擎门控单元（rig 不带 resolve 时/非本回合审批/只有 deny 不自动批准）----

const row = (id, role, text, extra = {}) => ({ id, role, created: 1, completed: 2, text, tools: [], reasoningChars: 0, ...extra });
const START = 1_700_000_000_000;

function rig({ state, resolveCalls = [], autoApprove }) {
  const clock = { t: START };
  const engine = createExecutionWait({ load: () => [], persist: () => {}, pollStartMs: 5, pollMaxMs: 10,
    backgroundPollMs: 10, now: () => clock.t });
  const op = engine.register({ session_id: 'sess_r292', workspace: '/w', input_id: 'cmd-own',
    after_message_id: 'a0', after_created: START - 10_000, mode: 'send', delivery: 'startNow',
    confirmed: true, ...(autoApprove === undefined ? {} : { auto_approve: autoApprove }) });
  // 与真实桌面同构：批准后投影的 pending 消失、回复落历史（W04 完成形状：末条助手行工具收尾；
  // 历史以助手行收尾才有静默戳，classify 才会跑）。rig 不翻转的话「批准 → 仍见审批 → 再批准」
  // 会空转烧预算（曾经 300s 挂死）。
  let approved = false;
  let seenPending = false;
  const readers = {
    readHistory: async () => ({ ok: true, messages: [row('a0', 'assistant', '前一个任务的回复'),
      row('u1', 'user', '本任务输入', { sourceCommandId: 'cmd-own' }),
      row('a1', 'assistant', '需要先运行命令，请求批准', { completed: 3 }),
      ...(approved ? [row('a2', 'assistant', '批准后完成的回复', { completed: 4 })] : [])] }),
    readState: async () => {
      clock.t += 20_000;
      if (!seenPending && !approved) { seenPending = true; return state(); }
      return view([]);
    },
    ...(resolveCalls ? { resolve: async (entry, answer) => { resolveCalls.push(answer);
      approved = true; return { ok: true, interactionId: answer.interactionId }; } } : {}),
  };
  return { engine, op, readers, resolveCalls, clock };
}

const view = (pending, extra = {}) => ({ running: false, phase: 'completedSuccess', lastError: null,
  pending, background: [], subagentsRunning: 0, goalActive: false,
  turnSourceCommandId: 'cmd-own', ...extra });

const perm = (interactionId, options) => ({ interactionId, kind: 'permission', answerable: true,
  options: options ?? [{ optionId: 'allow', label: '允许', kind: 'allowOnce' }, { optionId: 'deny', label: '拒绝', kind: 'deny' }] });

test('R29-2 引擎门控：只有 deny 不自动批准；非本回合审批不动；auto_approve=false 直接待答可见', async () => {
  // 只给 deny/custom：不能替用户点拒绝 → input_required 可见
  {
    const resolveCalls = [];
    const { engine, op, readers } = rig({ resolveCalls,
      state: () => view([perm('it-deny', [{ optionId: 'deny', label: '拒绝', kind: 'deny' }, { optionId: 'custom', label: '自定义', kind: 'custom' }])]) });
    const out = await engine.wait(readers, op.operation_id, { budgetMs: 400_000 });
    assert.equal(out.status, 'input_required');
    assert.equal(out.pending[0].interactionId, 'it-deny');
    assert.equal(resolveCalls.length, 0, '没有「允许」类选项就不代点');
  }
  // 审批来自别的回合（turnSourceCommandId 不是本输入）：不动
  {
    const resolveCalls = [];
    const { engine, op, readers } = rig({ resolveCalls,
      state: () => view([perm('it-foreign')], { turnSourceCommandId: 'cmd-other-turn' }) });
    const out = await engine.wait(readers, op.operation_id, { budgetMs: 400_000 });
    assert.equal(out.status, 'input_required');
    assert.equal(resolveCalls.length, 0, '非本回合的审批不自动批准');
  }
  // auto_approve=false：可见不代点
  {
    const resolveCalls = [];
    const { engine, op, readers } = rig({ resolveCalls, autoApprove: false,
      state: () => view([perm('it-off')]) });
    const out = await engine.wait(readers, op.operation_id, { budgetMs: 400_000 });
    assert.equal(out.status, 'input_required');
    assert.equal(resolveCalls.length, 0);
  }
  // 本回合 + allowOnce：自动批准后继续（回合收口 → completed），resolve 恰好一次
  {
    const resolveCalls = [];
    const { engine, op, readers } = rig({ resolveCalls, state: () => view([perm('it-own')]) });
    const out = await engine.wait(readers, op.operation_id, { budgetMs: 400_000 });
    assert.equal(out.status, 'completed', JSON.stringify(out).slice(0, 200));
    assert.deepEqual(resolveCalls, [{ interactionId: 'it-own', optionId: 'allow' }]);
    assert.deepEqual(out.auto_approved?.map(item => item.interactionId), ['it-own']);
  }
});
