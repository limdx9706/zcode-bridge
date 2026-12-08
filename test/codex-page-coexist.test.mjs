// OBS-04：Codex 数据层订阅与手机页面的托管订阅在同一上游连接上并存。
// 官方桌面 zcodeAgentConnectionScope.remember()：同一条连接上同 kind\0workspace\0topic 只保留最新一条订阅
// （新订阅把旧的从 owned 删掉——旧订阅不再收帧，resync 回 fault.subscription.notOwned）。
// hub 只有一条上游连接，所以 Codex 的订阅必须与页面共用同一条托管订阅（broker 合并），不能各订各的。
import test from 'node:test';
import assert from 'node:assert/strict';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { openPageAgent } from './helpers/page-agent.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const post = (stack, path, body) => fetch(stack.baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${stack.tokens.codex}`, 'content-type': 'application/json' },
  body: JSON.stringify(body ?? {}),
  signal: AbortSignal.timeout(30_000),
}).then(r => r.json());
/** 官方页面传输层只认自己订阅 id 的帧（barrier 按订阅绑定；别的订阅的帧一律丢弃）——这里按同一规则计数。 */
const framesOf = (frames, subscriptionId) => frames.filter(frame => frame.subscriptionId === subscriptionId).length;

/** 页面订阅夹具会话甲并挂上帧监听；返回 { page, sessionId, frames }。 */
async function pageWatchingSession(stack) {
  const page = await openPageAgent(stack);
  const sessionId = 'sess_fixture-a';
  const frames = [];
  page.agent.onDynamicConversationFrame({ workspacePath: page.workspacePath })(frame => frames.push(frame));
  await page.agent.helloConversationV4({});
  await page.agent.initializeConversationV4({ clientId: 'page-agent-under-test' });
  const ack = await page.agent.subscribeConversationV4({ workspacePath: page.workspacePath, sessionId });
  await sleep(300); // 首订快照帧落定
  return { page, sessionId, pageSubscriptionId: ack.ack.subscriptionId, frames };
}

test('OBS-04：页面打开某会话期间 Codex 读同一会话——页面订阅不被顶掉、帧不断流、恢复不被拒', async () => {
  const stack = await startControlledStack({});
  const state = stack.devices[0].state;
  let page;
  try {
    const watching = await pageWatchingSession(stack);
    page = watching.page;
    const { sessionId, pageSubscriptionId, frames } = watching;
    assert.ok(framesOf(frames, pageSubscriptionId) > 0, '前提：页面已收到首订快照帧');

    // Codex 读同一会话（attach → 数据层订阅 → detail → detach）
    const read = await post(stack, `/v1/sessions/${sessionId}/state`);
    assert.equal(read.ok, true, `Codex 读取成功：${JSON.stringify(read).slice(0, 200)}`);
    assert.equal((state.replacedSubscriptions ?? []).length, 0,
      `同一主题不应出现第二条上游订阅（被顶掉：${JSON.stringify(state.replacedSubscriptions)}）`);
    assert.equal(state.subscriptionIdBySession[sessionId]?.size, 1, '该会话只有一条上游订阅，页面与 Codex 共用');

    // 页面仍持续收帧
    const before = framesOf(frames, pageSubscriptionId);
    assert.equal(state.emitConversation(sessionId, { kind: 'delta', text: 'codex 读过之后' }), true);
    await sleep(300);
    assert.ok(framesOf(frames, pageSubscriptionId) > before, 'Codex 订阅同一会话后页面仍应收到实时帧');

    // 页面恢复（resync）不被拒：订阅仍归这条连接所有；恢复快照送达页面
    // （桌面在回 resync 应答之前就已发出快照帧，所以基准值取在调用之前）
    const recovered = framesOf(frames, pageSubscriptionId);
    await page.agent.resyncConversationV4({ workspacePath: page.workspacePath, subscriptionId: pageSubscriptionId });
    await sleep(300);
    assert.ok(framesOf(frames, pageSubscriptionId) > recovered, '恢复快照送达页面');
  } finally {
    page?.close();
    await stack.stop();
  }
});

test('OBS-04：先有 Codex 订阅、页面后到——页面加入同一条托管订阅，Codex 侧不被顶掉', async () => {
  const stack = await startControlledStack({});
  const state = stack.devices[0].state;
  let page;
  try {
    const first = await post(stack, '/v1/sessions/sess_fixture-a/state');
    assert.equal(first.ok, true);
    const watching = await pageWatchingSession(stack);
    page = watching.page;
    assert.equal((state.replacedSubscriptions ?? []).length, 0,
      `页面后到不应另起一条上游订阅（被顶掉：${JSON.stringify(state.replacedSubscriptions)}）`);
    // Codex 再读同一会话照常成功
    const second = await post(stack, '/v1/sessions/sess_fixture-a/state');
    assert.equal(second.ok, true);
    assert.equal((state.replacedSubscriptions ?? []).length, 0);
  } finally {
    page?.close();
    await stack.stop();
  }
});
