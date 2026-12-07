import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createBridge } from '../lib/bridge.mjs';
import { createSessionService } from '../lib/session-service.mjs';
import { waitForReply } from '../lib/terminal.mjs';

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
    connect: async (_options, run) => {
      active++; peak = Math.max(peak, active); connected++;
      try { await sleep(10); return await run({ environment: {}, relay: {} }); } finally { active--; released++; }
    },
    service: { list: async () => { if (connected === 1) throw Object.assign(Error('offline'), { code: 'device-offline' }); return { ok: true }; } },
  });
  const results = await Promise.all([bridge.call('zcode_list_sessions'), bridge.call('zcode_list_sessions')]);
  assert.equal(results[0].error, 'device-offline'); assert.equal(results[1].ok, true);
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
  const cancellable = createBridge({ config: config(), env: {}, connect: async ({ signal }) => {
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
    json(res, { ok: true, total: 0, sessions: [], messages: [], ack: { status: 'accepted' } });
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
  assert.equal(requests.at(-1).body.mode, 'queue'); bridge.close();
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
  const service = createSessionService({ request: async request => {
    events.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'history') return { session: { title: 'Bridge', status: 'idle' }, messages: [old] };
    if (request.action === 'send') return { status: rejectSend ? 'rejected' : 'accepted' };
    return {};
  }, wait: async (_environment, target, seconds) => ({ status: 'timeout', target, seconds }) });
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

test('共用发送：投递一次，拒绝也detach；等待带上旧消息边界', async () => {
  const { environment, service, events, reject } = desktop();
  const sent = await service.send(environment, { session_id: sid, text: 'new', mode: 'queue', wait_seconds: 1 });
  assert.equal(sent.ok, true); assert.equal(sent.reply.target.afterMessageId, 'old');
  assert.equal(sent.reply.target.inputId.length, 36);
  assert.equal(events.filter(event => event.action === 'send').length, 1);
  assert.equal(events.at(-1).action, 'detach');
  reject(); const failed = await service.send(environment, { session_id: sid, text: 'reject' });
  assert.equal(failed.ok, false); assert.equal(failed.ack.status, 'rejected'); assert.equal(events.at(-1).action, 'detach');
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
  await assert.rejects(service.send(environment, { session_id: sid, text: 'once', mode: 'guide' }), /disconnected/);
  assert.equal(calls.filter(call => call.action === 'send').length, 2);
  assert.equal(calls.at(-1).action, 'detach');
});

test('交互状态：attach→detail→detach 归一化 pending 与 canStop', async () => {
  const calls = [];
  const interaction = { interactionId: 'it-1', kind: 'permission', anchorRowId: 3, createdAt: 123,
    payload: { kind: 'permission', toolCallId: 'call-1', toolName: 'Bash', summary: '运行命令', detail: {},
      options: [{ optionId: 'allow', label: '允许', kind: 'allowOnce' }, { optionId: 'deny', label: '拒绝', kind: 'deny' }] } };
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'detail') return { snapshot: { meta: { title: 'T' }, control: { phase: 'running', canStop: true,
      activeWorks: [{ kind: 'primaryTurn', foregroundExecutionId: 'exec-1', startedAt: 5 }] }, pendingInteractions: [interaction] } };
    return {};
  } });
  const state = await service.state({ services: { zcodeAgentService: { ensureSessionReady: async () => {} } } }, { session_id: sid });
  assert.equal(state.ok, true); assert.equal(state.canStop, true); assert.equal(state.session.phase, 'running');
  assert.equal(state.activeWorks[0].foregroundExecutionId, 'exec-1');
  assert.equal(state.pending.length, 1); assert.equal(state.pending[0].interactionId, 'it-1');
  assert.equal(state.pending[0].answerable, true); assert.equal(state.pending[0].toolName, 'Bash');
  assert.deepEqual(state.pending[0].options.map(option => option.optionId), ['allow', 'deny']);
  assert.deepEqual(calls.map(call => call.action), ['target', 'attach', 'detail', 'detach']);
});

