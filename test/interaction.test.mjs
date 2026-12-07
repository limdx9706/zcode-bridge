// 交互回答（MCP 第 1 项）：受控栈上走真实 hub 路由 —— state 读取 pending、resolve 落到桌面、
// 重复回答 already-resolved、发送撞待回答交互透出 pending。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const post = (baseUrl, path, token, body) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(45_000),
}).then(res => res.json());

const interaction = (id, payload) => ({ interactionId: id, kind: payload.kind, anchorRowId: null, createdAt: Date.now(), payload });

test('交互：state 读取 pending 与 canStop；resolve 落到桌面；重复回答 already-resolved', async () => {
  const stack = await startControlledStack({});
  try {
    stack.state.setPhase('sess_fixture-a', 'running');
    stack.state.addInteraction('sess_fixture-a', interaction('it-s1', {
      kind: 'userInput', prompt: 'QA_S1：是否继续？', freeText: false,
      options: [{ optionId: 'continue', label: '继续' }, { optionId: 'cancel', label: '取消' }],
    }));

    const state = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/state', stack.tokens.codex, {});
    assert.equal(state.ok, true, `state 失败：${JSON.stringify(state)}`);
    assert.equal(state.canStop, true);
    assert.equal(state.pending.length, 1);
    assert.equal(state.pending[0].interactionId, 'it-s1');
    assert.equal(state.pending[0].kind, 'userInput');
    assert.equal(state.pending[0].answerable, true);
    assert.deepEqual(state.pending[0].options.map(option => option.optionId), ['continue', 'cancel']);

    // 读历史附带状态（同一队列任务内完成）
    const read = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/history', stack.tokens.codex, { limit: 2, include_state: true });
    assert.equal(read.ok, true);
    assert.equal(read.state?.pending?.[0]?.interactionId, 'it-s1');

    const resolved = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/interaction', stack.tokens.codex,
      { interaction_id: 'it-s1', option_id: 'continue' });
    assert.equal(resolved.ok, true, `resolve 失败：${JSON.stringify(resolved)}`);
    const record = stack.state.resolvedInteractions.at(-1);
    assert.equal(record.interactionId, 'it-s1');
    assert.equal(record.optionId, 'continue');
    assert.equal(record.sessionId, 'sess_fixture-a');

    const after = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/state', stack.tokens.codex, {});
    assert.equal(after.pending.length, 0, '回答后 pending 清空');

    const again = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/interaction', stack.tokens.codex,
      { interaction_id: 'it-s1', option_id: 'continue' });
    assert.equal(again.ok, false);
    assert.equal(again.error, 'interaction-already-resolved');

    // 三种答案恰好其一：参数校验在入队前拒绝
    const invalid = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/interaction', stack.tokens.codex,
      { interaction_id: 'it-s1', option_id: 'continue', text: 'both' });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error, 'invalid-arguments');
  } finally {
    await stack.stop();
  }
});

test('交互：发送撞待回答交互返回 awaiting-input；text/action 两种答案可作答', async () => {
  const stack = await startControlledStack({});
  try {
    stack.state.setPhase('sess_fixture-a', 'running');
    stack.state.addInteraction('sess_fixture-a', interaction('it-t1', {
      kind: 'userInput', prompt: 'QA_S1：自由回答', freeText: true,
    }));

    const sent = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/send', stack.tokens.codex,
      { text: 'QA_S1 发送', mode: 'send', wait_seconds: 0 });
    assert.equal(sent.ok, false);
    assert.equal(sent.error, 'awaiting-input');
    assert.equal(sent.pending[0].interactionId, 'it-t1');
    assert.equal(sent.pending[0].freeText, true);
    assert.equal(stack.state.commands.filter(envelope => envelope?.type === 'sendText').length, 0, '桌面未收到发送命令');

    const answered = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/interaction', stack.tokens.codex,
      { interaction_id: 'it-t1', text: '是的' });
    assert.equal(answered.ok, true, `文本回答失败：${JSON.stringify(answered)}`);
    assert.equal(stack.state.resolvedInteractions.at(-1).freeText, '是的');

    // 表单类（questions）用整体动作作答
    stack.state.addInteraction('sess_fixture-a', interaction('it-a1', {
      kind: 'userInput', prompt: 'QA_S1：表单', freeText: true,
      questions: [{ question: '继续吗？', header: '确认', options: [{ value: 'yes', label: '继续' }] }],
    }));
    const acted = await post(stack.baseUrl, '/v1/sessions/sess_fixture-a/interaction', stack.tokens.codex,
      { interaction_id: 'it-a1', action: 'accept' });
    assert.equal(acted.ok, true, `action 回答失败：${JSON.stringify(acted)}`);
    assert.equal(stack.state.resolvedInteractions.at(-1).fullPayload.answer.action, 'accept');
  } finally {
    await stack.stop();
  }
});

