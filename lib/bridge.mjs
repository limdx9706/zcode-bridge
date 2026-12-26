// 通用业务入口：选择 direct / hub、验证参数、处理连接释放。网络失败不切换传输或重发。
// R20：设备目录与多设备路由——hub/direct 共享解析算法（lib/device-directory.mjs）；
// direct 用账号只读发现（probeRelayDevices）选择远端设备；实例级 zcode_select_device；
// 等待句柄带完整目标快照，wait 按句柄目标连接（不受环境默认/当前选择影响）。
import { loadAuth, loadLink, authSummary, loadHub, loadCodexToken, home } from './auth.mjs';
import { withRelay, describeRelay, publicSummary } from './terminal.mjs';
import { createSessionService, feedViewOf } from './session-service.mjs';
import { createExecutionWait, isOperationId, waitMaxBudgetMs } from './execution-wait.mjs';
import { desktopCompatibility } from './compat.mjs';
import { collectUpgradeStatus, runUpgrade, sshPreflight } from './upgrade.mjs';
import { canonicalAccountId, deviceRefOf, normalizeAliasInput, parseDeviceIdentifier,
  normalizeProbeRow, buildDeviceUniverse, resolveInUniverse, resolveDisplayName, selectWindowForSession } from './device-directory.mjs';
import { createDeviceMetadata } from './device-metadata.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { modelQuery, taskFields, taskRoutes } from './collaboration/tools.mjs';
import { reviewIssue } from './collaboration/contract.mjs';
import {taskStore} from './collaboration/store.mjs';
import {handleTask} from './collaboration/service.mjs';

// Hub clients send HTTP requests. Load the desktop SDK on the first direct connection.
async function probeRelayDevices(options) {
  const protocol = await import('../vendor/codex-mobile-bridge/zcode-official/protocol.mjs');
  return protocol.probeRelayDevices(options);
}

export const TOOL_NAMES = [...Object.keys(taskRoutes),'zcode_status', 'zcode_list_sessions', 'zcode_read_session', 'zcode_send_message', 'zcode_list_models', 'zcode_create_session', 'zcode_resolve_interaction', 'zcode_list_devices', 'zcode_stop_session', 'zcode_archive_sessions', 'zcode_pin_session', 'zcode_wait', 'zcode_hub_update', 'zcode_rename_device', 'zcode_select_device', 'zcode_takeover_full_access', 'zcode_reconcile_send', 'zcode_goal_get', 'zcode_goal_set', 'zcode_goal_pause', 'zcode_goal_resume', 'zcode_goal_clear'];
const SID = /^sess_[A-Za-z0-9-]{8,}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED = {
  ...taskFields,
  zcode_status: ['device'], zcode_list_sessions: ['workspace', 'q', 'limit', 'device'],
  zcode_read_session: ['session_id', 'limit', 'full', 'include_state', 'device'],
  zcode_send_message: ['session_id', 'text', 'mode', 'wait_seconds', 'auto_approve', 'device'],
  zcode_list_models: ['device', ...modelQuery],
  zcode_create_session: ['workspace', 'model', 'effort', 'text', 'request_id', 'device'],
  zcode_resolve_interaction: ['session_id', 'interaction_id', 'option_id', 'options', 'text', 'action', 'device'],
  zcode_list_devices: ['device'],
  zcode_stop_session: ['session_id', 'device'],
  zcode_archive_sessions: ['session_ids', 'archived', 'device'],
  zcode_pin_session: ['session_id', 'pinned', 'device'],
  zcode_wait: ['operation_id', 'timeout_ms', 'device'],
  zcode_hub_update: ['action', 'force', 'dry_run'],
  zcode_rename_device: ['device', 'name', 'if_revision'],
  zcode_select_device: ['device'],
  // R29-2：显式接管为完全访问（yolo）——应用控制入口建的 build 会话空闲时切换
  zcode_takeover_full_access: ['session_id', 'device'],
  // R29-4：send-unconfirmed 对账——按 command_id 核对输入是否已送达（已执行→operation_id 续等；未送达→可安全重发）
  zcode_reconcile_send: ['session_id', 'command_id', 'device'],
  // R28-B：Goal 工具——get 只读；set 默认不覆盖；pause/resume/clear 绑定当前 targetId + 官方 CAS
  zcode_goal_get: ['session_id', 'device'],
  zcode_goal_set: ['session_id', 'objective', 'replace', 'expected_goal_id', 'device'],
  zcode_goal_pause: ['session_id', 'expected_goal_id', 'revision', 'log_epoch', 'device'],
  zcode_goal_resume: ['session_id', 'expected_goal_id', 'revision', 'log_epoch', 'device'],
  zcode_goal_clear: ['session_id', 'expected_goal_id', 'device'],
};
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
/** R32-2：direct 重连窗口（env 默认 30s）与连接失败原因。reason 原样保留，供回执与回退分类使用。 */
const envMs = (value, fallback) => {
  const raw = Number(value);
  return Number.isInteger(raw) && raw > 0 ? raw : fallback;
};
const connectionReason = error => String(error?.code ?? error?.reason ?? error?.message ?? error ?? 'bridge-failed');
/** R32-4：连接阶段的重试分类。认证/归属/参数/调用方取消没有重试价值；终端名额不可反抢。 */
const connectionRetryClass = reason => {
  const code = String(reason ?? '');
  if (code === 'terminal-replaced') return 'kick';
  if (code === 'device-offline') return 'device';
  if (['socket-closed', 'heartbeat-timeout', 'rpc-degraded', 'connection-timeout', 'http-failed',
    'socket-failed', 'relay-failed', 'disconnected', 'bridge-degraded'].includes(code)) return 'connection';
  return 'none';
};
const pauseWithAbort = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted || ms <= 0) return resolve();
  const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
  const timer = setTimeout(finish, ms);
  signal?.addEventListener('abort', finish, { once: true });
});
/** 0.4.0/0.6.0 新工具：旧 hub 返回 404 not-found 时明确要求升级（不回退 direct）。
 *  R20：rename/select 也是新工具——旧 hub 无路由 → hub-upgrade-required。 */
const NEW_TOOLS = new Set(['zcode_resolve_interaction', 'zcode_list_devices', 'zcode_stop_session', 'zcode_archive_sessions', 'zcode_pin_session', 'zcode_wait', 'zcode_rename_device', 'zcode_select_device', 'zcode_takeover_full_access', 'zcode_reconcile_send', 'zcode_goal_get', 'zcode_goal_set', 'zcode_goal_pause', 'zcode_goal_resume', 'zcode_goal_clear']);

/** direct 模式的等待引擎：读者在每次等待时绑定当前连接的 environment（轻量摘要读取 + 无 yolo
 *  的权威分类），句柄落盘到凭据目录——MCP 常驻进程内跨调用等待；新 CLI 进程也能按落盘句柄续等
 *  （打开自己的 relay 轮询同一 inputId 边界）。serviceRef 惰性解析（bridge 内 service 与引擎互相引用）。
 *  R29-1：direct 的等待走官方 SessionDataLayer（environment.acquireWorkspace，订阅型会话投影）+
 *  onAgentRuntimeExited 事件——等待期间零轮询读取、readState 不再 attach→detail→detach
 *  （不占设备独占执行位）；投影未就绪/订阅不可用时回落既有轮询路径。 */
