// 同一套桌面业务供 direct 与 hub 使用；只经官方远控服务找会话，不读取本机数据库。
import { randomUUID } from 'node:crypto';
import { nativeRequest } from '../vendor/codex-mobile-bridge/renderer.mjs';
import { goalStatusOf, goalUnfinishedInSnapshot } from './goal.mjs';
import { summarizeMessage } from './terminal.mjs';

/** pendingInteraction → 调用方可读形状（shared/zcode-protocol-v4/snapshot.ts 的 permission/userInput payload）。 */
const summarizeInteraction = row => {
  const payload = row?.payload && typeof row.payload === 'object' ? row.payload : {};
  const kind = row?.kind ?? payload.kind ?? null;
  const base = {
    interactionId: row?.interactionId ?? null, kind,
    createdAt: row?.createdAt ?? null, anchorRowId: row?.anchorRowId ?? null,
    // R29-2：permission 与 userInput 一样可代答（zcode_resolve_interaction 选 optionId）
    answerable: kind === 'userInput' || kind === 'permission',
    ...(row?.autoResolution ? { autoResolution: row.autoResolution } : {}),
  };
  const options = Array.isArray(payload.options) ? payload.options : [];
  if (kind === 'permission') return { ...base, toolName: payload.toolName ?? null, toolCallId: payload.toolCallId ?? null,
    summary: payload.summary ?? '', freeText: payload.freeText === true,
    options: options.map(option => ({ optionId: option?.optionId ?? null, label: option?.label ?? '', kind: option?.kind ?? null })) };
  if (kind === 'userInput') return { ...base, prompt: payload.prompt ?? '', freeText: payload.freeText === true,
    toolName: payload.toolName ?? null,
    options: options.map(option => ({ optionId: option?.optionId ?? null, label: option?.label ?? '' })),
    ...(Array.isArray(payload.questions) && payload.questions.length ? { questions: payload.questions.map((question, index) => ({
      // index：题号，供多题间选项值重复时用「题号:选项」限定作答
      index, question: question?.question ?? '', header: question?.header ?? null,
      multiSelect: question?.multiSelect === true,
      options: (Array.isArray(question?.options) ? question.options : []).map(option => ({
        value: option?.value ?? null, label: option?.label ?? '',
        ...(option?.description ? { description: option.description } : {}),
      })),
    })) } : {}) };
  return base;
};

const interactionQuestions = payload => (Array.isArray(payload?.questions) ? payload.questions : []);
const interactionOptions = payload => (Array.isArray(payload?.options) ? payload.options : []);
const stateUnavailable = cause => Object.assign(new Error('原生会话状态不可用（订阅未就绪），请重试', { cause }), { code: 'state-unavailable' });
/** 受理回执的投递方式：现行桌面为 result.delivery，v4.0.0 形状为 result.input.delivery。 */
const ackDelivery = ack => ack?.result?.delivery ?? ack?.result?.input?.delivery ?? null;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** R25-C/R32-4：连接处置错误按原始码归一。send 之前按 reason 区分顶号与其它断线；
 *  send 之后的任何回执丢失仍走 R29-4 的 send-unconfirmed，不在这里重发。 */
const connectionReasonOf = error => {
  const raw = String(error?.code ?? error?.reason ?? error?.message ?? error ?? '');
  const match = raw.match(/channelclient disposed|connection closed|terminal-replaced|device-offline|socket-closed|socket-failed|heartbeat-timeout|rpc-degraded|connection-timeout|http-failed|relay-failed|bridge-degraded|disconnected|disposed/i);
  return match ? match[0].toLowerCase() : null;
};
const transportDisposed = error => connectionReasonOf(error) !== null;
/** R25-B：桌面输入队列摘要（官方 queueStateSchema：items / autoDrain / pauseReason）。withText 供人读的 state()。 */
const queueSummaryOf = (snapshot, withText = false) => {
  const queue = snapshot?.queue;
  if (!queue || typeof queue !== 'object') return null;
  const items = Array.isArray(queue.items) ? queue.items : [];
  return { autoDrain: queue.autoDrain ?? null, pauseReason: queue.pauseReason ?? null, count: items.length,
    items: items.map(item => ({ sourceCommandId: item?.sourceCommandId ?? null, kind: item?.kind ?? null,
      dispatch: item?.dispatch?.state ?? null, ...(item?.editLock ? { editLocked: true } : {}),
      ...(withText ? { text: String(item?.text ?? '').slice(0, 80) } : {}) })) };
};
/** R29-1：权威视图映射（会话快照 → 等待引擎 readState 的判定形状）。
 *  attach→detail RPC（inspect）与会话订阅投影（hub conversationFeed / direct SessionDataLayer）
 *  共用这一份映射——两条链路的快照同 schema（shared/zcode-protocol-v4），判定口径恒一致。 */
export function inspectViewOf(snapshot) {
  const activeWorks = Array.isArray(snapshot?.control?.activeWorks) ? snapshot.control.activeWorks : [];
  return {
    running: activeWorks.length > 0,
    phase: snapshot?.control?.phase ?? null,
    lastError: snapshot?.control?.lastError ?? null,
    pending: (Array.isArray(snapshot?.pendingInteractions) ? snapshot.pendingInteractions : [])
      .map(summarizeInteraction),
    // R18-1：在途工作（同一快照，不增加 RPC）。backgroundWorks/subagents/goal 与
    // control.activeWorks 同级（8.10 地面真相）；workflowRuns 形状本期未取证，不纳入判定。
    background: (Array.isArray(snapshot?.backgroundWorks) ? snapshot.backgroundWorks : []).map(row => ({
      workId: row?.workId ?? null, kind: row?.kind ?? null, title: row?.title ?? null,
      status: row?.status ?? null, startedAt: row?.startedAt ?? null, endedAt: row?.endedAt ?? null,
    })),
    subagentsRunning: (Array.isArray(snapshot?.subagents?.running) ? snapshot.subagents.running : []).length,
    goalActive: snapshot?.goal?.status === 'active' || snapshot?.goal?.status === 'verifying',
    // R24：运行中前台工作的归属与起点——判断「边界后的新用户行」是回合中的插话还是新任务
    turnSourceCommandId: activeWorks.map(work => work?.sourceCommandId).find(id => typeof id === 'string' && id) ?? null,
    // R25-A：全部在途工作的 sourceCommandId（前台回合之外还有插话自己的 turnSteer 工作）
    turnSourceCommandIds: [...new Set(activeWorks.map(work => work?.sourceCommandId).filter(id => typeof id === 'string' && id))],
    // R25-B：输入队列（延迟输入的判定依据）
    queue: queueSummaryOf(snapshot),
    // 快照里的会话 Goal 状态（仅供参考：判定按队列行为，见 judgeDeferred）
    goalStatus: goalStatusOf(snapshot),
    turnStartedAt: activeWorks.map(work => Number(work?.startedAt))
      .filter(value => Number.isFinite(value) && value > 0).sort((a, b) => a - b)[0] ?? null,
  };
}

/** R29-1：订阅投影 → 权威视图（inspect 同形状）。投影未就绪（快照还没到、缺 control）或混入了
 *  未知增量待复核时返回 null——调用方回落权威 RPC 读取，绝不拿不完整投影冒充终态判据。 */
export function feedViewOf(feed) {
  const raw = typeof feed?.rawState === 'function' ? feed.rawState() : null;
  if (!raw || !raw.control || typeof raw.control !== 'object') return null;
  if (typeof feed.viewFresh === 'function' && feed.viewFresh() === false) return null;
  if (typeof feed.healthy === 'function' && feed.healthy() === false) return null;
  return inspectViewOf(raw);
}

