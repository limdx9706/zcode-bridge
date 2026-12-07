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
