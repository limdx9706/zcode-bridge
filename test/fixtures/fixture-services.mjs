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
  const rowOf = task => ({
    address: { workspacePath: task.workspacePath, taskId: task.taskId },
    meta: taskMetaOf(task),
    membership: { pinned: Boolean(task.pinned), archived: Boolean(task.archived), active: Boolean(task.active) },
    sourceAvailability: 'online',
    liveStatus: task.liveStatus ?? (task.unreadAt ? 'completed' : 'idle'),
    ...(task.activity ? { activity: task.activity } : {}),
  });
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
  state.subscriptionIdBySession = state.subscriptionIdBySession ?? {};
  state.emitConversation = (sessionId, payload, { deliveryKind = 'online' } = {}) => {
    const subscriptionId = state.subscriptionIdBySession[sessionId];
    if (!subscriptionId) return false; // 无人订阅：桌面也不会凭空推帧
    const topic = `conversation/${sessionId}`;
    const book = perTopic.get(topic) ?? { ordinal: 0, toSeq: 0 };
    book.ordinal += 1;
    book.toSeq += 1;
    perTopic.set(topic, book);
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
        fromSeq: book.toSeq - 1,
        toSeq: book.toSeq,
        sentAt: Date.now(),
        payload,
      },
    });
    return true;
  };
  return listener => emitter.event(listener);
}