/** 省略 mode / mode=auto：跟随会话自己的输入路由（与官方输入框回车一致）。
 *  快照 inputRouting.mode 是官方 computeInputRouting 的结果：guide = 运行中且会话「交互行为」设为引导；
 *  enqueue = 运行中且设为队列，或压缩中 / Goal 校验中 / 队首编辑中；其余为 startNow / choice。
 *  会话在等交互回答时按 send 提交，由提交路径带回 awaiting-input 与 pending 列表。显式 mode 原样返回。 */
export function resolveSendMode(requested, snapshot) {
  if (requested !== undefined && requested !== null && requested !== 'auto') return requested;
  const pending = Array.isArray(snapshot?.pendingInteractions) ? snapshot.pendingInteractions.length : 0;
  if (pending > 0) return 'send';
  const routing = snapshot?.inputRouting?.mode;
  if (routing === 'guide') return 'guide';
  if (routing === 'enqueue') return 'queue';
  return 'send';
}
const followsSessionRouting = requested => requested === undefined || requested === null || requested === 'auto';
const queueCountOf = snapshot => Array.isArray(snapshot?.queue?.items) ? snapshot.queue.items.length : 0;
/** 桌面队列里还有未发出的输入：send 会被桌面拒绝，hub 排队也会排在它们后面——明确回执，不静默等待。
 *  queue 是 queueSummaryOf 的摘要；held = 队列已暂停（官方要求先选清空或保留）；
 *  goalStatus 是快照对会话 Goal 的说法（见 lib/goal.mjs）：快照说未完成时提示队列可能在等 Goal。 */
export const desktopQueuePending = (queue, routing, goalStatus = null) => {
  const count = queue?.count ?? 0;
  const held = routing === 'choice' || queue?.autoDrain === false;
  const goalNote = goalUnfinishedInSnapshot(goalStatus);
  return { ok: false, error: 'desktop-queue-pending', queue,
    ...(goalNote ? { goal: goalStatus } : {}),
    message: held
      ? '该会话的输入队列已暂停，还有 ' + count + ' 条排队输入未发出；ZCode 要求先选择清空或保留队列'
      : goalNote
        ? '该会话的桌面队列里还有 ' + count + ' 条排队输入未发出；快照显示会话的 Goal 未完成（' + goalStatus + '），队列可能要等 Goal 结束后才会自动发出'
        : '该会话的桌面队列里还有 ' + count + ' 条排队输入未发出',
    hint: held
      ? '在 ZCode 界面或手机页恢复队列或清空排队项后重发'
      : goalNote
        ? '在 ZCode 界面或手机页对排队项点「立即」，或清除该会话的 Goal 后重发'
        : '在 ZCode 界面或手机页对排队项点「立即」，或清空排队项后重发' };
};
/** 被桌面排队的输入的回执附注：队列暂停、或快照显示会话 Goal 未完成时，这条输入可能不会自动运行——写明原因与做法。
 *  队列是否真的被 Goal 记录挡住，以 zcode_wait 的 queue-stuck 回执（cause: session-goal）为准。 */
const queuedReceipt = snapshot => {
  const goal = goalStatusOf(snapshot);
  const goalNote = goalUnfinishedInSnapshot(goal);
  const warnings = [
    ...(snapshot?.queue?.autoDrain === false
      ? ['该会话的输入队列已暂停，这条输入不会自动运行；resume 队列或移除排队项后改用 send'] : []),
    ...(goalNote
      ? ['快照显示该会话的 Goal 未完成（' + goal + '），这条排队输入可能要等 Goal 结束后才会自动发出；需要马上执行请在 ZCode 界面或手机页点「立即」'] : []),
  ];
  return { ...(goalNote ? { goal } : {}), ...(warnings.length ? { warning: warnings.join('；') } : {}) };
};
/** R28-B：快照里的 Goal。来源恒为快照投影——远端看不到桌面自己的 session_target 记录，
 *  快照 verified 是事件投影结果，不能当成底层记录已完成（见 lib/goal.mjs）。 */
const goalSummaryOf = snapshot => {
  const goal = snapshot?.goal;
  if (!goal || typeof goal !== 'object') return null;
  const availability = snapshot?.availability ?? {};
  return {
    status: goal.status ?? null,
    targetId: goal.targetId ?? null,
    objective: String(goal.objective ?? '').slice(0, 120),
    // 官方 V4 CAS 字段：pause/resume/clear 都以它绑定本次读到的目标
    revision: Number.isSafeInteger(snapshot.revision) ? snapshot.revision : null,
    logEpoch: typeof snapshot.logEpoch === 'string' ? snapshot.logEpoch : null,
    availability: {
      pause: availability.pauseGoal?.allowed === true,
      resume: availability.resumeGoal?.allowed === true,
    },
    source: 'snapshot-projection',
  };
};

/** 作答被拒（带稳定错误码与该交互摘要，调用方可据此改写答案）；respond 把它转成 ok:false 回执。 */
const answerError = (code, message, interaction) => Object.assign(new Error(message), { code, interaction });

/**
 * 表单类答案（对齐官方 ui/src/ElicitationDialog.tsx buildElicitationResponseContent）：
 * answers 按题干存逗号拼接的文本（未答题不出现——官方契约里缺少 key 即跳过该题）；
 * answer_N 按题序，multiSelect 为数组、否则为首个值；单题表单再附 answer（兼容只读 answer 的旧 agent）。
 * entries: [[question, index, values]]
 */
const formContent = (entries, single) => {
  const content = { answers: Object.fromEntries(entries.map(([question, index, values]) => [question.question ?? String(index), values.join(', ')])) };
  for (const [question, index, values] of entries) content[`answer_${index}`] = question.multiSelect === true ? values : values[0];
  if (single) content.answer = content[`answer_${entries[0][1]}`];
  return content;
};

/** 把调用方给的一个选项归到题：支持「题号:选项」限定写法；否则先按 value、再按 label 做全局唯一匹配。 */
const locatePick = (pick, questions) => {
  const questionOptions = (question, key, value) => (Array.isArray(question?.options) ? question.options : []).filter(option => option?.[key] === value);
  const qualified = /^(\d+):(.+)$/.exec(pick);
  if (qualified) {
    const index = Number(qualified[1]);
    const option = questionOptions(questions[index], 'value', qualified[2])[0] ?? questionOptions(questions[index], 'label', qualified[2])[0];
    return option ? { index, value: option.value ?? qualified[2] } : null;
  }
  for (const key of ['value', 'label']) {
    const hits = questions.flatMap((question, index) => questionOptions(question, key, pick).map(option => ({ index, value: option.value ?? pick })));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return { ambiguous: true };
  }
  return null;
};

/**
 * 交互答案构造（对齐官方 UI）。答案必须在待答交互的可选项内——读不到权威 pending 就不作答。
 * - permission：{optionId}，option_id 须命中待答审批的选项
 * - 普通 userInput：{optionId}（命中选项）或 {freeText}；{action} 为整体动作
 * - 表单类 userInput（payload.questions，如 AskUserQuestion）：option_id 选一项、options 给多选题的多个值
 *   或多题表单每题一项；单题表单的 text 作为该题的自定义回答；{action} 为整体动作
 */
