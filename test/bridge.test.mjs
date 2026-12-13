import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createBridge, validateTool } from '../lib/bridge.mjs';
import { createSessionService } from '../lib/session-service.mjs';
import { summarizeMessage, waitForReply } from '../lib/terminal.mjs';

const sid = 'sess_ee38a37e-8a14-481b-a576-7c0056f55ddc';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const config = (hub = null, token = null) => ({
  loadHub: () => hub, loadCodexToken: () => token,
  loadAuth: () => ({ jwt: 'fixture-jwt', expiresAt: Date.now() + 10000 }), loadLink: () => 'fixture-link',
  authSummary: () => ({ loggedIn: true }),
});
const message = (id, role = 'assistant', text = 'reply') => ({ info: { id, role, time: { created: 1, completed: 2 } }, parts: [{ type: 'text', text }] });

async function hub(t, handle) {
  const server = http.createServer(handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
function json(res, body, status = 200) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }
/** 0.4.x hub 的能力声明（/v1/status）；假 hub 必须回它，否则客户端按旧 hub 处理。 */
const CAPABILITIES = { interactions: true, deviceSelection: true, stop: true, taskActions: true };

test('auto：新用户 direct；既有配对 hub；部分配对清晰失败而不直连', async () => {
  assert.equal(createBridge({ config: config(), env: {} }).selectedTransport(), 'direct');
  assert.equal(createBridge({ config: config({ url: 'http://fixture' }, 'token'), env: {} }).selectedTransport(), 'hub');
  const bridge = createBridge({ config: config({ url: 'http://fixture' }), env: {}, connect: () => { throw Error('must not connect'); } });
  assert.equal((await bridge.call('zcode_list_sessions')).error, 'hub-not-paired');
  assert.equal(createBridge({ config: config({ url: 'http://fixture' }, 'token'), env: {}, transport: 'direct' }).selectedTransport(), 'direct');
  assert.equal(createBridge({ config: config(), env: { ZCODE_TRANSPORT: 'hub' } }).selectedTransport(), 'hub');
});

test('校验非法工具参数和传输值，网络调用之前拒绝', async () => {
  let calls = 0;
  const bridge = createBridge({ config: config(), env: {}, fetcher: () => calls++, connect: () => calls++ });
  for (const [name, args] of [
    ['zcode_read_session', {}], ['zcode_send_message', { session_id: sid, text: 'x', mode: 'typo' }],
    ['zcode_read_session', { session_id: [sid] }],
    ['zcode_create_session', null],
    ['zcode_send_message', { session_id: sid, text: 'x', wait_seconds: 301 }],
    ['zcode_list_sessions', { limit: 0 }], ['zcode_list_sessions', { limit: 1.2 }],
    ['zcode_read_session', { session_id: sid, full: 'true' }], ['zcode_status', { ignored: true }], ['unknown', {}],
    ['zcode_resolve_interaction', { session_id: sid, interaction_id: 'it-1' }],
    ['zcode_resolve_interaction', { session_id: sid, interaction_id: 'it-1', option_id: 'a', text: 'b' }],
    ['zcode_resolve_interaction', { session_id: sid, interaction_id: 'it-1', action: 'ok' }],
    ['zcode_resolve_interaction', { session_id: sid, option_id: 'a' }],
    ['zcode_resolve_interaction', { session_id: sid, interaction_id: 'it-1', option_id: 'a', options: ['b'] }],
    ['zcode_resolve_interaction', { session_id: sid, interaction_id: 'it-1', options: [] }],
    ['zcode_resolve_interaction', { session_id: sid, interaction_id: 'it-1', options: ['a', 2] }],
    ['zcode_resolve_interaction', { session_id: sid, interaction_id: 'it-1', options: ['a', 'b'], text: 'c' }],
    ['zcode_resolve_interaction', { session_id: sid, interaction_id: 'it-1', options: ['   '] }],
    ['zcode_read_session', { session_id: sid, include_state: 'yes' }],
    ['zcode_archive_sessions', { session_ids: [] }],
    ['zcode_archive_sessions', { session_ids: 'sess_12345678' }],
    ['zcode_archive_sessions', { session_ids: [sid], archived: 'yes' }],
    ['zcode_pin_session', { session_id: sid, pinned: 'yes' }],
  ]) assert.equal((await bridge.call(name, args)).ok, false);
  assert.equal(calls, 0);
  assert.equal((await createBridge({ transport: 'wrong', env: {}, config: config() }).call('zcode_status')).error, 'invalid-transport');
});

test('direct 同进程串行释放；一次失败不阻塞后续且不自动重试', async () => {
  let active = 0; let peak = 0; let released = 0; let connected = 0;
  const bridge = createBridge({ env: {}, config: config(),
    // R20-D：direct 会话操作先做账号发现（注入：单在线设备 → 自动选它）；同名目标走同一队列
    deviceProbe: async () => [{ device_sid: 'dev-s-1', device_mid: 'dev-m-1', online: true, name: '唯一在线' }],
    connect: async (_options, run) => {
      active++; peak = Math.max(peak, active); connected++;
      try { await sleep(10); return await run({ environment: {}, relay: {} }); } finally { active--; released++; }
    },
    // R32-4：只有连接类失败才重做；业务失败（state-unavailable）原样返回，不自动重试。
    service: { list: async () => { if (connected === 1) throw Object.assign(Error('not ready'), { code: 'state-unavailable' }); return { ok: true }; } },
  });
  const results = await Promise.all([bridge.call('zcode_list_sessions'), bridge.call('zcode_list_sessions')]);
  assert.equal(results[0].error, 'state-unavailable'); assert.equal(results[1].ok, true);
  assert.equal(results[1].device?.device_mid, 'dev-m-1', '回执附实际设备（R20-C）');
  assert.equal(peak, 1); assert.equal(released, 2); assert.equal(connected, 2);
  bridge.close(); assert.equal((await bridge.call('zcode_list_sessions')).error, 'bridge-closed');
});

test('direct 缺登录的 status 可发现；过期登录不连网；关闭会中止连接', async () => {
  const missing = { ...config(), loadAuth: () => null, loadLink: () => null, authSummary: () => ({ loggedIn: false }) };
  const bridge = createBridge({ config: missing, env: {} });
  assert.equal((await bridge.call('zcode_status')).auth.loggedIn, false);
  assert.equal((await bridge.call('zcode_read_session', { session_id: sid })).error, 'auth-required');
  assert.equal((await createBridge({ config: { ...config(), loadAuth: () => ({ expiresAt: 1 }) }, env: {} }).call('zcode_status')).error, 'auth-required');
  let started;
  const ready = new Promise(resolve => started = resolve);
  const cancellable = createBridge({ config: config(), env: {},
    deviceProbe: async () => [{ device_sid: 'dev-s-1', device_mid: 'dev-m-1', online: true, name: '唯一在线' }],
    connect: async ({ signal }) => {
      started(); await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(Error('closed'), { code: 'cancelled' })), { once: true }));
    } });
  const pending = cancellable.call('zcode_list_sessions'); await ready; cancellable.close();
  assert.equal((await pending).error, 'cancelled');
});

