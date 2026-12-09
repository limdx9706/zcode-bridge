// 通用业务入口：选择 direct / hub、验证参数、处理连接释放。网络失败不切换传输或重发。
import { loadAuth, loadLink, authSummary, loadHub, loadCodexToken, home } from './auth.mjs';
import { withRelay, describeRelay } from './terminal.mjs';
import { createSessionService } from './session-service.mjs';
import { createExecutionWait, isOperationId, waitMaxBudgetMs } from './execution-wait.mjs';
import { desktopCompatibility } from './compat.mjs';
import { collectUpgradeStatus, runUpgrade, sshPreflight } from './upgrade.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export const TOOL_NAMES = ['zcode_status', 'zcode_list_sessions', 'zcode_read_session', 'zcode_send_message', 'zcode_list_models', 'zcode_create_session', 'zcode_resolve_interaction', 'zcode_list_devices', 'zcode_stop_session', 'zcode_archive_sessions', 'zcode_pin_session', 'zcode_wait', 'zcode_hub_update'];
const SID = /^sess_[A-Za-z0-9-]{8,}$/;
const ALLOWED = {
  zcode_status: ['device'], zcode_list_sessions: ['workspace', 'q', 'limit', 'device'],
  zcode_read_session: ['session_id', 'limit', 'full', 'include_state', 'device'],
  zcode_send_message: ['session_id', 'text', 'mode', 'wait_seconds', 'device'],
  zcode_list_models: ['device'],
  zcode_create_session: ['workspace', 'model', 'effort', 'text', 'request_id', 'device'],
  zcode_resolve_interaction: ['session_id', 'interaction_id', 'option_id', 'options', 'text', 'action', 'device'],
  zcode_list_devices: ['device'],
  zcode_stop_session: ['session_id', 'device'],
  zcode_archive_sessions: ['session_ids', 'archived', 'device'],
  zcode_pin_session: ['session_id', 'pinned', 'device'],
  zcode_wait: ['operation_id', 'timeout_ms', 'device'],
  zcode_hub_update: ['action', 'force', 'dry_run'],
};
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
/** 0.4.0/0.6.0 新工具：旧 hub 返回 404 not-found 时明确要求升级（不回退 direct）。 */
const NEW_TOOLS = new Set(['zcode_resolve_interaction', 'zcode_list_devices', 'zcode_stop_session', 'zcode_archive_sessions', 'zcode_pin_session', 'zcode_wait']);

/** direct 模式的等待引擎：读者在每次等待时绑定当前连接的 environment（轻量摘要读取 + 无 yolo
 *  的权威分类），句柄落盘到凭据目录——MCP 常驻进程内跨调用等待；新 CLI 进程也能按落盘句柄续等
 *  （打开自己的 relay 轮询同一 inputId 边界）。serviceRef 惰性解析（bridge 内 service 与引擎互相引用）。 */
export function createDirectWaitEngine({ serviceRef = (() => null), file = path.join(home(), 'operations.json'), overrides = {} } = {}) {
  const waitEngine = createExecutionWait({ file, ...overrides });
  return {
    register: fields => waitEngine.register(fields),
    get: operationId => waitEngine.get(operationId),
    wait: async (environment, operationId, options = {}) => {
      const service = serviceRef();
      if (!service) throw Object.assign(new Error('等待引擎未绑定业务服务'), { code: 'bridge-failed' });
      return waitEngine.wait({
        readHistory: op => service.history(environment, { session_id: op.session_id, limit: 60 }),
        readState: (op, { budgetMs } = {}) => service.inspect(environment, { session_id: op.session_id, budgetMs: budgetMs ?? null }),
      }, operationId, options);
    },
  };
}