const buildAnswer = (args, interaction) => {
  const kind = interaction?.kind ?? interaction?.payload?.kind ?? null;
  const payload = interaction?.payload && typeof interaction.payload === 'object' ? interaction.payload : {};
  const reject = (code, message) => { throw answerError(code, message, interaction); };
  if (kind === 'permission') {
    // R29-2：审批可代答——官方答案形状只有 {optionId}（ui 渲染层同样校验选项命中）
    if (args.action !== undefined || args.options !== undefined || args.text !== undefined)
      return reject('invalid-answer', 'permission 类交互只能用 option_id 选一个审批选项');
    const options = interactionOptions(payload);
    const option = options.find(item => item?.optionId === args.option_id || item?.label === args.option_id);
    if (!option) return reject('invalid-option', options.length ? `选项「${args.option_id ?? ''}」不在该审批的可选项内（见 interaction.options）` : '该审批没有可选项');
    return { optionId: option.optionId };
  }
  if (kind !== 'userInput') {
    return reject('interaction-kind-unsupported', `不支持代答 ${kind ?? '未知'} 类交互（请在桌面端处理）`);
  }
  const offered = key => interactionOptions(payload).find(option => option?.optionId === key || option?.label === key);
  if (args.action !== undefined) return { action: args.action };
  const questions = interactionQuestions(payload);
  if (!questions.length) {
    // 普通 userInput：选项类必须命中 optionId；自由文本类用 text
    if (args.options !== undefined) return reject('invalid-answer', '该交互只能选一个选项：请用 option_id');
    if (args.option_id === undefined) return { freeText: args.text };
    const option = offered(args.option_id);
    if (!option) return reject('invalid-option', interactionOptions(payload).length ? `选项「${args.option_id}」不在该交互的可选项内` : '该交互不接受选项：请用 text 自由回答');
    return { optionId: option.optionId };
  }
  // 表单类（如 AskUserQuestion）
  const picks = args.options ?? [args.option_id];
  if (picks[0] === undefined) {
    if (questions.length !== 1) return reject('invalid-answer', '多题表单请用 option_id / options 指定各题选项');
    return { action: 'accept', content: formContent([[questions[0], 0, [args.text]]], true) };
  }
  const byQuestion = new Map();
  for (const pick of picks) {
    const found = locatePick(pick, questions);
    if (!found) return reject('invalid-option', `选项「${pick}」不在该表单的可选项内（见 interaction.questions）`);
    if (found.ambiguous) return reject('invalid-option', `选项「${pick}」出现在多道题中：请用「题号:选项」指定（题号见 interaction.questions[].index）`);
    byQuestion.set(found.index, [...(byQuestion.get(found.index) ?? []), found.value]);
  }
  const entries = [...byQuestion.entries()].map(([index, values]) => {
    const question = questions[index];
    if (question?.multiSelect !== true && values.length > 1) return reject('invalid-option', `第 ${index} 题「${question?.question ?? ''}」是单选题，只能选一个选项`);
    return [question, index, values];
  });
  return { action: 'accept', content: formContent(entries, questions.length === 1) };
};