test('真实 HTTP hub：过滤参数、sid读写、认证与错误恢复；发送只发生一次', async t => {
  const requests = [];
  let expired = true;
  const url = await hub(t, async (req, res) => {
    const chunks = []; for await (const part of req) chunks.push(part);
    requests.push({ method: req.method, path: req.url, auth: req.headers.authorization, body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    if (req.url === '/v1/status' && expired) return json(res, { error: 'upstream-login-required' }, 401);
    json(res, { ok: true, capabilities: CAPABILITIES, total: 0, sessions: [], messages: [], ack: { status: 'accepted' } });
  });
  const bridge = createBridge({ env: {}, config: config({ url }, 'fixture-token'), connect: () => { throw Error('direct forbidden'); } });
  const failed = await bridge.call('zcode_status'); assert.equal(failed.error, 'upstream-login-required'); assert.match(failed.hint, /login --push/);
  expired = false; assert.equal((await bridge.call('zcode_status')).ok, true);
  await bridge.call('zcode_list_sessions', { workspace: '/a b', q: '中文?', limit: 1 });
  const query = new URL(requests.at(-1).path, url).searchParams;
  assert.equal(query.get('workspace'), '/a b'); assert.equal(query.get('q'), '中文?'); assert.equal(query.get('limit'), '1');
  await bridge.call('zcode_read_session', { session_id: sid, full: true, limit: 2 });
  assert.equal(requests.at(-1).path, `/v1/sessions/${sid}/history`); assert.deepEqual(requests.at(-1).body, { limit: 2, full: true, include_state: false });
  await bridge.call('zcode_read_session', { session_id: sid, include_state: true });
  assert.deepEqual(requests.at(-1).body, { full: false, include_state: true });
  await bridge.call('zcode_resolve_interaction', { session_id: sid, interaction_id: 'it-hub-1', action: 'accept' });
  assert.equal(requests.at(-1).path, `/v1/sessions/${sid}/interaction`);
  assert.deepEqual(requests.at(-1).body, { interaction_id: 'it-hub-1', action: 'accept' });
  await bridge.call('zcode_resolve_interaction', { session_id: sid, interaction_id: 'it-hub-2', options: ['pg', 'no'] });
  assert.deepEqual(requests.at(-1).body, { interaction_id: 'it-hub-2', options: ['pg', 'no'] });
  await bridge.call('zcode_archive_sessions', { session_ids: [sid, 'sess_12345678'], archived: false });
  assert.equal(requests.at(-1).path, '/v1/sessions/archive');
  assert.deepEqual(requests.at(-1).body, { session_ids: [sid, 'sess_12345678'], archived: false });
  await bridge.call('zcode_pin_session', { session_id: sid, pinned: true });
  assert.equal(requests.at(-1).path, '/v1/sessions/pin');
  assert.deepEqual(requests.at(-1).body, { session_id: sid, pinned: true });
  await bridge.call('zcode_stop_session', { session_id: sid });
  assert.equal(requests.at(-1).path, `/v1/sessions/${sid}/stop`);
  assert.equal(requests.at(-1).method, 'POST');
  await bridge.call('zcode_send_message', { session_id: sid, text: 'hello', mode: 'queue', wait_seconds: 0 });
  assert.equal(requests.filter(row => row.path.endsWith('/send')).length, 1); assert.equal(requests.at(-1).auth, 'Bearer fixture-token');
  assert.equal(requests.at(-1).body.mode, 'queue');
  // zcode_wait：POST /v1/operations/wait，预算原样透传（0.6.0）
  await bridge.call('zcode_wait', { operation_id: 'op_' + 'a'.repeat(24), timeout_ms: 1000 });
  assert.equal(requests.at(-1).path, '/v1/operations/wait');
  // R16：预算按墙钟切分片，片 timeout_ms = min(剩余, slice)——±几毫秒属正常
  assert.equal(requests.at(-1).body.operation_id, 'op_' + 'a'.repeat(24));
  assert.ok(requests.at(-1).body.timeout_ms > 900 && requests.at(-1).body.timeout_ms <= 1000,
    `片预算应≈剩余预算：${requests.at(-1).body.timeout_ms}`);
  bridge.close();
});

test('旧 hub 的 zcode_wait：404 → hub-upgrade-required（0.6.0），不静默回退 direct', async t => {
  const url = await hub(t, (req, res) => {
    if (req.url === '/v1/operations/wait') return json(res, { ok: false, error: 'not-found' }, 404);
    json(res, { ok: true, capabilities: CAPABILITIES });
  });
  const bridge = createBridge({ env: {}, config: config({ url }, 'fixture-token'), connect: () => { throw Error('direct forbidden'); } });
  const failed = await bridge.call('zcode_wait', { operation_id: 'op_' + 'a'.repeat(24) });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'hub-upgrade-required');
  assert.equal(failed.requiredHubVersion, '0.6.0');
  bridge.close();
});

test('zcode_wait 参数校验：句柄形状、预算边界（校验失败返回 ok:false，不触网不落 direct）', async () => {
  const bridge = createBridge({ env: {}, config: config(), connect: () => { throw Error('must not connect'); } });
  // P1：上限默认 10_800_000（ZCODE_WAIT_MAX_MS 可调）——旧的 120000 边界同步上移
  for (const args of [{ operation_id: 'nope' }, { operation_id: 'op_123' },
    { operation_id: 'op_' + 'a'.repeat(24), timeout_ms: 100 },
    { operation_id: 'op_' + 'a'.repeat(24), timeout_ms: 10_800_001 }]) {
    const failed = await bridge.call('zcode_wait', args);
    assert.equal(failed.ok, false, `应拒绝：${JSON.stringify(args)}`);
    assert.equal(failed.error, 'invalid-arguments');
  }
  // 上限值本身必须通过校验（bridge.call 会继续走到传输层，这里直接断言校验函数不抛）
  assert.doesNotThrow(() => validateTool('zcode_wait', { operation_id: 'op_' + 'a'.repeat(24), timeout_ms: 10_800_000 }));
});

test('hub 发送网络失败不重发、不切 direct；重定向/非JSON失败可辨认', async t => {
  let received = 0;
  const url = await hub(t, (req, res) => { received++; req.socket.destroy(); });
  const bridge = createBridge({ env: {}, config: config({ url }, 'token'), connect: () => { throw Error('direct forbidden'); } });
  assert.equal((await bridge.call('zcode_send_message', { session_id: sid, text: 'once' })).ok, false);
  assert.equal(received, 1);
  const invalid = await hub(t, (_req, res) => res.end('not json'));
  assert.equal((await createBridge({ env: {}, config: config({ url: invalid }, 'token') }).call('zcode_status')).error, 'invalid-hub-response');
  const redirect = await hub(t, (_req, res) => { res.writeHead(307, { location: url }); res.end(); });
  assert.equal((await createBridge({ env: {}, config: config({ url: redirect }, 'token') }).call('zcode_status')).ok, false);
  assert.equal(received, 1);
});

function desktop() {
  const events = [];
  const old = message('old');
  const environment = { services: {
    projectService: { readTree: async () => ({ tasks: [
      { taskId: sid, title: 'Bridge', workspacePath: '/actual', updatedAt: 2 },
      { taskId: 'other', title: 'bridge old', workspacePath: '/other', updatedAt: 1, archived: true },
      { taskId: 'deleted', title: 'Bridge', deleted: true }, { taskId: 'remote', hostId: 'ssh', title: 'Bridge' },
    ] }) },
    zcodeAgentService: { ensureSessionReady: async target => events.push({ action: 'wake', ...target }) },
  } };
  let rejectSend = false;
  // 等待引擎桩（0.6.0 起判据只此一份：不再注入 waitForReply 文字稳定回退）
  const engineStub = {
    register: fields => ({ ...fields, operation_id: 'op_test' }),
    wait: async (_environment, _operationId, { budgetMs }) => {
      events.push({ action: 'engine-wait', budgetMs });
      return { status: 'timeout', wait_timed_out: true, elapsed_ms: budgetMs };
    },
  };
  const service = createSessionService({ request: async request => {
    events.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'history') return { session: { title: 'Bridge', status: 'idle' }, messages: [old] };
    if (request.action === 'send') return { status: rejectSend ? 'rejected' : 'accepted', result: { inputId: 'input-uuid-1234' } };
    return {};
  }, engine: engineStub });
  return { environment, service, events, reject: () => { rejectSend = true; } };
}

