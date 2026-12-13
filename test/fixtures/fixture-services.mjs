// 受控服务面（DEV-17）：真实 ChannelServer 语义下的可脚本化服务处理。
// 分层（自下而上）：
//   1. 官方 home-only 空服务（test/fixtures/generated/official-empty-services.mjs，由官方源码生成）——
//      未覆盖的成员按官方语义应答（空形状 / 明确 unsupported 抛错 / 永不触发的事件），
//      而不是各处 undefined：官方 UI 会直接解引用某些返回值（如 taskGroupService.read().members）。
//   2. 桥接后才有、官方无空实现的服务（task-groups/project/window-controller…）：按官方契约显式给出。
//   3. 用例覆盖（overrides.channels）与具体方法覆盖（overrides.methods）。
// 其余成员：call 记入 state.unhandled 并返回 undefined、listen 永不触发——留痕以便按契约补齐。
import {
  Emitter,
  ServiceChannels,
} from '../../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';
import { randomUUID } from 'node:crypto';
import { buildConversationSnapshot, buildBasicRows } from './snapshot-builders.mjs';
import { FIXTURE_PROVIDER_CATALOG, DEFAULT_MODEL_SELECTION, findFixtureModel, fixtureModelSelectionView, fixtureProviderSettingsView } from './provider-catalog.mjs';
import {
  createHomeOnlyWebRemoteControlServices,
  SERVICE_PROPERTY_CHANNELS,
} from './generated/official-empty-services.mjs';

const neverEvent = () => listener => ({ dispose() { /* 永不触发 */ } });
const FIXTURE_EPOCH = 'fixture-epoch-1'; // 订阅 ack 与快照共用同一 logEpoch（resume 判定依赖二者相等）

// 夹具调试日志（ZCODE_FIXTURE_DEBUG=1）：zcode-agent 通道的订阅/命令/重同步调用与每一帧的发射。
// 只记命令名与标识字段（会话/订阅/连接/类型），不记正文。
const fixtureDebug = process.env.ZCODE_FIXTURE_DEBUG
  ? (...parts) => console.error('[fixture-dbg]', new Date().toISOString().slice(11, 23), ...parts)
  : () => {};

/**
 * resolveInteraction 的桌面侧答案形状校验（对齐官方契约；返回 null 表示合法）：
 * - permission：optionId 必须是该审批的选项；
 * - userInput：整体动作 action（accept 时可带 elicitation content——answers 为对象、answer_N / answer 为字符串
 *   或字符串数组），或兼容路径 optionId ∈ 选项 / freeText；
 * - 其余 kind 不支持远程代答。
 * vendored renderer 已先拦掉 permission 的非法选项与不支持的 kind，这里兜住 userInput 的形状错误。
 */