test('交互回答：三种答案形状与已解决映射；异常仍释放附着', async () => {
  const calls = [];
  let ack = { status: 'accepted' };
  const service = createSessionService({ request: async request => {
    calls.push(request);
    if (request.action === 'target') return { workspace: '/actual' };
    if (request.action === 'respond') {
      if (ack instanceof Error) throw ack;
      return ack;
    }
    return {};
  } });
  const env = { services: { zcodeAgentService: { ensureSessionReady: async () => {} } } };
  assert.equal((await service.respond(env, { session_id: sid, interaction_id: 'it-1', option_id: 'allow' })).ok, true);
  const first = calls.filter(call => call.action === 'respond').at(-1);
  assert.deepEqual(first.body.answer, { optionId: 'allow' });
  assert.equal(first.body.interactionId, 'it-1');
  assert.ok(first.body.id);
  assert.equal(calls.at(-1).action, 'detach'); assert.equal(calls.at(-2).action, 'respond');
  assert.deepEqual((await service.respond(env, { session_id: sid, interaction_id: 'it-1', text: '继续' })).answer, { freeText: '继续' });
  assert.deepEqual((await service.respond(env, { session_id: sid, interaction_id: 'it-1', action: 'decline' })).answer, { action: 'decline' });
  ack = { status: 'noop' };
  const noop = await service.respond(env, { session_id: sid, interaction_id: 'it-1', option_id: 'allow' });
  assert.equal(noop.error, 'interaction-already-resolved');
  ack = Error('Native interaction has ended or changed');
  const gone = await service.respond(env, { session_id: sid, interaction_id: 'it-1', option_id: 'allow' });
  assert.equal(gone.error, 'interaction-already-resolved');
  assert.equal(calls.at(-1).action, 'detach', '每次回答后都 detach');
});

test('交互回答（表单类）：option_id 命中 questions 选项时组官方 elicitation content', async () => {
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
  const call = calls.filter(row => row.action === 'respond').at(-1);
  assert.deepEqual(call.body.answer, { action: 'accept',
    content: { answers: { '是否继续？': 'yes' }, answer_0: 'yes', answer: 'yes' } });
  // 顶层无选项、questions 有选项时不会退化成 optionId
  const direct = await service.respond(env, { session_id: sid, interaction_id: 'it-form', option_id: 'unknown' });
  assert.equal(direct.ok, true);
  assert.deepEqual(calls.filter(row => row.action === 'respond').at(-1).body.answer, { optionId: 'unknown' });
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
    json(res, { ok: true, sessions: [], messages: [], devices: [] });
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
  bridge.close();

  // direct：本机链接即设备来源；指定其他设备要求 hub，不静默忽略
  const direct = createBridge({ env: {}, config: {
    ...config(),
    loadLink: () => 'https://zcode.z.ai/remote/v4?sid=sid-bound&mid=mid-bound',
  }, service: { list: async () => ({ ok: true, sessions: [] }) }, connect: async (_options, run) => run({ environment: {}, relay: {} }) });
  const listed = await direct.call('zcode_list_devices');
  assert.equal(listed.ok, true); assert.equal(listed.devices[0].device_mid, 'mid-bound'); assert.equal(listed.devices[0].is_default, true);
  const other = await direct.call('zcode_list_sessions', { device: 'mid-other' });
  assert.equal(other.error, 'device-requires-hub');
  const arch = await direct.call('zcode_archive_sessions', { session_ids: [sid] });
  assert.equal(arch.error, 'transport-unsupported', 'direct 明确不支持归档，不回退');
  const pinned = await direct.call('zcode_pin_session', { session_id: sid });
  assert.equal(pinned.error, 'transport-unsupported');
  const same = await direct.call('zcode_list_sessions', { device: 'mid-bound' });
  assert.equal(same.ok, true, '同一设备 ID 允许（不要求 hub）');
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

test('旧 hub 兼容：新工具 404 not-found 报 hub-upgrade-required，既有工具行为不变', async t => {
  const url = await hub(t, (_req, res) => json(res, { ok: false, error: 'not-found' }, 404));
  const bridge = createBridge({ env: {}, config: config({ url }, 'token') });
  const stopped = await bridge.call('zcode_stop_session', { session_id: sid });
  assert.equal(stopped.error, 'hub-upgrade-required');
  assert.equal(stopped.requiredHubVersion, '0.4.0');
  assert.equal((await bridge.call('zcode_list_devices')).error, 'hub-upgrade-required');
  const status = await bridge.call('zcode_status');
  assert.equal(status.error, 'not-found', '既有工具维持原错误形状');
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