test('共用桌面业务：全工作区过滤、按sid定位、唤醒、摘要与full', async () => {
  const { environment, service, events } = desktop();
  const all = await service.list(environment, { q: 'BRIDGE', limit: 1 });
  assert.equal(all.total, 2); assert.equal(all.sessions[0].sessionId, sid);
  assert.equal((await service.list(environment, { workspace: '/other' })).sessions[0].archived, true);
  const summary = await service.history(environment, { session_id: sid });
  assert.equal(summary.session.workspace, '/actual'); assert.equal(summary.messages[0].text, 'reply');
  assert.deepEqual(events.slice(0, 3).map(event => event.action), ['target', 'wake', 'history']);
  assert.equal((await service.history(environment, { session_id: sid, full: true })).messages[0].info.id, 'old');
});

test('共用发送：投递一次，拒绝也detach；等待经引擎（预算透传、句柄返回）', async () => {
  const { environment, service, events, reject } = desktop();
  const sent = await service.send(environment, { session_id: sid, text: 'new', mode: 'queue', wait_seconds: 1 });
  assert.equal(sent.ok, true);
  assert.equal(sent.operation_id, 'op_test', 'send 返回稳定句柄（W01）');
  assert.equal(sent.inputId, 'input-uuid-1234');
  assert.equal(sent.reply.status, 'timeout');
  const waitEvent = events.find(event => event.action === 'engine-wait');
  assert.equal(waitEvent.budgetMs, 1000, '等待预算透传给引擎');
  assert.equal(events.filter(event => event.action === 'send').length, 1);
  // 等待在队列外（detach 之后）：事件顺序 … send → detach → engine-wait
  assert.equal(events.at(-1).action, 'engine-wait');
  assert.ok(events.findIndex(event => event.action === 'detach') < events.findIndex(event => event.action === 'engine-wait'));
  reject(); const failed = await service.send(environment, { session_id: sid, text: 'reject' });
  assert.equal(failed.ok, false); assert.equal(failed.ack.status, 'rejected'); assert.equal(events.at(-1).action, 'detach');
});

test('summarizeMessage：回合头行保留 kind 与 state（等待引擎的回合终结判据，R9）', () => {
  const header = summarizeMessage({ kind: 'turnHeader', turnId: 'turn-1', state: 'completedInterrupted' });
  assert.equal(header.kind, 'turnHeader');
  assert.equal(header.state, 'completedInterrupted');
  const rawWrapped = summarizeMessage({ info: { kind: 'turnHeader', state: 'running', messageId: 'th-2' }, parts: [] });
  assert.equal(rawWrapped.kind, 'turnHeader');
  assert.equal(rawWrapped.state, 'running');
  const normal = summarizeMessage({ info: { id: 'm1', role: 'assistant', time: { created: 1, completed: 2 } }, parts: [{ type: 'text', text: 'x' }] });
  assert.equal(normal.kind, undefined, '普通消息不带 kind');
});

test('等待回复：旧助手消息不算新回复，新稳定消息才返回', async () => {
  const old = message('old');
  const stale = await waitForReply({}, { workspace: '/actual', sessionId: sid, afterMessageId: 'old' }, 0.03,
    { pollMs: 2, readHistory: async () => ({ messages: [old] }) });
  assert.equal(stale.status, 'timeout');
  const fresh = await waitForReply({}, { workspace: '/actual', sessionId: sid, afterMessageId: 'old' }, 0.1,
    { pollMs: 2, readHistory: async () => ({ messages: [old, message('new')] }) });
  assert.equal(fresh.status, 'replied'); assert.equal(fresh.id, 'new');
});