export function validateTool(name, args = {}) {
  if (!TOOL_NAMES.includes(name)) fail('unknown-tool', `未知工具：${name}`);
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('invalid-arguments', '工具参数必须是对象');
  for (const key of Object.keys(args)) if (!ALLOWED[name].includes(key)) fail('invalid-arguments', `未知参数：${key}`);
  for (const key of ['workspace', 'q']) {
    if (args[key] !== undefined && typeof args[key] !== 'string') fail('invalid-arguments', `${key} 必须是字符串`);
  }
  if (ALLOWED[name].includes('session_id') && (typeof args.session_id !== 'string' || !SID.test(args.session_id))) fail('invalid-arguments', 'session_id 必须是完整的 sess_ 会话 ID');
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200)) fail('invalid-arguments', 'limit 必须是 1–200 的整数');
  if (args.full !== undefined && typeof args.full !== 'boolean') fail('invalid-arguments', 'full 必须是布尔值');
  if (args.include_state !== undefined && typeof args.include_state !== 'boolean') fail('invalid-arguments', 'include_state 必须是布尔值');
  if (ALLOWED[name].includes('interaction_id') &&
    (typeof args.interaction_id !== 'string' || !args.interaction_id.trim() || args.interaction_id.length > 200)) fail('invalid-arguments', 'interaction_id 必须是非空的交互 ID');
  if (args.device !== undefined && (typeof args.device !== 'string' || !args.device.trim() || args.device.length > 200)) fail('invalid-arguments', 'device 必须是设备 ID（用 zcode_list_devices 查看）');
  if (args.archived !== undefined && typeof args.archived !== 'boolean') fail('invalid-arguments', 'archived 必须是布尔值');
  if (args.pinned !== undefined && typeof args.pinned !== 'boolean') fail('invalid-arguments', 'pinned 必须是布尔值');
  if (ALLOWED[name].includes('session_ids') && (!Array.isArray(args.session_ids) || args.session_ids.length < 1 ||
    args.session_ids.length > 200 || args.session_ids.some(id => typeof id !== 'string' || !SID.test(id)))) {
    fail('invalid-arguments', 'session_ids 必须是 1–200 个完整的 sess_ 会话 ID');
  }
  if (name === 'zcode_resolve_interaction') {
    const provided = ['option_id', 'options', 'text', 'action'].filter(key => args[key] !== undefined);
    if (provided.length !== 1) fail('invalid-arguments', 'option_id / options / text / action 必须恰好提供一个');
    if (args.option_id !== undefined &&
      (typeof args.option_id !== 'string' || !args.option_id.trim() || args.option_id.length > 200)) fail('invalid-arguments', 'option_id 必须是非空的选项 ID');
    if (args.options !== undefined && (!Array.isArray(args.options) || args.options.length < 1 || args.options.length > 20 ||
      args.options.some(value => typeof value !== 'string' || !value.trim() || value.length > 200))) {
      fail('invalid-arguments', 'options 必须是 1–20 个非空的选项值（多题间值重复时用「题号:选项」）');
    }
    if (args.text !== undefined && (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 4096)) fail('invalid-arguments', 'text 必须是 1–4096 字符的非空回答');
    if (args.action !== undefined && !['accept', 'decline', 'cancel'].includes(args.action)) fail('invalid-arguments', 'action 必须是 accept / decline / cancel');
  }
  if (name === 'zcode_create_session') {
    if (!args.workspace?.trim() || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(args.workspace)) fail('invalid-arguments', 'workspace 必须是桌面项目的绝对工作区路径');
    if (typeof args.model !== 'string' || !/^[^\s/]+\/[^\s]+$/.test(args.model)) fail('invalid-arguments', 'model 必须是 zcode_list_models 返回的 provider/model 标识');
    if (args.effort !== undefined && (typeof args.effort !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(args.effort))) fail('invalid-arguments', 'effort 无效，请使用模型目录提供的值');
    if (args.request_id !== undefined && (typeof args.request_id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(args.request_id))) fail('invalid-arguments', 'request_id 必须是 UUID');
  }
  if (name === 'zcode_wait') {
    if (!isOperationId(args.operation_id ?? '')) fail('invalid-arguments', 'operation_id 必须是 send 返回的 op_ 句柄（形如 op_…24 位十六进制）');
    if (args.timeout_ms !== undefined && (!Number.isInteger(args.timeout_ms) || args.timeout_ms < 250 || args.timeout_ms > waitMaxBudgetMs()))
      fail('invalid-arguments', `timeout_ms 必须是 250–${waitMaxBudgetMs()} 的整数（默认 45000；上限默认 10800000=3 小时，可用环境变量 ZCODE_WAIT_MAX_MS 调整）`);
  }
  if (name === 'zcode_hub_update') {
    if (args.action !== undefined && !['check', 'deploy'].includes(args.action)) fail('invalid-arguments', 'action 必须是 check / deploy（默认 check）');
    // R19-C：schema 是 boolean——显式 false 与省略等价；数字/字符串/null 仍拒绝
    if (args.force !== undefined && typeof args.force !== 'boolean') fail('invalid-arguments', 'force 必须是布尔值（默认 false）');
    if (args.dry_run !== undefined && typeof args.dry_run !== 'boolean') fail('invalid-arguments', 'dry_run 必须是布尔值（默认 false）');
  }
  if (['zcode_send_message', 'zcode_create_session'].includes(name)) {
    if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 100000) fail('invalid-arguments', 'text 必须是 1–100000 字符的非空消息');
    if (args.mode !== undefined && !['send', 'queue', 'guide'].includes(args.mode)) fail('invalid-arguments', 'mode 必须是 send / queue / guide');
    if (args.wait_seconds !== undefined && (!Number.isInteger(args.wait_seconds) || args.wait_seconds < 0 || args.wait_seconds > 300)) fail('invalid-arguments', 'wait_seconds 必须是 0–300 的整数');
  }
  return args;
}

