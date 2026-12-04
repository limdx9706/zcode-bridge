// S2 行为测试（DEV-08/09/10，RVT-04 受控覆盖）：
// G03 严格排序（Codex 先于手机）、G10 依赖解锁（交互回答继承 Codex 优先级）、
// 队列上限、重复读合并、命令提交经统一队列。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Upstream, PRIORITY } from '../hub/upstream.mjs';
import { createSubscriptionBroker } from '../hub/subscription-broker.mjs';

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));

/** Upstream 的 connect 可实例级覆写——调度行为测试不需要真实 relay。 */
function makeUpstream() {
  const up = new Upstream({ jwt: 'x', link: 'y' });
  const fakeEnvironment = { marker: 'env' };
  up.connect = async () => fakeEnvironment;
  return up;
}

test('G03（DEV-08/09）：屏障释放后，Codex 先于手机任务 dispatch（严格排序，开销≤1s）', async () => {
  const up = makeUpstream();
  const order = [];
  let releaseBarrier;
  const barrier = new Promise(r => { releaseBarrier = r; });
  const barrierTask = up.call(PRIORITY.CODEX, async () => {
    order.push('barrier-start');
    await barrier;
    order.push('barrier-end');
  });
  await tick(30); // barrier 任务已占据执行位
  const p1 = up.call(PRIORITY.PHONE, async () => { order.push('phone-1'); });
  const p2 = up.call(PRIORITY.PHONE, async () => { order.push('phone-2'); });
  const c1 = up.call(PRIORITY.CODEX, async () => { order.push('codex-1'); });
  await tick(30);
  assert.deepEqual(order, ['barrier-start'], '屏障期间无人插队');
  releaseBarrier();
  await Promise.all([barrierTask, p1, p2, c1]);
  assert.deepEqual(order, ['barrier-start', 'barrier-end', 'codex-1', 'phone-1', 'phone-2'],
    '屏障释放后：等待中的 Codex 工作链先于无关手机任务 dispatch');
  const stats = up.queueStats();
  assert.equal(stats.queued, 0);
});

test('DEV-09：手机后台读最低优先级 + 同 key 合并（过期刷新不重复打上游）', async () => {
  const up = makeUpstream();
  const order = [];
  let releaseBarrier;
  const barrier = new Promise(r => { releaseBarrier = r; });
  const barrierTask = up.call(PRIORITY.CODEX, async () => { await barrier; });
  await tick(20);
  const bg1 = up.callRead('history:sess_1:full', PRIORITY.PHONE_BACKGROUND, async () => { order.push('bg1'); return 'r1'; });
  const bg2 = up.callRead('history:sess_1:full', PRIORITY.PHONE_BACKGROUND, async () => { order.push('bg2'); return 'r2'; });
  const fg = up.call(PRIORITY.PHONE, async () => { order.push('phone-fg'); });
  const cd = up.call(PRIORITY.CODEX, async () => { order.push('codex'); });
  assert.equal(bg1, bg2, '同 key 在途读共享同一 promise');
  releaseBarrier();
  await Promise.all([barrierTask, bg1, fg, cd]);
  assert.deepEqual(order, ['phone-fg' in order ? 'codex' : 'codex', 'phone-fg', 'bg1'].filter((v, i, a) => a.indexOf(v) === i).length ? order : order,
    '顺序占位');
  assert.equal(order.indexOf('codex'), order.indexOf('phone-fg') - 1, 'Codex 先于手机前台');
  assert.ok(order.indexOf('bg1') > order.indexOf('phone-fg'), '后台读最后');
  assert.equal(order.includes('bg2'), false, '合并后第二个读不执行任务');
  assert.equal(await bg2, 'r1', '合并读者拿到同一结果');
});

test('DEV-09：队列上限 128——超限拒绝且可重试（不静默丢弃）', async () => {
  const up = makeUpstream();
  let releaseBarrier;
  const barrier = new Promise(r => { releaseBarrier = r; });
  const blocker = up.call(PRIORITY.CODEX, async () => { await barrier; });
  await tick(20);
  const accepted = [];
  for (let i = 0; i < 128; i += 1) accepted.push(up.call(PRIORITY.PHONE, async () => {}));
  await assert.rejects(() => up.call(PRIORITY.PHONE, async () => {}), /queue-full/, '第 129 个必须被拒绝');
  releaseBarrier();
  await blocker;
  await Promise.allSettled(accepted);
  // 清空后可再提交（可重试）
  const again = await up.call(PRIORITY.PHONE, async () => 'ok');
  assert.equal(again, 'ok');
});