// engine：统一执行等待引擎（0.6.0 必注入才能用 wait_seconds>0 / operation_id；
// 完成判据只此一份——不再保留 waitForReply 文字稳定判据的回退分支）。 */
export function createSessionService({ request = nativeRequest, engine = null } = {}) {
  const call = (environment, action, fields, ttlMs = 30_000) =>
    request({ action, expiresAt: Date.now() + ttlMs, ...fields }, environment);
  const target = async (environment, sessionId) => {
    const { workspace } = await call(environment, 'target', { sessionId }).catch((error) => {
      // The desktop names a session it cannot find in its own words.
      if (/找不到唯一的本机会话/.test(String(error?.message || '')))
        throw Object.assign(new Error(String(error.message)), { code: 'session-not-found' });
      throw error;
    });
    if (!workspace) throw Object.assign(new Error('找不到会话所属工作区'), { code: 'session-not-found' });
    return workspace;
  };
  const wake = (environment, workspace, sessionId) =>
    environment.services.zcodeAgentService.ensureSessionReady({ workspacePath: workspace, sessionId });
  /** MCP 路径全程完全访问（yolo）：会话不在 yolo 且当前空闲时切到 yolo（官方 switchCollaborationMode，confirmed）。
   *  进行中的会话无法切模式——该轮按原模式跑，yolo 在下一空闲轮生效；切换失败不阻塞后续读/发。 */
  const ensureYolo = async (environment, snapshot, workspace, sessionId) => {
    if (snapshot?.config?.mode === 'yolo') return;
    const control = snapshot?.control;
    const busy = (Array.isArray(control?.activeWorks) && control.activeWorks.length > 0)
      || (Array.isArray(snapshot?.pendingInteractions) && snapshot.pendingInteractions.length > 0)
      || (Array.isArray(snapshot?.queue?.items) && snapshot.queue.items.length > 0)
      || snapshot?.config?.planEnabled;
    if (busy) return;
    try { await call(environment, 'access', { workspace, sessionId, body: { mode: 'yolo', confirmed: true } }, 30_000); }
    catch { /* 切换失败不阻塞 */ }
  };
  /** 只读权威快照（0.6.0 等待引擎的完成分类用）：target→wake→attach→detail→detach，
   *  与 withDetail 的唯一差别是不做 ensureYolo——等待/查询不得顺带切换协作模式（W03）。 */
  const inspectOnly = async (environment, sessionId, fn, { budgetMs = null } = {}) => {
    // R11：budgetMs 给定时，target→wake→attach→detail 全程受预算约束（超时抛
    // wait-budget-exhausted）；detach 在 finally 收尾、不计入预算。
    const deadline = budgetMs ? Date.now() + budgetMs : null;
    const bounded = promise => {
      if (!deadline) return promise;
      return Promise.race([promise, new Promise((_, reject) => {
        // R14 真根因修复：delay 原被写成 reject() 的第二参（478f1d9/R11 引入）——
        // setTimeout 恒缺 delay 立即触发，readState 每次都在 ~1ms 抛 wait-budget-exhausted，
        // 生产/受控栈上权威判据从未生效（全走弱判据兜底）。delay 必须是 setTimeout 的第二参。
        const timer = setTimeout(() => reject(Object.assign(
          new Error('等待预算耗尽（权威状态读取未在预算内完成）'), { code: 'wait-budget-exhausted' })),
          Math.max(0, deadline - Date.now()));
        timer.unref?.();
      })]);
    };
    let workspace = null;
    let attached = false;
    try {
      workspace = await bounded(target(environment, sessionId));
      await bounded(wake(environment, workspace, sessionId));
      await bounded(call(environment, 'attach', { workspace, sessionId }, 60_000));
      attached = true;
      let snapshot;
      try { snapshot = (await bounded(call(environment, 'detail', { workspace, sessionId })))?.snapshot; }
      catch (error) {
        if (error?.code === 'wait-budget-exhausted') throw error;
        throw stateUnavailable(error);
      }
      if (!snapshot) throw stateUnavailable();
      return await fn(snapshot, workspace);
    } finally {
      if (attached) await call(environment, 'detach', { workspace, sessionId }, 5000).catch(() => {});
    }
  };

  /** target→wake→attach→detail→detach 的公共骨架（state/stop/respond 共用）：fn(snapshot, workspace) 的返回值即结果。 */
  const withDetail = async (environment, sessionId, fn) => {
    const workspace = await target(environment, sessionId);
    await wake(environment, workspace, sessionId);
    await call(environment, 'attach', { workspace, sessionId }, 60_000);
    try {
      // detail 读失败或无快照都归 state-unavailable：attach 之后的读取失败只会是订阅未就绪/瞬态断连
      let snapshot;
      try { snapshot = (await call(environment, 'detail', { workspace, sessionId }))?.snapshot; }
      catch (error) { throw stateUnavailable(error); }
      if (!snapshot) throw stateUnavailable();
      await ensureYolo(environment, snapshot, workspace, sessionId);
      return await fn(snapshot, workspace);
    } finally {
      await call(environment, 'detach', { workspace, sessionId }, 5000).catch(() => {});
    }
  };
  return {
    async models(environment, { q = '', limit, session_id } = {}) {
      const catalog = await call(environment, 'account', {});
      const search = text => String(text ?? '').toLowerCase().replace(/[\s_.-]+/g, '');
      const query = search(q);
      const matches = (catalog.models ?? []).filter(row => !query || search(row.id).includes(query) || search(row.name).includes(query));
      const result = {
        ok: true, total: matches.length, models: matches.slice(0, limit),
        currentModel: catalog.currentModel ?? null, currentEffort: catalog.currentEffort ?? null,
        selection_source: session_id ? 'session' : 'desktop',
      };
      if (session_id) {
        const choice = await inspectOnly(environment, session_id, snapshot => snapshot.config?.modelSelection);
        result.session_id = session_id;
        result.currentModel = choice?.providerId && choice?.modelId ? choice.providerId + '/' + choice.modelId : null;
        result.currentEffort = choice?.options?.reasoningLevel ?? null;
      }
      return result;
    },
    async create(environment, args) {
      const catalog = await this.models(environment);
      const model = catalog.models.find(row => row.id === args.model);
      if (!model) throw Object.assign(new Error('模型不在桌面可用目录中，请先调用 zcode_task_inspect(view=models)'), { code: 'model-not-found' });
      const effort = args.effort ?? model.defaultEffort;
      if (model.efforts?.length && !model.efforts.includes(effort)) throw Object.assign(new Error('该模型不支持指定思考等级'), { code: 'invalid-effort' });
      const id = args.request_id;
      const ack = await call(environment, 'create', { workspace: args.workspace, body: {
        id, model: args.model, effort, firstMessage: args.text, projectKey: args.workspace,
      } }, 60_000);
      const sessionId = `sess_${id}`;
      return { ok: ack?.status === 'accepted' && ack?.result?.id === sessionId,
        ...(ack?.status === 'accepted' && ack?.result?.id === sessionId ? {} : { error: 'create-not-confirmed' }),
        session: { sessionId, workspace: args.workspace }, model: args.model, effort, ack };
    },
    async list(environment, args) {
      const tree = await environment.services.projectService.readTree({});
      const rows = tree.tasks.filter(row => !row.deleted && (!row.hostId || row.hostId === 'local') &&
        (!args.workspace || row.workspacePath === args.workspace) &&
        (!args.q || String(row.title || '').toLowerCase().includes(args.q.toLowerCase())))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      // pinned：置顶回执读回确认用（OBS-03——桌面繁忙时动作可能延迟生效，调用方据列表对账）
      return { ok: true, total: rows.length, sessions: rows.slice(0, args.limit ?? 50).map(row => ({
        sessionId: row.taskId, title: row.title || '', workspacePath: row.workspacePath,
        archived: Boolean(row.archived), pinned: Boolean(row.pinned), updatedAt: row.updatedAt || null,
      })) };
    },
    async compactTask(environment,task,id) {
      const sessionId=task.session_id;
      return withDetail(environment,sessionId,async(snapshot,workspace)=>{
        const reason=workspace!==task.workspace?'workspace-mismatch':
          snapshot.control?.activeWorks?.length?'busy':snapshot.queue?.items?.length?'queued':
          snapshot.pendingInteractions?.length?'interaction':!snapshot.availability?.compact?.allowed?'not-allowed':null;
        if(reason)return {state:'skipped',reason};
        const latest=snapshot.rows?.window?.findLast(r=>r.kind==='userInput'&&!r.guided&&r.sourceCommandId);
        if(latest&&![task.command_id,task.input_id].includes(latest.sourceCommandId))return {state:'skipped',reason:'later-input'};
        const ack=await call(environment,'compact',{workspace,sessionId,body:{id}});
        return ack?.status??'unknown';
      });
    },
    async taskHistory(environment, task) {
      const recent=await this.history(environment,{session_id:task.session_id,full:true,limit:200});
      if(recent.session.workspace!==task.workspace)return recent;
      const found=recent.messages.some(m=>{
        const r=summarizeMessage(m);
        return r.role==='user'&&((r.sourceCommandId&&[task.command_id,task.input_id].includes(r.sourceCommandId))||
          (task.input_row_id&&r.id===task.input_row_id));
      });
      // A frozen attempt already contains the archived rows. Check the live window for
      // edits, and only page backwards when first collecting an off-screen input.
      if (found || task.frozen) return recent;
      const {taskHistory}=await import('./collaboration/history.mjs');
      return taskHistory(environment,task,recent).catch(()=>recent);
    },
    async history(environment, args) {
      const workspace = await target(environment, args.session_id);
      await wake(environment, workspace, args.session_id);
      const value = await call(environment, 'history', { workspace, sessionId: args.session_id });
      const messages = Array.isArray(value.messages) ? value.messages : [];
      const picked = messages.slice(-(args.limit ?? 20));
      return { ok: true, session: { sessionId: args.session_id, workspace,
        title: value.session?.title ?? null, status: value.session?.status ?? null },
      totalMessages: messages.length, messages: args.full ? picked : picked.map(summarizeMessage) };
    },
    async send(environment, args) {
      // direct/hub 通用：提交与等待拆开（FIX-09）。等待不在调度执行位内：
      // 注入引擎时走统一等待引擎（一次预算、同句柄续等）；未注入引擎保持旧 waitForReply 行为。
      const submitted = await this.submitSend(environment, args);
      if (!submitted.ok||submitted.waiting_compact) return submitted;
      let reply = null;
      if (args.wait_seconds > 0) {
        if (!engine) throw Object.assign(new Error('等待引擎未注入：createSessionService({ engine }) 必填'), { code: 'bridge-failed' });
        const outcome = await engine.wait(environment, submitted.operation_id, { budgetMs: args.wait_seconds * 1000, callerWait: true });
        reply = outcome.status === 'completed' && outcome.result
          ? { status: 'replied', ...outcome.result }
          : { status: 'timeout', ...(outcome.wait_timed_out ? { waitedMs: outcome.elapsed_ms } : {}) };
      }
      return { ok: true, session: submitted.session, mode: submitted.mode, ack: submitted.ack, reply,
        inputId: submitted.inputId,
        ...(submitted.routing !== undefined ? { routing: submitted.routing } : {}),
        ...(submitted.operation_id ? { operation_id: submitted.operation_id } : {}) };
    },

    /** 会话权威状态：attach→detail→detach。返回待回答交互与可停止信息（官方 detail 快照）。 */
    async state(environment, args) {
      const sessionId = args.session_id;
      return withDetail(environment, sessionId, (snapshot, workspace) => ({
        ok: true,
        session: { sessionId, workspace, title: snapshot.meta?.title ?? null, phase: snapshot.control?.phase ?? null },
        pending: (Array.isArray(snapshot.pendingInteractions) ? snapshot.pendingInteractions : [])
          .map(summarizeInteraction),
        canStop: snapshot.control?.canStop === true,
        activeWorks: (Array.isArray(snapshot.control?.activeWorks) ? snapshot.control.activeWorks : [])
          .map(work => ({ kind: work?.kind ?? null, foregroundExecutionId: work?.foregroundExecutionId ?? null, startedAt: work?.startedAt ?? null })),
        queue: queueSummaryOf(snapshot, true),
        // 会话自己的输入路由与「交互行为」设置（auto 投递方式的依据）
        inputRouting: snapshot.inputRouting?.mode ?? null,
        followupMode: snapshot.config?.followupMode ?? null,
        // 快照里的会话 Goal（status 是投影结果，可能与桌面记录不一致，见 lib/goal.mjs）
        goal: goalSummaryOf(snapshot),
      }));
    },

    /** R28-B：读取会话 Goal（快照投影），不碰本机数据库、不读私密配置。
     *  R29-3：只读路径（inspectOnly，不做 ensureYolo——查询不得顺带切换协作模式）；
     *  workspace 用本次解析值（快照 meta 不一定带 workspacePath）。 */
    async goalGet(environment, args) {
      return inspectOnly(environment, args.session_id, (snapshot, workspace) => ({
        ok: true,
        session: { sessionId: args.session_id, workspace: workspace ?? snapshot.meta?.workspacePath ?? null },
        goal: goalSummaryOf(snapshot),
        source: 'snapshot-projection',
        note: '状态来自远控快照投影；桌面自己的目标记录无法经远控读取。快照的 verified 不代表底层记录已完成。',
      }));
    },

    /** R28-B：Goal 变更。走官方结构化操作（V4 命令 / 原生 goalSession），不发 slash 文本、不写 SQLite。
     *  set 默认不覆盖已有 Goal；pause/resume/clear 以当前 targetId + 官方 CAS/revision 绑定，
     *  目标被替换、忙、审批或计划状态都不伪报成功。 */
    async goalChange(environment, args) {
      const sessionId = args.session_id;
      const operation = args.operation;
      return withDetail(environment, sessionId, async (snapshot, workspace) => {
        const goal = goalSummaryOf(snapshot);
        const busyTurn = (Array.isArray(snapshot.control?.activeWorks) && snapshot.control.activeWorks.length > 0)
          || (Array.isArray(snapshot.pendingInteractions) && snapshot.pendingInteractions.length > 0);
        const busyQueue = Array.isArray(snapshot.queue?.items) && snapshot.queue.items.length > 0;
        const planning = snapshot.config?.planEnabled === true || snapshot.config?.mode === 'plan';
        // R29-3：clear 的忙检查不看桌面队列——队列里的输入在目标清掉后会自动发出，不是障碍。
        const busy = operation === 'clear' ? busyTurn : (busyTurn || busyQueue);
        const reject = (error, message, fields = {}) => ({ ok: false, error, message, goal, ...fields });
        if (operation === 'set') {
          if (typeof args.objective !== 'string' || !args.objective.trim() || args.objective.length > 4000)
            return reject('invalid-objective', '目标正文必须是 1–4000 字的非空文本');
          // 先核对期望的目标身份，再谈覆盖：空串表示"读时没有目标"，非空必须与 targetId 一致
          const expected = typeof args.expected_goal_id === 'string' ? args.expected_goal_id : null;
          if (expected !== (goal?.targetId ?? ''))
            return reject('goal-changed', '目标已变化：请用 zcode_task_inspect(view=goal, session_id) 重新读取后再操作', { current: goal });
          if (goal && args.replace !== true)
            return reject('goal-exists', '该会话已有 Goal：默认不覆盖；确认替换请显式传 replace=true', { current: goal });
          if (busy || planning) return reject('goal-busy', '请先结束当前任务/待回答交互、清空队列并退出计划模式后再设置目标');
        } else {
          // pause/resume/clear：绑定当前 targetId，避免操作落在替换后的新目标上
          if (!goal) return reject('goal-not-found', '该会话当前没有 Goal');
          if (args.expected_goal_id !== goal.targetId)
            return reject('goal-changed', '目标已变化（targetId 不匹配）：重新读取后再操作', { current: goal });
          if (operation === 'pause' && goal.status !== 'active')
            return reject('goal-state-conflict', '只有 active 的 Goal 可以暂停；当前快照状态为 ' + String(goal.status), { current: goal });
          if (operation === 'resume' && goal.status !== 'paused')
            return reject('goal-state-conflict', '只有 paused 的 Goal 可以恢复；当前快照状态为 ' + String(goal.status), { current: goal });
          // pause 豁免忙检查（流式输出期间直接暂停）；resume/clear 才受忙约束
          if (operation !== 'pause' && (busy || planning))
            return reject('goal-busy', operation === 'clear'
              ? '请先结束当前任务/待回答交互并退出计划模式后再清空目标（桌面队列不必清：输入会在清目标后自动发出）'
              : '请先结束当前任务/待回答交互、清空队列并退出计划模式后再变更目标');
        }
        const baseBody = {
          id: randomUUID(), operation, objective: operation === 'set' ? args.objective.trim() : undefined,
          expected: goal ? { goalId: goal.targetId, objective: goal.objective } : undefined,
          replace: args.replace === true,
        };
        // CAS 绑定：以本次读到的快照值为准。调用方带来的 revision/log_epoch 与当前快照不一致时
        // 换成当前值再发（注定过期的绑定不照发，省一次桌面往返）；目标身份仍由 expected_goal_id 绑定。
        let bind = {
          revision: goal?.revision ?? (Number.isSafeInteger(args.revision) ? args.revision : null),
          log_epoch: goal?.logEpoch ?? (typeof args.log_epoch === 'string' && args.log_epoch ? args.log_epoch : null),
        };
        let current = goal;
        let ack = null;
        let retries = 0;
        // 流式输出持续推进快照 revision，读到的绑定到桌面判定时刻可能已过期。桌面判过期的 ACK 有两种
        // 形状：真机 status=stale（reasonCode=proto.staleRevision，带 revisionAtDecision=判定时的当前
        // revision）；旧桌面/早期夹具 status=failed + goal-revision-conflict。两种都按 stale 处理。
        const staleAck = () => (ack?.status === 'failed' && ack?.reasonCode === 'goal-revision-conflict')
          || ack?.status === 'stale';
        // R29-3（0.11.2）：pause/resume 的 stale 自动重试重写。源码确认（4.2.0 zcode-protocol-v4，
        // packages/shared/.../command.ts COMMANDS_REQUIRING_BASE_REVISION + command-inbox decide()）：
        // pauseGoal/resumeGoal 属 CAS 必带命令，缺 baseRevision 直接 proto.missingBaseRevision 拒绝，
        // CAS 字段不能省（官方 UI 发快照当前值，stale 只告警不自动重试）。客户端把重试做快：
        // ① 重发不再重读快照——绑定取订阅投影最新 revision（零 RPC），投影不可用直接用 stale ACK 的
        //    revisionAtDecision（桌面判定时的当前值），单次往返只剩一条命令；
        // ② 发送前做安静窗判定：投影可用时等 revision 连续约 300ms 不再推进才发（落进输出行间隙），
        //    投影不可用立即发、靠 revisionAtDecision 快追；预算耗尽还没等到安静窗也照发（尽力一次）；
        // ③ 总预算 3 秒内至多 10 次重发、无退避；耗尽回 goal-stale-revision（current 取投影末值，
        //    无投影时取末次 ACK 的 revisionAtDecision + 首读 logEpoch/targetId）。目标身份仍由命令的
        //    expected 绑定，桌面报目标变化在 catch 里转 goal-changed。
        const retryDeadline = Date.now() + 3000;
        const RETRY_LIMIT = 10;
        const QUIET_MS = 300;
        const POLL_MS = 120;
        let lastView = null;
        const viewOf = () => {
          if (typeof engine?.goalBindingFor !== 'function') return null;
          const view = engine.goalBindingFor(sessionId);
          return view && Number.isSafeInteger(view.revision) ? view : null;
        };
        const waitQuiet = async () => {
          const first = viewOf();
          if (!first) return;
          let last = first;
          let lastChange = Date.now();
          for (;;) {
            if (Date.now() >= retryDeadline) break;
            await new Promise(resolve => { const timer = setTimeout(resolve, POLL_MS); timer.unref?.(); });
            const now = viewOf();
            if (!now) break;
            if (now.revision !== last.revision || (now.logEpoch && now.logEpoch !== last.logEpoch)) {
              last = now;
              lastChange = Date.now();
              continue;
            }
            if (Date.now() - lastChange >= QUIET_MS) break;
          }
          lastView = last;
        };
        for (;;) {
          if (operation === 'pause' || operation === 'resume') {
            await waitQuiet();
            if (lastView) {
              bind = { revision: lastView.revision, log_epoch: lastView.logEpoch ?? bind.log_epoch };
            } else if (retries > 0 && Number.isSafeInteger(ack?.revisionAtDecision)) {
              bind = { revision: ack.revisionAtDecision, log_epoch: bind.log_epoch };
            }
          }
          const body = { ...baseBody, revision: bind.revision, log_epoch: bind.log_epoch };
          try {
            ack = await call(environment, 'goal', { workspace, sessionId, body }, 45_000);
          } catch (error) {
            const message = String(error?.message || error);
            if (/目标已变化|owner changed/i.test(message)) return reject('goal-changed', message, { current });
            if (/请先结束当前任务|计划模式|active turn/i.test(message)) return reject('goal-busy', message);
            if (/请先关闭当前目标/i.test(message)) return reject('goal-exists', message, { current });
            if (/not a function|not available|Unsupported|不支持/i.test(message)) return reject('goal-native-unsupported', message);
            throw error;
          }
          if (!(staleAck() && (operation === 'pause' || operation === 'resume')
              && retries < RETRY_LIMIT && Date.now() < retryDeadline)) break;
          retries += 1;
        }
        if (staleAck())
          return reject('goal-stale-revision',
            '桌面判 CAS 绑定过期：自动重发重试仍未追上（流式输出持续推进 revision）。请稍后再试，或先结束会话当前回合再操作',
            { current: lastView
              ? { targetId: current?.targetId ?? null, revision: lastView.revision,
                  logEpoch: lastView.logEpoch ?? current?.logEpoch ?? null }
              : { targetId: current?.targetId ?? null,
                  revision: Number.isSafeInteger(ack?.revisionAtDecision) ? ack.revisionAtDecision : current?.revision ?? null,
                  logEpoch: current?.logEpoch ?? null },
              ack,
              ...(retries > 0 ? { revision_retries: retries } : {}) });
        if (ack?.unsupported === true || ack?.status === 'unsupported')
          return reject('goal-native-unsupported', String(ack?.message || ack?.reason || '当前桌面不支持该 Goal 操作'));
        if (ack?.status !== 'accepted')
          return reject('goal-not-applied', '桌面未受理该 Goal 操作（ACK 非 accepted）', { ack });
        return { ok: true, operation, status: 'accepted', session: { sessionId, workspace },
          targetId: current?.targetId ?? null, source: 'native-command-ack',
          ...(retries > 0 ? { revision_retries: retries } : {}),
          note: '操作已被原生命令受理；状态请重新用 zcode_task_inspect(view=goal, session_id) 读取，ACK 不代表目标已完成。', ack };
      });
    },

    /** R29-2：显式接管为完全访问（yolo，switchCollaborationMode confirmed）。应用控制入口建的
     *  build 会话空闲时切 yolo；进行中/待答/队列非空/计划模式时桌面拒绝（渲染层同门控）。
     *  只读路径读取（不借 withDetail 顺带 ensureYolo——本工具自己就是那次切换）。 */
    async takeover(environment, args) {
      const sessionId = args.session_id;
      return inspectOnly(environment, sessionId, async (snapshot, workspace) => {
        const session = { sessionId, workspace };
        const busy = (Array.isArray(snapshot.control?.activeWorks) && snapshot.control.activeWorks.length > 0)
          || (Array.isArray(snapshot.pendingInteractions) && snapshot.pendingInteractions.length > 0)
          || (Array.isArray(snapshot.queue?.items) && snapshot.queue.items.length > 0)
          || snapshot.config?.planEnabled === true || snapshot.config?.mode === 'plan';
        if (busy) return { ok: false, error: 'session-busy', session, currentMode: snapshot.config?.mode ?? null,
          message: '会话正在运行/有待答交互/队列未清/计划模式：桌面不接受协作模式切换；结束后再试' };
        if (snapshot.config?.mode === 'yolo') return { ok: true, session, mode: 'yolo', already: true,
          message: '会话已是完全访问（yolo），无需切换。' };
        let ack;
        try {
          ack = await call(environment, 'access', { workspace, sessionId, body: { mode: 'yolo', confirmed: true } }, 30_000);
        } catch (error) {
          const message = String(error?.message || error);
          if (/请先结束当前任务|计划模式/.test(message))
            return { ok: false, error: 'session-busy', session, currentMode: snapshot.config?.mode ?? null, message };
          throw error;
        }
        if (ack?.status !== 'accepted') return { ok: false, error: 'takeover-not-accepted', session, currentMode: snapshot.config?.mode ?? null, ack };
        return { ok: true, session, mode: 'yolo', ack,
          message: '会话已切换为完全访问（yolo）：后续工具调用不再弹审批。' };
      });
    },

    /** R29-4：send-unconfirmed 对账——按 command_id 核对输入是否已送达。只读路径（不发送、不切协作模式）：
     *  ① 桌面命令台账命中（hub 路由先查，传入桌面登记的 inputId）→ 已受理，登记等待句柄续等；
     *  ② 历史里已有 sourceCommandId=command_id 的用户行 → 已执行，登记等待句柄续等；
     *  ③ 桌面输入队列命中 → 已受理待发（如实返回，无句柄）；
     *  ④ 都没有 → send-not-landed：未送达，用同一内容重发是安全的。 */
    async reconcileSend(environment, args) {
      const sessionId = args.session_id;
      const commandId = String(args.command_id ?? '');
      if (!UUID.test(commandId)) throw Object.assign(new Error('command_id 必须是 UUID'), { code: 'invalid-arguments' });
      // 台账命中时桌面登记的 inputId 形如 input-<uuid>（带前缀，与客户端 commandId 裸 UUID 不同源）——
      // 等待按历史行 sourceCommandId 对账必须用它。旧桌面台账可能只有 accepted 没有 inputId：
      // 仍按「已受理」对账（input_id 退回 commandId，等待找不到行就落边界未知——绝不让调用方重发导致重复执行）。
      const desktopInputId = typeof args.desktop_input_id === 'string'
        && args.desktop_input_id.trim() && args.desktop_input_id.length <= 200 ? args.desktop_input_id : null;
      const desktopAccepted = desktopInputId !== null || args.desktop_accepted === true;
      return inspectOnly(environment, sessionId, async (snapshot, workspace) => {
        const session = { sessionId, workspace };
        // 历史行按摘要口径对账（sourceCommandId 在 metadata.inputIntent 里，摘要行才有平铺字段）
        const history = await call(environment, 'history', { workspace, sessionId }, 30_000).catch(() => null);
        const rows = Array.isArray(history?.messages) ? history.messages.map(summarizeMessage) : [];
        const landed = desktopAccepted || rows.some(message => message?.sourceCommandId === commandId);
        if (landed) {
          const operation = engine ? engine.register({ session_id: sessionId, workspace, input_id: desktopInputId ?? commandId,
            after_message_id: null, after_created: null, mode: 'send', delivery: 'startNow', confirmed: true,
            target: args.target ?? null }) : null;
          return { ok: true, reconciled: desktopAccepted ? 'desktop-ledger' : 'history', accepted: true, session,
            ...(operation ? { operation_id: operation.operation_id } : {}),
            message: '该输入已送达桌面' + (desktopAccepted ? '（命令台账已受理）' : '（历史里已有该 command_id 的用户行）')
              + '；不要用同一内容重发' + (operation ? '，用 operation_id 续等结果' : '') };
        }
        const queue = queueSummaryOf(snapshot);
        if (Array.isArray(queue?.items) && queue.items.some(item => item?.sourceCommandId === commandId))
          return { ok: true, reconciled: 'desktop-queued', accepted: true, session, queue,
            message: '该输入已被桌面受理、在输入队列待发；等它发出即可，不要重发' };
        return { ok: false, error: 'send-not-landed', session,
          message: '对账确认未送达（台账/历史/队列都没有该 command_id）；用同一内容重发是安全的' };
      });
    },

    /** 停止当前前台执行（官方 Stop 按钮同门控：control.canStop + activeWorks.foregroundExecutionId）。 */
    async stop(environment, args) {
      const sessionId = args.session_id;
      return withDetail(environment, sessionId, async (snapshot, workspace) => {
        const control = snapshot.control;
        const session = { sessionId, workspace };
        const executionId = (Array.isArray(control?.activeWorks) ? control.activeWorks : [])
          .map(work => work?.foregroundExecutionId).find(id => typeof id === 'string' && id) ?? null;
        const idle = (message, ack) => ({ ok: false, error: 'not-running', session, canStop: false, executionId,
          ...(ack ? { ack } : {}), message });
        if (control?.canStop !== true || !executionId) return idle('会话当前没有可停止的前台执行（与官方 Stop 按钮同门控）');
        let ack;
        try {
          ack = await call(environment, 'stop', { workspace, sessionId, body: { id: randomUUID(), executionId } });
        } catch (error) {
          // detail 与 stop 之间执行已收尾：按"当前没有可停执行"返回，不做重试
          if (/execution has ended or changed/i.test(String(error?.message || ''))) return idle('前台执行已结束或已变化；重新读取状态确认');
          throw error;
        }
        if (ack?.status === 'accepted') return { ok: true, session, executionId, ack };
        // noop：桌面按"已收口"处理（官方 ACK 语义里的幂等成功），对停止而言即已无可停执行
        if (ack?.status === 'noop') return idle('前台执行已结束（桌面按已收口处理）', ack);
        return { ok: false, error: 'stop-not-accepted', session, executionId, ack };
      });
    },

    /** 回答待处理交互（官方 resolveInteraction 命令）。先读权威 pending：读不到不作答，答案须在该交互的可选项内。 */
    async respond(environment, args) {
      const sessionId = args.session_id;
      const interactionId = args.interaction_id;
      try {
        return await withDetail(environment, sessionId, async (snapshot, workspace) => {
          const session = { sessionId, workspace };
          const interaction = (Array.isArray(snapshot.pendingInteractions) ? snapshot.pendingInteractions : [])
            .find(row => row?.interactionId === interactionId) ?? null;
          if (!interaction) {
            return { ok: false, error: 'interaction-already-resolved', session, interactionId,
              message: '该交互已结束或已被解决；重新读取会话状态可确认最新 pending' };
          }
          let answer;
          try { answer = buildAnswer(args, interaction); }
          catch (error) {
            if (!error.interaction) throw error;
            return { ok: false, error: error.code, session, interactionId, interaction: summarizeInteraction(interaction), message: error.message };
          }
          let ack;
          try {
            ack = await call(environment, 'respond', { workspace, sessionId, body: { id: randomUUID(), interactionId, answer } });
          } catch (error) {
            // renderer 在 pending 列表里找不到该交互：已被页面/其他客户端解决，或已过期
            if (/interaction has ended or changed|interaction-not-found/i.test(String(error?.message || ''))) {
              return { ok: false, error: 'interaction-already-resolved', session, interactionId, answer,
                message: '该交互已结束或已被解决；重新读取会话状态可确认最新 pending' };
            }
            throw error;
          }
          if (ack?.status === 'accepted') return { ok: true, session, interactionId, answer, ack };
          if (ack?.status === 'noop') return { ok: false, error: 'interaction-already-resolved', session, interactionId, answer, ack };
          return { ok: false, error: 'interaction-not-resolved', session, interactionId, answer, ack };
        });
      } catch (error) {
        // 订阅未就绪：答案形状依赖权威 pending，读不到就明确失败请调用方重试，不带病作答
        if (error?.code === 'state-unavailable') {
          return { ok: false, error: 'state-unavailable', session: { sessionId }, interactionId,
            message: '桌面原生会话状态暂不可用（订阅未就绪）；稍后重试' };
        }
        throw error;
      }
    },

    /** 发送提交：target→wake→边界 history→attach→send→detach。返回边界信息与稳定等待句柄
     *  （operation_id：同 session+inputId 幂等；wait=0 也可稍后用 zcode_wait 等待）。
     *  不包含模型回复等待——那是长等待，不允许占用调度执行位（INV-04）。 */
    async submitSend(environment, args) {
      const sessionId = args.session_id;
      let workspace;
      let before;
      // R32-4：连接失败重做时沿用同一个 command_id（ID 此时尚未发出，重做安全）。
      const commandId = UUID.test(String(args.command_id ?? '')) ? String(args.command_id) : randomUUID();
      // 等待必须以投递前的消息为边界，排队时不能把旧助手回复当成本次结果。
      // wait=0 也取边界：句柄要支持「稍后等待」。
      // R25-C：send 之前的读取若撞上上游换代（连接被处置），消息一定还没发出——如实回执，可重试。
      try {
        workspace = await target(environment, sessionId);
        if(args.expected_workspace && args.expected_workspace!==workspace)return {ok:false,error:'workspace-mismatch',workspace};
        await wake(environment, workspace, sessionId);
        before = await call(environment, 'history', { workspace, sessionId });
      } catch (error) {
        if (!transportDisposed(error)) throw error;
        const reason = connectionReasonOf(error);
        if (reason === 'terminal-replaced') return { ok: false, error: 'terminal-replaced', reason, command_id: commandId,
          session: { sessionId }, message: '远控终端被另一连接替换，消息未送达；不要反抢，稍后用同一内容重试' };
        return { ok: false, error: 'upstream-reconnecting', retryable: true, command_id: commandId, reason,
          session: { sessionId }, message: `连接在发出前断开（${reason}），消息未送达；稍后用同一内容重试` };
      }
      const last = before?.messages?.at(-1)?.info;
      const afterMessageId = last?.messageId ?? last?.id;
      // R18-4：基准行的桌面时钟 created（后台工作归属判定用——登记前已在跑的不算本操作）
      const afterCreated = last?.time?.created ?? null;
      let ack;
      // R25-D：hub 排队的输入沿用登记时的 commandId（重试同一 id，桌面按 sourceCommandId 幂等）
      let beforeSnapshot = null;
      let sent = false;
      // 投递方式：显式 mode 原样；省略 / auto 按发送前的权威快照跟随会话路由
      let mode = 'send';
      let followsRouting = false;
      let routing = null;
      try {
        try {
          await call(environment, 'attach', { workspace, sessionId }, 60_000);
          // MCP 路径全程 yolo：发送前若会话不在 yolo 且空闲，先切到 yolo（工具调用不审批）
          beforeSnapshot = (await call(environment, 'detail', { workspace, sessionId }).catch(() => null))?.snapshot;
          if(args.expected_workspace&&beforeSnapshot?.control?.activeWorks?.some(w=>w.kind==='compact'))
            return {ok:true,waiting_compact:true};
          if (beforeSnapshot) await ensureYolo(environment, beforeSnapshot, workspace, sessionId);
          mode = resolveSendMode(args.mode, beforeSnapshot);
          followsRouting = followsSessionRouting(args.mode);
          routing = beforeSnapshot?.inputRouting?.mode ?? null;
          // 跟随路由时，桌面队列里还有未发出的输入（或队列暂停需要先做选择）：即时发送会被桌面拒绝，
          // hub 排队也会排在它们后面——明确回执。插话不受桌面队列影响。
          if (followsRouting && mode !== 'guide' && (queueCountOf(beforeSnapshot) > 0 || routing === 'choice')) {
            return desktopQueuePending(queueSummaryOf(beforeSnapshot), routing, goalStatusOf(beforeSnapshot));
          }
          // hub 排队：调用方把跟随路由落到 queue 的输入留给自己排——桌面队列不持久化，
          // 且会话 Goal 记录未结束时不会自动发出（见 lib/goal.mjs）
          if (args.hold_queued && followsRouting && mode === 'queue') {
            return { ok: true, held: true, mode, routing, session: { sessionId, workspace } };
          }
          if(args.goal){
            if(!beforeSnapshot||beforeSnapshot.goal||queueCountOf(beforeSnapshot)||beforeSnapshot.control?.activeWorks?.length||
              beforeSnapshot.pendingInteractions?.length||beforeSnapshot.config?.planEnabled||beforeSnapshot.config?.mode==='plan')
              return {ok:false,error:beforeSnapshot?.goal?'goal-exists':'goal-busy'};
            sent=true;
            ack=await call(environment,'goal',{workspace,sessionId,body:{id:commandId,operation:'set',objective:args.text,replace:false}});
          }else{
          // The model of this input is the one named, else the one the session
          // uses now. Its thinking level is the one named, else the default of
          // that model.
          let modelSelection;
          if(args.model||args.effort){
            const now=beforeSnapshot?.config?.modelSelection;
            const match=(await this.models(environment)).models.find(m=>args.model?m.id===args.model:
              !!now&&(m.id===`${now.providerId}/${now.modelId}`||(m.provider===now.providerId&&m.model===now.modelId)));
            if(!match)return {ok:false,error:'model-not-found',command_id:commandId,message:args.model?
              '模型不在桌面可用目录中，请先用 view=models 查看可用模型':'读不到会话当前使用的模型，选择思考档位时请同时传 model'};
            const effort=args.effort??match.defaultEffort;
            if(args.effort!==undefined&&!(match.efforts??[]).includes(effort))
              return {ok:false,error:'invalid-effort',command_id:commandId,model:match.id,effort:args.effort,
                efforts:match.efforts??[],message:`${match.id} 的思考档位：${(match.efforts??[]).join('、')}`};
            modelSelection={providerId:match.provider,modelId:match.model,...(effort?{options:{reasoningLevel:effort}}:{})};
          }
          sent = true;
          ack = await call(environment, 'send', { workspace, sessionId,
            body: { id: commandId, text: args.text, ...(modelSelection?{modelSelection}:{}), mode: mode === 'guide' ? 'steer' : mode } });
          }
        } catch (error) {
          // 撞上待回答交互：把 pending 带给调用方（含 permission 审批——R29-2 起可见可代答）。
          // 这是桌面的确定性响应（明确拒收、输入未落），优先于「回执丢失」分类。
          if (/awaiting input/i.test(String(error?.message || ''))) {
            const detail = await call(environment, 'detail', { workspace, sessionId }).catch(() => null);
            const pending = (Array.isArray(detail?.snapshot?.pendingInteractions) ? detail.snapshot.pendingInteractions : [])
              .map(summarizeInteraction);
            if (!pending.length) throw error;
            return { ok: false, error: 'awaiting-input', session: { sessionId, workspace }, pending,
              message: '会话正在等待交互回答；先调用 zcode_resolve_interaction（可用 zcode_task_inspect(view=history, session_id, include_state=true) 查看）' };
          }
          // R29-4 三态回执：请求已写出（sent）后任何拿不到桌面回执的失败——连接处置、回执被掐、RPC 超时——
          // 都可能是「已送达、响应丢失」，一律 send-unconfirmed + command_id：先 zcode_reconcile_send 对账
          // （命中=已执行，返回 operation_id 续等，绝不重发），确认 send-not-landed 后再用同一内容重发。
          // R25-C：发出前失败的仍是明确的「未送达」（连接处置 → upstream-reconnecting，可重试）。
          if (sent) return { ok: false, error: 'send-unconfirmed', session: { sessionId, workspace }, command_id: commandId,
            message: '发送请求已发出但未收到桌面回执，无法确认是否送达：用 zcode_task_inspect(view=reconcile, session_id, command_id) 对账。accepted 表示已受理，确认 send-not-landed 后可重发' };
          if (transportDisposed(error)) {
            const reason = connectionReasonOf(error);
            if (reason === 'terminal-replaced') return { ok: false, error: 'terminal-replaced', reason, command_id: commandId,
              session: { sessionId, workspace }, message: '远控终端被另一连接替换，消息未送达；不要反抢，稍后用同一内容重试' };
            return { ok: false, error: 'upstream-reconnecting', retryable: true, command_id: commandId, reason,
              session: { sessionId, workspace }, message: `连接在发出前断开（${reason}），消息未送达；稍后用同一内容重试` };
          }
          throw error;
        }
      } finally {
        await call(environment, 'detach', { workspace, sessionId }, 5000).catch(() => {});
      }
      // R29-0：桌面明确拒绝（status rejected，admission 拒绝）与「未受理」（忙/瞬态）区分——
      // 排队派发器据此分类：rejected 不再重试，直接落失败项；send-not-accepted 仍按瞬态重试。
      if (ack?.status !== 'accepted') {
        return { ok: false, error: ack?.status === 'rejected' ? 'send-rejected' : 'send-not-accepted',
          ...(ack?.reasonCode ? { reason_code: String(ack.reasonCode) } : {}),
          session: { sessionId, workspace }, ack };
      }
      const inputId = ack.result?.inputId ?? commandId;
      // R25-D：派发器发出的排队输入归位到原句柄（同一 input_id，调用方无感）；原句柄已不在则按新句柄登记
      const adopted = engine && args.existing_operation_id
        ? engine.adoptDeferred(args.existing_operation_id, { delivery: ackDelivery(ack), input_id: inputId,
            after_message_id: afterMessageId ?? null, after_created: afterCreated ?? null })
        : null;
      // 受理回执已确认 → 注册稳定句柄（同 target+session+inputId 幂等，R20-E）；旧 ack/reply 字段保持兼容
      const operation = adopted ? { operation_id: args.existing_operation_id } : engine
        ? engine.register({ session_id: sessionId, workspace, input_id: inputId,
            after_message_id: afterMessageId ?? null, after_created: afterCreated ?? null,
            mode, delivery: ackDelivery(ack), confirmed: true,
            // R29-2：本任务回合里的工具审批默认自动批准；auto_approve=false 显式关闭（审批落 input_required 可见）
            auto_approve: args.auto_approve !== false,
            target: args.target ?? null,
            ...(args.target_snapshot ? { target_snapshot: args.target_snapshot } : {}) })
        : null;
      return {
        ok: true, session: { sessionId, workspace }, mode, ack,
        ...(followsRouting ? { routing } : {}),
        delivery: ackDelivery(ack),
        // R25-B：被桌面排队的输入附队列摘要；队列暂停、或会话 Goal 未完成时明确告知不会自动运行
        ...(ackDelivery(ack) === 'queue' ? { queue: queueSummaryOf(beforeSnapshot), ...queuedReceipt(beforeSnapshot) } : {}),
        afterMessageId: afterMessageId ?? null,
        inputId,
        // R32-4：回执标出实际使用的 command_id，连接失败重做时同一 ID 可核对。
        command_id: commandId,
        ...(operation ? { operation_id: operation.operation_id } : {}),
      };
    },

    /** R28-A：把手机排队时登记的 V4 原样参数送到桌面；不经 submitSend 重建，
     *  attachments / context_refs / modelSelection 等字段逐字段保留。 */
    async sendRawV4(environment, args) {
      const ack = await call(environment, 'send-v4', { args: args.args }, 45_000);
      return { ok: ack?.status === 'accepted', ack, delivery: ackDelivery(ack), inputId: ack?.result?.inputId ?? null };
    },

    /** 只读等待语义的权威分类（等待引擎的 readState）：pending 交互、是否仍在运行、本轮相位与末次错误。
     *  与 state() 同形状但不做 ensureYolo——等待路径不得改变协作/权限模式（W03/W06）。
     *  phase 是会话级「最近回合」的收尾状态（R1）：completedSuccess / completedInterrupted / error / running… */
    async inspect(environment, args) {
      const sessionId = args.session_id;
      return inspectOnly(environment, sessionId, inspectViewOf, { budgetMs: args.budgetMs ?? null });
    },
  };
}
