// 会话快照构建器（PW E/F 组基座）：形状对齐真实桌面捕获
// （.local/mobile-native/<run>/real-frame-capture/first-frame.json 与 real-frame-envelope.json）。
// 帧信封 = 逻辑帧包装（vendor il schema，strict）：wireVersion=3/kind='complete'/
// deliveryKind('initial'|'online'|'recovery')/logicalFrameId/logicalFrameOrdinal + frame 内层帧；
// 内层帧 sentAt 为 epoch 毫秒数字；行基座 bt.actions 是对象（canFork/canEdit…）非数组。
import { randomUUID } from 'node:crypto';

const D = () => Date.now();

/** 构建最小合法会话快照（形状对齐真实桌面捕获：.local/mobile-native/<run>/real-frame-capture/first-frame.json）。 */
export function buildConversationSnapshot(sessionId, {
  title = '夹具会话',
  phase = 'completedSuccess',
  // 会话级 lastError（setPhase 注入）：权威快照与订阅增量同形状，重取快照不得丢失
  lastError = null,
  pendingInteractions = [],
  rows = [],
  provider = 'provider-glm',
  model = 'glm-5.4',
  thought = 'enabled',
  thoughtLevels = ['disabled', 'enabled'],
  logEpoch = 'fixture-epoch-1',
  seq = 1,
  revision = 1,
  // R18-1（形状照 8.10 地面真相）：backgroundWorks 条目 {workId, kind, title, status:
  // running|resultPending|failed|cancelled, startedAt, endedAt?, cancellable, anchorRowId?}；
  // subagents.running 是在跑子代理数组；goal.status 含 active/verifying 等。
  backgroundWorks = [],
  subagents = { revision: 0, childSessionIds: [], running: [], endedTotal: 0 },
  goal = null,
  // R29-3：会话协作模式与桌面队列项（goal_get 只读验证 / clear 忙检查验证用）
  sessionMode = 'yolo',
  queueItems = [],
  // R29-2：用例注入的前台工作（带 sourceCommandId 时的运行归属判定）；null = 按 phase 给默认
  activeWorks = null,
  // 会话自己的输入路由（官方 computeInputRouting 的结果）；缺省 startNow
  inputRouting = null,
} = {}) {
  const running = phase === 'running';
  const allowed = { allowed: true };
  return {
    runtimeInitialization: { status: 'ready', attemptId: randomUUID() }, // 真实捕获必有
    protocolVersion: 1,
    sessionId,
    logEpoch,
    seq,
    revision,
    control: {
      phase,
      sessionEnded: !running,
      canStop: running,
      stopState: running ? 'stoppable' : 'idle',
      stopTargetKind: 'unknown',
      // running 时带前台执行 ID（官方 activeWorks 项；stop 命令与 R29-2 运行归属判定的门控依据）
      activeWorks: activeWorks ?? (running
        ? [{ kind: 'primaryTurn', foregroundExecutionId: 'fixture-exec-1', startedAt: D() }] : []),
      lastError,
      apiRetry: null,
    },
    availability: { // dn 判别联合：不允许时带 reasonCode（真实捕获实证）
      fork: allowed, compact: allowed, switchModelConfig: allowed, setFollowupMode: allowed,
      queueEdit: allowed,
      sendQueuedNow: running ? allowed : { allowed: false, reasonCode: 'sendQueuedNowRequiresRunning' },
      pauseGoal: running ? allowed : { allowed: false, reasonCode: 'noGoal' },
      resumeGoal: running ? allowed : { allowed: false, reasonCode: 'noGoal' },
    },
    inputRouting: inputRouting ?? { mode: 'startNow' },
    meta: { title, titleSource: 'generated' },
    config: {
      modelSelection: { providerId: provider, modelId: model, options: { reasoningLevel: thought } },
      provider, model, thought, thoughtLevels,
      followupMode: 'queue', mode: sessionMode, planEnabled: false,
    },
    modelTransition: null,
    usage: {
      contextWindow: { usedTokens: 1200, maxTokens: 128000, autoCompactThresholdTokens: null },
      cumulative: { inputTokens: 800, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, totalRequests: 2 },
    },
    queue: { items: queueItems, autoDrain: true },
    pendingInteractions,
    pendingCommands: [],
    backgroundWorks,
    subagents,
    goal,
    plan: null,
    workspaceHookAdmission: null,
    workspaceMcpAdmission: null,
    rows: { window: rows, totalCount: rows.length, firstRowId: rows[0]?.rowId ?? 1 }, // rows 是对象不是数组
  };
}

/** 最小对话行（形状对齐真实捕获）：turnHeader + userInput + assistantText。 */
export function buildBasicRows({ userText = '夹具用户消息一', assistantText = '夹具助手回复一。' } = {}) {
  const turnId = 'msg_fixture_0001-turn-1';
  const now = D();
  const base = rowId => ({
    rowId, turnId, entityId: turnId, productTurnId: turnId,
    visibility: 'visible', createdAt: now, createdAtSeq: rowId,
  });
  const commandId = randomUUID();
  return [
    { ...base(1), kind: 'turnHeader', origin: 'userInput', executionKind: 'agent', sourceCommandId: commandId, historyRoundCount: 1, state: 'completedSuccess', startedAt: now, endedAt: now + 1000, activeMs: 1000, outputTokens: 0 },
    { ...base(2), kind: 'userInput', inputOrigin: 'mobile', text: userText, origin: 'realUser', sourceCommandId: commandId, rootSourceCommandId: commandId, clientId: 'client-fixture' },
    // actions 是对象 schema（bt.actions：canFork/canEdit/canRetry…），不是数组；state 枚举无 completedSuccess
    { ...base(3), kind: 'assistantText', assistantResponseId: 'resp-fixture-1', text: assistantText, state: 'complete', actions: { canFork: true } },
  ];
}