test('guide 转成桌面原生插话模式；发送异常仍释放附着', async () => {
  const calls = [];
  const environment = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  let shouldFail = false;
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'send') {
      if (shouldFail) throw Error('disconnected after admission');
      assert.equal(request.body.mode, 'steer'); return { status: 'accepted' };
    }
    return {};
  } });
  assert.equal((await service.send(environment, { session_id: sid, text: 'guide', mode: 'guide' })).ok, true);
  shouldFail = true;
  // R29-4 三态：请求已写出（sent）后的失败=回执不明 → send-unconfirmed + command_id（不再裸抛）；
  // 附着仍在 finally 释放
  const unconfirmed = await service.send(environment, { session_id: sid, text: 'once', mode: 'guide' });
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.error, 'send-unconfirmed');
  assert.match(unconfirmed.command_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(calls.filter(call => call.action === 'send').length, 2);
  assert.equal(calls.at(-1).action, 'detach');
});

test('桌面找不到会话：请求写出前抛出带 session-not-found 的错误', async () => {
  const calls = [];
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') throw Error('找不到唯一的本机会话：' + sid);
    return {};
  } });
  await assert.rejects(service.send({ services: {} }, { session_id: sid, text: 'x', mode: 'send' }),
    (error) => error.code === 'session-not-found');
  assert.equal(calls.some(call => call.action === 'send'), false);
});

test('交互状态：attach→detail→detach 归一化 pending 与 canStop；permission 审批可见可代答（R29-2）', async () => {
  const calls = [];
  const userInput = { interactionId: 'it-ui', kind: 'userInput', anchorRowId: 3, createdAt: 123,
    payload: { kind: 'userInput', prompt: '是否继续？', freeText: false, options: [{ optionId: 'continue', label: '继续' }, { optionId: 'cancel', label: '取消' }] } };
  const permission = { interactionId: 'it-perm', kind: 'permission', anchorRowId: 4, createdAt: 124,
    payload: { kind: 'permission', toolCallId: 'call-1', toolName: 'Bash', summary: '运行命令', detail: {},
      options: [{ optionId: 'allow', label: '允许', kind: 'allowOnce' }, { optionId: 'deny', label: '拒绝', kind: 'deny' }] } };
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'detail') return { snapshot: { meta: { title: 'T' }, config: { mode: 'yolo' }, control: { phase: 'running', canStop: true,
      activeWorks: [{ kind: 'primaryTurn', foregroundExecutionId: 'exec-1', startedAt: 5 }] }, pendingInteractions: [userInput, permission] } };
    return {};
  } });
  const state = await service.state({ services: { zcodeAgentService: { ensureSessionReady: async () => {} } } }, { session_id: sid });
  assert.equal(state.ok, true); assert.equal(state.canStop, true); assert.equal(state.session.phase, 'running');
  assert.equal(state.activeWorks[0].foregroundExecutionId, 'exec-1');
  assert.equal(state.pending.length, 2, 'permission 审批与 userInput 一样进 pending（R29-2）');
  const perm = state.pending.find(row => row.interactionId === 'it-perm');
  assert.equal(perm.kind, 'permission');
  assert.equal(perm.answerable, true, 'permission 标记可代答');
  assert.equal(perm.toolName, 'Bash');
  assert.deepEqual(perm.options.map(option => option.optionId), ['allow', 'deny']);
  assert.deepEqual(calls.map(call => call.action), ['target', 'attach', 'detail', 'detach'], '已是 yolo，不发 access');
});

test('交互回答：答案形状与已解决映射；选项不在可选项内不发命令；异常仍释放附着', async () => {
  const calls = [];
  let ack = { status: 'accepted' };
  const choice = { interactionId: 'it-1', kind: 'userInput', anchorRowId: null, createdAt: 1,
    payload: { kind: 'userInput', prompt: 'QA：是否继续？', freeText: true, options: [{ optionId: 'allow', label: '继续' }] } };
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'detail') return { snapshot: { control: { canStop: false, activeWorks: [] }, pendingInteractions: [choice] } };
    if (request.action === 'respond') {
      if (ack instanceof Error) throw ack;
      return ack;
    }
    return {};
  } });
  const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  const answer = args => service.respond(env, { session_id: sid, interaction_id: 'it-1', ...args });
  const sent = () => calls.filter(call => call.action === 'respond');
  assert.equal((await answer({ option_id: 'allow' })).ok, true);
  assert.deepEqual(sent().at(-1).body.answer, { optionId: 'allow' });
  assert.equal(sent().at(-1).body.interactionId, 'it-1');
  assert.ok(sent().at(-1).body.id);
  assert.equal(calls.at(-1).action, 'detach'); assert.equal(calls.at(-2).action, 'respond');
  assert.deepEqual((await answer({ text: '继续' })).answer, { freeText: '继续' });
  assert.deepEqual((await answer({ action: 'decline' })).answer, { action: 'decline' });
  // 普通选项类：选项不在可选项内 → 不发命令，回执附该交互摘要供改写
  const bogus = await answer({ option_id: 'bogus' });
  assert.equal(bogus.ok, false); assert.equal(bogus.error, 'invalid-option');
  assert.deepEqual(bogus.interaction.options.map(option => option.optionId), ['allow']);
  assert.equal(sent().length, 3, '非法选项不发命令');
  ack = { status: 'noop' };
  const noop = await answer({ option_id: 'allow' });
  assert.equal(noop.error, 'interaction-already-resolved');
  ack = { status: 'stale', reasonCode: 'proto.stale' };
  const stale = await answer({ option_id: 'allow' });
  assert.equal(stale.ok, false); assert.equal(stale.error, 'interaction-not-resolved'); assert.equal(stale.ack.reasonCode, 'proto.stale');
  ack = Error('Native interaction has ended or changed');
  const gone = await answer({ option_id: 'allow' });
  assert.equal(gone.error, 'interaction-already-resolved');
  assert.equal(calls.at(-1).action, 'detach', '每次回答后都 detach');
});

