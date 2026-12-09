// R16：hub 长等待分片续等——HTTP 长连接 ~5 分钟被代理/NAT 回收（实测 Shadowrocket 300s），
// bridge 侧把调用方预算切成 ≤ ZCODE_WAIT_SLICE_MS 的分片循环 /v1/operations/wait，对调用方透明。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createBridge } from '../lib/bridge.mjs';

const OP = 'op_' + 'a'.repeat(24);
const config = (url, token) => ({
  loadHub: () => ({ url }), loadCodexToken: () => token,
  loadAuth: () => ({ jwt: 'fixture-jwt', expiresAt: Date.now() + 60000 }), loadLink: () => 'fixture-link',
  authSummary: () => ({ loggedIn: true }),
});
async function hub(t, handle) {
  const server = http.createServer(handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
const working = elapsed => ({ ok: true, structured: true, status: 'working', wait_timed_out: true,
  elapsed_ms: elapsed, operation: { operation_id: OP, session_id: 'sess_r16' },
  message: '等待预算耗尽，执行仍在进行；用同一 operation_id 继续等待（不要重新发送任务）' });
const completed = elapsed => ({ ok: true, structured: true, status: 'completed', wait_timed_out: false,
  elapsed_ms: elapsed, operation: { operation_id: OP, session_id: 'sess_r16' },
  result: { id: 'a1', role: 'assistant', text: 'R16 分片后的结果', truncated: false, totalChars: 12, toolCalls: 0 } });

test('R21 短预算：hub 不回包时整个 wait 在预算+宽限内返回（1s 预算不得等满 21s）', async t => {
  // hub 收到请求后挂起不响应：fetch 只能靠超时收口
  const url = await hub(t, () => {});
  const bridge = createBridge({ env: {}, config: config(url, 'fixture-token'),
    connect: () => { throw Error('direct forbidden'); } });
  const startedAt = Date.now();
  const out = await bridge.call('zcode_wait', { operation_id: OP, timeout_ms: 1000 });
  const elapsed = Date.now() - startedAt;
  bridge.close();
  assert.ok(elapsed < 7000, `1s 预算 + 3s 宽限内应返回（实际 ${elapsed}ms）`);
  assert.ok(out.status === 'working' || out.status === 'unknown', `回执形状：${JSON.stringify(out).slice(0, 200)}`);
  assert.equal(out.ok, true);
});

test('R16 分片续等：两次 working+timed_out 后 completed → bridge 返回 completed，每片 timeout_ms ≤ slice', async t => {
  const chunks = [];
  const url = await hub(t, (req, res) => {
    const parts = []; req.on('data', c => parts.push(c));
    req.on('end', () => {
      chunks.push(JSON.parse(Buffer.concat(parts).toString('utf8')));
      const n = chunks.length;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(n < 3 ? working(n * 50) : completed(150)));
    });
  });
  const bridge = createBridge({ env: { ZCODE_WAIT_SLICE_MS: '50' }, config: config(url, 'fixture-token'),
    connect: () => { throw Error('direct forbidden'); } });
  const out = await bridge.call('zcode_wait', { operation_id: OP, timeout_ms: 60000 });
  assert.equal(out.status, 'completed', `分片循环应拿到终态：${JSON.stringify(out).slice(0, 200)}`);
  assert.equal(out.result.text, 'R16 分片后的结果');
  assert.equal(out.wait_timed_out, false);
  assert.equal(chunks.length, 3, `三个分片请求：${chunks.length}`);
  // 每片 timeout_ms ≤ 240000（R16-1），env 收紧后片预算 == slice
  assert.ok(chunks.every(c => Number.isInteger(c.timeout_ms) && c.timeout_ms > 0 && c.timeout_ms <= 240000),
    JSON.stringify(chunks.map(c => c.timeout_ms)));
  assert.ok(chunks.every(c => c.timeout_ms <= 50), `片预算 = min(剩余, slice=50)：${chunks.map(c => c.timeout_ms)}`);
  bridge.close();
});

test('R16 网络错误重试：fetch failed 两次后成功 → 正常返回；连续 3 次失败才报 upstream-unreachable', async t => {
  let fails = 0;
  const url = await hub(t, (req, res) => {
    fails += 1;
    if (fails <= 2) { req.socket.destroy(); return; } // 模拟代理掐断（fetch failed）
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(completed(300)));
  });
  const bridge = createBridge({ env: { ZCODE_WAIT_SLICE_MS: '50' }, config: config(url, 'fixture-token'),
    connect: () => { throw Error('direct forbidden'); } });
  const out = await bridge.call('zcode_wait', { operation_id: OP, timeout_ms: 60000 });
  assert.equal(out.status, 'completed', `网络错误应在总预算内重试下一片：${JSON.stringify(out).slice(0, 200)}`);
  assert.equal(out.wait_timed_out, false);
  assert.equal(fails, 3);

  // 三连失败：unknown + upstream-unreachable（同句柄续等语义）
  const url2 = await hub(t, (req, res) => { req.socket.destroy(); });
  const bridge2 = createBridge({ env: { ZCODE_WAIT_SLICE_MS: '50' }, config: config(url2, 'fixture-token'),
    connect: () => { throw Error('direct forbidden'); } });
  const out2 = await bridge2.call('zcode_wait', { operation_id: OP, timeout_ms: 60000 });
  assert.equal(out2.ok, true);
  assert.equal(out2.status, 'unknown');
  assert.equal(out2.error, 'upstream-unreachable');
  assert.match(out2.message, /续等/);
  bridge.close(); bridge2.close();
});

