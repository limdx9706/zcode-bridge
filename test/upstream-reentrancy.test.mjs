// 队列重入回归（DEF-011）：任务内再 call() 同一队列曾自锁——
// 外层任务占据执行槽（draining=true）后向同队列入队并等待，#drain 因 draining 直接返回，
// 外层等内层、内层等外层让出槽位。Codex CLI/MCP 的 send/create（callFor 包住外层，
// broker.sendCommand 内层再 enqueue）因此全部挂死到单任务超时，且超时后内层命令才迟到送达。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Upstream, PRIORITY } from '../hub/upstream.mjs';

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));

function makeUpstream({ taskTimeoutMs = 400 } = {}) {
  const up = new Upstream({ jwt: 'x', link: 'y' });
  up.taskTimeoutMs = taskTimeoutMs;
  const fakeEnvironment = { marker: 'env' };
  up.connect = async () => fakeEnvironment;
  return up;
}

test('R21 单任务上限可按任务下发：卡住的读取按自身上限释放执行位，不占到默认上限', async () => {
  const up = makeUpstream({ taskTimeoutMs: 5000 });
  const startedAt = Date.now();
  const stuck = up.call(PRIORITY.CODEX, () => new Promise(() => {}), { timeoutMs: 80 });
  await assert.rejects(stuck, error => error?.code === 'upstream-task-timeout');
  assert.ok(Date.now() - startedAt < 1000, `按任务上限 80ms 收口（实际 ${Date.now() - startedAt}ms）`);
  const next = await up.call(PRIORITY.CODEX, async () => 'released');
  assert.equal(next, 'released', '执行位已释放，后续任务正常派发');
  assert.equal(up.queueStats().running, 0);
  // 超过默认上限的任务上限被夹到 taskTimeoutMs
  const clamped = up.call(PRIORITY.CODEX, () => new Promise(() => {}), { timeoutMs: 60_000 });
  await assert.rejects(clamped, error => error?.code === 'upstream-task-timeout');
  assert.ok(Date.now() - startedAt >= 5000 && Date.now() - startedAt < 7000, '按默认上限 5s 收口');
});

test('重入：任务内再 call() 同一队列必须内联完成，不自锁、不残留队列', async () => {
  const up = makeUpstream();
  const order = [];
  const outer = up.call(PRIORITY.CODEX, async environment => {
    order.push('outer-start');
    // 模拟 callFor(外层) → broker.sendCommand → enqueue(submit) 的嵌套形状
    const inner = await up.call(PRIORITY.PHONE, async env => {
      order.push('inner');
      assert.equal(env, environment, '内联执行复用同一 environment（同一代连接）');
      return 'ack';
    });
    order.push('outer-end:' + inner);
    return inner;
  });
  const result = await Promise.race([
    outer,
    tick(250).then(() => 'HUNG'),
  ]);
  assert.notEqual(result, 'HUNG', '外层任务在内层完成前不得挂起（重入自锁）');
  assert.equal(result, 'ack');
  assert.deepEqual(order, ['outer-start', 'inner', 'outer-end:ack']);
  await tick(20);
  assert.equal(up.queueStats().queued, 0, '队列无残留');
  assert.equal(up.queueStats().draining, false, '执行槽已释放');
});

test('重入内联不降级：Codex 外层内的嵌套调用不被无关手机任务插队，也不排在其他任务之后', async () => {
  const up = makeUpstream();
  const order = [];
  let release;
  const gate = new Promise(r => { release = r; });
  const outer = up.call(PRIORITY.CODEX, async () => {
    order.push('codex-outer-start');
    await gate;
    await up.call(PRIORITY.PHONE, async () => { order.push('codex-nested'); });
    order.push('codex-outer-end');
  });
  await tick(20);
  const phone = up.call(PRIORITY.PHONE, async () => { order.push('phone'); });
  await tick(20);
  release();
  await Promise.all([outer, phone]);
  assert.deepEqual(order, ['codex-outer-start', 'codex-nested', 'codex-outer-end', 'phone'],
    '嵌套调用属于外层 Codex 工作单元：先于等待中的手机任务完成');
});

test('父任务超时后的嵌套调用被拒绝：不得在调用方已收到失败后迟到投递', async () => {
  const up = makeUpstream({ taskTimeoutMs: 60 });
  let delivered = false;
  const outer = up.call(PRIORITY.CODEX, async () => {
    await tick(150); // 超过单任务上限
    // 外层已被告知超时；此后到达的"提交"不得再执行
    await up.call(PRIORITY.PHONE, async () => { delivered = true; });
    return 'unreachable';
  });
  await assert.rejects(outer, error => error?.code === 'upstream-task-timeout');
  assert.equal(delivered, false, '超时后的嵌套提交不得执行');
  // 观察窗必须跨过嵌套调用真正发生的时刻（150ms），否则断言空过
  await tick(250);
  assert.equal(delivered, false, '之后也不会被 drain 捡起迟到执行');
  // 队列仍然可用
  const after = await up.call(PRIORITY.PHONE, async () => 'recovered');
  assert.equal(after, 'recovered');
  assert.equal(up.queueStats().queued, 0);
});

test('父任务结束后的游离 continuation 再 call()：走正常队列，不丢不拒', async () => {
  const up = makeUpstream();
  let release;
  const gate = new Promise(r => { release = r; });
  let detachedResult = null;
  let detachedError = null;
  up.call(PRIORITY.CODEX, async () => {
    // 未 await 的游离分支：外层结束后才到达
    void (async () => {
      await gate;
      try { detachedResult = await up.call(PRIORITY.PHONE, async () => 'detached-ok'); }
      catch (error) { detachedError = error; }
    })();
    return 'outer-done';
  }).catch(() => {});
  await tick(20);
  assert.equal(up.queueStats().draining, false, '外层已结束，执行槽已释放');
  release();
  await tick(40);
  assert.equal(detachedError, null);
  assert.equal(detachedResult, 'detached-ok');
  assert.equal(up.queueStats().queued, 0);
});