function answerShapeError(interaction, answer) {
  const payload = interaction?.payload ?? {};
  const options = Array.isArray(payload.options) ? payload.options : [];
  const offered = typeof answer?.optionId === 'string' && options.some(option => option?.optionId === answer.optionId);
  if (interaction?.kind === 'permission') return offered ? null : 'invalid-option';
  if (interaction?.kind !== 'userInput') return 'unsupported-interaction';
  if (answer?.action !== undefined) {
    if (!['accept', 'decline', 'cancel'].includes(answer.action)) return 'invalid-answer';
    if (answer.action !== 'accept' || answer.content === undefined) return null;
    const content = answer.content;
    if (!content || typeof content !== 'object' || Array.isArray(content) || !content.answers || typeof content.answers !== 'object') return 'invalid-answer';
    const isValues = value => typeof value === 'string' || (Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string'));
    const malformed = Object.entries(content).some(([key, value]) => (key === 'answers'
      ? Object.values(value).some(text => typeof text !== 'string')
      : !(key === 'answer' || /^answer_\d+$/.test(key)) || !isValues(value)));
    return malformed ? 'invalid-answer' : null;
  }
  if (typeof answer?.freeText === 'string') return null;
  return offered ? null : 'invalid-option';
}

/** 夹具任务台账 → ZCodeTaskMeta（shared/validation.ts zcodeTaskMetaSchema；可选字段仅在有意义时出现）。 */
const taskMetaOf = task => ({
  taskId: task.taskId,
  traceId: `trace-${task.taskId}`,
  title: task.title ?? '',
  ...(task.titleOverridden ? { titleOverridden: true } : {}),
  workspacePath: task.workspacePath,
  ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
  createdAt: task.createdAt ?? task.updatedAt ?? 0,
  updatedAt: task.updatedAt ?? Date.now(),
  mode: task.mode ?? 'build',
  ...(task.model ? { model: task.model } : {}),
  ...(task.thoughtLevel ? { thoughtLevel: task.thoughtLevel } : {}),
  ...(task.unreadAt !== undefined && task.unreadAt !== null ? { unreadAt: task.unreadAt } : {}),
  ...(task.lastError ? { lastError: task.lastError } : {}),
});
const record = (state, text) => { state.received.push(text); };

/** 通道名 → 官方服务属性名（SERVICE_PROPERTY_CHANNELS 的反查）。 */
const CHANNEL_TO_PROPERTY = Object.fromEntries(
  Object.entries(SERVICE_PROPERTY_CHANNELS).filter(([property]) => !property.includes('.')).map(([property, channel]) => [channel, property]));

/** 未实现成员的兜底服务（官方 createEmptyHomeOnlyService 语义）。 */
const genericMember = (state, name, member) => {
  if (/^onDynamic[A-Z]/.test(member)) return () => neverEvent();
  if (/^on[A-Z]/.test(member)) return neverEvent();
  return async () => { state.unhandled.push(`${name}.${member}`); return undefined; };
};

/**
 * 把"服务对象"（官方空服务 + 方法覆盖）包成通道处理器。
 * serviceFor(): 返回服务对象；成员缺失时走 genericMember。
 */
const channelHandler = (state, name, serviceFor) => ({
  call: async (ctx, command, args) => {
    record(state, `${name}.${command}`);
    const service = serviceFor();
    const member = service[command];
    if (typeof member !== 'function') return genericMember(state, name, command)();
    try {
      return await member.apply(service, Array.isArray(args) ? args : args === undefined ? [] : [args]);
    } catch (error) {
      if (/is not available before a Web remote control workspace bridge is connected/.test(String(error?.message))) {
        (state.unsupported ??= []).push(`${name}.${command}`);
      }
      throw error;
    }
  },
  listen: (ctx, event, arg) => {
    if (/^onDynamic/.test(event)) state.frameListenArgs.push({ channel: name, event, arg });
    const service = serviceFor();
    let member = service[event];
    if (typeof member !== 'function') member = genericMember(state, name, event);
    if (/^onDynamic[A-Z]/.test(event)) {
      const eventFn = member.call(service, arg);
      return typeof eventFn === 'function' ? eventFn : neverEvent();
    }
    if (/^on[A-Z]/.test(event)) return typeof member === 'function' ? member : neverEvent();
    return neverEvent();
  },
});

/** 服务对象 = 方法覆盖 + 官方空服务兜底（Proxy 惰性取成员，保持官方 createEmptyHomeOnlyService 的语义）。 */
const serviceWithFallback = (official, overrides) => new Proxy(overrides ?? {}, {
  get: (target, property) => {
    if (typeof property !== 'string') return undefined;
    if (property in target) return target[property];
    return official ? official[property] : undefined;
  },
});

/** 控制器任务行（windowHostControllerTaskRowSchema，strict）：address + ZCodeTaskMeta + membership + liveStatus。 */
const controllerRowOf = task => ({
  address: { workspacePath: task.workspacePath, taskId: task.taskId },
  meta: taskMetaOf(task),
  membership: { pinned: Boolean(task.pinned), archived: Boolean(task.archived), active: Boolean(task.active) },
  sourceAvailability: 'online',
  liveStatus: task.liveStatus ?? (task.unreadAt ? 'completed' : 'idle'),
  ...(task.activity ? { activity: task.activity } : {}),
});

/**
 * window-controller（桥接后才有，官方无空实现）：任务索引/工作区的 V4 实时通道 + 任务变更。
 * 契约：packages/services/src/window-controller/windowController.ts 与
 * shared/zcode-protocol-v4/controller.ts（topic: controller/workspaces | controller/tasks-index；
 * 帧 {topic, subscriptionId, logEpoch, fromSeq, toSeq, sentAt, payload:{kind:snapshot|deltas}}，
 * 经 onDynamicControllerFrame() 推送**内层帧**，不套逻辑帧包装——与官方桌面 host 一致）。
 * 行为：订阅 ack 时快照已在途（与 conversation 同理，避免 live-无快照窗口）；
 * mutateTask 改任务台账并推 task.upserted 增量（PW-C06 重命名/置顶/归档的桌面事实）。
 */
function attachWindowController(state, { tasks, workspacePathOf }) {
  const emitter = new Emitter();
  const topics = new Map();       // topic → { ordinal, toSeq, epoch }
  const subs = new Map();         // subscriptionId → topic
  const bookOf = topic => {
    if (!topics.has(topic)) topics.set(topic, { ordinal: 0, toSeq: 0, epoch: `ctrl-epoch-${topic.split('/')[1]}` });
    return topics.get(topic);
  };
  const rowOf = controllerRowOf;
  const snapshotOf = topic => {
    const epoch = bookOf(topic).epoch;
    if (topic === 'controller/workspaces') {
      return {
        protocolVersion: 1, logEpoch: epoch,
        workspaces: [...new Set(tasks.map(t => t.workspacePath))].sort().map(path => ({
          workspacePath: path, sourceAvailability: 'online', connectionState: 'online',
        })),
      };
    }
    return { protocolVersion: 1, logEpoch: epoch, tasks: tasks.map(rowOf) };
  };
  const push = (topic, subscriptionId, payload) => {
    const book = bookOf(topic);
    book.ordinal += 1;
    book.toSeq += 1;
    const frame = {
      topic, subscriptionId, logEpoch: book.epoch,
      fromSeq: payload.kind === 'snapshot' ? 0 : book.toSeq - 1, toSeq: book.toSeq, sentAt: Date.now(), payload,
    };
    // 控制器通道发射的是**内层帧**（官方 host windowHostControllerService.ts:1085-1107：
    // `onFrame: frame => frameEmitter.fire(frame)`、`onDynamicControllerFrame(){return frameEmitter.event}`）。
    // 逻辑帧包装（wireVersion/kind/...）只用于 agent 通道三族（经页面 TopicWireDecoder）。
    // 曾误包一层：页面注册表取 n.payload 得 undefined → 监听器抛错 → 适配器判 deliveryFailed → 整桥降级重建（重连风暴）。
    emitter.fire(frame);
  };
  state.controller = {
    /** 向该 topic 的全部订阅推送增量（用例：列表实时更新）。 */
    emitTasksDelta(delta) { for (const [subId, topic] of subs) if (topic === 'controller/tasks-index') push(topic, subId, { kind: 'deltas', deltas: [delta] }); },
    emitWorkspaceDelta(delta) { for (const [subId, topic] of subs) if (topic === 'controller/workspaces') push(topic, subId, { kind: 'deltas', deltas: [delta] }); },
    subscriptions: () => Object.fromEntries(subs),
  };
  let seq = 0;
  return {
    call: async (ctx, command, args) => {
      const arg0 = Array.isArray(args) ? args[0] : args;
      record(state, `window-controller.${command}`);
      (state.controllerCalls ??= []).push({ command, args: arg0 });
      switch (command) {
        case 'subscribeControllerV4': {
          const topic = arg0?.topic;
          const subscriptionId = `ctrl-${topic?.split('/')?.[1] ?? 'x'}-${++seq}`;
          subs.set(subscriptionId, topic);
          state.subscribes.push({ channel: 'window-controller', command, args: arg0 });
          push(topic, subscriptionId, { kind: 'snapshot', snapshot: snapshotOf(topic) });
          return { ack: { subscriptionId, mode: 'snapshot', logEpoch: bookOf(topic).epoch } };
        }
        case 'resyncControllerV4': {
          const topic = subs.get(arg0?.subscriptionId);
          state.resyncs.push({ channel: 'window-controller', command, args: arg0 });
          if (!topic) throw new Error('fault.subscription.notOwned');
          push(topic, arg0.subscriptionId, { kind: 'snapshot', snapshot: snapshotOf(topic) });
          return { ack: { subscriptionId: arg0.subscriptionId, mode: 'snapshot', logEpoch: bookOf(topic).epoch } };
        }
        case 'unsubscribeControllerV4':
          state.unsubscribes.push({ channel: 'window-controller', args: arg0 });
          subs.delete(arg0?.subscriptionId);
          return undefined;
        case 'listTaskList': {
          // WindowHostControllerTaskListItem = ZCodeTaskListItem & { sourceAvailability, liveStatus, activity? }
          // （window-controller/windowController.ts:40）——条目是任务元数据形状（title 在顶层），不是 row 形状。
          const query = arg0 ?? {};
          let picked = tasks.filter(task => !task.deleted);
          if (query.workspaceScopes !== 'host') {
            const scopes = query.workspaceScopes ?? [];
            picked = picked.filter(task => scopes.some(scope => (scope.workspaceIdentity?.trim() || scope.workspacePath) === (task.workspaceIdentity?.trim() || task.workspacePath)));
          } else picked = picked.filter(task => !task.workspaceIdentity);
          if (query.kind === 'pinned') picked = picked.filter(task => task.pinned && !task.archived);
          else if (query.kind === 'archived') picked = picked.filter(task => task.archived);
          else if (query.kind === 'timeline') picked = picked.filter(task => !task.pinned && !task.archived);
          else if (query.kind === 'active') picked = picked.filter(task => !task.archived);
          if (query.taskIds) picked = picked.filter(task => query.taskIds.includes(task.taskId));
          if (query.search) picked = picked.filter(task => String(task.title ?? '').toLowerCase().includes(String(query.search).toLowerCase()));
          picked = [...picked].sort((a, b) => (query.sortBy === 'created' ? (a.createdAt ?? a.updatedAt ?? 0) - (b.createdAt ?? b.updatedAt ?? 0) : (a.updatedAt ?? 0) - (b.updatedAt ?? 0)) * -1);
          const limit = Number.isInteger(query.limit) && query.limit > 0 ? query.limit : picked.length;
          const page = picked.slice(0, limit).map(task => ({
            ...taskMetaOf(task),
            sourceAvailability: 'online',
            liveStatus: task.liveStatus ?? (task.unreadAt ? 'completed' : 'idle'),
            ...(task.activity ? { activity: task.activity } : {}),
            ...(query.search ? { searchSnippets: [String(task.title ?? '')] } : {}),
          }));
          return { items: page, total: picked.length, hasMore: page.length < picked.length };
        }
        case 'getTaskMeta': {
          const task = tasks.find(t => t.taskId === arg0?.address?.taskId && t.workspacePath === arg0?.address?.workspacePath);
          return task ? rowOf(task).meta : null;
        }
        case 'mutateTask': {
          const { address, mutation } = arg0 ?? {};
          const task = tasks.find(t => t.taskId === address?.taskId && t.workspacePath === address?.workspacePath);
          state.mutations = state.mutations ?? [];
          state.mutations.push({ address, mutation });
          if (!task) return null;
          if (mutation?.kind === 'rename') { task.title = mutation.title; task.titleOverridden = true; }
          else if (mutation?.kind === 'pin') task.pinned = Boolean(mutation.pinned);
          else if (mutation?.kind === 'archive') task.archived = Boolean(mutation.archived);
          else if (mutation?.kind === 'delete') task.deleted = true;
          else if (mutation?.kind === 'mark-read') task.unreadAt = undefined;
          else if (mutation?.kind === 'mark-unread') task.unreadAt = Date.now();
          else if (mutation?.kind === 'open' || mutation?.kind === 'resume') { task.active = mutation.kind === 'open'; task.liveStatus = 'idle'; }
          task.updatedAt = Date.now();
          if (mutation?.kind !== 'delete') state.controller.emitTasksDelta({ op: 'task.upserted', task: rowOf(task) });
          else state.controller.emitTasksDelta({ op: 'task.removed', address: rowOf(task).address });
          return rowOf(task).meta;
        }
        default: return undefined;
      }
    },
    listen: (ctx, event) => {
      if (/^onDynamic/.test(event)) state.frameListenArgs.push({ channel: 'window-controller', event, arg: undefined });
      if (event === 'onDynamicControllerFrame') return listener => emitter.event(listener);
      return neverEvent();
    },
  };
}

/**
 * 会话帧发射器（PW E/F 组基座）：桌面行为仿真——订阅 ack 后登记订阅 ID，
 * emit 时按真实 wire 契约包逻辑帧（wireVersion=3/kind='complete'/deliveryKind/
 * logicalFrameId/Ordinal + frame 内层，vendor il schema strict 校验实证）。
 * 用法（Playwright spec 内）：`state.emitConversation('sess_fixture-a', { kind:'snapshot', snapshot })`
 * 或 `state.emitConversation(sid, { kind:'deltas', deltas:[...] })`。
 */
function attachConversationFrames(state) {
  const emitter = new Emitter();
  const perTopic = new Map(); // topic → { ordinal, fromSeq }
  // session → Set<subscriptionId>：多订阅者（页面 tap + Codex attach）各自独立登记，
  // 一个订阅者退订不影响其余（G03 教训：单值 map 被 codex detach 覆盖删除后页面收不到 deltas）
  state.subscriptionIdBySession = state.subscriptionIdBySession ?? {};
  // only：定向帧（新订阅的初始快照、resync 的恢复快照只发给该订阅——桌面不会把一条订阅的
  // 快照广播给同主题的其他订阅者）；常规增量发给该会话的全部订阅者。
  state.emitConversation = (sessionId, payload, { deliveryKind = 'online', only = null } = {}) => {
    const subscriptionIds = [...(state.subscriptionIdBySession[sessionId] ?? [])].filter(id => !only || id === only);
    if (!subscriptionIds.length) return false; // 无人订阅：桌面也不会凭空推帧
    const topic = `conversation/${sessionId}`;
    let sent = false;
    for (const subscriptionId of subscriptionIds) {
      const book = perTopic.get(topic) ?? { ordinal: 0, toSeq: 0 };
      book.ordinal += 1;
      book.toSeq += 1;
      perTopic.set(topic, book);
      // payload 可为函数：收到本帧 toSeq（快照的 snapshot.seq 必须等于承载它的帧的 toSeq）
      const resolved = typeof payload === 'function' ? payload(book.toSeq) : payload;
      const fromSeq = resolved?.kind === 'snapshot' ? 0 : book.toSeq - 1; // 快照帧从 0 起（官方约束）
      emitter.fire({
        wireVersion: 3,
        kind: 'complete',
        deliveryKind,
        logicalFrameId: `fx-frame-${topic}-${book.ordinal}`,
        logicalFrameOrdinal: book.ordinal,
        topic,
        subscriptionId,
        frame: {
          topic,
          subscriptionId,
          fromSeq,
          toSeq: book.toSeq,
          sentAt: Date.now(),
          payload: resolved,
        },
      });
      fixtureDebug('emit', topic, `sub=${subscriptionId}`, deliveryKind, resolved?.kind, `ordinal=${book.ordinal}`, `toSeq=${book.toSeq}`);
      sent = true;
    }
    return sent;
  };
  return listener => emitter.event(listener);
}

/** 任务列表夹具（计划 4.4）：两个项目、置顶、未读、长标题等由 overrides 扩展。 */
export function createFixtureChannels({ state, overrides = {}, workspacePathOf = () => '/tmp/fixture-workspace' } = {}) {
  // 4.2.0 zcodeAgentConnectionScope 按连接绑定 clientId：夹具 state 跨桥代共享，而本工厂
  // 每次调用对应一条新桥（新连接，relay 在 workspace-bridge-open 时重建 handlers）——
  // 旧连接的绑定随旧桥作废，新连接（如重启后的 hub 进程）用自己的 clientId 重新绑定。
  state.boundClientId = null;
  const conversationFrameListenerFactory = attachConversationFrames(state);
  // 会话消息台账（readSession 动态化 + sendText 回复仿真）：
  // sendText 命令 → 追加 user/assistant 消息 → emit deltas（页面实时可见）
  state.sessionMessages = state.sessionMessages ?? {};
  state.rowSeq = state.rowSeq ?? {};
  const messagesOf = sessionId => {
    if (!state.sessionMessages[sessionId]) {
      const now = Date.now();
      state.sessionMessages[sessionId] = [
        { info: { messageId: 'm1', role: 'user', time: { created: now - 3000_000 } }, parts: [{ type: 'text', text: '夹具用户消息一' }] },
        { info: { messageId: 'm2', role: 'assistant', time: { created: now - 2900_000 } }, parts: [{ type: 'text', text: '夹具助手回复一。' }] },
      ];
    }
    return state.sessionMessages[sessionId];
  };
  // ---- 会话行/消息台账（快照行序衔接：初始三行占 rowId 1~3；新回合从 4 起连续分配） ----
  const bookOf = sessionId => {
    if (!state.rowSeq[sessionId]) state.rowSeq[sessionId] = { next: 4 };
    return state.rowSeq[sessionId];
  };
  const rowBase = (sessionId, rowId, extra) => {
    const book = bookOf(sessionId);
    const turnId = extra.turnId ?? `msg_fixture_turn_${rowId}`;
    return { rowId, turnId, entityId: extra.entityId ?? turnId, productTurnId: turnId, visibility: 'visible', createdAt: Date.now(), createdAtSeq: rowId, ...extra };
  };
  /** 追加若干对话行并广播 deltas（PW D/E/F 组用例可直接调用）。 */
  /** 会话行台账（权威）：首次访问取任务自带的 rows；之后追加的行都落在这里，晚到的订阅者从快照拿到全量。 */
  const rowsOf = sessionId => {
    if (!state.sessionRows) state.sessionRows = {};
    if (!state.sessionRows[sessionId]) {
      const task = tasks.find(item => item.taskId === sessionId);
      // 无自带行时用默认对话（与其他入口的兜底一致），保证任何会话打开都有内容
      state.sessionRows[sessionId] = [...(task?.rows ?? buildBasicRows())];
      bookOf(sessionId).next = Math.max(4, state.sessionRows[sessionId].reduce((max, row) => Math.max(max, Number(row.rowId) || 0), 0) + 1);
    }
    return state.sessionRows[sessionId];
  };
  state.appendRows = (sessionId, rows) => {
    const book = bookOf(sessionId);
    const materialized = rows.map((row, index) => rowBase(sessionId, book.next + index, row));
    book.next += rows.length;
    rowsOf(sessionId).push(...materialized);
    state.emitConversation?.(sessionId, { kind: 'deltas', deltas: materialized.map(row => ({ op: 'row.appended', row })) });
    return materialized.map(row => ({ op: 'row.appended', row }));
  };
  /** 整体替换快照某顶层字段（官方语义：state.updated = 字段级整体替换，绝不深合并）。 */
  state.updateState = (sessionId, patch) => {
    // 用例显式给出的路由同时记在任务上：订阅建立前推出的增量没有订阅方，首帧快照要与之保持一致
    if (patch.inputRouting) {
      const task = tasks.find(item => item.taskId === sessionId && !item.deleted);
      if (task) task.inputRouting = patch.inputRouting;
    }
    state.emitConversation?.(sessionId, { kind: 'deltas', deltas: [{ op: 'state.updated', patch }] });
  };
  const controlOf = (phase, extra = {}) => ({
    phase, sessionEnded: phase !== 'running', canStop: phase === 'running',
    stopState: phase === 'running' ? 'stoppable' : 'idle', stopTargetKind: 'unknown',
    // activeWorks 项（vendor zw）：{kind: primaryTurn|…, foregroundExecutionId?, sourceCommandId?, startedAt}
    activeWorks: phase === 'running' ? [{ kind: 'primaryTurn', foregroundExecutionId: 'fixture-exec-1', startedAt: Date.now() }] : [],
    lastError: null, apiRetry: null, ...extra,
  });
  const inputRoutingFor = phase => ({ mode: phase === 'running' ? 'guide' : 'startNow' });
  /** 权威全量快照：行取行台账；snapshot.seq 与承载帧 toSeq 对齐（订阅 initial / 恢复 recovery 共用）。 */
  state.emitSnapshot = (sessionId, { deliveryKind = 'initial', only = null } = {}) => {
    const task = tasks.find(item => item.taskId === sessionId && !item.deleted);
    const selection = task?.modelSelection ?? DEFAULT_MODEL_SELECTION;
    const found = findFixtureModel(selection.providerId, selection.modelId);
    return state.emitConversation?.(sessionId, seq => {
      return {
      kind: 'snapshot',
      snapshot: buildConversationSnapshot(sessionId, {
        title: task?.title ?? '夹具会话',
        rows: task ? [...rowsOf(sessionId)] : buildBasicRows(),
        provider: selection.providerId,
        model: selection.modelId,
        thought: selection.options?.reasoningLevel ?? found?.model.levels.at(-1) ?? 'off',
        thoughtLevels: found?.model.levels ?? ['off'],
        phase: task?.phase ?? 'completedSuccess',
        // setPhase 注入的会话级 lastError 同样记在任务上：快照重取（订阅首帧/恢复）不丢
        lastError: task?.lastError ?? null,
        pendingInteractions: task?.pendingInteractions ?? [],
        seq,
        revision: seq,
        // R18-1：在途工作（detail 快照与 initial 快照同源）
        backgroundWorks: task?.backgroundWorks ?? [],
        subagents: task?.subagents ?? { revision: 0, childSessionIds: [], running: [], endedTotal: 0 },
        goal: task?.goal ?? null,
        // R29-3：协作模式与桌面队列项可由用例注入（goal_get 只读 / clear 忙检查验证）
        sessionMode: task?.sessionMode ?? 'yolo',
        queueItems: task?.queueItems ?? [],
        // R29-2：setPhase 注入的前台工作（含 sourceCommandId）在权威快照同样可见
        activeWorks: task?.activeWorks ?? null,
        inputRouting: task?.inputRouting ?? null,
      }),
      };
    }, { deliveryKind, only });
  };
  /** 切换会话阶段（running / completedSuccess / completedInterrupted / error）。 */
  state.setPhase = (sessionId, phase, extra = {}) => {
    const task = tasks.find(item => item.taskId === sessionId);
    // R29-2：注入的前台工作（带 sourceCommandId）记在任务上——权威快照与订阅首帧同形状，
    // 不然运行归属判定只在晚到的增量里见过、订阅建立后首帧就丢了。
    if (task) {
      if (extra.activeWorks) task.activeWorks = extra.activeWorks;
      else if (phase !== 'running') task.activeWorks = null;
      // 会话级 lastError 与 activeWorks 同口径：记在任务上，权威快照重取时同样可见
      //（订阅首帧与增量帧同形状，error/completedInterrupted 的失败原因不因快照重建丢失）。
      task.lastError = extra.lastError ?? null;
      task.phase = phase; task.liveStatus = phase === 'running' ? 'running' : 'idle'; state.controller?.emitTasksDelta({ op: 'task.upserted', task: controllerRowOf(task) });
    }
    state.updateState(sessionId, { control: controlOf(phase, extra), inputRouting: inputRoutingFor(phase) });
  };
  // R29-3：协作模式与桌面队列项注入（权威快照与在途投影同步变更）
  state.setSessionMode = (sessionId, mode) => {
    const task = tasks.find(item => item.taskId === sessionId);
    if (task) task.sessionMode = mode;
    state.updateState?.(sessionId, { config: { modelSelection: task?.modelSelection ?? DEFAULT_MODEL_SELECTION,
      provider: task?.modelSelection?.providerId ?? 'provider-glm', model: task?.modelSelection?.modelId ?? 'glm-5.4',
      thought: task?.modelSelection?.options?.reasoningLevel ?? 'enabled', thoughtLevels: ['disabled', 'enabled'],
      followupMode: 'queue', mode, planEnabled: false } });
  };
  state.setQueueItems = (sessionId, items) => {
    const task = tasks.find(item => item.taskId === sessionId);
    if (task) task.queueItems = items;
    state.updateState?.(sessionId, { queue: { items, autoDrain: true } });
  };
  /** R29-1：后台运行时异常退出（杀 zcode-runtime-host 的夹具等价物）——触发 onAgentRuntimeExited
   *  事件（桌面横幅的同一事件源）并把该工作区运行中的会话置 completedInterrupted（生产故障签名）。 */
  state.exitRuntime = (workspacePath, { exitCode = 1, signal = null, cause = null } = {}) => {
    const exitedAt = Date.now();
    for (const task of tasks) {
      if (task.deleted || task.workspacePath !== workspacePath) continue;
      if ((task.phase ?? 'completedSuccess') === 'running') state.setPhase(task.taskId, 'completedInterrupted');
    }
    const payload = { workspaceKey: workspacePath, runtimeIdentity: `runtime-${workspacePath}`, exitCode, signal, cause, exitedAt };
    for (const listener of [...(state.runtimeExitListeners ?? [])]) {
      try { listener(payload); } catch { /* 监听器异常不阻断 */ }
    }
    return payload;
  };
  /** 追加一条用户输入行（已受理的 sendText）与助手回复行。 */
  const appendTurnRows = (sessionId, { userText = null, reply, inputId = null, streaming = false }) => {
    const rows = [];
    const now = Date.now();
    const turnId = `msg_fixture_turn_${bookOf(sessionId).next}_${Math.random().toString(36).slice(2, 8)}`;
    rows.push({ turnId, kind: 'turnHeader', origin: 'userInput', executionKind: 'agent', historyRoundCount: 1, state: 'running', startedAt: now, activeMs: 0, outputTokens: 0 });
    if (userText !== null) {
      rows.push({ turnId, kind: 'userInput', inputOrigin: 'mobile', text: userText, origin: 'realUser', ...(inputId ? { sourceCommandId: inputId, rootSourceCommandId: inputId } : {}), clientId: 'client-fixture' });
    }
    if (reply !== null && reply !== undefined) {
      const responseId = `resp_fixture_${Math.random().toString(36).slice(2, 8)}`;
      rows.push({ turnId, entityId: responseId, kind: 'assistantText', assistantResponseId: responseId, text: reply, state: streaming ? 'streaming' : 'complete', actions: { canFork: true } });
    }
    const deltas = state.appendRows(sessionId, rows);
    // 回合头收尾（助手行已 complete 时）
    if (reply !== null && reply !== undefined && !streaming) {
      const headerRow = deltas[0].row;
      setTimeout(() => state.emitConversation?.(sessionId, { kind: 'deltas', deltas: [{ op: 'row.upserted', row: { ...headerRow, state: 'completedSuccess', endedAt: Date.now(), activeMs: 1000 } }] }), 5);
    }
    return { deltas, turnId };
  };
  // sendText 命令受理 → 模型回复（异步，模拟模型延迟；用例可置 state.replyDelayMs / state.nextReply）
  state.replyDelayMs = state.replyDelayMs ?? 120;
  // R29-1：置 true 时回合停在「已受理、输出流进行中」——历史只落用户行（回复永不完成），
  // 模拟运行中回合被运行时退出打断的生产形态（末条助手行 completed 保持空）。
  state.holdReply = state.holdReply ?? false;
  state.simulateSendText = (sessionId, text, { reply = null, inputId = null, commandId = null } = {}) => {
    const messages = messagesOf(sessionId);
    const now = Date.now();
    const userId = `m-u-${messages.length + 1}`;
    messages.push(
      { info: { messageId: userId, role: 'user', time: { created: now }, ...(inputId ? { metadata: { inputIntent: { sourceCommandId: inputId } } } : {}) }, parts: [{ type: 'text', text }] },
    );
    const replyText = reply ?? state.nextReply ?? '夹具回复：已收到并处理。';
    if (state.holdReply !== true) {
      messages.push(
        { info: { messageId: `m-a-${messages.length + 1}`, role: 'assistant', time: { created: now + 5, completed: now + 50 }, parentMessageId: userId }, parts: [{ type: 'text', text: replyText }] }
      );
    }
    // 历史消息按 inputId 关联（hub 的回复对账读 result.inputId）；权威投影里的用户行按命令 ID 关联——
    // 官方 store 的"已接纳输入"看门狗按 row.sourceCommandId === commandId 收口，真实桌面即如此。
    appendTurnRows(sessionId, { userText: text, reply: state.holdReply === true ? null : replyText, inputId: commandId ?? inputId });
  };
  /**
   * 注入 pending 交互（PW E 组基座）：构造合法 pendingInteraction（shared/zcode-protocol-v4/snapshot.ts:344）
   * 并以 state.updated 推送。kind: userInput（单选/多选/自由文本）| permission（工具审批）。
   * resolveInteraction 命令到达时：从台账摘除、推送最新快照、记入 state.resolvedInteractions。
   */
  state.addInteraction = (sessionId, interaction) => {
    const task = tasks.find(item => item.taskId === sessionId && !item.deleted);
    if (!task) throw new Error(`addInteraction: task ${sessionId} 不存在`);
    task.pendingInteractions = [...(task.pendingInteractions ?? []), interaction];
    task.phase = task.phase ?? 'running';
    state.updateState?.(sessionId, { pendingInteractions: task.pendingInteractions });
    return interaction.interactionId;
  };
  state.removeInteraction = (sessionId, interactionId) => {
    const task = tasks.find(item => item.taskId === sessionId);
    if (!task) return false;
    task.pendingInteractions = (task.pendingInteractions ?? []).filter(item => item.interactionId !== interactionId);
    state.updateState?.(sessionId, { pendingInteractions: task.pendingInteractions });
    return true;
  };

  // R18-1：在途工作注入（形状照 8.10 地面真相）。只覆盖给出的键；backgroundWorks 条目
  // {workId, kind, title, status, startedAt, endedAt?, cancellable, anchorRowId?}；
  // subagentsRunning 是在跑子代理数组；goal 传部分对象或 null（null 表示无 Goal）。
  // 注入前按官方快照 schema（zcode-official.mjs 的 lh/VD-子代理项/ji-goal）补齐必填字段——
  // 官方 store 对快照与 state.updated 增量做严格校验，缺 anchorRowId/objective 之类会整帧被拒
  //（表现为 attach/send 统一 502「原 App 会话或连接已变化」）。
  state.setBackground = (sessionId, { backgroundWorks, subagentsRunning, goal } = {}) => {
    const task = tasks.find(item => item.taskId === sessionId && !item.deleted);
    if (!task) throw new Error(`setBackground: task ${sessionId} 不存在`);
    if (backgroundWorks !== undefined) {
      task.backgroundWorks = backgroundWorks.map(row => ({ ...row, anchorRowId: row?.anchorRowId ?? null }));
    }
    if (subagentsRunning !== undefined) {
      const running = subagentsRunning.map(row => ({ subagentType: 'general-purpose',
        title: row?.title ?? row?.childSessionId ?? '子代理', ...row }));
      task.subagentsRunning = running;
      task.subagents = { revision: (task.subagents?.revision ?? 0) + 1,
        childSessionIds: running.map(row => row?.childSessionId ?? `sub-${Math.random().toString(36).slice(2, 8)}`),
        running, endedTotal: task.subagents?.endedTotal ?? 0 };
    }
    if (goal !== undefined) {
      task.goal = goal === null ? null : {
        targetId: '', objective: '夹具目标', summaryTitle: null, timeUsedSeconds: 0,
        activeRunStartedAtMs: null, iteration: 1, verifications: [], ...goal };
    }
    state.updateState?.(sessionId, {
      ...(backgroundWorks !== undefined ? { backgroundWorks: task.backgroundWorks } : {}),
      ...(subagentsRunning !== undefined ? { subagents: task.subagents } : {}),
      ...(goal !== undefined ? { goal: task.goal } : {}),
    });
    return { backgroundWorks: task.backgroundWorks ?? [], subagents: task.subagents, goal: task.goal ?? null };
  };

  /** 追加一条助手回复行（不新增用户行），用于"已受理输入稍后回复"的时序。 */
  const appendRowsTurnCompletion = (sessionId, reply) => appendTurnRows(sessionId, { userText: null, reply });
  /** R18-7：追加一个 auto-wake 唤醒回合（后台通知触发的续接回合，没有输入行）——
   *  历史台账（等待引擎的 history 读取来源）与投影同步追加。createdOffsetMs 用来制造
   *  与上一条助手行 ≥5s 的间隙（turns 计数判据），默认 0。 */
  state.appendWakeReply = (sessionId, reply, { createdOffsetMs = 0 } = {}) => {
    const messages = messagesOf(sessionId);
    const created = Date.now() + createdOffsetMs;
    messages.push({ info: { messageId: `m-a-${messages.length + 1}`, role: 'assistant',
      time: { created, completed: created + 50 },
      parentMessageId: messages.at(-1)?.info?.messageId ?? null },
      parts: [{ type: 'text', text: reply }] });
    appendRowsTurnCompletion(sessionId, reply);
    return created;
  };
  /** 任务台账操作（用例脚本化"桌面事实"）：notify=true 时推送 controller 增量（实时列表）。 */
  state.addTask = (task, { notify = true } = {}) => {
    tasks.push(task);
    if (notify) state.controller?.emitTasksDelta({ op: 'task.upserted', task: controllerRowOf(task) });
  };
  state.removeTask = (taskId, { notify = true } = {}) => {
    const task = tasks.find(item => item.taskId === taskId);
    if (!task) return false;
    task.deleted = true;
    if (notify) state.controller?.emitTasksDelta({ op: 'task.removed', address: { workspacePath: task.workspacePath, taskId } });
    return true;
  };

  // 用例钩子（OBS-03）：把官方 action 的结果落到任务台账，project.readTree 即可读回——
  // 对应真实桌面"Renderer 执行归档/置顶后 state:projects 广播，手机/CLI 重读任务树"。
  state.applyTaskAction = ({ kind, taskId, value }) => {
    const target = tasks.find(task => task?.taskId === taskId);
    if (!target) return false;
    target[kind === 'archive' ? 'archived' : 'pinned'] = Boolean(value);
    target.updatedAt = Date.now();
    return true;
  };

  // 任务台账必须在共享 state 上：channelsFactory 按 WS 连接各建一份夹具实例（hub 上游、每次
  // direct 连接各一份），闭包局部数组会让 setPhase/exitRuntime 改在 A 实例、快照读在 B 实例
  //（相位丢失 → 权威快照回 completedSuccess）。消息/行台账本就落 state，任务对齐同口径。
  if (!state.allTasks) state.allTasks = overrides.tasks ?? [
    {
      taskId: 'sess_fixture-a', title: '夹具任务一（置顶）', workspacePath: '/tmp/fixture-workspace',
      pinned: true, unreadAt: Date.now() - 3600_000, updatedAt: Date.now() - 60_000,
    },
    {
      taskId: 'sess_fixture-b', title: '夹具任务二（长标题—用于截断验证的相当长的任务名称让人名与路径都难以辨认需要省略号处理验证布局表现良好不溢出）',
      workspacePath: '/tmp/fixture-workspace', pinned: false, updatedAt: Date.now() - 3600_000,
    },
    {
      taskId: 'sess_fixture-c', title: '夹具任务三', workspacePath: '/tmp/fixture-project-b',
      pinned: false, updatedAt: Date.now() - 7200_000,
    },
  ];
  const tasks = state.allTasks;
  // 项目台账（计划 4.4）：默认两个项目；任务按 workspacePath 归属，未匹配任何项目根目录则为"无项目"。
  const projects = overrides.projects ?? [
    { id: 'proj-fixture-a', name: '夹具项目A', roots: ['/tmp/fixture-workspace'] },
    { id: 'proj-fixture-b', name: '夹具项目B', roots: ['/tmp/fixture-project-b'] },
  ];
  const projectOf = workspacePath => projects.find(project => project.roots.includes(workspacePath)) ?? null;
  state.projects = projects;
  const base = {
    [ServiceChannels.ZCodeTask]: {
      call: async (ctx, command, args) => {
        state.received.push(`zcodeTask.${command}`);
        switch (command) {
          case 'initialize': return { available: true };
          case 'listTasks': return tasks;
          case 'listPinnedTaskIds': return tasks.filter(t => t.pinned).map(t => t.taskId);
          case 'listPinnedTasks': return tasks.filter(t => t.pinned);
          case 'listTaskList': return { items: tasks, total: tasks.length, hasMore: false };
          case 'listArchivedTasks': return [];
          case 'getTaskMeta': return tasks.find(t => t.taskId === args?.[0]?.taskId) ?? null;
          case 'getTaskSnapshot': case 'getTaskSnapshotBody': case 'getTaskSnapshotRef': return null;
          case 'getTaskSnapshotWithEtag': return { snapshot: null };
          case 'getTaskTokenUsage': return { sessionId: args?.[0]?.taskId, totalTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, modelRequestCount: 0, modelErrorCount: 0, inputBaselineBySource: {} };
          // session/zcodeTaskService.ts:628：workspace+provider 的主配置文件路径
          // 任务变更（session/zcodeTaskService.ts:728-766）：renameTask/setTaskPinned/setTaskUnread/archiveTask/unarchiveTask
          // → 改任务台账 + 推 controller 增量（列表实时）+ 记入 state.taskMutations（用例断言桌面事实）+ 返回 ZCodeTaskMeta
          case 'renameTask': case 'setTaskPinned': case 'setTaskUnread': case 'archiveTask': case 'unarchiveTask': {
            const params = args?.[0] ?? {};
            const target = tasks.find(t => t.taskId === params.taskId && !t.deleted);
            if (!target) throw Object.assign(new Error('task not found'), { code: 'task-not-found' });
            if (command === 'renameTask') { target.title = String(params.title ?? ''); target.titleOverridden = true; }
            if (command === 'setTaskPinned') target.pinned = Boolean(params.pinned);
            if (command === 'setTaskUnread') target.unreadAt = params.unread ? (params.expectedUnreadAt ?? Date.now()) : undefined;
            if (command === 'archiveTask') target.archived = true;
            if (command === 'unarchiveTask') target.archived = false;
            target.updatedAt = Date.now();
            target.liveStatus = target.liveStatus === 'running' ? 'running' : (target.unreadAt ? 'completed' : 'idle');
            (state.taskMutations ??= []).push({ method: command, taskId: target.taskId, title: target.title, pinned: Boolean(target.pinned), archived: Boolean(target.archived), unread: Boolean(target.unreadAt) });
          console.error(`[fixture] zcodeTask.${command} taskId=${params.taskId} pinned=${target.pinned} archived=${target.archived}`);
            state.controller?.emitTasksDelta({ op: 'task.upserted', task: controllerRowOf(target) });
            // 会话标题同步到该会话的快照 meta（页面会话页头读会话 meta.title）
            state.updateState?.(target.taskId, { meta: { title: target.title, titleSource: target.titleOverridden ? 'custom' : 'generated' } });
            return taskMetaOf(target);
          }
          // session/zcodeTaskService.ts:667：任务快照路径；:640 原生日志路径（夹具无原生日志）
          case 'getTaskSessionFilePath': return { path: `${args?.[0]?.workspacePath ?? '/tmp/fixture-workspace'}/.zcode/sessions/${args?.[0]?.taskId}.json`, exists: true };
          case 'getTaskNativeSessionLogFile': return { provider: null, path: null, exists: false };
          case 'getWorkspaceProviderConfigFile': return { provider: args?.[0]?.provider ?? 'zcode', path: `${args?.[0]?.workspacePath ?? '/tmp/fixture-workspace'}/.zcode/settings.json`, exists: true };
          // R28-B：原生 clear 通道（V4 命令面没有 clearGoal；只有原生 goalSession 能清目标）。
          // 用例置 state.goalSessionUnavailable=true 模拟客户端未提供该原生能力（不得伪报成功）。
          case 'goalSession': {
            const params = args?.[0] ?? {};
            (state.goalSessionCalls ??= []).push(params);
            if (state.goalSessionUnavailable)
              throw new Error('services.zcodeTaskService.goalSession is not a function');
            const target = tasks.find(t => t.taskId === params.taskId && !t.deleted);
            if (!target) throw new Error('task not found');
            // 用例可显式注入原生 revision 做 CAS 失败断言；未注入时不额外制造冲突。
            if (params.action === 'clear' && state.goalRevisionFor &&
                params.expectedRevision !== state.goalRevisionFor(target.taskId))
              throw new Error('目标已变化');
            if (params.action === 'clear') state.setBackground?.(target.taskId, { goal: null });
            return { status: 'accepted' };
          }
          default: return undefined;
        }
      },
      listen: (ctx, event) => {
        if (/^onDynamic/.test(event)) state.frameListenArgs.push({ channel: 'zcode-task', event });
        return neverEvent();
      },
    },
    // 以下三项是"官方空服务之上的方法覆盖"：未列出的成员沿用官方 home-only 语义。
    [ServiceChannels.Setting]: channelHandler(state, ServiceChannels.Setting, () => serviceWithFallback(official.settingService, {
      get: async () => ({ recentProjects: [], locale: 'zh-CN' }), // 已连接桌面：真实设置
      getUserInstructions: async () => '夹具全局指令（fixture）',
    })),
    // 模型选择 / Provider 设置：同一目录派生（provider-catalog.mjs；形状依 provider/src/facades.ts）
    [ServiceChannels.ModelSelection]: channelHandler(state, ServiceChannels.ModelSelection, () => ({
      // getView(input?: {selection})：按请求的选择返回 effectiveSelection（页面据此判定可否提交）
      getView: async input => fixtureModelSelectionView({ selection: input?.selection ?? input ?? null }),
      onDidChange: neverEvent(),
    })),
    [ServiceChannels.OAuth]: channelHandler(state, ServiceChannels.OAuth, () => serviceWithFallback(official.oauthService, {
      restoreCachedSessionState: async () => ({ status: 'signed-in', provider: 'glm' }),
      // OAuthAccountAvailability（shared/src/oauth.ts:175）：已登录的 bigmodel 账号
      getAccountAvailability: async () => ({ loginProvider: 'bigmodel', userId: 'fixture-user', sessionRevision: 'fixture-r1', families: ['bigmodel', 'zai'] }),
    })),
    [ServiceChannels.ProviderSettings]: channelHandler(state, ServiceChannels.ProviderSettings, () => serviceWithFallback(official.providerSettingsService, {
      getView: async () => fixtureProviderSettingsView(),
      refresh: async () => fixtureProviderSettingsView(),
    })),
    // 聊天页挂载时会读的"已连接桌面"事实（官方 home-only 对这些是 unsupported 抛错）
    [ServiceChannels.System]: channelHandler(state, ServiceChannels.System, () => ({
      info: async () => ({ homedir: '/Users/fixture', platform: 'darwin' }), // SystemInfo（shared/src/protocol.ts:71）
    })),
    [ServiceChannels.HighspeedCard]: channelHandler(state, ServiceChannels.HighspeedCard, () => ({
      getSnapshot: async () => ({ card: null, nextDrawAt: null, drawing: false }), // HighspeedServiceSnapshot
      getCurrentOwnerKey: async () => null,
      healthy: async () => null,
      prepareTurn: async () => ({ kind: 'fallback', reason: 'no-card', nextDrawAt: null }), // HighspeedPrepareTurnResult：无卡 → 普通模型
      invalidateCard: async () => false,
    })),
    // gitService.refresh（ui/src/hooks/useGitRepository.ts:471 解构 {summary, identity, ...}）；非 Git 目录
    [ServiceChannels.Git]: channelHandler(state, ServiceChannels.Git, () => serviceWithFallback(official.gitService, {
      refresh: async ({ workspacePath } = {}) => ({
        summary: {
          workspacePath, repoRoot: workspacePath, workspaceInRepoPath: '.', autoRefreshWatchPaths: [],
          branchName: null, trackingBranchName: null, headRefType: 'branch', ahead: 0, behind: 0,
          isDirty: false, isGitAvailable: true, isRepository: false,
        },
        identity: { userName: null, userEmail: null, nameSource: null, emailSource: null, scopeLabel: null },
        unstagedChanges: [], stagedChanges: [],
        branchComparison: { baseRef: null, headRef: null, comparisonLabel: null, changes: [] },
      }),
    })),
    // ZCodeWorkspacePresentation（shared/zcode-protocol/index.ts:2530，strict）
    [ServiceChannels.ZCodeSession]: channelHandler(state, ServiceChannels.ZCodeSession, () => serviceWithFallback(official.zcodeSessionService, {
      readWorkspacePresentation: async params => ({
        workspace: { workspacePath: params?.workspace?.workspacePath ?? params?.workspacePath ?? '/tmp/fixture-workspace' },
        mode: 'build', slashCommands: [],
      }),
    })),
    [ServiceChannels.CodingPlanSubscription]: channelHandler(state, ServiceChannels.CodingPlanSubscription, () => ({
      getDynamicWorkflowClientConfig: async () => ({ mode: 'onDemand', enabled: true, source: 'default', offeredMode: 'onDemand' }),
      getEnterprisePricing: async () => ({ productList: [] }), // EnterpriseCodingPlanPricingResponse
    })),
    [ServiceChannels.Bots]: channelHandler(state, ServiceChannels.Bots, () => ({
      getBotStates: async () => [],
    })),
    [ServiceChannels.Subagents]: channelHandler(state, ServiceChannels.Subagents, () => ({
      list: async () => ({ agents: [], userAgents: [], pluginAgents: [], capability: { userScopeAvailable: true, userScopeReason: 'ok' }, diagnostics: [] }), // AgentsListResult
    })),
    [ServiceChannels.ZCodeAgent]: {
      call: async (ctx, command, args) => {
        state.received.push(`agent.${command}`);
        // R29-1：上游调用计数（零轮询证据——静默窗内 readSession 等读取类调用应为 0 增量）
        state.actionCounts ??= {};
        state.actionCounts[command] = (state.actionCounts[command] ?? 0) + 1;
        if (process.env.ZCODE_FIXTURE_DEBUG) {
          const a0 = Array.isArray(args) ? args[0] : args;
          fixtureDebug(`call ${command}`, /^(subscribe|unsubscribe|resync)/.test(command) || command === 'sendConversationCommandV4'
            ? JSON.stringify({ session: a0?.sessionId, sub: a0?.subscriptionId, connectionId: a0?.connectionId, clientMode: a0?.clientMode, forceSnapshot: a0?.forceSnapshot, type: a0?.envelope?.type, clientId: a0?.envelope?.clientId })
            : '');
        }
        if (command === 'helloConversationV4') {
          // 形状对齐官方 hello schema（vendor zI）：kind/protocolVersion/connectionId/
          // clientMode/deliveryProfile/serverTime/capabilities/auth
          return {
            kind: 'hello', protocolVersion: 3, connectionId: 'conn-fixture-1',
            clientMode: 'web-remote-replayable', deliveryProfile: 'replayable',
            serverTime: Date.now(),
            // capabilities 必填布尔（vendor b1 schema）
            capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: 'none' },
            auth: {},
          };
        }
        if (command === 'initializeConversationV4') {
          // 4.2.0 zcodeAgentConnectionScope（本地 asar 原文）：首次 initialize 绑定连接 clientId（p）；
          // 再绑不同值 → fault.connection.clientChanged。hub 上游由 vendored 官方握手以自己的
          // 稳定 clientId 初始化——此后该连接上的命令必须带同一 clientId。
          const incoming = args?.[0]?.clientId;
          if (typeof incoming === 'string' && incoming) {
            if (state.boundClientId && state.boundClientId !== incoming) {
              throw Object.assign(new Error('fault.connection.clientChanged'), { code: 'fault.connection.clientChanged' });
            }
            state.boundClientId ??= incoming;
          }
          state.commands.push({ kind: 'initialize', clientId: args?.[0]?.clientId });
          return undefined;
        }
        if (/^subscribe/.test(command)) {
          state.subscribes.push({ channel: 'agent', command, args: args?.[0] });
          const subscriptionId = `sub-${state.subscribes.length}`;
          const target = args?.[0]?.sessionId;
          if (command === 'subscribeConversationV4' && target) {
            if (!tasks.find(t => t.taskId === target && !t.deleted)) {
              // 官方语义：不存在的会话不可订阅（页面显示不可用，不拿到任何旧内容）
              throw Object.assign(new Error('fault.subscription.sessionNotFound'), { code: 'fault.subscription.sessionNotFound' });
            }
            // 订阅台账：桌面按订阅身份校验 resync 归属（resyncOwned），conversation 以 sessionId 为键
            (state.subscriptionIdBySession[target] ??= new Set()).add(subscriptionId);
            // 桌面行为：快照在 ack 时已在途（帧先于 ack 序列化）→ 客户端 staged，activate 时与 live 原子应用
            state.emitSnapshot?.(target, { deliveryKind: 'initial', only: subscriptionId });
          } else if (command !== 'subscribeConversationV4') {
            // sessions-index / workspace-config 同样登记归属（以工作区为键）；这两族夹具不发帧
            // （任务列表走 controller 通道），首订与恢复都只回 snapshot ack。
            (state.subscriptionIdBySession[`workspace:${args?.[0]?.workspacePath ?? ''}`] ??= new Set()).add(subscriptionId);
          }
          // 订阅身份（resync 归属校验用）：与真实桌面一致，resync 必须带回订阅时的会话/工作区
          (state.subscriptionIdentity ??= {})[subscriptionId] = {
            sessionId: target ?? null, workspacePath: args?.[0]?.workspacePath ?? null,
          };
          // 官方 zcodeAgentConnectionScope.remember()：同一条连接上同 kind\0workspace\0topic 只保留最新一条订阅
          // （新订阅直接把旧的从 owned 删掉——旧订阅不再收帧，resync 回 fault.subscription.notOwned）。
          // hub 的页面托管订阅与 Codex 数据层直连订阅走同一条上游连接，OBS-04 的互扰即源于此。
          const ownershipKey = command === 'subscribeConversationV4' && target
            ? `conversation\0${target}`
            : `${command}\0${args?.[0]?.workspacePath ?? ''}`;
          const ownerByKey = (state.subscriptionOwnerByKey ??= {});
          const previous = ownerByKey[ownershipKey];
          if (previous && previous !== subscriptionId) {
            for (const subs of Object.values(state.subscriptionIdBySession ?? {})) subs?.delete(previous);
            if (state.subscriptionIdentity) delete state.subscriptionIdentity[previous];
            (state.replacedSubscriptions ??= []).push({ previous, by: subscriptionId, key: ownershipKey, at: Date.now() });
            fixtureDebug('replace', ownershipKey, `${previous} -> ${subscriptionId}`);
          }
          ownerByKey[ownershipKey] = subscriptionId;
          return { ack: { subscriptionId, mode: 'snapshot', logEpoch: FIXTURE_EPOCH } };
        }
        if (/^unsubscribe/.test(command)) {
          state.unsubscribes.push(args?.[0]);
          for (const [sidKey, subs] of Object.entries(state.subscriptionIdBySession ?? {})) {
            subs?.delete(args?.[0]?.subscriptionId);
            if (subs && !subs.size) delete state.subscriptionIdBySession[sidKey];
          }
          for (const [key, owner] of Object.entries(state.subscriptionOwnerByKey ?? {})) {
            if (owner === args?.[0]?.subscriptionId) delete state.subscriptionOwnerByKey[key];
          }
          if (state.subscriptionIdentity) delete state.subscriptionIdentity[args?.[0]?.subscriptionId];
          return undefined;
        }
        if (/^resync/.test(command)) {
          state.resyncs.push(args?.[0]);
          const subId = args?.[0]?.subscriptionId;
          // 归属校验与桌面一致：订阅仍在台账（Set 成员），且请求带回的身份字段（如有）与订阅时一致——
          // 官方客户端的直接 resync 只带 subscriptionId（桌面按自己登记的订阅身份校验），
          // broker 的强制快照会带回完整的会话/工作区身份。
          const owned = Object.entries(state.subscriptionIdBySession ?? {}).find(([, subs]) => subs?.has(subId)) ?? null;
          const identity = state.subscriptionIdentity?.[subId];
          const identityMatches = Boolean(identity)
            && (args?.[0]?.sessionId === undefined || identity.sessionId == null || args?.[0]?.sessionId === identity.sessionId)
            && (args?.[0]?.workspacePath === undefined || identity.workspacePath == null || args?.[0]?.workspacePath === identity.workspacePath);
          if (!owned || !identityMatches) throw Object.assign(new Error('fault.subscription.notOwned'), { code: 'fault.subscription.notOwned' });
          // 恢复：向该订阅重发权威全量快照（deliveryKind=recovery）；只有 conversation 族有会话帧
          const [ownerKey] = owned;
          if (!ownerKey.startsWith('workspace:')) state.emitSnapshot?.(ownerKey, { deliveryKind: 'recovery', only: subId });
          return { ack: { subscriptionId: subId, mode: 'snapshot', logEpoch: FIXTURE_EPOCH } };
        }
        if (command === 'conversationRowsRangeV4') {
          // V4ConversationRowsRangeResult：历史回补（夹具无更早的行）
          const target = args?.[0]?.sessionId;
          return { rows: [], atSeq: 1, atRevision: 1, atLogEpoch: FIXTURE_EPOCH, hasMore: false, ...(target ? {} : {}) };
        }
        if (command === 'queryConversationCommandsV4') {
          // 桌面命令台账（官方页面 queryConversationCommandsV4 的实现面；clock 探测同样到达这里）。
          // 受理决定即登记——回执是否送达客户端不影响桌面自己的记录（对账权威）。
          const ledger = state.commandLedger ??= new Map();
          return { results: (args?.[0]?.commands ?? []).map(item => ({
            key: { sessionId: item?.sessionId ?? null, commandId: item?.commandId ?? '' },
            result: ledger.get(item?.commandId) ?? 'unknown',
          })) };
        }
        if (command === 'sendConversationCommandV4') {
          const envelope = args?.[0]?.envelope;
          // 4.2.0 zcodeAgentConnectionScope（本地 asar 原文）：terminal-client 连接强制
          // envelope.clientId === 绑定值，否则 throw fault.command.clientMismatch——
          // RPC fault（异常），不是 failed ack。R28 的 P0（页面原 clientId 派发被桌面拒收）正是这条。
          if (state.boundClientId && envelope?.clientId !== state.boundClientId) {
            throw Object.assign(new Error('fault.command.clientMismatch'), { code: 'fault.command.clientMismatch' });
          }
          // 用例注入：运行时未就绪（回执 failed + ZCODE_AGENT_RUNTIME_UNAVAILABLE）。
          // 命令未受理：不落命令台账（真实桌面即如此——拒收的命令不出现在历史/命令流）。
          if (envelope?.type === 'sendText' && Number(state.failNextSendWithRuntimeUnavailable) > 0) {
            state.failNextSendWithRuntimeUnavailable -= 1;
            return { commandId: envelope.commandId, status: 'failed',
              reasonCode: 'ZCODE_AGENT_RUNTIME_UNAVAILABLE', revisionAtDecision: 1 };
          }
          // 用例注入：命令已受理并执行，但 ack 在传输层丢失（回执不明 → 对账重试的基座）。
          // 触发方式两种：按 commandId（调用方已知 id）或按正文（REST 路径 commandId 由服务端铸造）。
          if (envelope?.type === 'sendText'
            && (state.dropAckForCommandIds?.has(envelope.commandId)
              || state.dropAckForTexts?.has(String(envelope.payload?.text ?? '')))) {
            state.dropAckForCommandIds?.delete(envelope.commandId);
            state.dropAckForTexts?.delete(String(envelope.payload?.text ?? ''));
            state.commands.push(envelope);
            state.lastSendCommandId = envelope.commandId;
            const lostAckInputId = 'input-' + randomUUID();
            // 桌面台账在受理决定时就登记（ack 丢失不影响桌面自己的记录）
            (state.commandLedger ??= new Map()).set(envelope.commandId, {
              commandId: envelope.commandId, status: 'accepted', revisionAtDecision: 1,
              result: { type: 'sendText', input: { delivery: envelope.payload?.requestedDelivery ?? 'startNow', inputId: lostAckInputId }, inputId: lostAckInputId },
            });
            setTimeout(() => {
              try { state.simulateSendText?.(envelope.sessionId, envelope.payload?.text ?? '', { inputId: lostAckInputId, commandId: envelope.commandId }); }
              catch { /* 台账异常不阻断 fault */ }
            }, state.replyDelayMs);
            throw Object.assign(new Error('fixture: ack lost in transit'), { code: 'upstream-error' });
          }
          // 用例注入：确定性拒绝（admission 拒绝场景；与 rejectNextSendText 同型，可重复命中）。
          if (envelope?.type === 'sendText' && state.rejectSendTexts?.has(String(envelope.payload?.text ?? ''))) {
            return { commandId: envelope.commandId, status: 'rejected',
              reasonCode: 'fixture_admission_rejected', message: `fixture: 拒绝 ${envelope.payload?.text}`, revisionAtDecision: 1 };
          }
          state.commands.push(envelope);
          const ackInputId = 'input-' + randomUUID();
          if (envelope?.type === 'resolveInteraction') {
            // 官方 payload：{interactionId, answer:{optionId?, freeText?, action?, content?}}
            // （ui/src/v4/V4InteractionDialogs.tsx:216-220）。桌面侧按交互类型校验答案形状：
            // 选项必须在待答交互的可选项内、表单回执须是 action+content——形状不对回 failed，不静默吞掉。
            const interactionId = envelope.payload?.interactionId;
            const answer = envelope.payload?.answer ?? {};
            const owner = tasks.find(t => t.taskId === envelope.sessionId && !t.deleted);
            const interaction = owner?.pendingInteractions?.find(item => item.interactionId === interactionId) ?? null;
            const reasonCode = !interaction ? 'interaction-not-found' : answerShapeError(interaction, answer);
            const ok = !reasonCode && Boolean(state.removeInteraction?.(envelope.sessionId, interactionId));
            (state.resolvedInteractions ??= []).push({
              interactionId, sessionId: envelope.sessionId,
              optionId: answer.optionId ?? null,
              freeText: answer.freeText ?? null,
              content: answer.content ?? null,
              fullPayload: envelope.payload ?? null,
              clientId: envelope.clientId,
              status: ok ? 'accepted' : 'failed',
            });
            return {
              commandId: envelope.commandId, status: ok ? 'accepted' : 'failed',
              ...(ok ? {} : { reasonCode: reasonCode || 'interaction-not-found' }),
              revisionAtDecision: 1,
              result: { type: 'resolveInteraction', resolvedBy: { clientId: envelope.clientId, ...(envelope.payload?.optionId ? { optionId: envelope.payload.optionId } : {}) } },
            };
          }
          if (envelope?.type === 'stop') {
            // 停止当前执行（官方命令类型；页面在 pending 交互出现时可能自动停止回合）
            const target = tasks.find(t => t.taskId === envelope.sessionId && !t.deleted);
            if (target) {
              target.phase = target.pendingInteractions?.length ? target.phase : 'completedInterrupted';
              target.liveStatus = target.pendingInteractions?.length ? 'waiting' : 'idle';
              state.updateState?.(envelope.sessionId, { control: controlOf(target.phase) });
              state.controller?.emitTasksDelta({ op: 'task.upserted', task: controllerRowOf(target) });
            }
            return { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: 1 };
          }
          if (envelope?.type === 'switchCollaborationMode') {
            // R29-2：接管/权限切换落地——改会话协作模式并推 config 增量（渲染层已先做忙/确认门控）
            const target = tasks.find(t => t.taskId === envelope.sessionId && !t.deleted);
            const mode = envelope.payload?.mode;
            if (target && ['build', 'guarded', 'yolo', 'agent', 'plan'].includes(mode)) {
              target.sessionMode = mode;
              state.setSessionMode?.(envelope.sessionId, mode);
            }
            return { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: 1 };
          }
          if (['sendGoalCommand', 'pauseGoal', 'resumeGoal'].includes(envelope?.type)) {
            // R28-B：V4 结构化 Goal 命令；不发送 slash 文本。baseRevision/baseLogEpoch 是官方 CAS 字段。
            // 0.11.2：可注入的命令往返延迟（state.goalLatencyMs）——建模真机单命令几百毫秒的往返，
            // 让流式 revision 推进与 stale 重发的竞速在受控环境可复现。
            if (state.goalLatencyMs > 0) await new Promise(resolve => { const timer = setTimeout(resolve, state.goalLatencyMs); timer.unref?.(); });
            const target = tasks.find(t => t.taskId === envelope.sessionId && !t.deleted);
            const reasonCode = state.goalCommandFailure?.(envelope) ?? null;
            const currentRevision = state.goalRevisionFor?.(envelope.sessionId) ?? null;
            if (!target || reasonCode) {
              (state.goalCommands ??= []).push({ envelope, status: 'failed', reasonCode });
              return { commandId: envelope.commandId, status: 'failed',
                reasonCode: reasonCode ?? 'session-not-found', revisionAtDecision: currentRevision ?? 1 };
            }
            if (currentRevision !== null && envelope.baseRevision !== currentRevision) {
              // stale ACK 形状对齐真实桌面（4.2.0 实测）：status=stale / proto.staleRevision /
              // revisionAtDecision=判定时的当前 revision。真实桌面不再回 failed+goal-revision-conflict。
              (state.goalCommands ??= []).push({ envelope, status: 'stale', reasonCode: 'proto.staleRevision' });
              return { commandId: envelope.commandId, status: 'stale', reasonCode: 'proto.staleRevision', revisionAtDecision: currentRevision };
            }
            const patch = envelope.type === 'sendGoalCommand'
              ? { targetId: `goal-fixture-${randomUUID().slice(0, 8)}`, objective: String(envelope.payload?.text ?? ''),
                  status: 'active', summaryTitle: null, timeUsedSeconds: 0, activeRunStartedAtMs: null,
                  iteration: 1, verifications: [] }
              : { ...(target.goal ?? {}), status: envelope.type === 'pauseGoal' ? 'paused' : 'active' };
            state.setBackground?.(envelope.sessionId, { goal: patch });
            (state.goalCommands ??= []).push({ envelope, status: 'accepted' });
            return { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: currentRevision ?? 1,
              result: { type: envelope.type } };
          }
          if (envelope?.type === 'createSession') {
            // 实测官方流程（a4b44451 UI）：createSession{workspaceId, sessionId} → 紧接着对新会话 sendText。
            // 这里只登记占位任务；标题由首条输入生成（真实桌面为 titleSource=generated）。
            const payload = envelope.payload ?? {};
            state.addTask({
              taskId: payload.sessionId, title: '新任务', workspacePath: payload.workspaceId ?? '/tmp/fixture-workspace',
              pinned: false, createdAt: Date.now(), updatedAt: Date.now(), titlePlaceholder: true, rows: [],
              modelSelection: payload.config ? { providerId: payload.config.provider, modelId: payload.config.model, options: { reasoningLevel: payload.config.thought } } : DEFAULT_MODEL_SELECTION,
            });
          }
          if (envelope?.type === 'sendText' && envelope?.sessionId) {
            // 用例可置 state.rejectNextSendText=文本：桌面拒绝该命令（admission 拒绝场景）
            if (state.rejectNextSendText !== null && state.rejectNextSendText !== undefined) {
              const rejected = state.rejectNextSendText;
              state.rejectNextSendText = null;
              return { commandId: envelope.commandId, status: 'rejected', reasonCode: 'fixture_admission_rejected', message: `fixture: 拒绝 ${rejected}`, revisionAtDecision: 1 };
            }
            state.lastSendCommandId = envelope.commandId;
            // 桌面行为：命令受理后模型回复（异步，模拟模型延迟；用例可置 state.replyDelayMs）
            const inputId = ackInputId;
            setTimeout(() => {
              try {
                // 首条输入生成标题（占位"新任务"→ 首行文本），并同步会话 meta 与任务列表
                const task = tasks.find(item => item.taskId === envelope.sessionId);
                if (task?.titlePlaceholder) {
                  delete task.titlePlaceholder;
                  task.title = String(envelope.payload?.text ?? '').trim().split(/\n/)[0].slice(0, 40) || '新任务';
                  task.updatedAt = Date.now();
                  state.controller?.emitTasksDelta({ op: 'task.upserted', task: controllerRowOf(task) });
                  state.updateState?.(envelope.sessionId, { meta: { title: task.title, titleSource: 'generated' } });
                }
                state.simulateSendText?.(envelope.sessionId, envelope.payload?.text ?? '', { inputId, commandId: envelope.commandId });
              } catch { /* 台账异常不阻断 ack */ }
            }, state.replyDelayMs);
          }
          // ack 形状：status + revisionAtDecision + result（hub 对账读 result.inputId——4.1.2 实测；
          // v4.0.0 源码的 commandResultSchema 为 result.input.inputId，两种写法都给出）
          if (envelope?.type === 'createSession') {
            return { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: 1, memoryEnabled: true,
              result: { type: 'createSession', sessionId: envelope.payload?.sessionId, input: { delivery: 'startNow', inputId: ackInputId }, inputId: ackInputId } };
          }
          // 桌面台账在受理决定时登记（回执送达与否不影响桌面自己的记录——对账权威）
          (state.commandLedger ??= new Map()).set(envelope.commandId, {
            commandId: envelope.commandId, status: 'accepted', revisionAtDecision: 1,
            result: { type: envelope.type, input: { delivery: envelope.payload?.requestedDelivery ?? 'startNow', inputId: ackInputId }, inputId: ackInputId },
          });
          return { commandId: envelope?.commandId, status: 'accepted', result: { type: envelope.type, input: { delivery: envelope.payload?.requestedDelivery ?? 'startNow', inputId: ackInputId }, inputId: ackInputId }, revisionAtDecision: 1 };
        }
        // 聊天页挂载即读的两项（V4 结果 schema，shared/zcode-protocol-v4/transport.ts:598/770）
        if (command === 'conversationPlansV4') return { revision: 0, plans: [], atSeq: 1, atLogEpoch: FIXTURE_EPOCH };
        if (command === 'conversationWorkflowRunsV4') return { revision: 0, runs: [] };
        if (command === 'conversationWorkflowRunEventsV4' || command === 'conversationWorkflowRunArtifactsV4') return { revision: 0, events: [], items: [], artifacts: [] };
        if (command === 'getWorkspaceRuntimeIdentity') {
          const workspacePath = args?.[0]?.workspacePath ?? '/tmp/fixture-workspace';
          return { identity: `runtime-${workspacePath}`, workspaceKey: workspacePath, state: 'available' };
        }
        if (command === 'ensureSessionReady') return { ready: true };
        if (command === 'readSession') {
          // 会话消息走动态台账（sendText 会追加；初始为 m1/m2 静态两条）
          const sessionId = args?.[0]?.sessionId;
          // R28-B：原生 readSession 的目标记录（clear 用它做最终 CAS 复核；与快照投影分开）。
          const task = tasks.find(item => item.taskId === sessionId && !item.deleted);
          return {
            session: { sessionId, workspace: { workspacePath: args?.[0]?.workspacePath ?? '/tmp/fixture-workspace' },
              ...(task?.goal ? { target: { targetId: task.goal.targetId } } : {}) },
            messages: messagesOf(sessionId),
            revision: 1,
            runtime: { stateRevision: 1 }, // 原生 CAS 用（clear 的 expectedRevision 来源）
          };
        }
        return undefined;
      },
      listen: (ctx, event, arg) => {
        if (/^onDynamic/.test(event)) state.frameListenArgs.push({ channel: 'agent', event, arg });
        if (event === 'onDynamicConversationFrame') return conversationFrameListenerFactory;
        if (event === 'onAgentRuntimeExited') {
          // R29-1：桌面 host 的 reportRuntimeExited → runtimeExitedEmitter（web 页面横幅的同一事件源）。
          // payload 形状对齐 asar：{workspaceKey, runtimeIdentity, exitCode, signal, cause, exitedAt}。
          state.runtimeExitListeners ??= new Set();
          return listener => {
            state.runtimeExitListeners.add(listener);
            return { dispose: () => state.runtimeExitListeners.delete(listener) };
          };
        }
        return neverEvent();
      },
    },
    // Skills/Commands：已连接桌面的"无自定义项"结果（比官方 home-only 的 unsupported 更贴近真实桌面）
    [ServiceChannels.Skills]: channelHandler(state, ServiceChannels.Skills, () => serviceWithFallback(official.skillsService, {
      list: async () => ({ skills: [], capability: { userScopeAvailable: true, userScopeReason: 'ok' }, diagnostics: [] }),
    })),
    [ServiceChannels.Commands]: channelHandler(state, ServiceChannels.Commands, () => ({
      list: async () => ({ commands: [], userCommands: [], pluginCommands: [], capability: { userScopeAvailable: true, userScopeReason: 'ok' } }),
    })),
    // Broadcast / FileWatcher / Git / ClientConfig / ClientScenes：沿用官方 home-only 空服务语义
    // （曾在下面手写过"全部返回 undefined"的桩——后出现的同键会覆盖前面的正式实现，已移除）。
    // ProjectTree / VirtualProject / ProjectTask（project-storage/repository-contract.ts）：
    // 顶层 tasks = ZCodeTaskMeta & {projectId, hostId, pinned, archived}；项目按 workspacePath 归属。
    [ServiceChannels.Project]: channelHandler(state, ServiceChannels.Project, () => {
      const virtualProjects = () => projects.map((project, index) => ({
        id: project.id, hostId: 'local', name: project.name, nameOverridden: Boolean(project.nameOverridden),
        roots: project.roots.map((rootPath, position) => ({ rootPath, position, isPrimary: position === 0 })),
        position: index, pinned: Boolean(project.pinned), deleted: Boolean(project.deleted),
        createdAt: project.createdAt ?? 1_700_000_000_000 + index, updatedAt: project.updatedAt ?? 1_700_000_000_000 + index,
        primaryRootStatus: 'available',
      }));
      const projectTasks = () => tasks
        .filter(task => !task.deleted)
        .map(task => ({ ...taskMetaOf(task), projectId: projectOf(task.workspacePath)?.id ?? null, hostId: 'local', pinned: Boolean(task.pinned), archived: Boolean(task.archived) }));
      return {
        readTree: async () => ({ projects: virtualProjects(), tasks: projectTasks() }),
        readProjects: async () => virtualProjects().filter(project => !project.deleted),
        // ProjectDirectories（repository-contract.ts）：发送路径按会话归属解析 projectId（SessionPane.tsx:2238）
        resolveSessionDirectories: async task => ({
          workspacePath: task?.workspacePath ?? '/tmp/fixture-workspace',
          additionalDirectories: [],
          projectId: projectOf(task?.workspacePath)?.id ?? null,
        }),
      };
    }),
  };
  // ---- 桥接后才有、官方无空实现的服务（按官方契约显式给出） ----
  const official = createHomeOnlyWebRemoteControlServices();
  const bridgeOnly = {
    // TaskGroupStructure（task-groups/contract.ts）：UI 直接解引用 .members/.order
    [ServiceChannels.TaskGroups]: channelHandler(state, ServiceChannels.TaskGroups, () => ({
      read: async () => ({ groups: [], members: [], order: [] }),
      admit: async () => undefined,
    })),
    [ServiceChannels.WindowController]: attachWindowController(state, { tasks, workspacePathOf }),
    // 已完成引导的桌面（onboardingRecord.ts 契约）：当前用户有记录 → 不触发新手引导。
    // 注意 shouldOnboard 返回 undefined 会被页面当成"未判定→引导"（useOnboardingTrigger）。
    [ServiceChannels.OnboardingRecord]: channelHandler(state, ServiceChannels.OnboardingRecord, () => ({
      shouldOnboard: async () => false,
      claimAnonymousRecord: async () => undefined,
      getLatestEntry: async () => null,
      syncSettingsFromRecord: async () => null,
      getRecords: async () => null,
      appendRecord: async () => undefined,
      dismissOnboarding: async () => undefined,
      updateRecordPreferences: async () => undefined,
      clearRecords: async () => undefined,
    })),
    // RemoteProjectDirectory（remote-projects/contract.ts:40）：无远程主机/入口
    [ServiceChannels.RemoteProjects]: channelHandler(state, ServiceChannels.RemoteProjects, () => ({
      readDirectory: async () => ({ hosts: [], entries: [] }),
    })),
    // 首次运行提示已处理（settingsSyncService.ts:2395：{handled}）
    [ServiceChannels.SettingsSync]: channelHandler(state, ServiceChannels.SettingsSync, () => ({
      getFirstRunPromptState: async () => ({ handled: true }),
      markFirstRunPromptHandled: async () => undefined,
    })),
    // 动态工作流灰度快照（dynamic-workflow-feature.ts）：无服务端 → 取"请求失败"默认 onDemand
    [ServiceChannels.CodingPlanSubscription]: channelHandler(state, ServiceChannels.CodingPlanSubscription, () => ({
      getDynamicWorkflowClientConfig: async () => ({ mode: 'onDemand', enabled: true, source: 'default', offeredMode: 'onDemand' }),
    })),
  };

  // ---- 分层合并：官方空服务 → 桥接服务 → base → 用例覆盖 ----
  const merged = {};
  const allChannels = new Set([...Object.values(ServiceChannels), ...(overrides.extraChannels ?? [])]);
  for (const name of allChannels) {
    const property = CHANNEL_TO_PROPERTY[name];
    merged[name] = official[property]
      ? channelHandler(state, name, () => official[property])
      : channelHandler(state, name, () => ({})); // 无官方空实现且未显式给出：成员走 genericMember（留痕）
  }
  // gen-ui（字面量通道名，gen-ui/contract.ts:27）：无插件 UI 状态
  merged['gen-ui'] = channelHandler(state, 'gen-ui', () => ({ listState: async () => [] }));
  Object.assign(merged, bridgeOnly, base, overrides.channels ?? {});
  return merged;
}