test('表单类答案：命中 questions 选项时组官方 elicitation content；未命中不发命令', async () => {
  const calls = [];
  const form = { interactionId: 'it-form', kind: 'userInput', anchorRowId: null, createdAt: 1,
    payload: { kind: 'userInput', prompt: 'Tool AskUserQuestion requires user interaction', freeText: true,
      questions: [{ question: '是否继续？', header: '确认', options: [{ value: 'yes', label: '继续' }, { value: 'no', label: '取消' }] }] } };
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'detail') return { snapshot: { control: { canStop: true, activeWorks: [] }, pendingInteractions: [form] } };
    if (request.action === 'respond') return { status: 'accepted' };
    return {};
  } });
  const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  const result = await service.respond(env, { session_id: sid, interaction_id: 'it-form', option_id: '继续' });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.filter(row => row.action === 'respond').at(-1).body.answer, { action: 'accept',
    content: { answers: { '是否继续？': 'yes' }, answer_0: 'yes', answer: 'yes' } });
  // 顶层无选项、questions 有选项：未命中任何题的选项就不作答，回执带题干与可选项
  const unknown = await service.respond(env, { session_id: sid, interaction_id: 'it-form', option_id: 'unknown' });
  assert.equal(unknown.ok, false); assert.equal(unknown.error, 'invalid-option');
  assert.deepEqual(unknown.interaction.questions[0].options.map(option => option.value), ['yes', 'no']);
  assert.equal(unknown.interaction.questions[0].index, 0);
  assert.equal(calls.filter(row => row.action === 'respond').length, 1, '未知选项不发命令');
  assert.equal(calls.at(-1).action, 'detach');
});

test('表单类答案：多选发数组、多题每题一项、同值选项用「题号:选项」限定、单题 text 为自定义回答', async () => {
  const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  const question = (text, entries, multiSelect = false) => ({ question: text, ...(multiSelect ? { multiSelect: true } : {}),
    options: entries.map(([value, label]) => ({ value, label })) });
  const build = async (questions, args) => {
    const sent = [];
    const service = createSessionService({ request: async request => {
      if (request.action === 'target') return { workspace: '/actual' };
      if (request.action === 'detail') return { snapshot: { control: {}, pendingInteractions: [{ interactionId: 'it-f', kind: 'userInput', anchorRowId: null, createdAt: 1,
        payload: { kind: 'userInput', prompt: 'form', freeText: true, questions } }] } };
      if (request.action === 'respond') { sent.push(request.body.answer); return { status: 'accepted' }; }
      return {};
    } });
    return { result: await service.respond(env, { session_id: sid, interaction_id: 'it-f', ...args }), answer: sent.at(-1), sent };
  };
  // 多选题：answer_0 / answer 为数组，answers 按题干存逗号拼接文本（官方 buildElicitationResponseContent）
  const multi = await build([question('启用哪些功能？', [['a', 'A'], ['b', 'B'], ['c', 'C']], true)], { options: ['a', 'c'] });
  assert.equal(multi.result.ok, true);
  assert.deepEqual(multi.answer, { action: 'accept', content: { answers: { '启用哪些功能？': 'a, c' }, answer_0: ['a', 'c'], answer: ['a', 'c'] } });
  const multiOne = await build([question('启用哪些功能？', [['a', 'A'], ['b', 'B']], true)], { option_id: 'b' });
  assert.deepEqual(multiOne.answer.content, { answers: { '启用哪些功能？': 'b' }, answer_0: ['b'], answer: ['b'] });
  // 多题：每题一项；未提到的题不出现（官方契约：缺少 key 即跳过该题）
  const two = await build([question('用哪个数据库？', [['pg', 'PostgreSQL'], ['mysql', 'MySQL']]), question('是否迁移？', [['yes', '迁移'], ['no', '不迁移']])], { options: ['pg', 'no'] });
  assert.equal(two.result.ok, true);
  assert.deepEqual(two.answer, { action: 'accept', content: { answers: { '用哪个数据库？': 'pg', '是否迁移？': 'no' }, answer_0: 'pg', answer_1: 'no' } });
  // 多题间选项值重复：按 value 全局匹配不唯一 → 拒绝并提示「题号:选项」
  const repeated = [question('是否迁移？', [['yes', '迁移'], ['no', '不迁移']]), question('是否备份？', [['yes', '备份'], ['no', '不备份']])];
  const ambiguous = await build(repeated, { option_id: 'yes' });
  assert.equal(ambiguous.result.error, 'invalid-option'); assert.match(ambiguous.result.message, /题号:选项/); assert.equal(ambiguous.sent.length, 0);
  const qualified = await build(repeated, { options: ['0:yes', '1:no'] });
  assert.equal(qualified.result.ok, true);
  assert.deepEqual(qualified.answer, { action: 'accept', content: { answers: { '是否迁移？': 'yes', '是否备份？': 'no' }, answer_0: 'yes', answer_1: 'no' } });
  // 单选题只能选一个；单题表单的 text 是该题的自定义回答；多题表单不接受 text
  const single = await build([question('用哪个数据库？', [['pg', 'PostgreSQL'], ['mysql', 'MySQL']])], { options: ['pg', 'mysql'] });
  assert.equal(single.result.error, 'invalid-option'); assert.match(single.result.message, /单选题/);
  const custom = await build([question('是否继续？', [['yes', '继续']])], { text: '我的自定义回答' });
  assert.equal(custom.result.ok, true);
  assert.deepEqual(custom.answer, { action: 'accept', content: { answers: { '是否继续？': '我的自定义回答' }, answer_0: '我的自定义回答', answer: '我的自定义回答' } });
  const multiText = await build([question('用哪个数据库？', [['pg', 'PostgreSQL']]), question('是否迁移？', [['yes', '迁移']])], { text: '随意' });
  assert.equal(multiText.result.error, 'invalid-answer');
});