/** 任务列表夹具（计划 4.4）：两个项目、置顶、未读、长标题等由 overrides 扩展。 */
export function createFixtureChannels({ state, overrides = {}, workspacePathOf = () => '/tmp/fixture-workspace' } = {}) {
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
  // sendText 回合仿真：追加消息并广播 deltas（与快照行序衔接，rowId 从 4 起）
  // 消息形状对齐 4.1.2 实测（lib/terminal.mjs waitForReply 注）：用户消息
  // metadata.inputIntent.sourceCommandId === ack.result.inputId；助手消息带 time.completed。
  // 可脚本化：overrides.replyText / state.replyDelayMs 控制回复内容与时延（PW-D06 延迟回复等）。
  state.replyDelayMs = state.replyDelayMs ?? 120;
  state.simulateSendText = (sessionId, text, { reply = '夹具回复：已收到并处理。', inputId = null, turnId = null } = {}) => {
    const messages = messagesOf(sessionId);
    const now = Date.now();
    const userId = `m-u-${messages.length + 1}`;
    messages.push(
      { info: { messageId: userId, role: 'user', time: { created: now }, ...(inputId ? { metadata: { inputIntent: { sourceCommandId: inputId } } } : {}) }, parts: [{ type: 'text', text }] },
      { info: { messageId: `m-a-${messages.length + 1}`, role: 'assistant', time: { created: now + 5, completed: now + 50 }, parentMessageId: userId }, parts: [{ type: 'text', text: reply }] },
    );
    const book = state.rowSeq[sessionId] ?? { next: 4 };
    const n = book.next; // rowId 连续分配：n/n+1/n+2（快照初始三行占 1~3）
    const thisTurn = turnId ?? `msg_fixture_turn_${n}`;
    const row = (kind, extra, rowId = book.next) => ({
      rowId, turnId: thisTurn, entityId: thisTurn, productTurnId: thisTurn,
      visibility: 'visible', createdAt: now, createdAtSeq: rowId, ...extra,
    });
    const deltas = [
      { op: 'row.appended', row: row('turnHeader', { kind: 'turnHeader', origin: 'userInput', executionKind: 'agent', historyRoundCount: 1, state: 'completedSuccess', startedAt: now, endedAt: now + 10, activeMs: 10, outputTokens: 0 }, n) },
      { op: 'row.appended', row: row('userInput', { kind: 'userInput', inputOrigin: 'mobile', text, origin: 'realUser', sourceCommandId: inputId ?? undefined }, n + 1) },
      { op: 'row.appended', row: row('assistantText', { kind: 'assistantText', assistantResponseId: `resp-${n}`, text: reply, state: 'complete', actions: { canFork: true } }, n + 2) },
    ];
    book.next += 3;
    state.rowSeq[sessionId] = book;
    state.emitConversation?.(sessionId, { kind: 'deltas', deltas });
    return { deltas: deltas.length };
  };
  const tasks = overrides.tasks ?? [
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
          // session/zcodeTaskService.ts:667：任务快照路径；:640 原生日志路径（夹具无原生日志）
          case 'getTaskSessionFilePath': return { path: `${args?.[0]?.workspacePath ?? '/tmp/fixture-workspace'}/.zcode/sessions/${args?.[0]?.taskId}.json`, exists: true };
          case 'getTaskNativeSessionLogFile': return { provider: null, path: null, exists: false };
          case 'getWorkspaceProviderConfigFile': return { provider: args?.[0]?.provider ?? 'zcode', path: `${args?.[0]?.workspacePath ?? '/tmp/fixture-workspace'}/.zcode/settings.json`, exists: true };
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
        if (command === 'initializeConversationV4') { state.commands.push({ kind: 'initialize', clientId: args?.[0]?.clientId }); return undefined; }
        if (/^subscribe/.test(command)) {
          state.subscribes.push({ channel: 'agent', command, args: args?.[0] });
          const subscriptionId = `sub-${state.subscribes.length}`;
          const target = args?.[0]?.sessionId;
          if (command === 'subscribeConversationV4' && target) {
            state.subscriptionIdBySession[target] = subscriptionId;
            // 桌面行为：快照在 ack 时已在途（帧先于 ack 序列化）→ 客户端 f.begin 窗口
            // 内 staged，activate 时与 live 原子应用——renderer 不存在"live 无快照"窗口。
            // 若推帧晚于 ack 被消费，attach 的 live 检查会先观察到 status=live 而
            // snapshot=null，抛"原 App 会话或连接已变化"。
            const task = tasks.find(t => t.taskId === target);
            const selection = task?.modelSelection ?? DEFAULT_MODEL_SELECTION;
            const found = findFixtureModel(selection.providerId, selection.modelId);
            const delivered = state.emitConversation?.(target, {
              kind: 'snapshot',
              snapshot: buildConversationSnapshot(target, {
                title: task?.title ?? '夹具会话',
                rows: task?.rows ?? buildBasicRows(),
                provider: selection.providerId,
                model: selection.modelId,
                thought: selection.options?.reasoningLevel ?? found?.model.levels.at(-1) ?? 'off',
                thoughtLevels: found?.model.levels ?? ['off'],
                phase: task?.phase ?? 'completedSuccess',
                pendingInteractions: task?.pendingInteractions ?? [],
              }),
            }, { deliveryKind: 'initial' });
            state.frameLog = state.frameLog ?? [];
            state.frameLog.push({ at: Date.now(), target, delivered, listeners: state.frameListenArgs.length });
          }
          return { ack: { subscriptionId, mode: 'snapshot', logEpoch: FIXTURE_EPOCH } };
        }
        if (/^unsubscribe/.test(command)) {
          state.unsubscribes.push(args?.[0]);
          for (const [sidKey, subId] of Object.entries(state.subscriptionIdBySession ?? {})) {
            if (subId === args?.[0]?.subscriptionId) delete state.subscriptionIdBySession[sidKey];
          }
          return undefined;
        }
        if (/^resync/.test(command)) {
          state.resyncs.push(args?.[0]);
          return { ack: { subscriptionId: args?.[0]?.subscriptionId ?? 'sub-x', mode: 'snapshot', logEpoch: 'e2' } };
        }
        if (command === 'sendConversationCommandV4') {
          const envelope = args?.[0]?.envelope;
          state.commands.push(envelope);
          const ackInputId = 'input-' + randomUUID();
          if (envelope?.type === 'sendText' && envelope?.sessionId) {
            state.lastSendCommandId = envelope.commandId;
            // 桌面行为：命令受理后模型回复（异步，模拟模型延迟；用例可置 state.replyDelayMs）
            const inputId = ackInputId;
            setTimeout(() => {
              try { state.simulateSendText?.(envelope.sessionId, envelope.payload?.text ?? '', { inputId }); } catch { /* 台账异常不阻断 ack */ }
            }, state.replyDelayMs);
          }
          // ack 形状对齐 4.1.2：status + result.inputId（history 对账键）
          return { commandId: envelope?.commandId, status: 'accepted', result: { inputId: ackInputId }, revisionAtDecision: 1 };
        }
        if (command === 'queryConversationCommandsV4') return { results: [] };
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
          return {
            session: { sessionId, workspace: { workspacePath: args?.[0]?.workspacePath ?? '/tmp/fixture-workspace' } },
            messages: messagesOf(sessionId),
            revision: 1,
          };
        }
        return undefined;
      },
      listen: (ctx, event, arg) => {
        if (/^onDynamic/.test(event)) state.frameListenArgs.push({ channel: 'agent', event, arg });
        if (event === 'onDynamicConversationFrame') return conversationFrameListenerFactory;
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