export function createDirectWaitEngine({ serviceRef = (() => null), file = path.join(home(), 'operations.json'), overrides = {} } = {}) {
  const waitEngine = createExecutionWait({ file, ...overrides });
  /** direct 观察者：官方 store（getState/subscribe）+ 运行时退出事件，投影接口与 hub feed 同形状。 */
  const createDirectFeed = (environment, { workspacePath, sessionId }) => {
    try {
      const agent = environment.services?.zcodeAgentService;
      const lease = typeof environment.acquireWorkspace === 'function'
        ? environment.acquireWorkspace({ workspacePath }, agent)
        : null;
      if (!lease) return null;
      const sessionLease = lease.layer.acquire(sessionId);
      const store = sessionLease.store;
      // 官方 store 顶层是订阅状态机（status/subscriptionId…），会话投影嵌在 snapshot 字段下——
      // 喂给 feedViewOf 的必须是投影本体（与 hub broker 投影同形状：control/pending/rows 在顶层）。
      const projectionOf = raw => raw?.snapshot ?? null;
      // R32-1/R32-3：连接失联与帧时点都是连接级事实——订阅对象存在不再等于健康。
      const state = { raw: projectionOf(store.getState?.()), rawFresh: true, lastRuntimeExit: null,
        preExitRaw: null, waiters: new Set(), frames: 0, loss: null, lastFrameAt: Date.now() };
      const wake = () => { for (const resolve of [...state.waiters]) resolve(); state.waiters.clear(); };
      const noteLoss = value => {
        if (state.loss) return;
        state.loss = { reason: value?.reason ?? 'disconnected', at: value?.at ?? Date.now() };
        wake(); // 断开立即放行挂等者，不等 waitForChange 的超时
      };
      const disposeLoss = typeof environment.onConnectionLoss === 'function'
        ? environment.onConnectionLoss(noteLoss) : null;
      if (!state.loss) {
        const prior = typeof environment.connectionLoss === 'function' ? environment.connectionLoss() : null;
        if (prior) noteLoss(prior);
      }
      const connected = () => environment.relay?.connected !== false && !state.loss;
      const healthy = () => Boolean(unsubscribe) && connected();
      let unsubscribe = null;
      try {
        unsubscribe = store.subscribe?.(() => {
          state.frames += 1; state.lastFrameAt = Date.now();
          state.raw = projectionOf(store.getState?.()) ?? state.raw; state.rawFresh = true; wake();
        }) ?? null;
        if (state.raw) wake(); // 订阅时刻的现有投影直接可用
      } catch { unsubscribe = null; }
      let disposeExit = null;
      try {
        const disposable = agent?.onAgentRuntimeExited?.(payload => {
          if (payload?.workspaceKey && payload.workspaceKey !== workspacePath) return;
          // R31-1：退出前最后一份权威投影留底（官方 store 的投影恒权威）——运行时退出时在途与否只认它
          state.preExitRaw = state.raw;
          state.lastRuntimeExit = { workspaceKey: payload?.workspaceKey ?? null, exitCode: payload?.exitCode ?? null,
            signal: payload?.signal ?? null, cause: payload?.cause ?? null, exitedAt: payload?.exitedAt ?? Date.now() };
          wake();
        });
        disposeExit = typeof disposable === 'function' ? () => { try { disposable(); } catch { /* 已断开 */ } }
          : (typeof disposable?.dispose === 'function' ? () => disposable.dispose() : null);
      } catch { disposeExit = null; }
      return {
        healthy,
        rawState: () => state.raw,
        viewFresh: () => state.rawFresh,
        view: () => feedViewOf({ rawState: () => state.raw, viewFresh: () => state.rawFresh, healthy }),
        lastRuntimeExit: () => state.lastRuntimeExit,
        // R32-1：失联原因与时刻取自协议层 stop(reason)，引擎据此直接结算而不挂到预算耗尽。
        loss: () => state.loss,
        // R32-3：距上一帧的毫秒数；订阅建立时刻计一帧，零帧静默据此触发保活读取。
        silentFor: () => Date.now() - state.lastFrameAt,
        // R31-3：帧计数与 hub feed 同契约——冷却期来帧须立即放行（等后台/排队的新帧不等 15s）
        status: () => ({ frames: state.frames, subState: unsubscribe ? 'live' : 'connecting' }),
        // R31-1：退出前最后一份权威投影的判定视图（与 hub feed 同契约；无留底为 null）
        preExitView: () => (state.preExitRaw
          ? feedViewOf({ rawState: () => state.preExitRaw, viewFresh: () => true, healthy: () => true })
          : null),
        waitForChange: ({ signal = null, timeoutMs = 30_000 } = {}) => new Promise(resolve => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', finish);
            state.waiters.delete(resolve);
            resolve();
          };
          const timer = setTimeout(finish, Math.max(0, Math.min(Number(timeoutMs) > 0 ? timeoutMs : 30_000, 120_000)));
          state.waiters.add(resolve);
          signal?.addEventListener('abort', finish, { once: true });
        }),
        dispose: () => {
          wake();
          try { disposeLoss?.(); } catch { /* 连接已释放 */ }
          try { typeof unsubscribe === 'function' && unsubscribe(); } catch { /* 已断开 */ }
          try { disposeExit?.(); } catch { /* 已断开 */ }
          try { sessionLease.release?.(); } catch { /* 已释放 */ }
          try { lease.release?.(); } catch { /* 已释放 */ }
        },
      };
    } catch { return null; } // acquireWorkspace 不可用（旧 runtime/未连接）：纯轮询路径
  };
  return {
    register: fields => waitEngine.register(fields),
    get: operationId => waitEngine.get(operationId),
    wait: async (environment, operationId, options = {}) => {
      const service = serviceRef();
      if (!service) throw Object.assign(new Error('等待引擎未绑定业务服务'), { code: 'bridge-failed' });
      const entry = waitEngine.get(operationId);
      const feed = entry?.workspace && entry?.session_id
        ? createDirectFeed(environment, { workspacePath: entry.workspace, sessionId: entry.session_id })
        : null;
      try {
        return await waitEngine.wait({
          readHistory: op => service.history(environment, { session_id: op.session_id, limit: 60 }),
          readState: (op, { budgetMs, authoritative = false } = {}) => {
            // R29-1：订阅健康且投影就绪 → 权威视图来自官方 store（零 RPC、不占独占执行位）
            const view = authoritative ? null : feed?.view?.() ?? null;
            if (view) return { ...view, verdict_source: 'subscription' };
            return service.inspect(environment, { session_id: op.session_id, budgetMs: budgetMs ?? null });
          },
          feed: () => feed,
          // R29-2：句柄回合内的 permission 审批自动批准走 respond（与 zcode_resolve_interaction 同一条命令链）
          resolve: (op, answer) => service.respond(environment, { session_id: op.session_id,
            interaction_id: answer.interactionId, option_id: answer.optionId }),
        }, operationId, { ...options, callerWait: true });
      } finally {
        try { feed?.dispose?.(); } catch { /* 已释放 */ }
      }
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
  if (name === 'zcode_task_review') {
    const issue = reviewIssue(args);
    if (issue) fail('invalid-arguments', issue);
  }
  const needsSession = ALLOWED[name].includes('session_id') && !['zcode_task_inspect','zcode_list_models'].includes(name);
  if ((needsSession || args.session_id !== undefined) && (typeof args.session_id !== 'string' || !SID.test(args.session_id))) fail('invalid-arguments', 'session_id 必须是完整的 sess_ 会话 ID');
  const maxLimit = name === 'zcode_task_inspect' && ['execution', 'recall'].includes(args.view) ? 50000 : 200;
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > maxLimit))
    fail('invalid-arguments', 'limit 必须是 1–' + maxLimit + ' 的整数');
  if(taskRoutes[name]&&(args.goal!==undefined&&typeof args.goal!=='boolean'||args.offset!==undefined&&(!Number.isSafeInteger(args.offset)||args.offset<0)||
    args.effort!==undefined&&(typeof args.effort!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(args.effort))))
    fail('invalid-arguments','Invalid goal, effort or offset');
  if (args.open_only !== undefined && typeof args.open_only !== 'boolean') fail('invalid-arguments', 'open_only must be a boolean');
  if (args.full !== undefined && typeof args.full !== 'boolean') fail('invalid-arguments', 'full 必须是布尔值');
  if (args.auto_approve !== undefined && typeof args.auto_approve !== 'boolean') fail('invalid-arguments', 'auto_approve 必须是布尔值');
  if (args.include_state !== undefined && typeof args.include_state !== 'boolean') fail('invalid-arguments', 'include_state 必须是布尔值');
  if (ALLOWED[name].includes('interaction_id') &&
    (typeof args.interaction_id !== 'string' || !args.interaction_id.trim() || args.interaction_id.length > 200)) fail('invalid-arguments', 'interaction_id 必须是非空的交互 ID');
  if (args.device !== undefined && (typeof args.device !== 'string' || !args.device.trim() || args.device.length > 200)) fail('invalid-arguments', 'device 必须是设备标识（device_ref / 完整 device_mid / 完整 device_sid，用 zcode_task_inspect(view=devices) 查看）');
  if (name === 'zcode_reconcile_send' && (typeof args.command_id !== 'string' || !UUID.test(args.command_id)))
    fail('invalid-arguments', 'command_id 必须是发送回执里返回的 UUID');
  if (name === 'zcode_rename_device') {
    if (typeof args.device !== 'string' || !args.device.trim() || args.device.length > 200) fail('invalid-arguments', 'device 必填（device_ref / 完整 device_mid / 完整 device_sid；不从默认设备推断）');
    // name：字符串必填；空串=清除别名；控制字符/双向控制拒绝；1–64 码点
    const check = normalizeAliasInput(args.name);
    if (check.error) fail(check.error === 'invalid-characters' ? 'invalid-characters' : 'invalid-arguments', check.message);
    if (args.if_revision !== undefined && (!Number.isSafeInteger(args.if_revision) || args.if_revision < 0)) {
      fail('invalid-arguments', 'if_revision 必须是非负安全整数（设备列表/上次 rename 返回的 revision）');
    }
  }
  if (name === 'zcode_select_device') {
    if (typeof args.device !== 'string' || !args.device.trim() || args.device.length > 200) fail('invalid-arguments', 'device 必填（device_ref / 完整 device_mid / 完整 device_sid）');
  }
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
    if (typeof args.model !== 'string' || !/^[^\s/]+\/[^\s]+$/.test(args.model)) fail('invalid-arguments', 'model 必须是 zcode_task_inspect(view=models) 返回的 provider/model 标识');
    if (args.effort !== undefined && (typeof args.effort !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(args.effort))) fail('invalid-arguments', 'effort 无效，请使用模型目录提供的值');
    if (args.request_id !== undefined && (typeof args.request_id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(args.request_id))) fail('invalid-arguments', 'request_id 必须是 UUID');
  }
  if (['zcode_goal_set', 'zcode_goal_pause', 'zcode_goal_resume', 'zcode_goal_clear'].includes(name)) {
    // set 允许空串=已知当前没有 Goal；其余三个必须绑定一个存在的 targetId
    const emptyAllowed = name === 'zcode_goal_set';
    if (typeof args.expected_goal_id !== 'string' || args.expected_goal_id.length > 200 ||
        (!emptyAllowed && !args.expected_goal_id.trim()))
      fail('invalid-arguments', 'expected_goal_id 必填：用 zcode_task_inspect(view=goal, session_id) 读取当前 targetId（set 无目标时传空串），防止操作落到替换后的新目标');
  }
  if (name === 'zcode_goal_set') {
    if (typeof args.objective !== 'string' || !args.objective.trim() || args.objective.length > 4000)
      fail('invalid-arguments', 'objective 必须是 1–4000 字的目标正文');
    if (args.replace !== undefined && typeof args.replace !== 'boolean') fail('invalid-arguments', 'replace 必须是布尔值（默认 false，不覆盖已有 Goal）');
  }
  if (['zcode_goal_pause', 'zcode_goal_resume'].includes(name)) {
    if (args.revision !== undefined && (!Number.isSafeInteger(args.revision) || args.revision < 0))
      fail('invalid-arguments', 'revision 必须是非负安全整数（zcode_task_inspect(view=goal, session_id) 返回的快照 revision）');
    if (args.log_epoch !== undefined && (typeof args.log_epoch !== 'string' || !args.log_epoch.trim() || args.log_epoch.length > 200))
      fail('invalid-arguments', 'log_epoch 必须是 zcode_task_inspect(view=goal, session_id) 返回的非空字符串');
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
    if (args.mode !== undefined && !['auto', 'send', 'queue', 'guide'].includes(args.mode)) fail('invalid-arguments', 'mode 必须是 auto / send / queue / guide');
    if (args.wait_seconds !== undefined && (!Number.isInteger(args.wait_seconds) || args.wait_seconds < 0 || args.wait_seconds > 300)) fail('invalid-arguments', 'wait_seconds 必须是 0–300 的整数');
  }
  return args;
}