test('作答校验：读不到权威 pending 不作答；permission 审批可代答（optionId 命中可选项）；不支持的 kind 明确拒绝', async () => {
  const calls = [];
  let pending = [];
  let detailFails = false;
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'detail') {
      if (detailFails) throw Error('ZCode 原生会话连接尚未就绪，请在原 App 核对后重新连接');
      return { snapshot: { config: { mode: 'yolo' }, control: {}, pendingInteractions: pending } };
    }
    if (request.action === 'respond') return { status: 'accepted' };
    return {};
  } });
  const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  const permission = { interactionId: 'it-p', kind: 'permission', anchorRowId: null, createdAt: 1, payload: { kind: 'permission', toolCallId: 'call-1', toolName: 'Bash', summary: '运行命令', detail: {},
    options: [{ optionId: 'allow', label: '允许', kind: 'allowOnce' }, { optionId: 'deny', label: '拒绝', kind: 'deny' }] } };
  pending = [permission];
  // R29-2：审批可代答——option_id 命中 optionId 或 label 才发命令；其余形状拒绝
  const granted = await service.respond(env, { session_id: sid, interaction_id: 'it-p', option_id: 'allow' });
  assert.equal(granted.ok, true, JSON.stringify(granted));
  assert.equal(calls.some(row => row.action === 'respond' && row.body?.interactionId === 'it-p'
    && row.body?.answer?.optionId === 'allow'), true, '审批答案以官方形状发到桌面');
  const byLabel = await service.respond(env, { session_id: sid, interaction_id: 'it-p', option_id: '拒绝' });
  assert.equal(byLabel.ok, true, 'label 命中也接受');
  for (const [args, code] of [[{ option_id: 'always' }, 'invalid-option'], [{ action: 'accept' }, 'invalid-answer'],
    [{ text: '备注' }, 'invalid-answer'], [{ options: ['allow', 'deny'] }, 'invalid-answer']]) {
    const rejected = await service.respond(env, { session_id: sid, interaction_id: 'it-p', ...args });
    assert.equal(rejected.ok, false); assert.equal(rejected.error, code, JSON.stringify(args));
  }
  // workspaceHookReview / pluginInstall 不支持远程代答
  pending = [{ interactionId: 'it-h', kind: 'workspaceHookReview', anchorRowId: null, createdAt: 1, payload: { kind: 'workspaceHookReview' } }];
  assert.equal((await service.respond(env, { session_id: sid, interaction_id: 'it-h', option_id: 'trust' })).error, 'interaction-kind-unsupported');
  // 订阅未就绪（detail 读失败）：明确失败请重试，不作答
  pending = [permission]; detailFails = true;
  const unreadable = await service.respond(env, { session_id: sid, interaction_id: 'it-p', option_id: 'allow' });
  assert.equal(unreadable.ok, false); assert.equal(unreadable.error, 'state-unavailable');
  await assert.rejects(service.state(env, { session_id: sid }), error => error.code === 'state-unavailable');
  assert.equal(calls.at(-1).action, 'detach');
});

test('ensureYolo：会话不在 yolo 且空闲时切到 yolo；已 yolo 或进行中不切', async () => {
  const calls = [];
  let mode = 'build';
  let activeWorks = [];
  let pending = [];
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'detail') return { snapshot: { config: { mode }, control: { canStop: false, activeWorks }, pendingInteractions: pending, queue: { items: [] } } };
    if (request.action === 'access') { assert.equal(request.body.mode, 'yolo'); assert.equal(request.body.confirmed, true); mode = 'yolo'; return { status: 'accepted' }; }
    return {};
  } });
  const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  // build + 空闲 → 切 yolo（state 读时触发）
  await service.state(env, { session_id: sid });
  assert.equal(calls.filter(call => call.action === 'access').length, 1);
  // 已切到 yolo → 后续不再发 access
  await service.state(env, { session_id: sid });
  assert.equal(calls.filter(call => call.action === 'access').length, 1);
  // 进行中（有 activeWorks）不切
  mode = 'build'; activeWorks = [{ kind: 'primaryTurn', foregroundExecutionId: 'exec-1' }];
  await service.state(env, { session_id: sid });
  assert.equal(calls.filter(call => call.action === 'access').length, 1, '进行中不切模式');
  // 有 pending 也不切
  mode = 'build'; activeWorks = []; pending = [{ interactionId: 'x', kind: 'userInput', anchorRowId: null, createdAt: 1, payload: { kind: 'userInput', prompt: '?', freeText: false } }];
  await service.state(env, { session_id: sid });
  assert.equal(calls.filter(call => call.action === 'access').length, 1, '有 pending 不切模式');
});

test('发送撞上待回答交互：返回 awaiting-input 与原 pending 列表', async () => {
  const interaction = { interactionId: 'it-9', kind: 'userInput', anchorRowId: null, createdAt: 1,
    payload: { kind: 'userInput', prompt: '是否继续？', freeText: false, options: [{ optionId: 'yes', label: '继续' }] } };
  const calls = [];
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'send') throw Error('Native session is busy or awaiting input');
    if (request.action === 'detail') return { snapshot: { control: { canStop: false, activeWorks: [] }, pendingInteractions: [interaction] } };
    return {};
  } });
  const result = await service.send({ services: { zcodeAgentService: { ensureSessionReady: async () => {} } } },
    { session_id: sid, text: 'hello', mode: 'send', wait_seconds: 0 });
  assert.equal(result.ok, false); assert.equal(result.error, 'awaiting-input');
  assert.equal(result.pending[0].interactionId, 'it-9'); assert.equal(result.pending[0].options[0].label, '继续');
  assert.equal(calls.at(-1).action, 'detach');
});

test('设备选择：逐次 device 与环境默认进 hub 查询/请求体；direct 受限设备明确报错', async t => {
  const requests = [];
  const url = await hub(t, async (req, res) => {
    const chunks = []; for await (const part of req) chunks.push(part);
    requests.push({ url: req.url, body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    json(res, { ok: true, capabilities: CAPABILITIES, sessions: [], messages: [], devices: [] });
  });
  const bridge = createBridge({ env: { ZCODE_HUB_DEVICE: 'env-mid' }, config: config({ url }, 'fixture-token') });
  await bridge.call('zcode_list_sessions', { limit: 1 });
  assert.equal(new URL(requests.at(-1).url, url).searchParams.get('device'), 'env-mid', '环境变量作默认设备');
  await bridge.call('zcode_list_sessions', { device: 'arg-mid' });
  assert.equal(new URL(requests.at(-1).url, url).searchParams.get('device'), 'arg-mid', '逐次参数优先');
  await bridge.call('zcode_read_session', { session_id: sid });
  assert.equal(requests.at(-1).body.device, 'env-mid', 'POST 进请求体');
  await bridge.call('zcode_list_devices');
  assert.equal(requests.at(-1).url, '/v1/devices?device=env-mid');
  // 用到 device 的调用先核对 hub 能力；预检按桥实例缓存，不逐次重发
  assert.equal(requests[0].url, '/v1/status');
  assert.equal(requests.filter(row => row.url === '/v1/status').length, 1);
  bridge.close();

  // direct（R20-D）：账号发现不建 WS（list_devices 不触发 connect）；远端设备经账号列表
  // 解析后可直连（device-requires-hub 已被多设备 direct 取代）；归档/置顶仍明确要求 hub。
  let directConnects = 0;
  const direct = createBridge({ env: {}, config: {
    ...config(),
    loadLink: () => 'https://zcode.z.ai/remote/v4?sid=sid-bound&mid=mid-bound',
  }, deviceProbe: async () => [
    { device_sid: 'sid-bound', device_mid: 'mid-bound', online: true, name: '本机' },
    { device_sid: 'sid-other', device_mid: 'mid-other', online: true, name: '另一台' },
  ], service: { list: async () => ({ ok: true, sessions: [] }) },
  connect: async (options, run) => { directConnects += 1; return run({ environment: {}, relay: {} }); } });
  const listed = await direct.call('zcode_list_devices');
  assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 200));
  assert.equal(directConnects, 0, '账号级发现不建立 WS 连接');
  assert.deepEqual(listed.devices.map(d => d.device_mid).sort(), ['mid-bound', 'mid-other']);
  assert.equal(listed.devices.find(d => d.device_mid === 'mid-bound').is_default, true, '保存链接的设备标 is_default');
  const other = await direct.call('zcode_list_sessions', { device: 'mid-other' });
  assert.equal(other.ok, true, '远端设备经账号列表解析后可直连');
  assert.equal(other.device?.device_mid, 'mid-other');
  const arch = await direct.call('zcode_archive_sessions', { session_ids: [sid] });
  assert.equal(arch.error, 'transport-unsupported', 'direct 明确不支持归档，不回退');
  const pinned = await direct.call('zcode_pin_session', { session_id: sid });
  assert.equal(pinned.error, 'transport-unsupported');
  const same = await direct.call('zcode_list_sessions', { device: 'mid-bound' });
  assert.equal(same.ok, true, '本机链接设备允许（走保存的链接）');
  const ghost = await direct.call('zcode_list_sessions', { device: 'mid-ghost' });
  assert.equal(ghost.error, 'device-not-found', '账号外目标明确报错，不落默认');
});