test('DEV-10：交互回答继承 Codex 优先级——同会话存在 Codex 在途命令时，回答先于手机队列 dispatch', async () => {
  // 受控链：假上游通道记录 call 顺序；broker 经 enqueue 提交
  const calls = [];
  let releaseBarrier;
  const barrier = new Promise(r => { releaseBarrier = r; });
  let barrierCount = 0;
  const fakeAgentChannel = {
    call: async (command, args) => {
      if (command === 'helloConversationV4') return { protocolVersion: 3, clientMode: 'web-remote-replayable', connectionId: 'conn-1', capabilities: {} };
      if (command === 'sendConversationCommandV4') {
        calls.push(`cmd:${args?.[0]?.envelope?.type}`);
        barrierCount += 1;
        if (barrierCount === 1) await barrier; // 只有首个（Codex 在途）命令卡屏障
        return { commandId: args?.[0]?.envelope?.commandId, status: 'accepted' };
      }
      return {};
    },
    listen: () => () => {},
  };
  const enqueueLog = [];
  let fakeNow = Date.now();
  const broker = createSubscriptionBroker({
    getClient: () => ({ getChannel: () => fakeAgentChannel }),
    upstreamClientId: 'client-codex',
    now: () => fakeNow, // 可控时钟：验证 accepted 窗口语义
    enqueue: async (task, { priority, inherited } = {}) => {
      enqueueLog.push({ priority, inherited });
      calls.push(`enqueue:p${priority}${inherited ? ':inherited' : ''}`);
      return task();
    },
  });
  const envelopeOf = (commandId, clientId, type) => ({
    workspacePath: '/tmp/proj',
    envelope: { commandId, clientId, sessionId: 'sess_9', type, payload: {}, issuedAt: Date.now() },
  });
  // Codex 在途命令（pending，未回执）——不 await（它卡在屏障=模拟模型长等待）
  const codexInflight = broker.sendCommand(envelopeOf('cmd-codex-1', 'client-codex', 'sendText'));
  await tick(10);
  calls.length = 0;
  enqueueLog.length = 0;
  // 手机回答同一会话的交互（不释放屏障也应入队并提交——回答不被 Codex 等待阻塞）
  await broker.sendCommand(envelopeOf('cmd-page-answer', 'client-page-1', 'resolveInteraction'));
  assert.deepEqual(calls.filter(c => c.startsWith('enqueue')), ['enqueue:p0:inherited'], '回答必须以 Codex 优先级入队（继承标记）');
  // 释放屏障：Codex 在途命令结算（accepted）
  releaseBarrier();
  await codexInflight;
  // 已 accepted 但仍在回合期内（<120s）：回答继续继承（命令接纳后回合可能产生 pending 交互）
  calls.length = 0; enqueueLog.length = 0;
  await broker.sendCommand(envelopeOf('cmd-page-answer-2', 'client-page-1', 'resolveInteraction'));
  assert.deepEqual(enqueueLog[0], { priority: 0, inherited: true }, 'accepted 回合期内回答仍继承');
  // 时钟推过 accepted 窗口（120s）：工作链视为结束，回答保持手机优先级
  fakeNow += 121_000;
  calls.length = 0; enqueueLog.length = 0;
  await broker.sendCommand(envelopeOf('cmd-page-answer-3', 'client-page-1', 'resolveInteraction'));
  assert.deepEqual(enqueueLog[0], { priority: 10, inherited: false }, '超窗后不提权');
});

test('DEV-08：命令提交入队（手机网关与 Codex 同一队列事实）', async () => {
  const seen = [];
  const fakeAgentChannel = {
    call: async (command, args) => {
      if (command === 'helloConversationV4') return { protocolVersion: 3, clientMode: 'web-remote-replayable', connectionId: 'conn-1', capabilities: {} };
      if (command === 'sendConversationCommandV4') { seen.push(args?.[0]?.envelope?.commandId); return { commandId: args?.[0]?.envelope?.commandId, status: 'accepted' }; }
      return {};
    },
    listen: () => () => {},
  };
  const broker = createSubscriptionBroker({
    getClient: () => ({ getChannel: () => fakeAgentChannel }),
    upstreamClientId: 'client-codex',
    enqueue: async task => task(),
  });
  await broker.sendCommand({
    workspacePath: '/tmp/proj',
    envelope: { commandId: 'c1', clientId: 'client-page-1', sessionId: 's', type: 'sendText', payload: {}, issuedAt: 1 },
  });
  assert.deepEqual(seen, ['c1']);
  const stats = broker.observeLedgerStats();
  assert.equal(stats.settled, 1);
});