export function errorResult(error, transport) {
  const rawCode = String(error?.code ?? error?.reason ?? error?.message ?? 'bridge-failed');
  // R32-5：连接层原始码不再裸出——归一为带提示的错误码，原始码放 reason。
  const connectionCodes = new Set(['socket-closed', 'socket-failed', 'heartbeat-timeout', 'rpc-degraded',
    'connection-timeout', 'http-failed', 'relay-failed', 'bridge-degraded', 'disconnected',
    'channelclient disposed', 'connection closed', 'disposed']);
  const normalized = connectionCodes.has(rawCode.toLowerCase()) ? 'upstream-unreachable' : rawCode;
  const code = normalized;
  const hints = {
    'auth-required': '智谱登录缺失或失效：执行 zcode-bridge login --link <桌面远控链接>，hub 用户加 --push。',
    'upstream-login-required': 'hub 的智谱登录已失效：在桌面机执行 zcode-bridge login --push 后重试。',
    'device-offline': '已自动重试 5 秒仍不在线。另一个终端刚断开时该状态会短暂出现；桌面端的远控开关没打开时才是真离线。',
    'device-not-owned': '账号与远控链接不匹配或链接已变化，请复制桌面端新链接后执行 login --link。',
    'terminal-replaced': '远控终端被另一连接替换；该设备由 hub 常驻连接服务时用 hub 传输，否则另一个远控终端连上了同一设备（每台设备只保留一个终端）。不要反抢，稍后同句柄续等会重新占用终端。',
    'upstream-unreachable': '桌面连接不可达（原始原因见 reason）；任务不受影响，恢复后用同一 operation_id 续等，不要重新发送任务。',
    'upstream-reconnecting': '连接在发出前断开（原因见 reason），消息未送达；稍后用同一内容重试。',
    'connection-timeout': '连接桌面端超时，请检查远控是否在线以及远控链接是否有效。',
    'awaiting-input': '会话正在等待交互回答：用 zcode_task_inspect(view=history, session_id, include_state=true) 查看 pending，再用 zcode_resolve_interaction 作答。',
    'interaction-already-resolved': '该交互已结束或已被其他客户端处理；重新读取会话状态确认最新 pending。',
    'invalid-option': '所选选项不在该交互的可选项内：回执里的 interaction 列出了可选项（表单题用 value），据此改写后重试。',
    'invalid-answer': '答案形状与交互类型不匹配：permission 类用 option_id 选一个选项；回执里的 interaction 列出了可选项。',
    'interaction-kind-unsupported': '该类交互不支持远程代答（permission 审批可代答：option_id 选选项；workspaceHookReview/pluginInstall 类请在桌面端处理）。',
    'state-unavailable': '桌面原生会话订阅尚未就绪，稍后重试。',
    'device-requires-hub': 'direct 只能操作本机链接对应桌面；选择其他设备请先 pair 到 hub 并改用 hub 传输。',
    'device-not-found': '设备不在可访问账号内：用 zcode_task_inspect(view=devices) 核对 device_mid / device_ref。',
    'device-ambiguous': '设备标识命中多台设备（不同账号或同 SID 多设备）：用候选里的完整 device_ref 指定目标，不要重试同一标识。',
    'device-window-ambiguous': '该设备有多个在线窗口：用候选中的完整 device_sid 显式选择一个窗口。',
    'device-selection-required': '账号内有多台在线设备且没有默认目标：用 zcode_task_inspect(view=devices) 选择设备，在 device 填入其 device_ref。',
    'operation-target-unknown': '旧等待句柄没有目标快照，且无法证明原绑定；请查看原会话确认结果，不要按当前默认设备重试。',
    'metadata-conflict': '别名 revision 冲突：回执 current 是当前值；重新读取后带新 if_revision 提交。',
    'metadata-busy': '设备元数据忙（另一进程持有写锁）：稍后重试同一操作。',
    'metadata-corrupt': '设备元数据文件损坏（原文件保留未改写）：请手工检查该文件后重试。',
    'metadata-write-failed': '设备别名写入失败：未生效，请检查权限/磁盘后重试。',
    'invalid-characters': '名称含控制字符或双向文字控制字符：请去除后重试。',
    'not-running': '会话当前没有可停止的前台执行（与官方 Stop 按钮同门控）。',
    'transport-unsupported': '该操作需要 hub 传输：先 pair 到 hub 并配置 ZCODE_HUB_URL / ZCODE_HUB_TOKEN。',
    'hub-upgrade-required': 'hub 版本过旧（该能力需要 ≥0.6.0）：升级 hub 后重试；不会自动回退 direct。',
    'operation-unknown': '等待句柄不存在：句柄属于登记它的传输侧与进程（hub 句柄走 hub 传输、direct 句柄走 direct 且只在本机登记过）；不要据此重发任务。',
    'operation-device-mismatch': 'operation_id 属于另一台设备：省略 device 参数（按句柄登记的目标等待）或传与 send 时一致的 device_mid。',
    'upgrade-incorrect-hub': '升级目标校验失败：healthz / admin/status 与已配对 hub 不匹配，拒绝部署（防止把代码推到错误的服务器）。',
    'goal-exists': '该会话已有 Goal：set 默认不覆盖；确认替换请显式传 replace=true。',
    'goal-not-found': '该会话当前没有 Goal：先读取状态，不要重试变更。',
    'goal-changed': '目标已变化（targetId / 内容不匹配）：重新用 zcode_task_inspect(view=goal, session_id) 读取后再操作，不要重试旧 targetId。',
    'goal-busy': '会话忙、有未答交互、队列非空或处于计划模式：结束后再变更 Goal。',
    'goal-state-conflict': '当前 Goal 状态不适合该操作：先读取状态确认。',
    'goal-native-unsupported': '当前桌面/传输不支持该 Goal 操作（没有对应的原生服务或 V4 命令）：未执行、未停止会话，不要伪报成功。',
    'goal-not-applied': '桌面未受理 Goal 操作（ACK 非 accepted）：重新读取状态，不要重试未经确认的写入。',
    'hub-required-for-queue': '排队需要已配对且同设备匹配的 hub；未配置时排队不可用，不会静默回退到不持久化的桌面队列。',
    'hub-device-mismatch': '已配对的 hub 上没有当前设备：排队不可用，不会回退桌面队列。',
    'hub-request-failed': 'hub 请求失败：核对 hub 地址/令牌/在线状态；未确认的排队输入不要重发。',
    'operation-not-cancellable': '该输入已被派发或已结束：不能取消，请到会话里处理。',
    'operation-not-owned': '该句柄属于另一台设备/窗口：不能跨设备取消。',
  };
  return { ok: false, error: code, ...(transport ? { transport } : {}),
    ...(normalized !== rawCode || error?.reason !== undefined ? { reason: error?.reason ?? rawCode } : {}),
    message: String(error?.message || code),
    hint: hints[code] ?? '操作未完成（错误码见 error / reason）；按提示核对后重试，已受理的任务用同一 operation_id 续等，不要重发。',
    // R20-C：歧义/冲突类错误带候选与当前值（调用方据此改写目标或重试）
    ...(Array.isArray(error?.candidates) ? { candidates: error.candidates } : {}),
    ...(error?.current && typeof error.current === 'object' ? { current: error.current } : {}) };
}