test('停止：canStop+执行ID 门控，executionId 传给桌面；不可停一律 not-running', async () => {
  const calls = [];
  let running = true;
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'detail') return { snapshot: { control: running
      ? { canStop: true, activeWorks: [{ foregroundExecutionId: 'exec-1' }] }
      : { canStop: false, activeWorks: [] } } };
    if (request.action === 'stop') return { status: 'accepted' };
    return {};
  } });
  const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  const stopped = await service.stop(env, { session_id: sid });
  assert.equal(stopped.ok, true); assert.equal(stopped.executionId, 'exec-1');
  const stopCall = calls.filter(call => call.action === 'stop').at(-1);
  assert.equal(stopCall.body.executionId, 'exec-1'); assert.ok(stopCall.body.id);
  assert.equal(calls.at(-1).action, 'detach');
  running = false;
  const idle = await service.stop(env, { session_id: sid });
  assert.equal(idle.error, 'not-running');
  assert.equal(calls.filter(call => call.action === 'stop').length, 1, '不可停时不发命令');
});

test('停止 ack：noop 按已收口 → not-running；其余非 accepted → stop-not-accepted；执行已变化 → not-running', async () => {
  const calls = [];
  let ack = { status: 'noop' };
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'detail') return { snapshot: { control: { canStop: true, activeWorks: [{ kind: 'primaryTurn', foregroundExecutionId: 'exec-1' }] }, pendingInteractions: [] } };
    if (request.action === 'stop') { if (ack instanceof Error) throw ack; return ack; }
    return {};
  } });
  const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  const noop = await service.stop(env, { session_id: sid });
  assert.equal(noop.ok, false); assert.equal(noop.error, 'not-running'); assert.equal(noop.ack.status, 'noop');
  for (const status of ['stale', 'rejected', 'failed']) {
    ack = { status };
    const refused = await service.stop(env, { session_id: sid });
    assert.equal(refused.ok, false); assert.equal(refused.error, 'stop-not-accepted'); assert.equal(refused.ack.status, status);
  }
  // detail 与 stop 之间执行已收尾（renderer 门控拒绝）：按"当前没有可停执行"返回
  ack = Error('Observed native execution has ended or changed');
  const raced = await service.stop(env, { session_id: sid });
  assert.equal(raced.ok, false); assert.equal(raced.error, 'not-running');
  ack = Object.assign(new Error('relay down'), { code: 'rpc-failed' });
  await assert.rejects(service.stop(env, { session_id: sid }), error => error.code === 'rpc-failed');
  assert.equal(calls.filter(call => call.action === 'stop').length, 6);
  assert.equal(calls.at(-1).action, 'detach', '每条路径都 detach');
});

test('旧 hub 兼容：新工具 404 与新参数（device / include_state）都报 hub-upgrade-required，不落默认设备', async t => {
  const url = await hub(t, (_req, res) => json(res, { ok: false, error: 'not-found' }, 404));
  const bridge = createBridge({ env: {}, config: config({ url }, 'token') });
  const stopped = await bridge.call('zcode_stop_session', { session_id: sid });
  assert.equal(stopped.error, 'hub-upgrade-required');
  assert.equal(stopped.requiredHubVersion, '0.6.0');
  assert.equal((await bridge.call('zcode_list_devices')).error, 'hub-upgrade-required');
  const status = await bridge.call('zcode_status');
  assert.equal(status.error, 'not-found', '既有工具维持原错误形状');

  // 0.3.0 形状的旧 hub：不拒绝新参数，读操作会静默返回默认设备的数据——所以用到新参数先看 capabilities
  const seen = [];
  const old = await hub(t, (req, res) => {
    seen.push(req.url);
    json(res, { ok: true, ...(req.url === '/v1/status' ? { hub: { version: '0.3.0' } } : { sessions: ['default-device'], messages: [] }) });
  });
  const legacy = createBridge({ env: {}, config: config({ url: old }, 'token') });
  const listed = await legacy.call('zcode_list_sessions', { device: 'other-mid' });
  assert.equal(listed.error, 'hub-upgrade-required'); assert.match(listed.message, /device/);
  assert.equal(seen.includes('/v1/sessions'), false, '带 device 的调用不发给旧 hub');
  assert.equal((await legacy.call('zcode_read_session', { session_id: sid, include_state: true })).error, 'hub-upgrade-required');
  assert.equal((await legacy.call('zcode_status', { device: 'other-mid' })).error, 'hub-upgrade-required');
  const created = await legacy.call('zcode_create_session', { workspace: '/w', model: 'p/m', text: 'x', device: 'other-mid' });
  assert.equal(created.error, 'hub-upgrade-required');
  // 不用新参数的既有工具照常；不带 include_state 不触发预检
  assert.equal((await legacy.call('zcode_list_sessions', { limit: 1 })).ok, true);
  assert.equal((await legacy.call('zcode_read_session', { session_id: sid })).ok, true);
  assert.equal(seen.filter(row => row === '/v1/status').length, 1, '预检结论按桥实例缓存');

  // 预检拿不到结论（如登录失效 401）：不拦截，交给真正的调用去报；2xx 但缺 capabilities 即旧 hub
  let expired = true;
  const unsureUrl = await hub(t, (req, res) => {
    if (req.url === '/v1/status' && expired) return json(res, { ok: false, error: 'unauthorized' }, 401);
    json(res, { ok: true, sessions: [] });
  });
  const unsure = createBridge({ env: { ZCODE_HUB_DEVICE: 'some-mid' }, config: config({ url: unsureUrl }, 'token') });
  assert.equal((await unsure.call('zcode_list_sessions', { limit: 1 })).ok, true);
  expired = false;
  assert.equal((await unsure.call('zcode_list_sessions', { limit: 1 })).error, 'hub-upgrade-required');
});