export function errorResult(error, transport) {
  const code = error?.code || error?.reason || error?.message || 'bridge-failed';
  const hints = {
    'auth-required': '智谱登录缺失或失效：执行 zcode-bridge login --link <桌面远控链接>，hub 用户加 --push。',
    'upstream-login-required': 'hub 的智谱登录已失效：在桌面机执行 zcode-bridge login --push 后重试。',
    'device-offline': 'ZCode 桌面端远控不在线，请打开桌面端 Web 远程控制并确认保存的链接仍有效。',
    'device-not-owned': '账号与远控链接不匹配或链接已变化，请复制桌面端新链接后执行 login --link。',
    'terminal-replaced': '远控终端被另一连接替换；已有常驻 hub 时请选择 --transport hub。',
    'connection-timeout': '连接桌面端超时，请检查远控是否在线以及远控链接是否有效。',
    'awaiting-input': '会话正在等待交互回答：用 zcode_read_session 加 include_state 查看 pending，再用 zcode_resolve_interaction 作答。',
    'interaction-already-resolved': '该交互已结束或已被其他客户端处理；重新读取会话状态确认最新 pending。',
    'invalid-option': '所选选项不在该交互的可选项内：回执里的 interaction 列出了可选项（表单题用 value），据此改写后重试。',
    'invalid-answer': '答案形状与交互类型不匹配：permission 类用 option_id 选一个选项；回执里的 interaction 列出了可选项。',
    'interaction-kind-unsupported': 'MCP 路径以完全访问（yolo）运行，工具调用不审批；permission 类不暴露，workspaceHookReview/pluginInstall 类请在桌面端处理。',
    'state-unavailable': '桌面原生会话订阅尚未就绪，稍后重试。',
    'device-requires-hub': 'direct 只能操作本机链接对应桌面；选择其他设备请先 pair 到 hub 并改用 hub 传输。',
    'device-not-found': '设备不在账号内或无法登记：用 zcode_list_devices 核对 device_mid。',
    'not-running': '会话当前没有可停止的前台执行（与官方 Stop 按钮同门控）。',
    'transport-unsupported': '该操作需要 hub 传输：先 pair 到 hub 并配置 ZCODE_HUB_URL / ZCODE_HUB_TOKEN。',
    'hub-upgrade-required': 'hub 版本过旧（该能力需要 ≥0.6.0）：升级 hub 后重试；不会自动回退 direct。',
    'operation-unknown': '等待句柄不存在：句柄属于登记它的传输侧与进程（hub 句柄走 hub 传输、direct 句柄走 direct 且只在本机登记过）；不要据此重发任务。',
    'operation-device-mismatch': 'operation_id 属于另一台设备：省略 device 参数（按句柄登记的目标等待）或传与 send 时一致的 device_mid。',
    'upgrade-incorrect-hub': '升级目标校验失败：healthz / admin/status 与已配对 hub 不匹配，拒绝部署（防止把代码推到错误的服务器）。',
  };
  return { ok: false, error: code, ...(transport ? { transport } : {}),
    message: String(error?.message || code), ...(hints[code] ? { hint: hints[code] } : {}) };
}