export function createBridge({ transport, env = process.env, fetcher = globalThis.fetch,
  connect = withRelay, service, upgradePreflight = sshPreflight,
  upgradeExec = null, // R21 后补注入点：zcode_hub_update 的 exec（缺省=真实进程执行；离线测试注入桩）
  deviceProbe = probeRelayDevices,
  config = { loadAuth, loadLink, authSummary, loadHub, loadCodexToken, home } } = {}) {
  const controller = new AbortController();
  // R20-C/D：direct 设备目录——别名元数据（本机文件）、实例级选择、按目标的执行队列。
  // R20-D：队列由全桥单 tail 改为按 account+MID+SID——同一目标串行，A wait 不阻塞 B 读写；
  // 元数据/选择/列表不占 WS 执行队列。close 取消全部等待、拒绝排队中的任务。
  const bridgeHome = config.home ?? home; // 旧测试注入的 config 可能没有 home——回落真实目录解析
  const metadata = createDeviceMetadata({ file: path.join(bridgeHome(), 'device-metadata.json') });
  // direct 等待引擎：读者在每次连接内绑定 environment（轻量摘要读取 + 无 yolo 的权威分类），
  // 注册表落盘到凭据目录——MCP 常驻进程跨调用等待，新 CLI 进程按落盘句柄续等。
  // （句柄与元数据同目录：生产=auth.home；测试注入 config.home 即整体隔离。）
  const waitEngine = createDirectWaitEngine({ serviceRef: () => resolvedService, file: path.join(bridgeHome(), 'operations.json') });
  // service 缺省时与等待引擎互相引用：引擎先建，service 用它注册句柄（send→operation_id）
  const resolvedService = service ?? createSessionService({ engine: waitEngine });
  let closed = false;
  // R20-C：实例级选择（zcode_select_device）——只改本 createBridge 实例的默认目标；不写
  // 本机永久配置、不影响其他 MCP 客户端/手机。select 走独立短队列：按调用顺序校验、成功才提交。
  let instanceSelection = null; // { identifier, resolved } | null
  let selectQueue = Promise.resolve();
  const queues = new Map(); // `${accountId}|${mid}|${sid}` → 尾 Promise
  const enqueueFor = (key, fn) => {
    const tail = queues.get(key) ?? Promise.resolve();
    const job = tail.catch(() => {}).then(() => {
      if (closed) fail('bridge-closed', '桥接已关闭');
      return fn();
    });
    queues.set(key, job.catch(() => {}));
    return job;
  };
  const selection = () => {
    const requested = transport ?? env.ZCODE_TRANSPORT ?? 'auto';
    if (!['auto', 'direct', 'hub'].includes(requested)) fail('invalid-transport', 'transport 必须是 auto / direct / hub');
    const hub = { url: env.ZCODE_HUB_URL || config.loadHub()?.url, token: env.ZCODE_HUB_TOKEN || config.loadCodexToken() };
    // 部分配对也保留 hub 路由并报错，防止配置损坏后意外直连踢掉常驻桥。
    const selected = requested === 'auto' ? (hub.url || hub.token ? 'hub' : 'direct') : requested;
    return { selected, hub };
  };

  // ---------- R20-C/D direct 设备目录 ----------
  /** 保存的本机远控链接（login/saveLink 的本机校验保留；远端设备不走这里）。 */
  const savedLink = () => {
    let link;
    try { link = config.loadLink(); } catch { return null; }
    if (!link) return null;
    try {
      const url = new URL(link);
      const sid = url.searchParams.get('sid');
      const mid = url.searchParams.get('mid');
      return sid && mid ? { link, sid, mid, name: url.searchParams.get('name') } : null;
    } catch { return null; }
  };
  const directAuth = () => {
    const auth = config.loadAuth();
    if (!auth) fail('auth-required', '本机尚未登录：执行 zcode-bridge login --link <桌面远控链接>');
    if (auth.expiresAt && auth.expiresAt <= Date.now()) fail('auth-required', '本机智谱登录已过期');
    return auth;
  };
  let lastGoodProbe = null; // 诊断缓存（非敏感字段，按账号隔离=单账号桥内存）；过期缓存不当在线证明
  /** 账号设备发现（R20-D）：只要有效 auth，不要求 saved link、不建 WS。
   *  过期/失效 JWT 明确 auth-required；探测失败不吞成空列表（错误码透传 + 已知设备缓存）。 */
  const directDiscover = async () => {
    const auth = directAuth();
    const identity = canonicalAccountId({ provider: auth.provider, jwt: auth.jwt, legacyName: auth.name });
    let probe;
    try {
      const rows = await deviceProbe({ jwt: auth.jwt });
      probe = { rows: Array.isArray(rows) ? rows : [], error: null };
      if (probe.rows.length) lastGoodProbe = { at: Date.now(), rows: probe.rows.map(normalizeProbeRow) };
    } catch (error) {
      if (error?.code === 'auth-required') fail('auth-required', '本机智谱登录已失效（中继拒绝）：重新执行 zcode-bridge login');
      probe = { rows: [], error: error?.code ?? 'device-probe-failed' };
    }
    const link = savedLink();
    const universe = buildDeviceUniverse({
      accounts: [{
        accountId: identity.accountId, accountSource: identity.source, probe,
        targets: link ? [{ ref: 'local', deviceMid: link.mid, deviceSid: link.sid, linkName: link.name, isDefault: true }] : [],
      }],
      metadata,
    });
    return { auth, identity, probe, link, universe };
  };
  const directReceipt = (group, sid) => ({
    device_ref: group.device_ref, device_mid: group.device_mid,
    device_sid: sid ?? group.device_sid ?? null,
    display_name: group.display_name, name_source: group.name_source, alias: group.alias,
    account_id: group.account_id,
  });
  /**
   * direct 会话目标解析（R20-C 优先级）：本次显式 device → 实例 select → 启动配置
   * （ZCODE_DEVICE > ZCODE_HUB_DEVICE）→ 既有 transport 默认（saved link）。显式目标无效/
   * 离线/发现失败不回落其他设备。无 saved link 且账号恰好一台在线设备 → 选它；多台
   * device-selection-required，零台 device-offline——不偷偷取第一台。
   */
  const requestedDeviceOf = args => {
    const raw = args.device ?? instanceSelection?.identifier ?? env.ZCODE_DEVICE ?? env.ZCODE_HUB_DEVICE;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  };
  const resolveDirectSessionTarget = async ({ universe, link, probe }, requested) => {
    if (!requested) {
      const linkGroup = link
        ? universe.find(group => group.device_mid === link.mid && (group._targets ?? []).some(t => t.deviceSid === link.sid))
          ?? universe.find(group => group.device_mid === link.mid) ?? null
        : null;
      if (linkGroup) return { mode: 'link', link, group: linkGroup, sid: link.sid }; // 既有默认：精确 ref 语义
      const online = universe.filter(group => group.online_state === 'online');
      if (online.length === 1) {
        const group = online[0];
        return { mode: 'device', group, sid: selectWindowForSession({ group, matched: 'mid' }) };
      }
      if (online.length === 0) {
        fail('device-offline', probe.error
          ? `设备发现失败（${probe.error}）：没有可确认在线的设备；本机也没有保存远控链接`
          : '账号内当前没有在线设备，且本机没有保存远控链接');
      }
      fail('device-selection-required', `账号内有多台在线设备且本机没有保存远控链接：用 device 参数选择；候选：${online.map(g => `${g.display_name}（${g.device_ref.slice(0, 14)}…）`).join('、')}`);
    }
    const { group, matched, sid } = resolveInUniverse({ universe, device: requested });
    const isLinkDevice = Boolean(link) && group.device_mid === link.mid;
    // 本机链接设备探测无结论（unknown）：不凭列表拒绝——交给连接本身核实（链接是已验证绑定）
    if (isLinkDevice && matched !== 'sid' && group.online_state === 'unknown') {
      return { mode: 'link', link, group, sid: link.sid };
    }
    const windowSid = selectWindowForSession({ group, matched, sid: sid ?? null });
    if (isLinkDevice && windowSid === link.sid) return { mode: 'link', link, group, sid: windowSid };
    return { mode: 'device', group, sid: windowSid };
  };
  /** 连到解析后的目标窗口：link 模式用保存的链接（含本机校验语义）；远端设备在账号列表
   *  验证 SID+MID 成功后合成官方远控 URL（不经 localLink 的"必须本机"校验）。 */
  /** R32-4：仅重试「业务尚未开始」的连接阶段失败——device-offline 每 0.5 秒累计 5 秒，
   *  其它连接类失败退避累计 10 秒；顶号、认证/归属/参数类不重试。run 一旦进入即原样抛错。 */
  const connectWithPhaseRetry = async (args, run, limitMs = 10_000) => {
    const startedAt = Date.now();
    let attempt = 0;
    for (;;) {
      let runEntered = false;
      const guarded = async context => { runEntered = true; return run(context); };
      try {
        return await connect(args, guarded);
      } catch (error) {
        const reason = connectionReason(error);
        const cls = runEntered ? 'none' : connectionRetryClass(reason);
        if (cls === 'none' || cls === 'kick') throw error;
        const delay = cls === 'device' ? 500 : ([500, 1_000, 2_000, 4_000][Math.min(attempt, 3)] ?? 5_000);
        const limit = cls === 'device' ? Math.min(limitMs, 5_000) : limitMs;
        if (Date.now() - startedAt + delay >= limit) throw error;
        await pauseWithAbort(delay, controller.signal);
        attempt += 1;
      }
    }
  };
  const connectDirect = (auth, target, run) => {
    const linkUrl = target.mode === 'link'
      ? target.link.link
      : `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(target.sid)}&mid=${encodeURIComponent(target.group.device_mid)}`;
    return connectWithPhaseRetry({ jwt: auth.jwt, link: linkUrl, timeoutMs: 60_000, signal: controller.signal }, run);
  };
  const queueKeyOf = (accountId, mid, sid) => `${accountId ?? ''}|${mid ?? ''}|${sid ?? ''}`;

  /** direct 元数据类设备解析（rename/select——不要求在线窗口）。已知绑定（link 设备/元数据
   *  条目）免探测可命名离线设备；否则探测核实账号归属；探测失败不凭任意 MID 建记录。 */
  const resolveDirectMetadataDevice = async device => {
    const auth = directAuth();
    const identity = canonicalAccountId({ provider: auth.provider, jwt: auth.jwt, legacyName: auth.name });
    const parsed = parseDeviceIdentifier(device);
    const link = savedLink();
    const fromEntry = entry => ({ accountId: entry.accountId, deviceMid: entry.deviceMid });
    let hit = null;
    if (parsed?.kind === 'ref') {
      const entry = metadata.getByRef(parsed.value);
      if (entry) hit = fromEntry(entry);
      else if (link && deviceRefOf(identity.accountId, link.mid) === parsed.value) {
        hit = { accountId: identity.accountId, deviceMid: link.mid };
      }
    } else if (parsed?.kind === 'id') {
      const value = parsed.value;
      if (link && (value === link.mid || value === link.sid)) hit = { accountId: identity.accountId, deviceMid: link.mid };
      if (!hit) {
        for (const entry of metadata.list()) {
          if (entry.deviceMid === value || deviceRefOf(entry.accountId, entry.deviceMid) === value) { hit = fromEntry(entry); break; }
        }
      }
    }
    if (hit) return { ...hit, auth, identity, originalName: null };
    // 未知标识：探测核实（账号内未登记设备——只读归属核实后可建元数据）
    const { probe } = await directDiscover();
    if (probe.error) {
      fail('device-not-found', `无法核实 ${device} 的账号归属（设备发现失败：${probe.error}）；未创建元数据`);
    }
    const rows = probe.rows.map(normalizeProbeRow).filter(row => row.device_mid);
    const row = rows.find(item =>
      (parsed?.kind === 'ref' ? false : (item.device_mid === parsed.value || item.device_sid === parsed.value)));
    if (!row) fail('device-not-found', `设备不在本机登录账号内：${device}（用 zcode_task_inspect(view=devices) 核对）`);
    return { accountId: identity.accountId, deviceMid: row.device_mid, auth, identity, originalName: row.name };
  };

  /** direct rename（R20-B）：只改本机元数据文件（scope=local），不连接、不配对。 */
  const runDirectRename = async args => {
    const check = normalizeAliasInput(args.name);
    if (check.error) fail(check.error === 'invalid-characters' ? 'invalid-characters' : 'invalid-arguments', check.message);
    const resolved = await resolveDirectMetadataDevice(args.device);
    const outcome = await metadata.setAlias({
      accountId: resolved.accountId, deviceMid: resolved.deviceMid, alias: check.alias,
      ...(args.if_revision !== undefined ? { ifRevision: args.if_revision } : {}),
    });
    const display = resolveDisplayName({ alias: outcome.alias, originalName: resolved.originalName,
      savedLinkName: savedLink()?.mid === resolved.deviceMid ? savedLink()?.name : null, deviceMid: resolved.deviceMid });
    return { ok: true, scope: 'local', transport: 'direct', device: {
      device_ref: outcome.device_ref, device_mid: resolved.deviceMid, alias: outcome.alias,
      original_name: resolved.originalName, display_name: display.name,
      revision: outcome.revision, unchanged: outcome.unchanged === true,
    } };
  };

  /** direct select（R20-C）：校验目标后由 call() 提交实例状态（失败不改原选择）。 */
  const runDirectSelect = async args => {
    const resolved = await resolveDirectMetadataDevice(args.device);
    const link = savedLink();
    const onlineRow = null; // select 不要求在线窗口（已核实归属的离线设备也可先选中查看）
    void onlineRow;
    const display = resolveDisplayName({ alias: metadata.get(resolved.accountId, resolved.deviceMid)?.alias ?? null,
      originalName: resolved.originalName,
      savedLinkName: link?.mid === resolved.deviceMid ? link.name : null, deviceMid: resolved.deviceMid });
    return { ok: true, scope: 'mcp-instance', transport: 'direct', device: {
      device_ref: deviceRefOf(resolved.accountId, resolved.deviceMid), device_mid: resolved.deviceMid,
      display_name: display.name, name_source: display.source,
      account_id: resolved.accountId,
    } };
  };

  /** direct 设备列表（R20-D）：账号级发现（probeRelayDevices，不建 WS）；无 saved link 也能列。
   *  探测失败明确 discovery_status/error + 已知设备缓存（不当在线证明）。 */
  const runDirectListDevices = async () => {
    const { probe, universe } = await directDiscover();
    const link = savedLink();
    const rows = universe.map(group => {
      const { _probeSids, _targets, _liveSids, ...row } = group;
      return { ...row,
        is_default: Boolean(link && group.device_mid === link.mid && (group._targets ?? []).length > 0),
        is_selected: Boolean(instanceSelection && instanceSelection.device_ref === group.device_ref) };
    }).sort((a, b) => Number(b.online) - Number(a.online) || Number(b.is_default) - Number(a.is_default));
    return { ok: true, transport: 'direct', connected: rows.some(row => row.online),
      discovery_status: probe.error ? 'failed' : 'ok',
      ...(probe.error ? {
        discovery_error: probe.error,
        ...(lastGoodProbe ? { known_devices: lastGoodProbe.rows, known_devices_at: new Date(lastGoodProbe.at).toISOString() } : {}),
        hint: '设备发现失败：在线状态未知（unknown）不代表离线；known_devices 是上次成功发现的缓存，仅供诊断',
      } : {}),
      devices: rows };
  };

  /** R28-A：direct 只用 hub 处理排队/对应句柄，其它操作保持直连；绝不因为排队去开第二条上游。 */
  const hubRequest = async (hub, method, endpoint, body = null, timeoutMs = 30_000) => {
    const base = String(hub.url).replace(/\/+$/, '');
    const response = await fetcher(base + endpoint, {
      method, redirect: 'error',
      headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) fail('hub-request-failed', `hub ${method} ${endpoint} 返回 ${response.status}：${data?.error ?? ''}`);
    return data;
  };
  const directQueueViaHub = async (hub, target, receipt, args) => {
    if (!hub.url || !hub.token) fail('hub-required-for-queue',
      'direct 模式排队需要已配对且同设备的 hub：未配置时排队不可用，不静默回退桌面队列（桌面队列不持久化且 Goal 未完成时不会自动发出）。请先 pair --hub 或改用 --transport hub');
    const rows = await hubRequest(hub, 'GET', '/v1/devices');
    const devices = Array.isArray(rows?.devices) ? rows.devices : [];
    const match = devices.find(row => String(row.device_mid ?? '') === String(target.group.device_mid)
      && (!row.device_sid || String(row.device_sid) === String(target.sid)));
    if (!match) fail('hub-device-mismatch',
      `已配对的 hub 上没有当前 direct 设备（${target.group.device_mid} / ${target.sid}）；排队不可用，不回退桌面队列`);
    const device = match.device_ref ?? receipt.device_ref ?? target.group.device_mid;
    // 显式 queue 一定入 hub deferred；auto 交给 hub 按同一份快照判定（空闲 startNow、忙则 deferred），
    // 不在这里凭猜测决定，也不静默落回桌面队列。
    const outcome = args.mode === 'queue'
      ? await hubRequest(hub, 'POST', '/v1/hub-queue/enqueue', { session_id: args.session_id, text: args.text, device })
      : await hubRequest(hub, 'POST', `/v1/sessions/${encodeURIComponent(args.session_id)}/send`,
        { text: args.text, mode: 'auto', device });
    if (!outcome?.ok) fail(outcome?.error ?? 'hub-queue-rejected', String(outcome?.message ?? 'hub 未受理排队输入'));
    return { ...outcome, device: receipt };
  };

  /** R32-2：同一台设备的单终端被顶时如实返回；配对 hub 的提示只说事实，不反抢。 */
  const directWaitLossReceipt = (operationId, loss, reconnects, terminal) => {
    const stored = typeof config.loadHub === 'function' ? config.loadHub() : null;
    const paired = Boolean(stored?.url && stored?.adminToken) || Boolean(env.ZCODE_HUB_URL && env.ZCODE_HUB_TOKEN);
    return {
      ok: true, structured: true, status: 'unknown',
      error: terminal ? 'terminal-replaced' : 'upstream-unreachable',
      connection_lost: loss ?? { reason: terminal ? 'terminal-replaced' : 'connection-timeout', at: Date.now() },
      operation: { operation_id: operationId }, reconnects,
      message: terminal
        ? '任务不受影响，句柄已保留；用同一 operation_id 续等会重新占用远控终端，不要重新发送任务'
        : `桌面连接不可达（${(loss?.reason ?? 'connection-timeout')}）；任务不受影响，句柄已保留，稍后用同一 operation_id 续等，不要重新发送任务`,
      ...(terminal ? { hint: paired
        ? '该设备由本机 hub 常驻连接服务持有，direct 会被立即顶号；请用 hub 传输等待同一 operation_id'
        : '另一个远控终端（官方远控网页、手机页或另一个客户端）连上了同一设备；中继每台设备同时只保留一个终端' } : {}),
    };
  };

  /** direct wait（R20-E）：先查句柄再连对应设备——绝不先连当前默认；无显式 device 时完全按
   *  句柄目标（忽略实例 select/启动配置/环境变量/后来改变的 legacy link）。显式 device 只用于核对。
   *  R28-A：排队句柄由 hub 派发，等待也走 hub 的同一 operation_id，不打开 direct 上游。
   *  R32-2：非顶号断线在同一次调用里退避重连续等，总预算与重连窗口从调用开始计。 */
  const runDirectWait = async (args, auth) => {
    const handle = waitEngine.get(args.operation_id);
    if (!handle) throw Object.assign(new Error(`等待句柄不存在：${args.operation_id}（direct 句柄只在本机登记过；hub 句柄请走 hub 传输）`), { code: 'operation-unknown' });
    if (handle.hub_operation_id) {
      const hub = selection().hub;
      if (!hub.url || !hub.token) fail('hub-required-for-queue', '该句柄由 hub 排队派发，等待需要已配对的 hub；没有 hub 时无法确认执行结果，不会重发输入');
      return hubRequest(hub, 'POST', '/v1/operations/wait', { operation_id: handle.hub_operation_id,
        ...(handle.target_snapshot?.device_mid ? { device: handle.target_snapshot.device_mid } : {}),
        ...(args.timeout_ms !== undefined ? { timeout_ms: args.timeout_ms } : {}) },
      Math.min(waitMaxBudgetMs() + 30_000, Number(args.timeout_ms ?? waitMaxBudgetMs()) + 30_000));
    }
    let snapshot = handle.target_snapshot ?? null;
    if (!snapshot) {
      // 旧 direct 句柄（0.9 前）：direct 当时只能操作 saved link 那台——链接存在即原绑定证明；
      // 链接也没有时无法证明，保守拒绝（不按当前默认猜测）。
      const link = savedLink();
      if (!link) throw Object.assign(new Error('旧句柄没有目标快照，且本机已无保存的远控链接——无法证明原绑定；请查看原会话确认结果'), { code: 'operation-target-unknown' });
      snapshot = { transport: 'direct', account_id: canonicalAccountId({ provider: auth.provider, jwt: auth.jwt, legacyName: auth.name }).accountId,
        device_ref: deviceRefOf(canonicalAccountId({ provider: auth.provider, jwt: auth.jwt, legacyName: auth.name }).accountId, link.mid),
        device_mid: link.mid, device_sid: link.sid, legacy_provenance: true };
    }
    if (typeof args.device === 'string' && args.device.trim()) {
      const given = args.device.trim().toLowerCase();
      const candidates = [snapshot.device_ref, snapshot.device_mid, snapshot.device_sid]
        .filter(Boolean).map(value => String(value).toLowerCase());
      if (!candidates.includes(given)) {
        fail('operation-device-mismatch', `operation_id 属于另一台设备（${snapshot.device_mid}）：省略 device 参数（按句柄登记的目标等待）或传与 send 时一致的 device_mid/device_ref`);
      }
    }
    const link = savedLink();
    const sameAsLink = link && link.mid === snapshot.device_mid && link.sid === snapshot.device_sid;
    const linkUrl = sameAsLink ? link.link
      : `https://zcode.z.ai/remote/v4?sid=${encodeURIComponent(snapshot.device_sid)}&mid=${encodeURIComponent(snapshot.device_mid)}`;
    const startedAt = Date.now();
    const waitBudgetMs = Number(args.timeout_ms) > 0 ? Math.min(Number(args.timeout_ms), waitMaxBudgetMs()) : 45_000;
    const deadline = startedAt + waitBudgetMs;
    const reconnectDeadline = startedAt + envMs(env.ZCODE_DIRECT_RECONNECT_MS, 30_000);
    const backoffs = [500, 1_000, 2_000, 4_000];
    return enqueueFor(queueKeyOf(snapshot.account_id, snapshot.device_mid, snapshot.device_sid), async () => {
      let reconnects = 0;
      let lastLoss = null;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return directWaitLossReceipt(args.operation_id, lastLoss, reconnects, false);
        // R32-6：重连窗口终点必须在 try 外——catch 与窗口耗尽判断都要用它。
        // 曾写在 try 内，失联/连接失败路径抛 ReferenceError（受控测试 R32-6-2/4 暴露）。
        const stopAt = Math.min(deadline, reconnectDeadline);
        try {
          const outcome = await connectWithPhaseRetry(
            { jwt: auth.jwt, link: linkUrl, timeoutMs: 60_000, signal: controller.signal },
            async ({ environment }) => {
              const receipt = await waitEngine.wait(environment, args.operation_id,
                { budgetMs: Math.max(250, remaining), requestedBudgetMs: args.timeout_ms ?? null,
                  signal: controller.signal, callerWait: true });
              return { receipt, loss: typeof environment.connectionLoss === 'function' ? environment.connectionLoss() : null };
            }, Math.max(0, Math.min(10_000, stopAt - Date.now())));
          const receipt = outcome?.receipt;
          const reason = outcome?.loss?.reason ?? receipt?.connection_lost?.reason ?? null;
          lastLoss = outcome?.loss ?? receipt?.connection_lost ?? lastLoss;
          if (reason === 'terminal-replaced') return directWaitLossReceipt(args.operation_id, lastLoss, reconnects, true);
          // 失联（含连续读取失败）不是结论：句柄保留，退避重连续等；其余结果原样返回。
          if (!(receipt?.status === 'unknown' && receipt?.error === 'upstream-unreachable')) {
            return { ...receipt, ...(reconnects ? { reconnects } : {}) };
          }
        } catch (error) {
          const reason = connectionReason(error);
          lastLoss = { reason, at: Date.now() };
          if (reason === 'terminal-replaced') return directWaitLossReceipt(args.operation_id, lastLoss, reconnects, true);
          if (connectionRetryClass(reason) === 'none') throw error;
        }
        if (Date.now() >= stopAt) return directWaitLossReceipt(args.operation_id, lastLoss, reconnects, false);
        await pauseWithAbort(Math.min(backoffs[Math.min(reconnects, backoffs.length - 1)] ?? 5_000, stopAt - Date.now()), controller.signal);
        if (controller.signal.aborted) fail('bridge-closed', '桥接已关闭');
        reconnects += 1;
      }
    });
  };

  /** 会话类回执附实际解析的设备（R20-C）。 */
  const withDevice = (payload, receipt) => {
    if (!receipt || !payload || typeof payload !== 'object') return payload;
    return { ...payload, device: receipt };
  };

  const runDirect = async (name, args, managed=false) => {
    // 元数据/选择/列表：不占 WS 执行队列、不建连接（R20-C/D）
    if (name === 'zcode_rename_device') return runDirectRename(args);
    if (name === 'zcode_select_device') return runDirectSelect(args);
    if (name === 'zcode_list_devices') return runDirectListDevices();
    const auth = config.loadAuth();
    if (!auth) {
      if (name === 'zcode_status') {
        return { ok: true, transport: 'direct', auth: config.authSummary(), linkSaved: Boolean(config.loadLink()),
          upstream: { connected: false }, hint: '请先执行 zcode-bridge login --link <桌面远控链接>' };
      }
      fail('auth-required', '本机尚未登录或没有保存远控链接');
    }
    if (auth.expiresAt && auth.expiresAt <= Date.now()) fail('auth-required', '本机智谱登录已过期');
    // 归档/置顶走 hub 上游的 appRequest（relay 直连没有该通道），明确报错不回退
    if (name === 'zcode_archive_sessions' || name === 'zcode_pin_session') {
      fail('transport-unsupported', '归档/置顶需要 hub 传输（relay.appRequest 仅 hub 上游具备）；请 pair 后使用 hub');
    }
    if(name==='zcode_wait'){
      const outcome=await runDirectWait(args,auth);
      const entry=waitEngine.get(args.operation_id);
      const snapshot=entry?.target_snapshot;
      if(snapshot?.transport!=='direct')return outcome;
      return taskStore(bridgeHome(),['direct',snapshot.account_id,snapshot.device_ref]).settle(args.operation_id,entry,outcome);
    }

    // 会话操作：调用开始即快照目标（R20-C）——执行中其他请求 select 不改变本次目标
    const requested = requestedDeviceOf(args);
    const { universe, link, probe, identity } = await directDiscover();
    const target = await resolveDirectSessionTarget({ universe, link, probe }, requested);
    const receipt = directReceipt(target.group, target.sid);
    const store=taskStore(bridgeHome(),['direct',identity.accountId,receipt.device_ref]);
    if(taskRoutes[name])return handleTask(store,name,{...args,device:receipt.device_ref},{
      getRun:id=>waitEngine.get(id),
      send:a=>runDirect('zcode_send_message',{...a,device:target.sid},true),
      compact:(t,id)=>connectDirect(auth,target,({environment})=>resolvedService.compactTask(environment,t,id)),
      inspect:id=>connectDirect(auth,target,({environment})=>resolvedService.inspect(environment,{session_id:id})),
      history:(id,t)=>connectDirect(auth,target,({environment})=>resolvedService.taskHistory(environment,t))
    });
    if(!managed&&['zcode_send_message','zcode_goal_set','zcode_goal_resume'].includes(name)){
      const blocked=store.guard(args.session_id);
      if(blocked)return blocked;
    }
    const queueKey = queueKeyOf(identity.accountId, target.group.device_mid, target.sid);
    // R28-A：direct 的 queue / auto（auto 由 hub 按会话路由判断）走已配对且同设备的 hub；
    // guide 是回合内插话、send 是即时发送，保持直连。无 hub 时明确不可排队，不静默回退。
    const hubSelection = name === 'zcode_send_message' ? selection().hub : null;
    if (name === 'zcode_send_message' && (args.mode === 'queue' || ((args.mode === undefined || args.mode === 'auto') && hubSelection?.url && hubSelection?.token))) {
      const outcome = await directQueueViaHub(hubSelection, target, receipt, args);
      const proxy = waitEngine.register({ session_id: args.session_id, input_id: outcome.inputId, mode: 'queue',
        delivery: 'deferred', confirmed: true, target: receipt.device_ref,
        target_snapshot: { transport: 'hub', account_id: identity.accountId, device_ref: receipt.device_ref,
          device_mid: target.group.device_mid, device_sid: target.sid },
        hub_operation_id: outcome.operation_id, hub_proxy: true });
      // 本机句柄才是 zcode_wait 的入参；hub 句柄只用于跨进程/跨传输路由，避免把两个 operation_id 混用。
      // 回执文案与实际投递一致：会话空闲时 hub 直接按 startNow 发出（delivery=startNow，无排队位置），
      // 忙时才登记 deferred 等空闲自动发送。
      return { ...outcome, operation_id: proxy.operation_id, hub_operation_id: outcome.operation_id,
        message: outcome.delivery === 'startNow'
          ? '会话空闲，已立即发送（startNow）；用 zcode_task_inspect(view=wait, operation_id) 查看结果（direct 侧代理句柄路由到 hub）'
          : '已由 hub 排队，会话空闲后自动发送；用 zcode_task_inspect(view=wait, operation_id)（direct 侧代理句柄路由到 hub）' };
    }
    const operation = { zcode_list_sessions: 'list', zcode_read_session: 'history', zcode_send_message: 'send', zcode_list_models: 'models', zcode_create_session: 'create', zcode_resolve_interaction: 'respond', zcode_stop_session: 'stop',
      zcode_takeover_full_access: 'takeover', zcode_reconcile_send: 'reconcileSend',
      zcode_goal_get: 'goalGet', zcode_goal_set: 'goalChange', zcode_goal_pause: 'goalChange', zcode_goal_resume: 'goalChange', zcode_goal_clear: 'goalChange' }[name];
    // R28-B：Goal 工具用官方结构化操作，direct/hub 同一套 service，不读本机数据库/私密配置。
    const goalOperation = { zcode_goal_set: 'set', zcode_goal_pause: 'pause', zcode_goal_resume: 'resume', zcode_goal_clear: 'clear' }[name];
    let retryCommandId = null;
    const invoke = () => enqueueFor(queueKey, () => connectDirect(auth, target, async ({ environment, relay }) => {
      if (name === 'zcode_status') {
        return { ok: true, transport: 'direct', auth: config.authSummary(), linkSaved: Boolean(link),
          capabilities: { interactions: true, deviceSelection: true, deviceRoutingV2: true, deviceRename: true,
            processDeviceSelection: true, stop: true, taskActions: false, collaboration:true },
          selected: { ...receipt, isDefault: target.mode === 'link' },
          upstream: { connected: true, ...describeRelay(relay) },
          compatibility: desktopCompatibility(describeRelay(relay).desktopAppVersion ?? null),
          device: receipt };
      }
      // R20-E：send 受理时把完整目标快照写入句柄（不含 JWT）；target 字符串用 device_ref（稳定）
      const serviceArgs = operation === 'send'
        ? { ...args, ...(retryCommandId ? { command_id: retryCommandId } : {}), target: receipt.device_ref, target_snapshot: {
            transport: 'direct', account_id: identity.accountId, device_ref: receipt.device_ref,
            device_mid: target.group.device_mid, device_sid: target.sid } }
        : goalOperation ? { ...args, operation: goalOperation } : args;
      const result = await resolvedService[operation](environment, serviceArgs);
      if(operation==='reconcileSend')return withDevice(store.reconcile(args,result),receipt);
      return withDevice(operation === 'history' ? publicSummary(result) : result, receipt);
    }));
    // R32-4：send 之前断线（未发出任何请求）才重做，沿用同一个 command_id；send 之后仍按 R29-4
    // 回 send-unconfirmed，绝不自动重发或对账。
    if (operation === 'send') {
      const retryDeadline = Date.now() + 15_000;
      let retries = 0;
      for (;;) {
        const result = await invoke();
        if (result?.ok !== false || result.error !== 'upstream-reconnecting') return result;
        if (retries >= 2 || Date.now() >= retryDeadline) return result;
        retryCommandId = result.command_id ?? retryCommandId;
        retries += 1;
        await pauseWithAbort(500, controller.signal);
      }
    }
    // 只读调用连接后断线：重开一条连接重做一次；顶号不反抢。
    if (name === 'zcode_status' || ['list', 'history', 'models'].includes(operation)) {
      try { return await invoke(); } catch (error) {
        const cls = connectionRetryClass(connectionReason(error));
        if (cls === 'none' || cls === 'kick') throw error;
        return invoke();
      }
    }
    return invoke();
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
    // 设备选择（R20-C 优先级）：逐次 args.device > 本实例 select > 启动配置（ZCODE_DEVICE >
    // ZCODE_HUB_DEVICE）> hub 默认目标。GET 进查询参数、POST 进请求体。
    // zcode_wait 例外（R20-E）：无显式 device 时完全按句柄目标——忽略实例 select/环境默认。
    const rawDevice = name === 'zcode_wait'
      ? args.device
      : (args.device ?? instanceSelection?.identifier ?? env.ZCODE_DEVICE ?? env.ZCODE_HUB_DEVICE);
    const device = typeof rawDevice === 'string' && rawDevice.trim() ? rawDevice.trim() : '';
    const deviceIsRef = parseDeviceIdentifier(device ?? args.device)?.kind === 'ref';
    // 用到新增参数/能力时先确认 hub 支持：旧 hub 会静默忽略它们（读到的是默认设备的数据）
    const CAPABILITY_MIN = { collaboration:'0.15.0', deviceSelection: '0.6.0', interactions: '0.6.0', deviceRename: '0.9.0', deviceRoutingV2: '0.9.0', goals: '0.10.0', deferredQueueCancel: '0.10.0', takeover: '0.11.0', reconcile: '0.11.0' };
    const required = {
      ...(taskRoutes[name]?{collaboration:'Bridge Spec'}:{}),
      ...(name.startsWith('zcode_goal_') ? { goals: 'Goal 工具' } : {}),
      ...(name === 'zcode_takeover_full_access' ? { takeover: 'zcode_takeover_full_access' } : {}),
      ...(device && name !== 'zcode_wait' ? { deviceSelection: 'device 参数' } : {}),
      ...(name === 'zcode_read_session' && args.include_state === true ? { interactions: 'include_state' } : {}),
      ...(name === 'zcode_rename_device' ? { deviceRename: 'zcode_rename_device' } : {}),
      ...(name === 'zcode_select_device' || deviceIsRef ? { deviceRoutingV2: '设备标识解析/R20 选择语义' } : {}),
      ...(name === 'zcode_reconcile_send' ? { reconcile: 'zcode_reconcile_send' } : {}),
    };
    const capabilityKeys = Object.keys(required);
    if (capabilityKeys.length) {
      const supported = await loadCapabilities(hub);
      const missing = capabilityKeys.filter(key => supported?.[key] !== true);
      if (supported && missing.length) {
        return { ok: false, error: 'hub-upgrade-required', transport: 'hub',
          requiredHubVersion: missing.map(key=>CAPABILITY_MIN[key]??'0.6.0').sort((a,b)=>a.localeCompare(b,'en',{numeric:true})).at(-1),
          message: `hub 版本过旧，不支持 ${missing.map(key => required[key]).join('、')}；升级 hub 后重试` };
      }
    }
    const query = new URLSearchParams();
    for (const key of ['workspace', 'q', 'limit']) if (args[key] !== undefined) query.set(key, String(args[key]));
    if (name === 'zcode_list_models' && args.session_id) query.set('session_id', args.session_id);
    if (device) query.set('device', device);
    const session = encodeURIComponent(args.session_id ?? '');
    const scoped = body => (device ? { ...body, device } : body);
    const deviceQuery = device ? `?device=${encodeURIComponent(device)}` : '';
    const routes = {
      ...(taskRoutes[name]?{[name]:['POST',taskRoutes[name] + (device && !args.device ? '?inherited=1' : ''),scoped(args)]}:{}),
      zcode_status: ['GET', `/v1/status${deviceQuery}`],
      zcode_list_sessions: ['GET', `/v1/sessions${query.size ? `?${query}` : ''}`],
      zcode_read_session: ['POST', `/v1/sessions/${session}/history`, scoped({ limit: args.limit, full: args.full === true, include_state: args.include_state === true })],
      zcode_send_message: ['POST', `/v1/sessions/${session}/send`, scoped({ text: args.text, mode: args.mode, wait_seconds: args.wait_seconds,
        ...(args.auto_approve !== undefined ? { auto_approve: args.auto_approve } : {}) })],
      zcode_list_models: ['GET', `/v1/models${query.size ? `?${query}` : ''}`],
      zcode_create_session: ['POST', '/v1/sessions', scoped(args)],
      zcode_resolve_interaction: ['POST', `/v1/sessions/${session}/interaction`, scoped({
        interaction_id: args.interaction_id, option_id: args.option_id, options: args.options, text: args.text, action: args.action,
      })],
      zcode_list_devices: ['GET', `/v1/devices${deviceQuery}`],
      zcode_stop_session: ['POST', `/v1/sessions/${session}/stop`, device ? { device } : undefined],
      // R29-2：显式接管为完全访问（yolo）
      zcode_takeover_full_access: ['POST', `/v1/sessions/${session}/takeover`, device ? { device } : undefined],
      // R29-4：send-unconfirmed 对账
      zcode_reconcile_send: ['POST', `/v1/sessions/${session}/reconcile`, scoped({ command_id: args.command_id })],
      zcode_archive_sessions: ['POST', '/v1/sessions/archive', scoped({ session_ids: args.session_ids, archived: args.archived })],
      zcode_pin_session: ['POST', '/v1/sessions/pin', scoped({ session_id: args.session_id, pinned: args.pinned })],
      zcode_wait: ['POST', '/v1/operations/wait', scoped({ operation_id: args.operation_id, timeout_ms: args.timeout_ms })],
      // R28-B：Goal 五工具统一走 /v1/sessions/:id/goal（GET 由 get 的 POST operation:get 承担）
      zcode_goal_get: ['POST', `/v1/sessions/${session}/goal`, scoped({ operation: 'get' })],
      zcode_goal_set: ['POST', `/v1/sessions/${session}/goal`, scoped({ operation: 'set', objective: args.objective,
        ...(args.replace !== undefined ? { replace: args.replace } : {}), expected_goal_id: args.expected_goal_id })],
      zcode_goal_pause: ['POST', `/v1/sessions/${session}/goal`, scoped({ operation: 'pause', expected_goal_id: args.expected_goal_id,
        ...(args.revision !== undefined ? { revision: args.revision } : {}), ...(args.log_epoch !== undefined ? { log_epoch: args.log_epoch } : {}) })],
      zcode_goal_resume: ['POST', `/v1/sessions/${session}/goal`, scoped({ operation: 'resume', expected_goal_id: args.expected_goal_id,
        ...(args.revision !== undefined ? { revision: args.revision } : {}), ...(args.log_epoch !== undefined ? { log_epoch: args.log_epoch } : {}) })],
      zcode_goal_clear: ['POST', `/v1/sessions/${session}/goal`, scoped({ operation: 'clear', expected_goal_id: args.expected_goal_id })],
      // R20-B/C：rename 走命名路由；select 用只读 resolve 校验目标（实例状态在 bridge 侧提交）
      zcode_rename_device: ['POST', '/v1/devices/rename', { device: args.device, name: args.name,
        ...(args.if_revision !== undefined ? { if_revision: args.if_revision } : {}) }],
      zcode_select_device: ['GET', `/v1/devices/resolve?device=${encodeURIComponent(String(args.device ?? '').trim())}`],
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
      // R21：整个分片循环的硬上限 = 总预算 + 宽限，单片 fetch 的超时不得超过它。
      // 此前每片固定 +20s：1s 预算在 hub 不回包时要等满 21s 才报不可达。
      const graceMs = Math.min(20_000, Math.max(3_000, Math.floor(totalBudget / 10)));
      const hardDeadline = startedAt + totalBudget + graceMs;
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
        const attemptTimeout = Math.max(250, Math.min(chunkTimeout + graceMs, hardDeadline - Date.now()));
        let data = null;
        let transportFailed = false;
        try {
          const response = await fetcher(base + pathname, { method: 'POST', redirect: 'error',
            headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
            body: JSON.stringify(scoped({ operation_id: args.operation_id, timeout_ms: chunkTimeout })),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(attemptTimeout)]) });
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
          if (consecutiveFailures < 3 && Date.now() < hardDeadline) continue;
          return { ok: true, structured: true, status: 'unknown', error: 'upstream-unreachable',
            wait_timed_out: false, elapsed_ms: Date.now() - startedAt, wait_budget_ms: totalBudget,
            requested_budget_ms: Number(args.timeout_ms) || null,
            operation: { operation_id: args.operation_id },
            message: consecutiveFailures >= 3
              ? '桌面连接不可达（连续 3 次网络失败）；句柄已保留，恢复后可用同一 operation_id 续等，不要重新发送任务'
              : '等待期间网络失败，本次等待预算与宽限已用完；句柄已保留，可用同一 operation_id 续等，不要重新发送任务' };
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
    let response, data;
    try {
      response = await fetcher(base + pathname, { method, redirect: 'error',
        headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]) });
      data = await response.json().catch(() => null);
      if (!data || typeof data !== 'object' || Array.isArray(data))
        fail('invalid-hub-response', `Hub 响应格式无效（HTTP ${response.status}）`);
    } catch (error) {
      if (name !== 'zcode_task_submit' && name !== 'zcode_task_review') throw error;
      return {
        ok: false, error: 'task-result-unconfirmed', transport: 'hub', task_id: args.task_id,
        reason: error.code ?? error.name, http_status: response?.status,
        next_action: 'inspect_status', inspect: scoped({ view: 'status', task_id: args.task_id }),
        hint: '用 zcode_task_inspect 传入 inspect 中的参数，按实际状态和尝试次数继续。',
      };
    }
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
    // R20-C：hub 传输的 select 结果=resolve 回执 + 实例作用域标记（实例状态由 call() 提交）
    if (name === 'zcode_select_device') return { ...data, scope: 'mcp-instance', transport: 'hub' };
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
          const upgradeExecArg = upgradeExec ? { exec: upgradeExec } : {};
          const outcome = action === 'deploy'
            ? await runUpgrade({ hubUrl: hub.url, adminToken: hub.adminToken, skipConfirm: true,
              allowDowngrade: false, force: args.force === true, fetcher, preflight: upgradePreflight, ...upgradeExecArg })
            : args.dry_run === true
              ? await runUpgrade({ hubUrl: hub.url, adminToken: hub.adminToken, skipConfirm: true,
                dryRun: true, fetcher, preflight: upgradePreflight, ...upgradeExecArg }) // R19-A：预览独立于部署决策，不需要 force
              : await collectUpgradeStatus({ hubUrl: hub.url, adminToken: hub.adminToken, fetcher });
          return { ok: true, action: args.dry_run === true && action === 'check' ? 'dry-run' : action, ...outcome };
        }
        const settings = selection();
        selected = settings.selected;
        if (selected === 'hub') {
          const result = await runHub(settings.hub, name, args);
          // R20-C：select 校验成功才提交实例状态（失败不改原选择）
          if (name === 'zcode_select_device' && result?.ok !== false) {
            instanceSelection = { identifier: String(args.device).trim(), resolved: result.device ?? null };
          }
          return result;
        }
        // R20-C：select 走独立短队列（按调用顺序校验、成功才提交；不进会话长等待队列）
        if (name === 'zcode_select_device') {
          const job = selectQueue.then(() => {
            if (closed) fail('bridge-closed', '桥接已关闭');
            return runDirect(name, args);
          });
          selectQueue = job.catch(() => {});
          const result = await job;
          if (result?.ok !== false) instanceSelection = { identifier: String(args.device).trim(), resolved: result.device ?? null };
          return result;
        }
        // direct：队列化在 runDirect 内部按目标完成（R20-D；本层不再有全桥单 tail）
        return await runDirect(name, args);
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