test('测试日志登记走 POST /v1/tasks/attest，带上所选设备；hub 没有 taskAttest 时报 hub-upgrade-required', async t => {
  const seen = [];
  const url = await hub(t, (req, res) => {
    if (req.url === '/v1/status') return json(res, { ok: true, capabilities: { ...CAPABILITIES, collaboration: true, taskAttest: true } });
    seen.push(req.url);
    json(res, { ok: true, evidence: { refs: {} } });
  });
  const bridge = createBridge({ env: {}, config: config({ url }, 'token') });
  const report = { ref: 'log_0123456789ab', command: 'npm test', result: 'passed', summary: ['# fail 0'], written_at: 1 };
  const sent = await bridge.attest({ task_id: 'T1', operation_id: 'op_1', device: 'dev-1', reports: [report] });
  assert.equal(sent.ok, true);
  assert.deepEqual(seen, ['/v1/tasks/attest']);
  // A hub from before the route names the version that has it.
  const older = await hub(t, (req, res) => req.url === '/v1/status' ? json(res, { ok: true, capabilities: CAPABILITIES }) : json(res, { ok: true }));
  const old = createBridge({ env: {}, config: config({ url: older }, 'token') });
  const refused = await old.attest({ task_id: 'T1', operation_id: 'op_1', reports: [report] });
  assert.equal(refused.error, 'hub-upgrade-required');
  assert.equal(refused.requiredHubVersion, '0.17.3');
  assert.match(refused.message, /测试日志登记/);
  // The route is not a tool: the model cannot record a report itself.
  assert.equal((await bridge.call('zcode_task_attest', { task_id: 'T1' })).error, 'unknown-tool');
});

test('模型发现与原生创建使用准确模型ID；创建不确认时保留预期会话ID', async () => {
  const calls = [];
  const id = 'ef8073d0-0c9e-4e12-a183-5eb82f33a2fe';
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'account') return { models: [{ id: 'provider/ake', efforts: ['enabled'], defaultEffort: 'enabled' }], currentModel: 'provider/ake' };
    if (request.action === 'create') return { status: 'accepted', result: { id: `sess_${request.body.id}` } };
  } });
  const created = await service.create({}, { workspace: '/actual', model: 'provider/ake', text: 'test only', request_id: id });
  assert.equal(created.ok, true); assert.equal(created.session.sessionId, `sess_${id}`);
  assert.equal(calls.at(-1).body.model, 'provider/ake'); assert.equal(calls.at(-1).body.effort, 'enabled');
  await assert.rejects(service.create({}, { workspace: '/actual', model: 'missing/model' }), error => error.code === 'model-not-found');
  const bridge = createBridge({ config: config(), env: {}, service,
    deviceProbe: async () => [{ device_sid: 'dev-s-1', device_mid: 'dev-m-1', online: true, name: '唯一在线' }],
    connect: async (_options, run) => run({ environment: {}, relay: {} }),
  });
  const bad = await bridge.call('zcode_create_session', { workspace: '/actual', model: 'missing/model', text: 'test' });
  assert.equal(bad.error, 'model-not-found'); assert.ok(bad.expectedSessionId.startsWith('sess_'));
});

test('排队等待只结算原生命令对应的回复，前一回合的新完成消息也不能冒充', async () => {
  const firstUser = message('user-a', 'user', 'first');
  const firstReply = message('reply-a'); firstReply.info.parentMessageId = 'user-a';
  const ownUser = message('user-b', 'user', 'queued');
  ownUser.info.metadata = { inputIntent: { sourceCommandId: 'input-b' } };
  const ownReply = message('reply-b', 'assistant', 'own reply'); ownReply.info.parentMessageId = 'user-b';
  let reads = 0;
  const reply = await waitForReply({}, { workspace: '/actual', sessionId: sid, afterMessageId: 'user-a', inputId: 'input-b' }, 0.2,
    { pollMs: 2, readHistory: async () => ({ messages: ++reads <= 2 ? [firstUser, firstReply] : [firstUser, firstReply, ownUser, ownReply] }) });
  assert.equal(reply.status, 'replied'); assert.equal(reply.id, 'reply-b'); assert.equal(reply.text, 'own reply');
});

// R19-C（0.8.4）：可选布尔参数接受显式 false（与省略等价）；数字/字符串/null 仍拒绝
test('R19-C：zcode_hub_update 的 force/dry_run 接受 false，非布尔拒绝；deploy 开关与降级保护不变', () => {
  assert.doesNotThrow(() => validateTool('zcode_hub_update', {}));
  assert.doesNotThrow(() => validateTool('zcode_hub_update', { force: false }));
  assert.doesNotThrow(() => validateTool('zcode_hub_update', { force: true }));
  assert.doesNotThrow(() => validateTool('zcode_hub_update', { dry_run: false }));
  assert.doesNotThrow(() => validateTool('zcode_hub_update', { dry_run: true }));
  assert.doesNotThrow(() => validateTool('zcode_hub_update', { action: 'check', force: false, dry_run: false }));
  for (const bad of [0, 1, 'false', 'true', 'yes', null, {}]) {
    assert.throws(() => validateTool('zcode_hub_update', { force: bad }),
      error => error.code === 'invalid-arguments', `force=${JSON.stringify(bad)} 必须拒绝`);
    assert.throws(() => validateTool('zcode_hub_update', { dry_run: bad }),
      error => error.code === 'invalid-arguments', `dry_run=${JSON.stringify(bad)} 必须拒绝`);
  }
  // 保护保留：action 仍受限；deploy 的环境开关与降级保护在调用层（upgrade.test.mjs 覆盖）
  assert.throws(() => validateTool('zcode_hub_update', { action: 'reboot' }),
    error => error.code === 'invalid-arguments');
});
