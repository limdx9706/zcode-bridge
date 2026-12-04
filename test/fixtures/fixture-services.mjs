// 受控服务面（DEV-17）：真实 ChannelServer 语义下的可脚本化服务处理。
// 未列出成员走通用空实现（call→undefined、listen→永不触发事件）——与官方
// home-only 空服务同思路，但经 RPC 语义；具体用例在其上覆盖特定方法/帧。
import {
  Emitter,
  ServiceChannels,
} from '../../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';
import { randomUUID } from 'node:crypto';
import { buildConversationSnapshot, buildBasicRows } from './snapshot-builders.mjs';

const neverEvent = () => listener => ({ dispose() { /* 永不触发 */ } });

const emptyChannelHandler = ({ state, name }) => ({
  call: async (ctx, command, args) => {
    state.received.push(`${name}.${command}`);
    if (/^subscribe/.test(command)) {
      state.subscribes.push({ channel: name, command, args: args?.[0] });
      return { ack: { subscriptionId: `sub-${command}-${state.subscribes.length}`, mode: 'snapshot', logEpoch: 'e1' } };
    }
    if (/^unsubscribe/.test(command)) { state.unsubscribes.push({ channel: name, command, args: args?.[0] }); return undefined; }
    if (/^resync/.test(command)) {
      state.resyncs.push({ channel: name, command, args: args?.[0] });
      return { ack: { subscriptionId: args?.[0]?.subscriptionId ?? 'sub-x', mode: 'snapshot', logEpoch: 'e2' } };
    }
    if (command === 'sendConversationCommandV4') {
      state.commands.push(args?.[0]?.envelope);
      return { commandId: args?.[0]?.envelope?.commandId, status: 'accepted', revisionAtDecision: 1 };
    }
    return undefined;
  },
  listen: (ctx, event) => {
    if (/^onDynamic/.test(event)) state.frameListenArgs.push({ channel: name, event, arg: undefined });
    return neverEvent();
  },
});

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
export function createFixtureChannels({ state, overrides = {} } = {}) {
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
          default: return undefined;
        }
      },
      listen: (ctx, event) => {
        if (/^onDynamic/.test(event)) state.frameListenArgs.push({ channel: 'zcode-task', event });
        return neverEvent();
      },
    },
    [ServiceChannels.Setting]: {
      call: async (ctx, command) => {
        state.received.push(`setting.${command}`);
        if (command === 'get') return { recentProjects: [], locale: 'zh-CN' };
        if (command === 'getUserInstructions') return { instructions: '' };
        return undefined;
      },
      listen: neverEvent,
    },
    [ServiceChannels.ModelSelection]: {
      call: async (ctx, command) => {
        state.received.push(`modelSelection.${command}`);
        if (command === 'getView') return {
          revision: 1,
          providers: [
            { id: 'provider-glm', name: 'GLM', models: [{ id: 'glm-5.4', name: 'GLM-5.4', vision: true }, { id: 'glm-5.3', name: 'GLM-5.3' }] },
            { id: 'provider-ake', name: 'ake', models: [{ id: 'ake_code', name: 'ake_code' }] },
          ],
        };
        return undefined;
      },
      listen: neverEvent,
    },
    [ServiceChannels.OAuth]: {
      call: async (ctx, command) => {
        state.received.push(`oauth.${command}`);
        if (command === 'restoreCachedSessionState') return { status: 'signed-in', provider: 'glm' };
        if (command === 'getProviders') return [];
        if (command === 'getActiveProvider') return null;
        return undefined;
      },
      listen: neverEvent,
    },
    [ServiceChannels.ProviderSettings]: {
      call: async (ctx, command) => {
        state.received.push(`providerSettings.${command}`);
        if (command === 'getView' || command === 'refresh') return { revision: 1, providers: [] };
        return undefined;
      },
      listen: neverEvent,
    },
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
            const delivered = state.emitConversation?.(target, {
              kind: 'snapshot',
              snapshot: buildConversationSnapshot(target, {
                title: task?.title ?? '夹具会话',
                rows: buildBasicRows(),
              }),
            }, { deliveryKind: 'initial' });
            state.frameLog = state.frameLog ?? [];
            state.frameLog.push({ at: Date.now(), target, delivered, listeners: state.frameListenArgs.length });
          }
          return { ack: { subscriptionId, mode: 'snapshot', logEpoch: 'e1' } };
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
    [ServiceChannels.Broadcast]: { call: async () => undefined, listen: neverEvent },
    [ServiceChannels.FileWatcher]: { call: async () => ({ dispose: () => {} }), listen: neverEvent },
    [ServiceChannels.Git]: { call: async () => undefined, listen: neverEvent },
    [ServiceChannels.Skills]: { call: async () => ({ skills: [], capability: { userScopeAvailable: false, userScopeReason: 'desktop_only' }, diagnostics: [] }), listen: neverEvent },
    [ServiceChannels.Commands]: { call: async () => ({ commands: [], userCommands: [], pluginCommands: [], capability: { userScopeAvailable: false, userScopeReason: 'desktop_only' } }), listen: neverEvent },
    [ServiceChannels.ClientConfig]: { call: async () => ({ pluginStoreOrder: null, zsrcUrl: null, uiPluginRecommendations: [], draftModelMigration: null }), listen: neverEvent },
    [ServiceChannels.ClientScenes]: { call: async () => ({ code: 0, msg: '', data: [] }), listen: neverEvent },
    [ServiceChannels.Project]: {
      call: async (ctx, command) => {
        state.received.push(`project.${command}`);
        if (command === 'readTree') {
          // 形状对齐 renderer listTasks：projects[].tasks + 顶层 tasks（taskId/title/workspacePath/deleted/hostId）
          const taskRows = tasks.map(t => ({
            taskId: t.taskId, title: t.title, workspacePath: t.workspacePath,
            deleted: false, archived: false, hostId: 'local',
          }));
          return {
            projects: [
              { id: 'proj-fixture-a', name: '夹具项目A', deleted: false, hostId: 'local', roots: [{ isPrimary: true, rootPath: '/tmp/fixture-workspace' }], tasks: taskRows.filter(t => t.workspacePath === '/tmp/fixture-workspace') },
              { id: 'proj-fixture-b', name: '夹具项目B', deleted: false, hostId: 'local', roots: [{ isPrimary: true, rootPath: '/tmp/fixture-project-b' }], tasks: taskRows.filter(t => t.workspacePath === '/tmp/fixture-project-b') },
            ],
            tasks: taskRows,
          };
        }
        return undefined;
      },
      listen: neverEvent,
    },
  };
  // 通用空实现兜底 + 覆盖
  const merged = {};
  const allChannels = new Set([...Object.values(ServiceChannels), ...(overrides.extraChannels ?? [])]);
  for (const name of allChannels) merged[name] = emptyChannelHandler({ state, name });
  Object.assign(merged, base, overrides.channels ?? {});
  return merged;
}
