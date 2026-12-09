// SEP-2663 原生 Tasks 适配器（0.7.0，W07/W08）：`io.modelcontextprotocol/tasks`。
//
// 版本边界（W07，对照固定源码 fastmcp 789e5b88 fastmcp_tasks/models.py:1）：
//   - 本适配器只实现 SEP-2663（现代扩展）：wire 字段 ttlMs/pollIntervalMs、扁平 CreateTaskResult
//     （resultType:'task'）、GetTaskResult（resultType:'complete'，内联 result/error/inputRequests）、
//     方法集 tasks/get | tasks/update | tasks/cancel。**没有** tasks/result（那是 SEP-1686 的
//     2025-11-25 实验版形状：ttl/pollInterval、嵌套 {task:...}）——两版字段与方法严禁混用。
//   - 只在 modern era 协议日期（'2026-07-28'，参考 fastmcp extension.py:79
//     _TASK_METHOD_VERSIONS = MODERN_PROTOCOL_VERSIONS）协商：pre-2026 握手忽略扩展
//     （extension.py:282-296 同款语义）。
//   - optional 语义（extension.py:253 capability gate 同型）：只有客户端在 initialize
//     capabilities.extensions 声明扩展、**且**逐请求 _meta 带扩展 id 时才以任务形态响应；
//     否则一律普通工具返回。tasks/* 方法本身也要求逐请求 _meta（extension.py:180 的 MUST），
//     缺失回 -32021 + requiredCapabilities 数据。
//
// 底层复用统一执行等待引擎（lib/execution-wait.mjs）：任务 = 一次 send 受理的 operation，
// taskId 即 operation_id（同一句柄两种协议面）；完成判据、终态语义、TTL、落盘恢复全部同源。
// 任务取消（tasks/cancel）只停止「任务跟踪」，与 zcode_wait 的取消语义一致——不停止底层执行。
import { TASKS_EXTENSION_ID } from './tasks-extension.mjs';

export { TASKS_EXTENSION_ID };
export const TASKS_PROTOCOL_VERSION = '2026-07-28';
export const TASK_POLL_INTERVAL_MS = 2000;
const TASKABLE_TOOLS = new Set(['zcode_send_message']); // optional 模式下的可任务工具（0.7.0 范围）

export function negotiateTasks({ protocolVersion, clientCapabilities } = {}) {
  return protocolVersion === TASKS_PROTOCOL_VERSION
    && clientCapabilities?.extensions?.[TASKS_EXTENSION_ID] !== undefined;
}