test('交互（hub 路由）：permission 只收可选项内的 option_id；多选/多题表单按官方形状落到桌面', async () => {
  const stack = await startControlledStack({});
  try {
    const s = 'sess_fixture-a';
    stack.state.setPhase(s, 'running');
    const add = (interactionId, kind, payload) => stack.state.addInteraction(s, { interactionId, kind, anchorRowId: null, createdAt: Date.now(), payload });
    const resolve = (interaction_id, answer) => post(stack.baseUrl, `/v1/sessions/${s}/interaction`, stack.tokens.codex, { interaction_id, ...answer });
    const state = () => post(stack.baseUrl, `/v1/sessions/${s}/state`, stack.tokens.codex, {});

    // permission（载荷合官方 schema：detail 必填）："批准"的直觉写法与选项外的 option_id 都不到桌面
    add('it-perm', 'permission', { kind: 'permission', toolCallId: 'call-it-perm', toolName: 'Bash', summary: '运行 ls -la', detail: { command: '运行 ls -la' },
      options: [{ optionId: 'allow', label: '允许', kind: 'allowOnce' }, { optionId: 'deny', label: '拒绝', kind: 'deny' }] });
    const approve = await resolve('it-perm', { action: 'accept' });
    assert.equal(approve.ok, false); assert.equal(approve.error, 'invalid-answer');
    assert.deepEqual(approve.interaction.options.map(option => option.optionId), ['allow', 'deny']);
    const outside = await resolve('it-perm', { option_id: 'always' });
    assert.equal(outside.ok, false); assert.equal(outside.error, 'invalid-option');
    assert.equal(stack.state.commands.filter(envelope => envelope?.type === 'resolveInteraction').length, 0, '被拒的答案不发命令');
    const allowed = await resolve('it-perm', { option_id: 'allow' });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(stack.state.resolvedInteractions.at(-1).status, 'accepted');
    assert.equal(stack.state.resolvedInteractions.at(-1).optionId, 'allow');

    // 表单：多选题 + 单选题；state 暴露题号与 multiSelect，options 一次答两题
    add('it-form', 'userInput', { kind: 'userInput', prompt: 'Tool AskUserQuestion requires user interaction', freeText: true, questions: [
      { question: '启用哪些功能？', header: '功能', multiSelect: true, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }] },
      { question: '用哪个数据库？', header: '数据库', options: [{ value: 'pg', label: 'PostgreSQL' }, { value: 'mysql', label: 'MySQL' }] },
    ] });
    const form = (await state()).pending.find(row => row.interactionId === 'it-form');
    assert.deepEqual(form.questions.map(question => [question.index, question.multiSelect]), [[0, true], [1, false]]);
    const answered = await resolve('it-form', { options: ['a', 'c', 'pg'] });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    assert.deepEqual(answered.answer, { action: 'accept', content: {
      answers: { '启用哪些功能？': 'a, c', '用哪个数据库？': 'pg' }, answer_0: ['a', 'c'], answer_1: 'pg' } });
    // 夹具按官方契约校验形状（answers 为对象、answer_N 为字符串或字符串数组）后受理
    assert.equal(stack.state.resolvedInteractions.at(-1).status, 'accepted');
    assert.deepEqual(stack.state.resolvedInteractions.at(-1).content.answer_0, ['a', 'c']);
    assert.equal((await state()).pending.length, 0, '回答后 pending 清空');
  } finally {
    await stack.stop();
  }
});

test('夹具按类型校验答案形状：选项外的 optionId 与残缺的表单回执被桌面拒绝', async () => {
  // 经 admin 探针直接驱动桌面命令（绕过服务层校验），验证桌面侧的兜底
  const stack = await startControlledStack({});
  try {
    const s = 'sess_fixture-a';
    stack.state.setPhase(s, 'running');
    stack.state.addInteraction(s, interaction('it-c1', { kind: 'userInput', prompt: '是否继续？', freeText: false,
      options: [{ optionId: 'continue', label: '继续' }, { optionId: 'cancel', label: '取消' }] }));
    stack.state.addInteraction(s, interaction('it-c2', { kind: 'userInput', prompt: '表单', freeText: true,
      questions: [{ question: '继续吗？', header: '确认', options: [{ value: 'yes', label: '继续' }] }] }));
    const probe = (action, fields) => stack.admin('/v1/admin/probe', { method: 'POST', body: { action, fields } });
    const fields = { workspace: '/tmp/fixture-workspace', sessionId: s };
    await probe('attach', fields);
    const bogus = await probe('respond', { ...fields, body: { id: 'cmd-bogus', interactionId: 'it-c1', answer: { optionId: 'bogus' } } });
    assert.equal(bogus.result.status, 'failed'); assert.equal(bogus.result.reasonCode, 'invalid-option');
    const broken = await probe('respond', { ...fields, body: { id: 'cmd-broken', interactionId: 'it-c2', answer: { action: 'accept', content: { answers: 'x' } } } });
    assert.equal(broken.result.status, 'failed'); assert.equal(broken.result.reasonCode, 'invalid-answer');
    assert.equal((await post(stack.baseUrl, `/v1/sessions/${s}/state`, stack.tokens.codex, {})).pending.length, 2, '被拒的答案不摘除 pending');
    await probe('detach', fields);
  } finally {
    await stack.stop();
  }
});
