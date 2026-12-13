// 调度并发形态（0.5.0）：页面 RPC（concurrent）不再排单执行位；独占任务（CLI / MCP 临界区）语义不变。
// 背景见 hub/upstream.mjs 文件头——0.4.x 把页面几十个并发 RPC 串行化，是页面"列表 / 会话 / 发送都慢"的主因。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Upstream, PRIORITY, DEFAULT_RPC_CONCURRENCY } from '../hub/upstream.mjs';

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function makeUpstream(options = {}) {
  const up = new Upstream({ jwt: 'x', link: 'y', ...options });
  up.connect = async () => ({ marker: 'env' });
  return up;
}
const page = { concurrent: true, label: 'zcode-agent.x' };

test('页面 RPC 并发派发：20 个各 60ms 的 RPC 总耗时≈单个，而不是 20 倍；排队等待≈0', async () => {
  const up = makeUpstream();
  const startedAt = Date.now();
  let inFlight = 0;
  let maxInFlight = 0;
  const jobs = Array.from({ length: 20 }, (_, index) => up.call(PRIORITY.PHONE, async () => {
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    await sleep(60);
    inFlight -= 1;
    return index;
  }, { ...page, label: `channel-${index % 3}.call` }));
  const results = await Promise.all(jobs);
  const total = Date.now() - startedAt;
  assert.deepEqual(results, Array.from({ length: 20 }, (_, index) => index));
  assert.ok(maxInFlight >= 10, `应在途并发执行（峰值并发 ${maxInFlight}；串行是 1）`);
  assert.ok(total < 20 * 60, `总耗时应明显低于串行（实际 ${total}ms；串行会是 ~1200ms）`);
  const { timing, running } = up.queueStats();
  assert.equal(running, 0);
  assert.equal(timing.concurrent.n, 20);
  assert.ok(timing.concurrent.wait.max <= 5, `并发任务的排队等待应≈0（实际最大 ${timing.concurrent.wait.max}ms；串行会排到数百 ms）`);
  assert.equal(timing.concurrent.failures, 0);
  assert.ok(timing.recent.every(entry => entry.concurrent && typeof entry.label === 'string'), '采样带形态与标签');
});

test('独占任务严格互斥；与执行中的独占任务不互斥；排在未开始的独占任务之后的页面 RPC 等它开始', async () => {
  const up = makeUpstream();
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  // 只有执行中的独占任务：页面 RPC 立即执行
  const first = up.call(PRIORITY.CODEX, async () => { order.push('excl-1:start'); await gate; order.push('excl-1:end'); });
  await tick(20);
  const pageA = up.call(PRIORITY.PHONE, async () => { order.push('page-a'); }, page);
  await tick(20);
  assert.deepEqual(order, ['excl-1:start', 'page-a'], '执行中的独占任务不阻塞页面 RPC');
  // 又来一个独占任务：它必须等 excl-1；排在它后面的页面 RPC 等它开始（后到的页面 RPC 不延长它的等待）
  const second = up.call(PRIORITY.CODEX, async () => { order.push('excl-2:start'); await sleep(30); order.push('excl-2:end'); });
  const pageB = [1, 2].map(n => up.call(PRIORITY.PHONE, async () => { order.push(`page-b${n}`); }, page));
  await tick(20);
  assert.ok(!order.includes('excl-2:start'), '独占任务持有时，另一个独占任务不得开始');
  assert.ok(!order.some(item => item.startsWith('page-b')), '排在未开始的独占任务之后的页面 RPC 等它开始');
  release();
  await Promise.all([first, pageA, second, ...pageB]);
  assert.ok(order.indexOf('excl-1:end') < order.indexOf('excl-2:start'), '独占任务严格先后');
  assert.ok(order.indexOf('excl-2:start') < order.indexOf('page-b1'), '独占任务一开始，页面 RPC 即可并行');
  const { timing } = up.queueStats();
  assert.equal(timing.exclusive.n, 2);
  assert.equal(timing.concurrent.n, 3);
});

test('独占任务等在途的页面 RPC 让出，但最多等到宽限到期（页面 RPC 卡死也不拖住 CLI / MCP）', async () => {
  const up = makeUpstream({ exclusiveGraceMs: 80 });
  let slowStarted;
  const slowStartedP = new Promise(resolve => { slowStarted = resolve; });
  const slow = up.call(PRIORITY.PHONE, async () => { slowStarted(); await sleep(600); }, { concurrent: true, label: 'slow.rpc' });
  await slowStartedP;
  const startedAt = Date.now();
  const cli = up.call(PRIORITY.CODEX, async () => 'cli-done');
  await tick(10);
  // 宽限未到：独占任务在等
  assert.equal(up.queueStats().runningExclusive, 0);
  const result = await cli;
  const waited = Date.now() - startedAt;
  assert.equal(result, 'cli-done');
  assert.ok(waited >= 70 && waited < 500, `宽限到期后照常开始（实际等待 ${waited}ms）`);
  await slow;
});

test('在途并发上限：超出的页面 RPC 排队，前面的完成即派发；Codex 任务到来时排在页面任务之前', async () => {
  const up = makeUpstream({ maxConcurrent: 2 });
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const a = up.call(PRIORITY.PHONE, async () => { order.push('a'); await gate; }, page);
  const b = up.call(PRIORITY.PHONE, async () => { order.push('b'); await gate; }, page);
  const c = up.call(PRIORITY.PHONE, async () => { order.push('c'); }, page);
  const codex = up.call(PRIORITY.CODEX, async () => { order.push('codex'); });
  await tick(20);
  assert.deepEqual(order, ['a', 'b'], '在途上限 2：c 与 codex 在队列里');
  assert.equal(up.queueStats().queued, 2);
  assert.equal(up.queueStats().runningConcurrent, 2);
  release();
  await Promise.all([a, b, c, codex]);
  assert.equal(order[2], 'codex', '优先级高的独占任务先于排队中的页面任务派发');
  assert.equal(up.queueStats().queued, 0);
});

test('连接级失败（auth-required）：在途与排队的并发任务全部被拒，不残留', async () => {
  const up = makeUpstream();
  up.connect = async () => { throw Object.assign(new Error('auth-required'), { code: 'auth-required' }); };
  const pageJobs = Array.from({ length: 5 }, () => up.call(PRIORITY.PHONE, async () => 'unreachable', page));
  const cli = up.call(PRIORITY.CODEX, async () => 'unreachable');
  const settled = await Promise.allSettled([...pageJobs, cli]);
  assert.ok(settled.every(row => row.status === 'rejected' && row.reason?.code === 'auth-required'), '全部按连接级失败拒绝');
  assert.equal(up.queueStats().queued, 0);
  assert.equal(up.queueStats().running, 0);
});

test('默认值：在途并发上限 32、宽限 2s；重入调用仍内联（不计入采样）', async () => {
  const up = makeUpstream();
  assert.equal(up.maxConcurrent, DEFAULT_RPC_CONCURRENCY);
  assert.equal(up.exclusiveGraceMs, 2_000);
  let inline = 0;
  await up.call(PRIORITY.CODEX, async environment => {
    await up.call(PRIORITY.PHONE, async env => { assert.equal(env, environment); inline += 1; }, page);
    await up.call(PRIORITY.PHONE, async () => { inline += 1; });
  });
  assert.equal(inline, 2);
  const { timing } = up.queueStats();
  assert.equal(timing.window, 1, '只采样入队的任务（内联调用属于外层工作单元）');
});