export const missingCapabilityError = () => ({
  code: -32021,
  message: `This request targets the tasks extension (${TASKS_EXTENSION_ID}); the client did not declare it for this request.`,
  data: { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
});

/** 服务端能力宣告（仅 modern era 且已协商时附加到 initialize 响应）。 */
export const serverCapability = () => ({ extensions: { [TASKS_EXTENSION_ID]: {} } });

/** 该次 tools/call 是否按任务形态执行（optional：协商 + 逐请求 opt-in + 工具在集合内）。 */
export const shouldTask = ({ negotiated, meta, toolName }) =>
  negotiated === true
  && meta?.[TASKS_EXTENSION_ID] !== undefined
  && TASKABLE_TOOLS.has(toolName);

export function createTasksAdapter({ engine = null, getEntry = null, call, driveChunk = null, emitNotification = () => {}, ttlMs = 24 * 60 * 60_000, sweepIntervalMs = Number(process.env.ZCODE_TASKS_SWEEP_MS) > 0 ? Number(process.env.ZCODE_TASKS_SWEEP_MS) : 5_000 } = {}) {
  const tasks = new Map(); // taskId(=operation_id) -> {tool, receipt, createdAt, cancelledFlag, progressToken, settledNotified}
  let sweeper = null;
  /** 通知（W08）：任务首次被观察到终态时发 notifications/progress（仅创建请求带 progressToken 时）。
   *  可恢复引用 = taskId（客户端随时 tasks/get 取结果）；不承诺宿主自动唤醒——是否消费通知由
   *  各 harness 自行验证。 */
  const notifySettledOnce = (task, entry) => {
    const status = taskStatus(task.taskId, entry);
    if (!['completed', 'failed', 'cancelled', 'input_required'].includes(status)) return;
    if (task.settledNotified || task.progressToken === undefined) return;
    task.settledNotified = true;
    try {
      emitNotification({
        jsonrpc: '2.0', method: 'notifications/progress',
        params: { progressToken: task.progressToken, progress: 1, total: 1, message: `task ${task.taskId} ${status}` },
      });
    } catch { /* 通知失败不影响任务状态 */ }
  };

  const ensureSweeper = () => {
    if (sweeper) return;
    sweeper = setInterval(() => {
      const cutoff = Date.now() - ttlMs;
      void (async () => {
        for (const [id, task] of tasks) {
          if (task.createdAt < cutoff) { tasks.delete(id); continue; }
          // W08：扫描观察到终态即推送 notifications/progress（仅创建请求带 progressToken 的任务）；
          // 客户端也可不依赖通知——随时 tasks/get（taskId 即可恢复引用/游标）
          try {
            const entry = await entryOf(id);
            notifySettledOnce(task, entry);
            // 驱动块（W07）：working 任务推进一小段等待（hub 侧统一引擎 inflight 合并并发）；
            // 执行不受影响、不重投
            if (entry?.state === 'working' && driveChunk) void driveChunk(id).catch(() => {});
          } catch { /* 读取失败下轮再试 */ }
        }
      })();
    }, sweepIntervalMs);
    sweeper.unref?.();
  };

  // 条目读取：direct=本地引擎同步 get；hub=异步快照（/v1/operations/:id）。统一 async。
  const entryOf = getEntry
    ? async taskId => ((await getEntry(taskId)) ?? null)
    : async taskId => engine?.get(taskId) ?? null;
  const taskStatus = (taskId, entry) => {
    const task = tasks.get(taskId);
    if (task?.cancelledFlag) return 'cancelled';
    switch (entry?.state) {
      case 'completed': return 'completed';
      case 'input_required': return 'input_required';
      case 'failed': return 'failed';
      case 'cancelled': return 'cancelled';
      default: return 'working'; // working / unknown（unknown 不冒充失败：statusMessage 说明可续等）
    }
  };

  const taskFields = (taskId, entry) => ({
    taskId,
    status: taskStatus(taskId, entry),
    createdAt: new Date(entry?.created_at ?? Date.now()).toISOString(),
    lastUpdatedAt: new Date(Date.now()).toISOString(),
    ttlMs,
    ...(entry?.state === 'unknown' ? { statusMessage: '桌面连接不可达或回执未确认；句柄保留，恢复后 tasks/get 可续查，不要重新发送任务' } : {}),
    ...(entry?.state === 'input_required' ? { statusMessage: '会话等待交互回答；用 zcode_resolve_interaction 作答后重新 tasks/get' } : {}),
    // R18-3：等后台不是终态——tasks/get 保持 working（stalled/checkpoint 只出现在 zcode_wait
    // 的等待回执里，绝不映射为 completed）；statusMessage 提示后台仍在跑
    ...(entry?.state === 'working' && entry?.waiting_on === 'background'
      ? { statusMessage: '回合已结束但本次任务的后台工作仍在运行；任务未完成，继续 tasks/get 直到 completed' } : {}),
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  });

  return {
    /** 创建任务（W07 创建持久化顺序参照 fastmcp creation.py:100——先登记受理回执再返回句柄）。
     *  args 为原始 tools/call 参数；强制 wait_seconds=0（等待由任务承载）。 */
    async create({ args, meta }) {
      ensureSweeper();
      const receipt = await call('zcode_send_message', { ...args, wait_seconds: 0 });
      if (receipt.ok !== true || !receipt.operation_id) {
        return { tasked: false, receipt }; // 投递失败：按普通工具结果返回（isError）
      }
      const taskId = receipt.operation_id;
      const task = {
        taskId, tool: 'zcode_send_message', receipt, createdAt: Date.now(),
        cancelledFlag: false,
        progressToken: meta?.progressToken,
      };
      tasks.set(taskId, task);
      const entry = entryOf(taskId) ?? {};
      return {
        tasked: true,
        createResult: {
          content: [{ type: 'text', text: JSON.stringify({ taskId, status: 'working', pollIntervalMs: TASK_POLL_INTERVAL_MS }) }],
          resultType: 'task',
          ...taskFields(taskId, { ...entry, created_at: entry.created_at ?? Date.now() }),
          status: 'working',
        },
      };
    },
    /** tasks/get（R4 同口径：TTL 走 get）。 */
    async handleGet(params) {
      const taskId = params?.taskId;
      const task = tasks.get(taskId);
      if (!task) return { error: { code: -32001, message: `Task not found: ${taskId}` } };
      const entry = (await entryOf(taskId)) ?? { state: 'working', created_at: task.createdAt };
      notifySettledOnce(task, entry);
      // 驱动块（W07）：working 时推进一小段等待（fire-and-forget；同一引擎 inflight 合并并发）
      if (entry.state === 'working' && driveChunk) void driveChunk(taskId).catch(() => {});
      const fields = taskFields(taskId, entry);
      switch (fields.status) {
        case 'completed': {
          // completed 的 result = 任务化工具的最终结果（send 受理 + 本次回复），与普通内联调用同源
          const toolResult = { ok: true, ...task.receipt, reply: entry?.result ?? null };
          return {
            resultType: 'complete', ...fields,
            result: {
              content: [{ type: 'text', text: JSON.stringify(toolResult, null, 1) }],
              structuredContent: toolResult,
              isError: false,
            },
          };
        }
        case 'failed': return {
          resultType: 'complete', ...fields,
          error: { message: entry?.last_error ?? '任务执行失败', ...(entry?.state === 'unknown' ? { code: 'upstream-unreachable' } : {}) },
        };
        case 'input_required': return { resultType: 'complete', ...fields, inputRequests: { pending: entry?.pending ?? [] } };
        default: return { resultType: 'complete', ...fields };
      }
    },
    /** tasks/cancel：只取消任务跟踪；底层执行不受影响（与 zcode_wait 取消同语义，W02）。 */
    handleCancel(params) {
      const taskId = params?.taskId;
      const task = tasks.get(taskId);
      if (!task) return { error: { code: -32001, message: `Task not found: ${taskId}` } };
      task.cancelledFlag = true;
      return { resultType: 'complete', statusMessage: '任务跟踪已取消；底层执行不受影响（停止执行用 zcode_stop_session）' };
    },
    /** tasks/update：本服务不支持服务端输入循环（作答走 zcode_resolve_interaction 后重新 tasks/get）。 */
    handleUpdate() {
      return { error: { code: -32001,
        message: 'tasks/update 不受支持：会话需要输入时用 zcode_resolve_interaction 作答，然后重新 tasks/get' } };
    },
    /** 逐请求 opt-in 门（extension.py:180 的 MUST）：tasks/* 与 tasked tools/call 都要求 _meta 声明。 */
    static: { TASKABLE_TOOLS },
  };
}