test('R16 预算耗尽：跨片累计 elapsed_ms，wait_timed_out 只在总预算耗尽时为 true', async t => {
  const url = await hub(t, (req, res) => {
    req.on('data', () => {});
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(working(50))); });
  });
  const bridge = createBridge({ env: { ZCODE_WAIT_SLICE_MS: '50' }, config: config(url, 'fixture-token'),
    connect: () => { throw Error('direct forbidden'); } });
  const startedAt = Date.now();
  const out = await bridge.call('zcode_wait', { operation_id: OP, timeout_ms: 300 });
  const wall = Date.now() - startedAt;
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, true, '只在调用方总预算耗尽时为 true');
  assert.equal(out.wait_budget_ms, 300, 'wait_budget_ms 回显调用方总预算');
  assert.ok(out.elapsed_ms >= 300 && out.elapsed_ms <= wall + 50,
    `跨片累计 elapsed_ms≈墙钟（${out.elapsed_ms} vs ${wall}）`);
  assert.match(out.message, /继续等待/);
  bridge.close();
});

test('R16 abort 贯穿分片循环：桥关闭（MCP EOF）后立即返回 aborted，不继续分片', async t => {
  const url = await hub(t, (req, res) => {
    req.on('data', () => {});
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(working(50))); });
  });
  const bridge = createBridge({ env: { ZCODE_WAIT_SLICE_MS: '50' }, config: config(url, 'fixture-token'),
    connect: () => { throw Error('direct forbidden'); } });
  const pending = bridge.call('zcode_wait', { operation_id: OP, timeout_ms: 60000 });
  await new Promise(resolve => setTimeout(resolve, 120)); // 让第一片跑起来
  bridge.close(); // MCP EOF / 桥关闭
  const out = await pending;
  assert.equal(out.aborted, true, `abort 应立即返回：${JSON.stringify(out).slice(0, 200)}`);
  assert.equal(out.status, 'working');
  assert.equal(out.wait_timed_out, false);
  assert.match(out.message, /可同句柄续等/);
});

// R18-3/j：checkpoint / stalled 两类提前返回立即透传给调用方，不进入下一片
test('R18-3/j：hub 返回 checkpoint / stalled → bridge 立即原样返回（单次请求，不分片续等）', async t => {
  const checkpoint = { ok: true, structured: true, status: 'working', checkpoint: 'background-running',
    waiting_on: 'background', wait_timed_out: false, elapsed_ms: 40,
    background: [{ kind: 'bash', title: 'npm run dev &', status: 'running', running_ms: 40 }],
    operation: { operation_id: OP, session_id: 'sess_r16' },
    message: '后台任务仍在运行，任务未完成；用同一 operation_id 继续等待' };
  const stalled = { ok: true, structured: true, status: 'stalled', stall_reason: 'background-result-unconsumed',
    waiting_on: 'background', wait_timed_out: false, elapsed_ms: 40,
    background: [{ kind: 'bash', title: '测试已结束', status: 'resultPending', running_ms: 40 }],
    operation: { operation_id: OP, session_id: 'sess_r16' },
    hint: '后台任务已结束但 ZCode 未被唤醒来处理结果；发一条简短消息提醒它继续，然后用同一 operation_id 续等' };
  for (const [label, payload] of [['checkpoint', checkpoint], ['stalled', stalled]]) {
    let requests = 0;
    const url = await hub(t, (req, res) => {
      requests += 1;
      req.on('data', () => {});
      req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(payload)); });
    });
    const bridge = createBridge({ env: { ZCODE_WAIT_SLICE_MS: '50' }, config: config(url, 'fixture-token'),
      connect: () => { throw Error('direct forbidden'); } });
    const out = await bridge.call('zcode_wait', { operation_id: OP, timeout_ms: 60000 });
    assert.equal(out.status, label === 'checkpoint' ? 'working' : 'stalled', `${label} 原样透传`);
    assert.equal(requests, 1, `${label} 不得进入下一片（实际 ${requests} 次请求）`);
    if (label === 'checkpoint') assert.equal(out.checkpoint, 'background-running');
    else assert.equal(out.stall_reason, 'background-result-unconsumed');
    bridge.close();
  }
});