export function createBridge({ transport, env = process.env, fetcher = globalThis.fetch,
  connect = withRelay, service, upgradePreflight = sshPreflight,
  config = { loadAuth, loadLink, authSummary, loadHub, loadCodexToken } } = {}) {
  const controller = new AbortController();
  // direct 等待引擎：读者在每次连接内绑定 environment（轻量摘要读取 + 无 yolo 的权威分类），
  // 注册表落盘到凭据目录——MCP 常驻进程跨调用等待，新 CLI 进程按落盘句柄续等。
  const waitEngine = createDirectWaitEngine({ serviceRef: () => resolvedService });
  // service 缺省时与等待引擎互相引用：引擎先建，service 用它注册句柄（send→operation_id）
  const resolvedService = service ?? createSessionService({ engine: waitEngine });
  let tail = Promise.resolve();
  let closed = false;
  const selection = () => {
    const requested = transport ?? env.ZCODE_TRANSPORT ?? 'auto';
    if (!['auto', 'direct', 'hub'].includes(requested)) fail('invalid-transport', 'transport 必须是 auto / direct / hub');
    const hub = { url: env.ZCODE_HUB_URL || config.loadHub()?.url, token: env.ZCODE_HUB_TOKEN || config.loadCodexToken() };
    // 部分配对也保留 hub 路由并报错，防止配置损坏后意外直连踢掉常驻桥。
    const selected = requested === 'auto' ? (hub.url || hub.token ? 'hub' : 'direct') : requested;
    return { selected, hub };
  };
  const runDirect = async (name, args) => {
    const auth = config.loadAuth();
    const link = config.loadLink();
    if (!auth || !link) {
      if (name === 'zcode_status') return { ok: true, transport: 'direct', auth: config.authSummary(), linkSaved: Boolean(link),
        upstream: { connected: false }, hint: '请先执行 zcode-bridge login --link <桌面远控链接>' };
      fail('auth-required', '本机尚未登录或没有保存远控链接');
    }
    if (auth.expiresAt && auth.expiresAt <= Date.now()) fail('auth-required', '本机智谱登录已过期');
    // direct 只能操作链接绑定的那台桌面：指定其他设备必须走 hub（不静默忽略）
    const bound = (() => {
      try { const url = new URL(link); return { sid: url.searchParams.get('sid'), mid: url.searchParams.get('mid') }; }
      catch { return { sid: null, mid: null }; }
    })();
    const device = typeof args.device === 'string' ? args.device.trim() : '';
    if (device && device !== bound.mid && device !== bound.sid) {
      fail('device-requires-hub', 'direct 传输只能操作已保存链接对应的桌面；选择其他设备请先 pair 到 hub 再用 hub 传输');
    }
    // 归档/置顶走 hub 上游的 appRequest（relay 直连没有该通道），明确报错不回退
    if (name === 'zcode_archive_sessions' || name === 'zcode_pin_session') {
      fail('transport-unsupported', '归档/置顶需要 hub 传输（relay.appRequest 仅 hub 上游具备）；请 pair 后使用 hub');
    }
    return connect({ jwt: auth.jwt, link, timeoutMs: 60_000, signal: controller.signal }, async ({ environment, relay }) => {
      if (name === 'zcode_status') return { ok: true, transport: 'direct', auth: config.authSummary(), linkSaved: true,
        capabilities: { interactions: true, deviceSelection: false, stop: true, taskActions: false },
        device: { deviceSid: bound.sid, deviceMid: bound.mid, isDefault: true },
        upstream: { connected: true, ...describeRelay(relay) },
        compatibility: desktopCompatibility(describeRelay(relay).desktopAppVersion ?? null) };
      if (name === 'zcode_list_devices') {
        const version = describeRelay(relay).desktopAppVersion ?? null;
        return { ok: true, transport: 'direct', connected: true, compatibility: desktopCompatibility(version),
          devices: [{ device_sid: bound.sid, device_mid: bound.mid, online: true, is_default: true,
            connections: [], meta: { ...(version ? { version } : {}) }, compatibility: desktopCompatibility(version) }] };
      }
      if (name === 'zcode_wait') {
        const existing = waitEngine.get(args.operation_id);
        if (!existing) throw Object.assign(new Error(`等待句柄不存在：${args.operation_id}（direct 句柄只在本机登记过；hub 句柄请走 hub 传输）`), { code: 'operation-unknown' });
        // R5：桥关闭（MCP EOF / CLI 退出）即取消本次等待——引擎停止轮询，不结算、不影响底层执行
        return waitEngine.wait(environment, args.operation_id,
          { budgetMs: args.timeout_ms, requestedBudgetMs: args.timeout_ms ?? null, signal: controller.signal });
      }
      const operation = { zcode_list_sessions: 'list', zcode_read_session: 'history', zcode_send_message: 'send', zcode_list_models: 'models', zcode_create_session: 'create', zcode_resolve_interaction: 'respond', zcode_stop_session: 'stop' }[name];
      return resolvedService[operation](environment, args);
    });
  };
  // 能力预检（按桥实例缓存 60s）：device / include_state 是 0.4.0 新增参数，打到旧 hub 不会 404 而是被静默忽略
  // （读操作返回默认设备的数据），所以用到它们之前先看 /v1/status 的 capabilities。
  let capabilityCheck = null;
  const loadCapabilities = async hub => {
    if (capabilityCheck && Date.now() - capabilityCheck.at >= 60_000) capabilityCheck = null;
    if (capabilityCheck) return capabilityCheck.promise;
    const promise = (async () => {
      const response = await fetcher(String(hub.url).replace(/\/+$/, '') + '/v1/status', { method: 'GET', redirect: 'error',
        headers: { authorization: `Bearer ${hub.token}` },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
      const data = await response.json().catch(() => null);
      // 只有 hub 明确应答（2xx 且 ok）才据 capabilities 判断，缺 capabilities 即旧 hub（<0.4.0）；
      // 登录失效、网关错误等交给真正的调用去报，这类无结论的结果不缓存
      if (!response.ok || !data || typeof data !== 'object' || data.ok !== true) return null;
      return data.capabilities && typeof data.capabilities === 'object' ? data.capabilities : {};
    })().catch(() => null);
    capabilityCheck = { at: Date.now(), promise };
    void promise.then(value => { if (value === null && capabilityCheck?.promise === promise) capabilityCheck = null; });
    return promise;
  };
  const runHub = async (hub, name, args) => {
    if (!hub.url || !hub.token) fail('hub-not-paired', 'hub 配对不完整：执行 zcode-bridge pair --hub <地址>（管理 token 从标准输入读），或配置 ZCODE_HUB_URL 与 ZCODE_HUB_TOKEN');
    let origin;
    try { origin = new URL(hub.url); } catch { fail('invalid-hub-url', 'hub 地址无效'); }
    if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) fail('invalid-hub-url', 'hub 地址须为 HTTP(S) 地址，不含账号、查询参数或片段');
    const base = String(hub.url).replace(/\/+$/, '');
    // 设备选择：逐次 args.device > ZCODE_HUB_DEVICE；GET 进查询参数、POST 进请求体
    const device = typeof (args.device ?? env.ZCODE_HUB_DEVICE) === 'string' ? String(args.device ?? env.ZCODE_HUB_DEVICE).trim() : '';
    // 用到 0.4.0 新增参数时先确认 hub 支持：旧 hub 会静默忽略它们（读到的是默认设备的数据）
    const required = {
      ...(device ? { deviceSelection: 'device 参数' } : {}),
      ...(name === 'zcode_read_session' && args.include_state === true ? { interactions: 'include_state' } : {}),
    };
    const capabilityKeys = Object.keys(required);
    if (capabilityKeys.length) {
      const supported = await loadCapabilities(hub);
      const missing = capabilityKeys.filter(key => supported?.[key] !== true);
      if (supported && missing.length) {
        return { ok: false, error: 'hub-upgrade-required', transport: 'hub', requiredHubVersion: '0.6.0',
          message: `hub 版本过旧（<0.6.0），不支持 ${missing.map(key => required[key]).join('、')}；升级 hub 后重试` };
      }
    }
    const query = new URLSearchParams();
    for (const key of ['workspace', 'q', 'limit']) if (args[key] !== undefined) query.set(key, String(args[key]));
    if (device) query.set('device', device);
    const session = encodeURIComponent(args.session_id ?? '');
    const scoped = body => (device ? { ...body, device } : body);
    const deviceQuery = device ? `?device=${encodeURIComponent(device)}` : '';
    const routes = {
      zcode_status: ['GET', `/v1/status${deviceQuery}`],
      zcode_list_sessions: ['GET', `/v1/sessions${query.size ? `?${query}` : ''}`],
      zcode_read_session: ['POST', `/v1/sessions/${session}/history`, scoped({ limit: args.limit, full: args.full === true, include_state: args.include_state === true })],
      zcode_send_message: ['POST', `/v1/sessions/${session}/send`, scoped({ text: args.text, mode: args.mode, wait_seconds: args.wait_seconds })],
      zcode_list_models: ['GET', `/v1/models${deviceQuery}`],
      zcode_create_session: ['POST', '/v1/sessions', scoped(args)],
      zcode_resolve_interaction: ['POST', `/v1/sessions/${session}/interaction`, scoped({
        interaction_id: args.interaction_id, option_id: args.option_id, options: args.options, text: args.text, action: args.action,
      })],
      zcode_list_devices: ['GET', `/v1/devices${deviceQuery}`],
      zcode_stop_session: ['POST', `/v1/sessions/${session}/stop`, device ? { device } : undefined],
      zcode_archive_sessions: ['POST', '/v1/sessions/archive', scoped({ session_ids: args.session_ids, archived: args.archived })],
      zcode_pin_session: ['POST', '/v1/sessions/pin', scoped({ session_id: args.session_id, pinned: args.pinned })],
      zcode_wait: ['POST', '/v1/operations/wait', scoped({ operation_id: args.operation_id, timeout_ms: args.timeout_ms })],
    };
    const [method, pathname, body] = routes[name];
    // R16：hub 长等待分片续等——HTTP 长连接在 ~5 分钟无字节流动时会被代理/NAT/LB 回收
    //（实测 Shadowrocket TUN 300s 掐断，Nginx 11000s 未超时），任何单次长 HTTP 都绕不过。
    // bridge 侧把调用方预算切成 ≤ ZCODE_WAIT_SLICE_MS（默认 240000）的分片循环
    // /v1/operations/wait：片间 working → 同句柄续下一片；终态/unknown/aborted/业务错误 →
    // 立即返回；网络错误（fetch failed 等）在总预算内重试，连续 3 次失败才报
    // upstream-unreachable。对调用方仍是「一次调用挂到终态或 3 小时」。
    if (name === 'zcode_wait') {
      const totalBudget = Math.min(Math.max(Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 45_000, 250), waitMaxBudgetMs());
      const rawSlice = Number(env.ZCODE_WAIT_SLICE_MS);
      const sliceMs = Math.min(Number.isInteger(rawSlice) && rawSlice > 0 ? rawSlice : 240_000, totalBudget);
      const startedAt = Date.now();
      let consecutiveFailures = 0;
      let lastData = null;
      for (;;) {
        const remaining = totalBudget - (Date.now() - startedAt);
        if (remaining <= 0) {
          // 总预算耗尽（且从未到终态）：跨片回执，wait_timed_out 只在这里为 true（R16-3）
          return { ...(lastData ?? {}), ok: true, structured: true, status: 'working', wait_timed_out: true,
            elapsed_ms: Date.now() - startedAt, wait_budget_ms: totalBudget,
            requested_budget_ms: Number(args.timeout_ms) || null,
            message: '等待预算耗尽，执行仍在进行；用同一 operation_id 继续等待（不要重新发送任务）' };
        }
        const chunkTimeout = Math.min(remaining, sliceMs);
        let data = null;
        let transportFailed = false;
        try {
          const response = await fetcher(base + pathname, { method: 'POST', redirect: 'error',
            headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
            body: JSON.stringify(scoped({ operation_id: args.operation_id, timeout_ms: chunkTimeout })),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(chunkTimeout + 20_000)]) });
          try { data = await response.json(); } catch { fail('invalid-hub-response', `hub 返回了非 JSON 响应（HTTP ${response.status}）`); }
          if (!data || typeof data !== 'object' || Array.isArray(data)) fail('invalid-hub-response', 'hub 返回了无效的业务响应');
          if (!response.ok) {
            if (response.status === 404 && data.error === 'not-found' && NEW_TOOLS.has(name)) {
              return { ok: false, error: 'hub-upgrade-required', transport: 'hub', requiredHubVersion: '0.6.0',
                message: `hub 版本过旧（<0.6.0），不支持 ${name}；升级 hub 后重试` };
            }
            return { ...data, ok: false, error: data.error || `hub-http-${response.status}`,
              ...(data.error === 'upstream-login-required' ? { hint: '在桌面机执行 zcode-bridge login --push 后重试' } : {}) };
          }
        } catch (error) {
          if (controller.signal.aborted) {
            // R16-5：调用方 abort（MCP EOF / 桥关闭）贯穿整个分片循环，立即返回
            return { ok: true, structured: true, status: 'working', aborted: true, wait_timed_out: false,
              elapsed_ms: Date.now() - startedAt, wait_budget_ms: totalBudget,
              requested_budget_ms: Number(args.timeout_ms) || null,
              operation: { operation_id: args.operation_id },
              message: '等待已取消（调用方断开）；执行不受影响，可同句柄续等' };
          }
          transportFailed = true; // fetch failed / 代理掐断 / HTTP 层超时：同句柄重试下一片（hub 侧状态不丢）
        }
        if (transportFailed) {
          consecutiveFailures += 1;
          if (consecutiveFailures < 3 && totalBudget - (Date.now() - startedAt) > 0) continue;
          return { ok: true, structured: true, status: 'unknown', error: 'upstream-unreachable',
            wait_timed_out: false, elapsed_ms: Date.now() - startedAt, wait_budget_ms: totalBudget,
            requested_budget_ms: Number(args.timeout_ms) || null,
            operation: { operation_id: args.operation_id },
            message: '桌面连接不可达（连续 3 次网络失败）；句柄已保留，恢复后可用同一 operation_id 续等，不要重新发送任务' };
        }
        consecutiveFailures = 0;
        data = { ...data, elapsed_ms: Date.now() - startedAt, wait_budget_ms: totalBudget, requested_budget_ms: args.timeout_ms ?? null };
        lastData = data;
        const status = data?.status;
        if (typeof status !== 'string') return data; // 非 wait 回执形状（测试桩/未来版本）：原样返回不循环
        // R18-3：checkpoint / stalled 立即透传给调用方（不进入下一片）——都是「用同一 operation_id
        // 续等、不重发任务」的形态；hub 侧锚点已在送达时重置
        if (data?.checkpoint || status === 'stalled') return data;
        // 终态 / 失联 / 取消：立即返回（R16-2）；working + wait_timed_out → 续下一片
        if (['completed', 'input_required', 'failed', 'cancelled'].includes(status) || data?.aborted || status === 'unknown') return data;
      }
    }
    // 归档是逐条顺序执行的 action 请求：桌面繁忙时单条最长 30s 才回执，其后 hub 还有一段读回对账窗口
    // （OBS-03）——超时随条数放宽，避免调用方先放弃而 hub 仍在执行
    const archiveCount = name === 'zcode_archive_sessions' ? Math.max(1, args.session_ids?.length ?? 1) : 1;
    const timeout = name === 'zcode_status' ? 20_000
      : name === 'zcode_send_message' ? 180_000 + (args.wait_seconds ?? 0) * 1000
      : Math.min(600_000, Math.max(120_000, archiveCount * 30_000 + 80_000));
    const response = await fetcher(base + pathname, { method, redirect: 'error',
      headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]) });
    let data;
    try { data = await response.json(); } catch { fail('invalid-hub-response', `hub 返回了非 JSON 响应（HTTP ${response.status}）`); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail('invalid-hub-response', 'hub 返回了无效的业务响应');
    // U5（0.8.2）/F2（0.8.3）：桌面端协议兼容性随回执带上。zcode_status 读 upstream；
    // list_devices 顶层取 hub 给的（所选设备行，否则 is_default 行），兜底从行 meta.version 计算
    if (name === 'zcode_status') {
      data.compatibility = desktopCompatibility(data.upstream?.desktopAppVersion ?? null);
    }
    if (name === 'zcode_list_devices' && data.compatibility === undefined) {
      const desktopVersion = (Array.isArray(data.devices) ? data.devices : [])
        .map(row => row.meta?.version ?? row.version).find(Boolean) ?? null;
      data.compatibility = desktopCompatibility(desktopVersion);
    }
    if (!response.ok) {
      // 旧 hub（<0.4.0）没有新工具路由：明确要求升级，不静默回退 direct
      if (response.status === 404 && data.error === 'not-found' && NEW_TOOLS.has(name)) {
        return { ok: false, error: 'hub-upgrade-required', transport: 'hub', requiredHubVersion: '0.6.0',
          message: `hub 版本过旧（<0.6.0），不支持 ${name}；升级 hub 后重试` };
      }
      return { ...data, ok: false, error: data.error || `hub-http-${response.status}`,
        ...(data.error === 'upstream-login-required' ? { hint: '在桌面机执行 zcode-bridge login --push 后重试' } : {}) };
    }
    return data;
  };
  // 操作状态读取（0.7.0，MCP tasks 面）：direct 读本地引擎；hub 读 /v1/operations/:id 快照。
  // 返回 {state, result, pending, last_error, created_at, result_expired?} | null（未知句柄）。
  const operationStatus = async operationId => {
    const settings = selection();
    if (settings.selected === 'direct') return waitEngine.get(operationId);
    const hub = settings.hub;
    if (!hub.url || !hub.token) fail('hub-not-paired', 'hub 配对不完整');
    const base = String(hub.url).replace(/\/+$/, '');
    const response = await fetcher(`${base}/v1/operations/${encodeURIComponent(operationId)}`, {
      method: 'GET', redirect: 'error',
      headers: { authorization: `Bearer ${hub.token}` },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
    });
    if (response.status === 404) return null;
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok !== true) fail('invalid-hub-response', `hub 返回了无效的业务响应（HTTP ${response.status}）`);
    const { ok: _ok, operation_id: _id, ...entry } = data;
    return entry;
  };

  return {
    selectedTransport() { return selection().selected; },
    // 等待引擎面（0.7.0）：direct 传输的 MCP tasks 适配器用它驱动任务终态（同一句柄空间）；
    // hub 传输经 operationStatus 读（任务句柄登记在 hub 侧）
    waitEngine,
    operationStatus,
    async call(name, args = {}) {
      let selected;
      try {
        validateTool(name, args);
        // 发送前确定新会话身份；连接结果未知时仍能按该 ID 查询，绝不自动重新创建。
        if (name === 'zcode_create_session') args = { ...args, request_id: args.request_id ?? randomUUID() };
        if (closed) fail('bridge-closed', '桥接已关闭');
        // U6（0.8.2）：zcode_hub_update 是本地工具——升级逻辑在本机仓库执行（读本地 package.json、
        // rsync 推服务器），不经 hub/direct 传输。deploy 需 ZCODE_ALLOW_HUB_DEPLOY=1（默认关闭）。
        if (name === 'zcode_hub_update') {
          const action = args.action === 'deploy' ? 'deploy' : 'check';
          if (action === 'deploy' && env.ZCODE_ALLOW_HUB_DEPLOY !== '1') {
            return { ok: false, error: 'hub-deploy-not-allowed',
              message: 'deploy 需要环境变量 ZCODE_ALLOW_HUB_DEPLOY=1（用户明确授权后才设置）；check 是只读的，随时可调用' };
          }
          const hub = config.loadHub();
          if (!hub?.url || !hub.adminToken) fail('upgrade-incorrect-hub', '未配对 hub：先 zcode-bridge pair --hub <地址>（管理 token 从标准输入读）');
          // F3：MCP deploy 永不放行降级（upgrade-downgrade-refused）；F5：force 版本一致也重部署；
          // F9：check 可带 dry_run:true 拿同一份「将变更文件」预览；R19-D：preflight 可注入（测试离线）
          const outcome = action === 'deploy'
            ? await runUpgrade({ hubUrl: hub.url, adminToken: hub.adminToken, skipConfirm: true,
              allowDowngrade: false, force: args.force === true, fetcher, preflight: upgradePreflight })
            : args.dry_run === true
              ? await runUpgrade({ hubUrl: hub.url, adminToken: hub.adminToken, skipConfirm: true,
                dryRun: true, fetcher, preflight: upgradePreflight }) // R19-A：预览独立于部署决策，不需要 force
              : await collectUpgradeStatus({ hubUrl: hub.url, adminToken: hub.adminToken, fetcher });
          return { ok: true, action: args.dry_run === true && action === 'check' ? 'dry-run' : action, ...outcome };
        }
        const settings = selection();
        selected = settings.selected;
        if (selected === 'hub') return await runHub(settings.hub, name, args);
        const job = tail.then(() => {
          if (closed) fail('bridge-closed', '桥接已关闭');
          return runDirect(name, args);
        });
        tail = job.catch(() => {});
        return await job;
      } catch (error) {
        const knownRejection = ['invalid-arguments', 'invalid-effort', 'model-not-found', 'auth-required', 'hub-not-paired', 'invalid-transport'].includes(error?.code);
        return { ...errorResult(error, selected), ...(name === 'zcode_create_session' && args?.request_id
          ? { expectedSessionId: `sess_${args.request_id}`, ...(!knownRejection
            ? { hint: '创建结果未确认，请先按 expectedSessionId 查询，不要直接重试创建。' } : {}) } : {}) };
      }
    },
    close() { closed = true; controller.abort(); },
  };
}
