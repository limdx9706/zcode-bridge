// 订阅 broker（FIX-06/07/08，关闭 REV-04）。
//
// 桌面连接作用域的硬约束（zcodeAgentConnectionScope.ts）：
//   :398-402  remember() 按 ownershipKey = kind\0workspace\0topic 替换旧订阅路由
//             ——同一连接上同 topic 的第二条订阅会孤儿化第一条；
//   :770-775  terminal-client 角色强制 envelope.clientId === 绑定值，否则 fault.command.clientMismatch；
//   :742-745  setConnectionFlowStateV4 仅 trusted-host-relay 可用（terminal 连接固定拒绝）；
//   :785      queryConversationCommandsV4 首次查询即绑定单一 workspace。
//
// 因此 hub 的唯一上游连接上，每个 (family, topic) 只保留一条 broker 托管的订阅。
// 关键决策：broker 不改写 subscriptionId——所有消费者（Codex 数据层、各手机页面）
// 拿到的 ack.subscriptionId 就是上游真实订阅 id；下行帧原样广播。这样：
//   - 帧无需重写/重组/重分片（分片对共享 id 的所有消费者天然一致）；
//   - Codex 数据层与页面看到同一订阅身份，seq 区间去重按官方语义工作；
//   - 页面退订只减 broker 引用计数，归零才向上游退订（INV-03：页面离开不释放 Codex 订阅）。
//
// wire 帧格式依据 shared/src/zcode-protocol-v4/{transport,wire}.ts；topic 构造同 transport.ts:1222。
import { randomUUID } from 'node:crypto';

const log = (...parts) => process.stderr.write(`[broker] ${parts.join(' ')}\n`);

export const BROKER_LIMITS = {
  ledgerMaxEntries: 512,
};

// ---------- family 元数据（方法名/事件名/topic 构造，与官方契约一一对应） ----------

const FAMILIES = {
  conversation: {
    frameEvent: 'onDynamicConversationFrame',
    subscribe: 'subscribeConversationV4',
    unsubscribe: 'unsubscribeConversationV4',
    resync: 'resyncConversationV4',
    // 页面发 {sessionId,...}；连接作用域从 sessionId 推 topic（scope:881、transport.ts:1222）。
    topicOf: params => `conversation/${params.sessionId}`,
    subscribeParamsOf: (params, inject) => ({ ...params, ...inject }),
  },
  'sessions-index': {
    frameEvent: 'onDynamicSessionsIndexFrame',
    subscribe: 'subscribeSessionsIndexV4',
    unsubscribe: 'unsubscribeSessionsIndexV4',
    resync: 'resyncSessionsIndexV4',
    topicOf: params => `sessions-index/${params.workspaceIdentity?.trim() || params.workspacePath}`,
    subscribeParamsOf: (params, inject) => ({ ...params, ...inject }),
  },
  'workspace-config': {
    frameEvent: 'onDynamicWorkspaceConfigFrame',
    subscribe: 'subscribeWorkspaceConfigV4',
    unsubscribe: 'unsubscribeWorkspaceConfigV4',
    resync: 'resyncWorkspaceConfigV4',
    topicOf: params => `workspace-config/${params.workspaceIdentity?.trim() || params.workspacePath}`,
    subscribeParamsOf: (params, inject) => ({ ...params, ...inject }),
  },
};

const SUBSCRIBE_METHODS = new Map(Object.entries(FAMILIES).map(([family, meta]) => [meta.subscribe, family]));
const UNSUBSCRIBE_METHODS = new Map(Object.entries(FAMILIES).map(([family, meta]) => [meta.unsubscribe, family]));
const RESYNC_METHODS = new Map(Object.entries(FAMILIES).map(([family, meta]) => [meta.resync, family]));
const FAMILY_BY_FRAME_EVENT = new Map(Object.entries(FAMILIES).map(([family, meta]) => [meta.frameEvent, family]));
const FRAME_EVENTS = new Set(FAMILY_BY_FRAME_EVENT.keys());

const debug = (...a) => { if (process.env.BROKER_DEBUG) console.error('[broker-dbg]', ...a); };

export function createSubscriptionBroker({ getClient, upstreamClientId, now = Date.now, enqueue = null } = {}) {
  if (typeof getClient !== 'function') throw new Error('broker 需要 getClient');
  if (typeof upstreamClientId !== 'string' || !upstreamClientId) throw new Error('broker 需要 upstreamClientId');

  const subs = new Map();        // family\0topic -> {family, topic, upstreamSubscriptionId, refs:Set<ownerId>, resyncChain}
  // 上游帧源按"族 + 工作区"注册（DEV-05 多工作区）：桌面的 onDynamic* 按监听参数里的 workspaceKey 路由，
  // 一个工作区的监听取不到另一个工作区的帧；同一族的不同工作区各一条上游监听，引用计数各自归零才释放。
  const frameSourceKey = (family, listenArg = {}) => `${family}\0${listenArg.workspaceIdentity?.trim() || listenArg.workspacePath || ''}`;
  const familyListenArgs = new Map(); // frameSourceKey -> onDynamic* 监听参数
  const sinks = new Map();       // family -> Map<sinkId, {ownerId, sink}>
  const frameSources = new Map(); // frameSourceKey -> {count, disposable, listenArg}
  const earlyFrames = new Map(); // family -> [{topic, wire, bytes}]（订阅注册前的早帧，ack 回给页面后放行）
  const EARLY_FRAMES_BYTES_MAX = 8 * 1024 * 1024;
  let earlyFramesBytes = 0;
  const ledger = new Map();      // commandId -> {sessionId, ack, at, sourceClientId}
  const ownerFlows = new Map();  // pageConnectionId -> 'drained' | 'saturated'
  let disposed = false;
  let helloPromise = null;

  const keyOf = (family, topic) => `${family}\0${topic}`;
  const raw = () => {
    const client = getClient();
    if (!client) throw Object.assign(new Error('upstream-disconnected'), { code: 'upstream-disconnected' });
    return client;
  };
  const agentChannel = () => raw().getChannel('zcode-agent');

  // DEV-10：交互回答命令类型（官方 schema：resolveInteraction/respond_permission/
  // respond_elicitation/respond_workspace_hook_review）
  const INTERACTION_COMMAND_TYPES = new Set([
    'resolveInteraction', 'respond_permission', 'respond_elicitation', 'respond_workspace_hook_review',
  ]);
  // 会话有活跃 Codex 工作链（G10 实证修正）：最近同会话存在 hub 身份提交的命令。
  // 两档窗口（DEV-10：依赖由服务端真实 pending/等待关系核验的务实近似）：
  //   - 回执未回（在途）：5 分钟——模型回合最长可容忍；
  //   - 已 accepted：120 秒——命令接纳后回合运行期的保守上界（期间可能产生 pending 交互）。
  // 超窗视为工作链已结束，回答不再继承（避免无关手机命令提权）。
  const CODEX_INFLIGHT_WINDOW_MS = 5 * 60_000;
  const CODEX_ACCEPTED_WINDOW_MS = 120_000;
  const hasActiveCodexWork = sessionId => {
    if (!sessionId) return false;
    const inflightDeadline = now() - CODEX_INFLIGHT_WINDOW_MS;
    const acceptedDeadline = now() - CODEX_ACCEPTED_WINDOW_MS;
    for (const entry of ledger.values()) {
      if (entry.sessionId !== sessionId || entry.sourceClientId !== upstreamClientId) continue;
      if (!entry.ack && entry.at >= inflightDeadline) return true; // 在途未回执
      if (entry.ack?.status === 'accepted' && entry.at >= acceptedDeadline) return true; // 已接纳，回合期内
    }
    return false;
  };
  const hasPendingCodexCommand = hasActiveCodexWork; // 兼容旧名
  /** 命令提交（DEV-08/10 共用）：envelope.clientId 重写 → 统一队列（可继承 Codex 优先级）→ 台账。
   *  pending 在提交时即登记（回执不明先对账的依据；回执后结算）——交互回答的依赖继承据此判定。 */
  /** 提交（不经 enqueue——调用方已在队列临界区内；DEF-011 同型重入的根治）。 */
  const submitDirect = async (args, token) => {
    const envelope = { ...(args?.envelope ?? {}) };
    const sourceClientId = envelope.clientId ?? null;
    envelope.clientId = upstreamClientId;
    recordCommand(envelope.commandId, envelope.sessionId, null, sourceClientId);
    let ack;
    try {
      ack = await agentChannel().call('sendConversationCommandV4', [{ ...args, envelope }], token);
    } catch (error) {
      recordCommand(envelope.commandId, envelope.sessionId, { status: 'failed', reasonCode: 'upstream-error' }, sourceClientId);
      throw error;
    }
    recordCommand(envelope.commandId, envelope.sessionId, ack ?? { status: 'failed', reasonCode: 'upstream-no-ack' }, sourceClientId);
    return ack;
  };

  const submitCommand = async (args, token) => {
    const envelope = { ...(args?.envelope ?? {}) };
    const sourceClientId = envelope.clientId ?? null;
    envelope.clientId = upstreamClientId;
    // 提交前登记 pending（source 保留原始 actor；envelope.clientId 已重写为上游绑定值）
    recordCommand(envelope.commandId, envelope.sessionId, null, sourceClientId);
    const submit = async () => {
      let ack;
      try {
        ack = await agentChannel().call('sendConversationCommandV4', [{ ...args, envelope }], token);
      } catch (error) {
        recordCommand(envelope.commandId, envelope.sessionId, { status: 'failed', reasonCode: 'upstream-error' }, sourceClientId);
        throw error;
      }
      recordCommand(envelope.commandId, envelope.sessionId, ack ?? { status: 'failed', reasonCode: 'upstream-no-ack' }, sourceClientId);
      return ack;
    };
    if (typeof enqueue === 'function') {
      const inherited = INTERACTION_COMMAND_TYPES.has(envelope?.type) && hasPendingCodexCommand(envelope?.sessionId);
      debug(`submit: type=${envelope?.type} sessionId=${envelope?.sessionId} inherited=${inherited} pending=${hasPendingCodexCommand(envelope?.sessionId)}`);
      return enqueue(submit, { priority: inherited ? 0 : 10, inherited });
    }
    return submit();
  };

  const recordCommand = (commandId, sessionId, ack, sourceClientId) => {
    if (!commandId) return;
    if (ledger.size >= BROKER_LIMITS.ledgerMaxEntries && !ledger.has(commandId)) {
      // 先淘汰最旧的已结算条目；pending（回执不明）保留以供对账。
      let dropped = false;
      for (const [id, entry] of ledger) if (entry.ack) { ledger.delete(id); dropped = true; break; }
      if (!dropped && ledger.size >= BROKER_LIMITS.ledgerMaxEntries) ledger.delete(ledger.keys().next().value);
    }
    ledger.set(commandId, { sessionId: sessionId ?? null, ack: ack ?? null, at: now(), sourceClientId: sourceClientId ?? null });
  };

  /** 上游 hello（幂等：桌面 helloConversationV4 只读 createHello）。用于取上游 connectionId/capabilities。 */
  const upstreamHello = async () => {
    if (!helloPromise) {
      helloPromise = agentChannel().call('helloConversationV4', undefined).catch(error => {
        helloPromise = null;
        throw error;
      });
    }
    return helloPromise;
  };

  // ---- 上游帧源（每 family 一条 raw listener，refcount） ----

  const ensureFrameSource = (family, listenArg = {}) => {
    const key = frameSourceKey(family, listenArg);
    let source = frameSources.get(key);
    if (source) { source.count += 1; return source; }
    const meta = FAMILIES[family];
    // 桌面 host 的 onDynamic* 是"方法带工作区过滤参数，返回 Event"（app.asar host：
    // onDynamicConversationFrame(y){return _a(y).event}，_a/Ie 按 workspaceKey 过滤）。
    // arg 必须带 {workspacePath,...}——传 {} 桌面永远不推帧（DEF-006 真身，之前误判为竞态）。
    familyListenArgs.set(key, listenArg);
    const handler = wire => {
      try {
        if (process.env.ZCODE_HUB_DEBUG) {
          const sinksCount = sinks.get(family)?.size ?? 0;
          log(`debug: 上游帧 family=${family} topic=${wire?.topic ?? '(无)'} bytes=${Buffer.byteLength(JSON.stringify({ payload: wire }))} sinks=${sinksCount} keys=${Object.keys(wire ?? {}).join(',').slice(0, 80)}`);
        }
        const sub = wire?.topic ? subs.get(keyOf(family, wire.topic)) : null;
        if (!sub) {
          // 订阅注册前的早帧（官方 scope 有同类 staging）：缓冲，等 ack 交付后放行。
          const bytes = Buffer.byteLength(JSON.stringify({ type: 'data', payload: wire }));
          if (earlyFramesBytes + bytes > EARLY_FRAMES_BYTES_MAX) return; // 有界：超限丢弃（消费者走快照恢复）
          let queue = earlyFrames.get(family);
          if (!queue) { queue = []; earlyFrames.set(family, queue); }
          queue.push({ topic: wire?.topic ?? null, wire, bytes });
          earlyFramesBytes += bytes;
          return;
        }
        const familySinks = sinks.get(family);
        if (!familySinks?.size) return;
        for (const entry of familySinks.values()) {
          try { entry.sink(wire); } catch (error) { log(`sink 失败: ${error?.message}`); }
        }
      } catch (error) { log(`帧分发失败: ${error?.message}`); }
    };
    // workspace 参数：取自该帧源对应的工作区事实（首订的订阅参数）。
    const subscribe = agentChannel().listen(meta.frameEvent, familyListenArgs.get(key) ?? {});
    const disposable = typeof subscribe === 'function' ? subscribe(handler) : null;
    source = { count: 0, disposable, listenArg };
    frameSources.set(key, source);
    return source;
  };

  const releaseFrameSource = (family, listenArg = {}) => {
    const key = frameSourceKey(family, listenArg);
    const source = frameSources.get(key);
    if (!source) return;
    source.count -= 1;
    if (source.count <= 0) {
      try { source.disposable?.dispose?.(); } catch { /* 已断开 */ }
      frameSources.delete(key);
      familyListenArgs.delete(key);
    }
  };

  // ---- 订阅生命周期 ----

  const getOrCreateSub = (family, topic) => {
    const key = keyOf(family, topic);
    let sub = subs.get(key);
    if (!sub) {
      // joining：首订在途时登记的消费者；pending：在途的首订（同 topic 并发首订串行化）
      sub = { family, topic, upstreamSubscriptionId: null, refs: new Set(), joining: new Set(), pending: null, resyncChain: Promise.resolve(), resyncBase: null, frameSourceArg: null };
      subs.set(key, sub);
    }
    return sub;
  };

  const notOwnedError = () => Object.assign(new Error('fault.subscription.notOwned'), { code: 'fault.subscription.notOwned' });
  const isNotOwnedError = error =>
    error?.code === 'fault.subscription.notOwned' || String(error?.message ?? '').includes('fault.subscription.notOwned');
  /** 连接级失败（上游断连 / 换代窗口）：不是订阅本身的问题。 */
  const isConnectionError = error =>
    ['upstream-disconnected', 'upstream-closed', 'upstream-superseded'].includes(error?.code) ||
    /upstream[- ](disconnected|closed)/i.test(String(error?.message ?? ''));

  /** 帧源随条目挂/放各一次（同族同工作区的条目共用一条上游监听，内部按次数增减）：
   *  每次订阅调用都 +1 而释放只 -1，会让监听在全部订阅退订后仍然常驻。 */
  const attachFrameSource = (sub, frameSourceArg) => {
    if (sub.frameSourceArg !== null) return;
    ensureFrameSource(sub.family, frameSourceArg);
    sub.frameSourceArg = frameSourceArg;
  };
  const detachFrameSource = sub => {
    if (sub.frameSourceArg === null) return;
    releaseFrameSource(sub.family, sub.frameSourceArg);
    sub.frameSourceArg = null;
  };

  /** 上游已不认这条托管订阅：条目作废（不向上游退订——它已不认）。该订阅上的其他消费者
   *  下次 resync 会得到 notOwned，按官方语义重新订阅。 */
  const purgeSub = sub => {
    if (subs.get(keyOf(sub.family, sub.topic)) !== sub) return;
    subs.delete(keyOf(sub.family, sub.topic));
    detachFrameSource(sub);
  };

  /** 共享订阅上新消费者需要初始状态：强制一次上游快照（广播）。
   *  不按新消费者的 base 做增量恢复——共享订阅的增量恢复会把旧区间 delta 重放给所有消费者；
   *  快照对官方 store 是权威替换语义，永远安全。串行化避免并发 resync 交错。
   *  失败分类处置：
   *  - 订阅级故障（fault.subscription.notOwned 等）如实拒绝，交给当次调用方：官方 store 依赖 resync
   *    抛出 fault.subscription.notOwned 触发"重新订阅"自愈（conversationProjectionStore /
   *    sessionsIndexStore）——回一个成功 ack 会让它一直等一帧不会来的快照；
   *  - 连接级失败（上游断连 / 换代窗口）只记日志、按已排上处理：此时页面的桥即将被
   *    terminal-owner-ended 降级并整体重建，抛给页面只会把官方 store 推进错误态、抢在重建之前
   *    触发恢复握手。 */
  const scheduleSharedSnapshot = sub => {
    const run = sub.resyncChain.then(async () => {
      if (sub.upstreamSubscriptionId == null || subs.get(keyOf(sub.family, sub.topic)) !== sub) throw notOwnedError();
      try {
        // 桌面 resyncOwned 按订阅身份（workspacePath/sessionId/connectionId/clientMode）校验，
        // 只发 subscriptionId 会 fault.subscription.notOwned（真实桌面栈已定位）。
        const result = await agentChannel().call(FAMILIES[sub.family].resync, [{
          ...(sub.resyncBase ?? {}),
          subscriptionId: sub.upstreamSubscriptionId, base: null, forceSnapshot: true,
        }]);
        // 上游对这次快照的真实 ack（订阅 id / mode / logEpoch）：加入方与恢复方原样拿到
        sub.snapshotAck = result?.ack ?? null;
      } catch (error) {
        log(`共享订阅快照失败: ${error?.message}`);
        if (process.env.ZCODE_HUB_DEBUG) {
          log(`  debug: family=${sub.family} topic=${sub.topic} upstreamSubscriptionId=${sub.upstreamSubscriptionId} stack=${String(error?.stack || '').split('\n').slice(0, 4).join(' | ')}`);
        }
        if (isNotOwnedError(error)) purgeSub(sub);
        if (isConnectionError(error)) return;
        throw error;
      }
    });
    sub.resyncChain = run.catch(() => {}); // 链不因单次失败断掉；失败交给当次调用方
    return run;
  };

  /** 加入已有共享订阅：引用 +1，并强制一次上游快照给新消费者（它错过了建立时的首帧）。
   *  返回 ack；上游已不认这条订阅时条目已被作废，返回 null（调用方按首订重建）。
   *  其他失败：撤销本次加入，把错误如实抛给调用方（由其重试），不留半加入的引用。 */
  const joinShared = async (sub, ownerId) => {
    const joined = !sub.refs.has(ownerId);
    sub.refs.add(ownerId);
    debug(`shared-subscribe family=${sub.family} topic=${sub.topic} owner=${ownerId} refs=${[...sub.refs].join(',')}`);
    try {
      await scheduleSharedSnapshot(sub);
      return sub.snapshotAck?.subscriptionId === sub.upstreamSubscriptionId
        ? sub.snapshotAck
        : { subscriptionId: sub.upstreamSubscriptionId, mode: 'snapshot', logEpoch: '' };
    } catch (error) {
      if (!isNotOwnedError(error)) {
        if (joined && releaseOwnerFromSub(sub, ownerId)) void unsubscribeUpstream(sub);
        throw error;
      }
      log(`共享订阅已失效（上游不认），按新订重建: family=${sub.family} topic=${sub.topic}`);
      return null;
    }
  };

  /** 首订：在唯一上游连接上为该 topic 建立托管订阅。发起方与等待方都登记在 sub.joining，
   *  建立完成后仍在 joining 的（断开的已被 dropClient 摘除）转为正式引用。
   *  注入可信面（连接作用域经 withTrustedConnection 注入 connectionId/clientMode；hub 直连必须自己带）
   *  ——上游 clientId 绑定值来自 connectProtocol 已完成的 V4 握手。 */
  const createUpstreamSub = async (family, sub, params, workspaceRef) => {
    const meta = FAMILIES[family];
    const key = keyOf(family, sub.topic);
    // 无人接手时清掉空条目（还有等待方则留给它重试建立）
    const discardIfOrphaned = () => {
      if (subs.get(key) === sub && sub.refs.size === 0 && sub.joining.size <= 1) {
        subs.delete(key);
        detachFrameSource(sub);
      }
    };
    const run = (async () => {
      const hello = await upstreamHello();
      const upstreamParams = meta.subscribeParamsOf(params, {
        connectionId: hello?.connectionId,
        clientMode: 'web-remote-replayable',
        ...workspaceRef,
      });
      return { created: await agentChannel().call(meta.subscribe, [upstreamParams]), upstreamParams };
    })();
    sub.pending = run.then(() => {}, () => {});
    let outcome;
    try {
      outcome = await run;
    } catch (error) {
      discardIfOrphaned();
      throw error;
    } finally {
      sub.pending = null;
    }
    const { created, upstreamParams } = outcome;
    if (process.env.ZCODE_HUB_DEBUG) {
      log(`debug: subscribe family=${family} topic=${sub.topic} params=${JSON.stringify(upstreamParams).slice(0, 400)} ack=${JSON.stringify(created?.ack ?? null).slice(0, 200)}`);
    }
    if (!created?.ack?.subscriptionId) {
      discardIfOrphaned();
      throw Object.assign(new Error('fault.subscription.noAck'), { code: 'fault.subscription.noAck' });
    }
    sub.upstreamSubscriptionId = created.ack.subscriptionId;
    // resync 身份前缀 = 订阅时的可信身份（去掉订阅期专有 base/runtimePolicy；DEF-005）
    const { base: _dropBase, runtimePolicy: _dropPolicy, ...identityOf } = upstreamParams;
    sub.resyncBase = identityOf;
    for (const owner of sub.joining) sub.refs.add(owner);
    sub.joining.clear();
    // 无人认领的上游订阅不交付、立即退订：建立期间条目已被清掉（上游换代），
    // 或发起方在途断开且无人等待。
    if (subs.get(key) !== sub || sub.refs.size === 0) {
      discardIfOrphaned();
      void unsubscribeUpstream(sub);
      throw Object.assign(new Error('upstream-disconnected'), { code: 'upstream-disconnected' });
    }
    // 初始快照帧可能早于本响应到达：缓冲已在 handler 中生效；此刻安排放行
    // （setTimeout 宏任务保证在 ChannelServer 写出 subscribe 响应之后投递）。
    flushEarlyFrames(family, sub.topic);
    return created.ack;
  };

  /**
   * 订阅入口（gateway 页面通道 + wrapped 上游通道共用）。
   * 返回 {ack}，ack.subscriptionId === 上游真实订阅 id（共享，不改写）。
   */
  const subscribeImpl = async (family, params, ownerId, workspaceRef = {}) => {
    const topic = FAMILIES[family].topicOf(params);
    if (!topic || topic.endsWith('/undefined') || topic.endsWith('/null')) {
      throw Object.assign(new Error('fault.subscription.invalidTopic'), { code: 'fault.subscription.invalidTopic' });
    }
    const key = keyOf(family, topic);
    // 帧源必须先于上游订阅注册（DEF-006a：快照帧可能在 listen RPC 在途时到达），
    // 且监听参数必须带工作区过滤（DEV-006b：桌面按 workspaceKey 路由 onDynamic* 事件）。
    // 过滤值取自本次订阅的工作区事实（同一族的多个工作区各一条上游监听）。
    const frameSourceArg = {
      ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
      ...(params.workspacePath ? { workspacePath: params.workspacePath } : {}),
    };
    let sub = getOrCreateSub(family, topic);
    attachFrameSource(sub, frameSourceArg);
    for (;;) {
      if (sub.upstreamSubscriptionId != null) {
        const ack = await joinShared(sub, ownerId);
        if (ack) return { ack, shared: true };
        sub = getOrCreateSub(family, topic); // 共享订阅已作废：按首订重建
        attachFrameSource(sub, frameSourceArg);
        continue;
      }
      if (!sub.pending) break;
      // 同一 topic 的上游订阅正在建立：等它建成后按共享加入——同一上游连接上同 topic 的
      // 第二条订阅会孤儿化第一条（桌面 remember() 约束，见文件头）。
      sub.joining.add(ownerId);
      await sub.pending;
      if (subs.get(key) !== sub) {
        sub = getOrCreateSub(family, topic);
        attachFrameSource(sub, frameSourceArg);
        continue;
      }
      // 建立成功：仍在 joining 的消费者已被发起方转入 refs；建立失败：留在 joining，下一轮接手重试。
      // 两处都没有 = 等待期间页面已断开（dropClient 已摘除登记），不再加入。
      if (!sub.joining.delete(ownerId) && !sub.refs.has(ownerId)) {
        throw Object.assign(new Error('upstream-disconnected'), { code: 'upstream-disconnected' });
      }
    }
    sub.joining.add(ownerId);
    const ack = await createUpstreamSub(family, sub, params, workspaceRef);
    return { ack, shared: false };
  };

  /** 早帧放行：ack 已写入响应之后（宏任务）按上游到达顺序投递。 */
  const flushEarlyFrames = (family, topic) => {
    const queue = earlyFrames.get(family);
    if (!queue?.length) return;
    const rest = [];
    const deliverable = [];
    for (const item of queue) {
      if (item.topic === topic) deliverable.push(item);
      else rest.push(item);
    }
    earlyFrames.set(family, rest);
    if (!rest.length) earlyFrames.delete(family);
    if (deliverable.length) {
      setTimeout(() => {
        const familySinks = sinks.get(family);
        if (!familySinks?.size) return;
        for (const item of deliverable) {
          for (const entry of familySinks.values()) {
            try { entry.sink(item.wire); } catch (error) { log(`早帧 sink 失败: ${error?.message}`); }
          }
        }
      }, 0);
    }
  };

  /** 摘除 owner 在条目上的引用（含首订在途的登记）。引用归零则同步作废条目并放帧源，
   *  返回该条目（调用方负责向上游退订）；仍有其他消费者、条目已被替换或首订仍在途时返回 null。
   *  记账同步完成——页面断开后紧接着的重连订阅，不会撞上已死页面残留的引用。 */
  const releaseOwnerFromSub = (sub, ownerId) => {
    debug(`release family=${sub.family} topic=${sub.topic} owner=${ownerId} refsBefore=${[...sub.refs].join(',')}`);
    sub.refs.delete(ownerId);
    sub.joining.delete(ownerId);
    if (sub.refs.size > 0 || subs.get(keyOf(sub.family, sub.topic)) !== sub) return null;
    subs.delete(keyOf(sub.family, sub.topic));
    detachFrameSource(sub);
    return sub.upstreamSubscriptionId == null ? null : sub;
  };

  const unsubscribeUpstream = async sub => {
    try {
      await agentChannel().call(FAMILIES[sub.family].unsubscribe, [{
        topic: sub.topic, subscriptionId: sub.upstreamSubscriptionId,
      }]);
    } catch (error) { log(`上游退订失败（换代时随连接清理）: ${error?.message}`); }
  };

  /** 退订：只减该 owner 的引用；归零才向上游退订并释放帧源。 */
  const unsubscribeImpl = async (family, params, ownerId) => {
    // 页面可能带 subscriptionId（共享 id）；也可由 owner+family 反查（页面退订参数不含 topic）。
    let target = null;
    if (params?.subscriptionId) {
      for (const sub of subs.values()) {
        if (sub.family === family && sub.upstreamSubscriptionId === params.subscriptionId && sub.refs.has(ownerId)) { target = sub; break; }
      }
    } else {
      for (const sub of subs.values()) if (sub.family === family && sub.refs.has(ownerId)) { target = sub; break; }
    }
    if (!target) return; // 幂等：未知/已退订（官方 scope 同语义）
    if (releaseOwnerFromSub(target, ownerId)) await unsubscribeUpstream(target);
  };

  /** 页面断开清理：摘除该 owner 的全部订阅引用（含首订在途的登记）；归零的条目向上游退订。 */
  const dropClient = async ownerId => {
    const released = [];
    for (const sub of [...subs.values()]) {
      if (!sub.refs.has(ownerId) && !sub.joining.has(ownerId)) continue;
      if (releaseOwnerFromSub(sub, ownerId)) released.push(sub);
    }
    debug(`dropClient owner=${ownerId} released=${released.map(sub => `${sub.family}:${sub.upstreamSubscriptionId}`).join(',')} remaining=${[...subs.values()].map(sub => `${sub.family}:${sub.upstreamSubscriptionId}[${[...sub.refs].join(',')}]`).join(' ')}`);
    for (const sub of released) await unsubscribeUpstream(sub);
  };

  /** 重同步：页面带自己的 subscriptionId（== 共享上游 id），base 不透传——
   *  共享订阅的增量恢复会重放旧区间给所有消费者；统一强制快照。
   *  失败如实抛出：官方 store 靠 fault.subscription.notOwned 触发重新订阅自愈。 */
  const resyncImpl = async (family, params, ownerId) => {
    const target = params?.subscriptionId
      ? [...subs.values()].find(sub => sub.family === family && sub.upstreamSubscriptionId === params.subscriptionId && sub.refs.has(ownerId))
      : null;
    if (!target) throw notOwnedError();
    await scheduleSharedSnapshot(target);
    return { ack: target.snapshotAck?.subscriptionId === target.upstreamSubscriptionId
      ? target.snapshotAck
      : { subscriptionId: target.upstreamSubscriptionId, mode: 'snapshot', logEpoch: '' } };
  };

  // ---- R29-1：等待引擎的会话订阅观察者（内部消费者；方法见返回对象 conversationFeed/onRuntimeExit） ----
  // 上游换代计数：resetForGeneration 后全部 feed 的订阅作废，按代失配进入恢复。
  let generation = 0;
  // 运行时退出事件：每条上游连接一条 listen（引用计数），handler 按 payload.workspaceKey 自过滤。
  const runtimeExitHandlers = new Set();
  let runtimeExitDisposable = null;
  const ensureRuntimeExitSource = () => {
    if (runtimeExitDisposable || disposed) return;
    try {
      const subscribe = agentChannel().listen('onAgentRuntimeExited', {});
      const register = typeof subscribe === 'function' ? subscribe
        : (typeof subscribe?.event === 'function' ? subscribe.event : null);
      runtimeExitDisposable = typeof register === 'function' ? register(payload => {
        for (const handler of runtimeExitHandlers) {
          try { handler(payload); } catch (error) { log(`runtime-exit handler 失败: ${error?.message}`); }
        }
      }) : null;
    } catch (error) {
      runtimeExitDisposable = null; // 上游未连上：下一个订阅成功 / handler 注册时重试
      log(`runtime-exit 监听建立失败（订阅成功时重挂）: ${error?.message}`);
    }
  };
  const releaseRuntimeExitSource = () => {
    if (runtimeExitHandlers.size > 0) return;
    try { runtimeExitDisposable?.dispose?.(); } catch { /* 已断开 */ }
    runtimeExitDisposable = null;
  };

  // sessionId -> 共享投影状态（同会话多句柄合流；跨目标不共享——每目标一个 broker）
  const feeds = new Map();
  const wakeFeedIfWaiting = feed => { for (const resolve of [...feed.waiters]) resolve(); feed.waiters.clear(); };

  /** R29-1：会话订阅观察者工厂 + 运行时退出事件订阅（等待引擎的内部消费者面）。 */
  const feedApi = {
    /**
     * 会话订阅观察者：轻量权威投影 + 事件唤醒。与页面/Codex 数据层共享同一条上游托管订阅
     * （观察者是一个 wait: owner，引用计数到零才向上游退订），静默活任务期间零 hub→桌面读取。
     * 投影规则（官方语义）：snapshot 权威替换；deltas 里 state.updated 的 patch 顶层字段整体替换；
     * row 级增量只推进活跃信号；其余 op（turn.* / userInput.* 等事件流）标记投影待复核——
     * 门控在投影待复核时回落一次权威读取，绝不拿不完整投影冒充终态判据。
     * workspacePath 缺失时经 resolveWorkspacePath 解析（DEF-006b：帧源 listen 参数必须带工作区，
     * 否则桌面不推帧）；解析/订阅失败按有界退避重试（1s→10s），调用方经 healthy() 观测；
     * 上游换代（resetForGeneration）后同样按代失配自动重建。
     */
    conversationFeed(sessionId, { workspacePath = null, resolveWorkspacePath = null } = {}) {
      if (!sessionId || typeof sessionId !== 'string') {
        throw Object.assign(new Error('conversationFeed 需要 sessionId'), { code: 'invalid-arguments' });
      }
      let feed = feeds.get(sessionId);
      if (!feed) {
        feed = {
          sessionId,
          refs: 0,
          raw: null,               // 合并投影（快照 + state.updated patch）
          rawFresh: false,         // 投影可作权威判定（最后一次权威写入后未混入未知 op）
          revision: null,
          frames: 0,
          lastFrameAt: 0,
          establishedAt: now(),    // 订阅建立时刻：从未收帧时 silentFor() 从这里算起
          lastRuntimeExit: null,   // {workspaceKey, exitCode, signal, cause, exitedAt}
          preExitRaw: null,        // R31-1：退出前最后一份权威投影（退出事件到达时 rawFresh 才留底；下一次退出覆盖）
          pendingRebuild: false,   // R30-2：运行时换代——旧运行时上的订阅不再推帧，待重建（重发 subscribe）
          gen: generation,
          subState: 'connecting',  // connecting | live | recovering
          workspacePath,
          waiters: new Set(),
          retryTimer: null,
          retryCount: 0,
          lease: null,             // {ownerId, sinkId}——整个观察者一条上游订阅
          subscribing: null,       // 在途订阅（并发 refresh 串行化，防双租约）
          wantsRuntimeExit: false,
        };
        feeds.set(sessionId, feed);
      }
      const wakeAll = () => { for (const resolve of [...feed.waiters]) resolve(); feed.waiters.clear(); };
      // 只有仍代表当前订阅条目的句柄才算活：条目被清除、换代或句柄释放后投影一律失权。
      const liveEntry = () => !handleDisposed && !disposed && feeds.get(sessionId) === feed;
      // 权威读取与投影矛盾（或权威读不到会话）时按 R30-2 的重建路径作废旧订阅：
      // 投影立即失权、subState 转 recovering、标记待重建，唤醒挂等者回落权威读取。
      const markRecovering = reason => {
        feed.rawFresh = false;
        feed.pendingRebuild = true;
        if (feed.subState === 'live') feed.subState = 'recovering';
        feed.lastInvalidation = { reason: reason ?? 'invalidate', at: now() };
        wakeAll();
      };
      const applyFrame = wire => {
        if (wire?.topic !== `conversation/${sessionId}`) return;
        feed.lastFrameAt = now();
        feed.frames += 1;
        const payload = wire?.frame?.payload;
        if (payload?.kind === 'snapshot' && payload.snapshot && typeof payload.snapshot === 'object') {
          feed.raw = { ...payload.snapshot };
          feed.rawFresh = true;
          feed.revision = payload.snapshot.revision ?? payload.revision ?? feed.revision;
        } else if (payload?.kind === 'deltas' && Array.isArray(payload.deltas)) {
          let authoritative = feed.rawFresh;
          for (const delta of payload.deltas) {
            if (delta?.op === 'state.updated' && delta.patch && typeof delta.patch === 'object') {
              feed.raw = { ...(feed.raw ?? {}), ...delta.patch }; // 顶层字段整体替换，不深合并
              feed.revision = delta.patch.revision ?? feed.revision;
              authoritative = true;
            } else if (typeof delta?.op === 'string' && delta.op.startsWith('row.')) {
              // 行级增量：不动权威字段，也不污染权威新鲜度
            } else {
              authoritative = false; // 未知 op（turn.* / userInput.* 等事件流）：投影可能已过时
            }
          }
          feed.rawFresh = authoritative;
        } else if (payload) {
          feed.rawFresh = false;
        }
        wakeAll();
      };
      const onRuntimeExitPayload = payload => {
        if (payload?.workspaceKey && feed.workspacePath && payload.workspaceKey !== feed.workspacePath) return;
        feed.lastRuntimeExit = {
          workspaceKey: payload?.workspaceKey ?? null,
          exitCode: payload?.exitCode ?? null, signal: payload?.signal ?? null,
          cause: payload?.cause ?? null, exitedAt: payload?.exitedAt ?? now(),
        };
        // R31-1：退出前最后一份权威投影留底——在途与否只认退出前的观察；重启后的运行时已经
        // 丢掉工作列表，不能据此认为「没有在途工作」。只在投影此刻权威（rawFresh）时留底：
        // 混入了未建模增量的投影不作为判定依据。重订后的新快照不清除它（新运行时的投影经
        // raw/rawFresh 提供，留底只对这一次退出负责，下一次退出覆盖）。
        feed.preExitRaw = feed.rawFresh && feed.raw && typeof feed.raw === 'object' ? feed.raw : null;
        // R30-2：运行时换代。桌面口径：订阅方收到重启事件必须重发 subscribe——旧运行时上的
        // 订阅不再推帧。标记待重建：投影立即失权（rawFresh=false，旧快照不再冒充权威），
        // subState 转 recovering（healthy() 为假，调用方回落权威读取）；重建在 refresh/
        // buildLease 里先释放旧租约再按有界退避重订（绑定新运行时）。
        if (feed.subState === 'live') feed.subState = 'recovering';
        feed.rawFresh = false;
        feed.pendingRebuild = true;
        wakeAll();
      };
      const buildLease = async () => {
        // R30-2：待重建时先释放旧租约。旧上游订阅绑定的是已退出的运行时；带着旧订阅走
        // joinShared 只会复用死条目、永远等不到新帧。先释放（引用归零同步删条目、退订在途）
        // 再重订——退订与重订在同一上游连接上按序到达，重订出的订阅绑定新运行时。
        if (feed.pendingRebuild) { feed.pendingRebuild = false; releaseLease(); }
        let wsPath = feed.workspacePath;
        if (!wsPath && typeof resolveWorkspacePath === 'function') {
          wsPath = await resolveWorkspacePath();
          if (wsPath) feed.workspacePath = wsPath;
        }
        if (!wsPath) throw Object.assign(new Error('feed 缺少 workspacePath（帧源无法路由）'), { code: 'feed-no-workspace' });
        const ownerId = `wait:${randomUUID()}`;
        const sinkId = randomUUID();
        let familySinks = sinks.get('conversation');
        if (!familySinks) { familySinks = new Map(); sinks.set('conversation', familySinks); }
        familySinks.set(sinkId, { ownerId, sink: applyFrame });
        try {
          await subscribeImpl('conversation', { sessionId, workspacePath: wsPath }, ownerId, { workspacePath: wsPath });
        } catch (error) {
          familySinks?.delete(sinkId);
          throw error;
        }
        if (runtimeExitHandlers.size > 0) ensureRuntimeExitSource();
        return { ownerId, sinkId };
      };
      const releaseLease = () => {
        const lease = feed.lease;
        feed.lease = null;
        if (!lease) return;
        sinks.get('conversation')?.delete(lease.sinkId);
        void dropClient(lease.ownerId).catch(() => {});
      };
      const scheduleRetry = () => {
        if (feed.retryTimer || disposed || feed.refs <= 0) return;
        const delay = Math.min(1000 * 2 ** Math.min(feed.retryCount, 4), 10_000);
        feed.retryCount = Math.min(feed.retryCount + 1, 4);
        feed.retryTimer = setTimeout(() => {
          feed.retryTimer = null;
          if (feed.refs > 0 && !disposed) void handle.refresh();
        }, delay);
        feed.retryTimer.unref?.();
      };
      const refresh = async () => {
        if (disposed || feed.refs <= 0) return;
        // 条目被清除（换代/退订）后重新登记，否则 healthy() 永远为假。
        if (feeds.get(sessionId) !== feed) feeds.set(sessionId, feed);
        feed.gen = generation;
        // R30-2：待重建的 feed 不走「健康」捷径——必须走一遍 buildLease（先释放旧租约再重订）。
        // 重建失败经 catch 的 scheduleRetry 有界退避（1s→10s）；恢复窗由调用方（等待引擎的
        // feedRecoveryMaxMs）把守，超窗如实返回 unknown/state-unconfirmed。
        if (feed.subState === 'live' && feed.gen === generation && !feed.pendingRebuild) return;
        if (!feed.subscribing) {
          feed.subscribing = buildLease()
            .then(lease => {
              feed.lease = lease;
              feed.subState = 'live';
              feed.establishedAt = now(); // 重建后无帧时静默计时从新订阅算起
              feed.retryCount = 0;
              feed.subscribing = null;
              if (feed.wantsRuntimeExit) {
                runtimeExitHandlers.add(onRuntimeExitPayload);
                ensureRuntimeExitSource();
              }
              wakeAll();
            })
            .catch(error => {
              feed.subscribing = null;
              feed.rawFresh = false;
              feed.subState = 'recovering';
              // 上游已不认这条订阅 id：旧租约失效，必须重订而不是复用死条目。
              if (isNotOwnedError(error)) markRecovering('not-owned');
              wakeAll();
              scheduleRetry();
            });
        }
        await feed.subscribing;
      };
      // R30-1：句柄级失效标记。dispose 只减 feed 引用（feed 可能仍被其他句柄共用），但本句柄
      // 此后不得再冒充健康——R30 缺陷里 dispose 后 subState 仍是 live、healthy() 仍真，
      // 等待引擎拿着冻结投影挂等到底。失效语义：healthy()=false、rawState()=null、
      // viewFresh()=false（feedViewOf 因此返回 null）、waitForChange() 立即返回。
      let handleDisposed = false;
      const handle = {
        rawState: () => (liveEntry() && feed.subState === 'live' && !feed.pendingRebuild ? feed.raw : null),
        viewFresh: () => liveEntry() && feed.subState === 'live' && !feed.pendingRebuild && feed.rawFresh,
        healthy: () => {
          if (!liveEntry()) return false;
          // R30-2：待重建（运行时换代）不算健康——投影是旧运行时的残影，调用方回落权威读取，
          // 同时借 healthy() 的自动恢复触发 refresh（有界退避重订）。
          const live = !feed.pendingRebuild && feed.subState === 'live' && feed.gen === generation;
          if (!live && feed.refs > 0 && !feed.retryTimer) void refresh();
          return live;
        },
        status: () => ({ subState: liveEntry() ? feed.subState : 'recovering',
          generation: feed.gen, brokerGeneration: generation,
          frames: feed.frames, lastFrameAt: feed.lastFrameAt, revision: feed.revision,
          workspacePath: feed.workspacePath, refs: feed.refs, disposed: handleDisposed,
          pendingRebuild: feed.pendingRebuild, lastInvalidation: feed.lastInvalidation ?? null }),
        // 距上一帧的毫秒数：从未收帧时从订阅建立算起；与 direct feed 同契约，供等待引擎的
        // 静默探测共用同一条规则（feed 在线但长时间无帧 → 一次权威读取）。
        silentFor: () => (liveEntry() ? Math.max(0, now() - (feed.lastFrameAt || feed.establishedAt || now())) : 0),
        // 等待引擎在权威读取与投影矛盾时调用：作废旧订阅并走 R30-2 重建路径。
        invalidate: reason => {
          if (!liveEntry()) return;
          markRecovering(reason);
          void refresh();
        },
        lastRuntimeExit: () => (handleDisposed ? null : feed.lastRuntimeExit),
        /** R31-1：最近一次运行时退出之前的权威投影留底（快照同形状；无留底为 null）。 */
        preExitState: () => (handleDisposed || disposed ? null : feed.preExitRaw),
        waitForChange: ({ signal = null, timeoutMs = 30_000 } = {}) => {
          if (handleDisposed) return Promise.resolve(); // 已失效：立即返回，不悬挂到超时
          return new Promise(resolve => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              signal?.removeEventListener('abort', finish);
              feed.waiters.delete(resolve);
              resolve();
            };
            const timer = setTimeout(finish, Math.max(0, Math.min(Number(timeoutMs) > 0 ? timeoutMs : 30_000, 120_000)));
            feed.waiters.add(resolve);
            signal?.addEventListener('abort', finish, { once: true });
          });
        },
        /** 注册运行时退出唤醒（workspaceKey 过滤在本观察者内做）。 */
        observeRuntimeExit() {
          if (handleDisposed) return;
          feed.wantsRuntimeExit = true;
          runtimeExitHandlers.add(onRuntimeExitPayload);
          ensureRuntimeExitSource();
        },
        /** 建立/重建共享订阅（幂等）；healthy() 在失配时也会自动触发。 */
        refresh: async (...args) => {
          if (handleDisposed) return;
          return refresh(...args);
        },
        dispose() {
          if (handleDisposed) return; // 幂等：重复 dispose 不再减引用
          handleDisposed = true;
          feed.wantsRuntimeExit = false;
          runtimeExitHandlers.delete(onRuntimeExitPayload);
          wakeAll();
          feed.refs -= 1;
          if (feed.refs <= 0) {
            feed.refs = 0;
            if (feed.retryTimer) { clearTimeout(feed.retryTimer); feed.retryTimer = null; }
            feeds.delete(sessionId);
            releaseLease();
            releaseRuntimeExitSource();
          }
        },
      };
      feed.refs += 1;
      void refresh();
      return handle;
    },

    /** R29-1：运行时退出事件订阅（broker 级引用计数，每条上游连接一条 listen）。
     *  返回 Event 风格 disposable；上游换代后由下一次订阅成功重挂。 */
    onRuntimeExit(handler) {
      if (typeof handler !== 'function') return () => {};
      runtimeExitHandlers.add(handler);
      ensureRuntimeExitSource();
      return () => {
        runtimeExitHandlers.delete(handler);
        releaseRuntimeExitSource();
      };
    },
  };

  // ---- 对外接口 ----

  return {
    ...feedApi,
    /**
     * 包装上游 zcode-agent 通道（upstream.mjs environment.services 使用；
     * Codex 数据层/nativeRequest 全部经此）。只拦截命令与订阅面，listen 全部透传
     * （Codex 数据层需要原始上游帧，帧内 subscriptionId 与其 ack 一致）。
     * ownerId：该通道上的订阅归属（OBS-04）——数据层每层一个 owner（引用计数按层隔离），
     * 不传时为 'codex'（nativeRequest 等不经数据层的直接订阅）。
     */
    wrappedAgentChannel(ownerId = 'codex') {
      return {
        call: async (command, wireArgs, token) => {
          if (disposed) throw new Error('broker disposed');
          // toService 约定：wireArgs = 参数数组（fromService 侧 apply 展开）。
          const arg0 = Array.isArray(wireArgs) ? wireArgs[0] : wireArgs;
          const subscribeFamily = SUBSCRIBE_METHODS.get(command);
          const unsubscribeFamily = UNSUBSCRIBE_METHODS.get(command);
          const resyncFamily = RESYNC_METHODS.get(command);
          if (subscribeFamily) {
            const { ack } = await subscribeImpl(subscribeFamily, arg0 ?? {}, ownerId);
            return { ack };
          }
          if (unsubscribeFamily) return unsubscribeImpl(unsubscribeFamily, arg0 ?? {}, ownerId);
          if (resyncFamily) {
            // 与页面同一语义：共享订阅的恢复统一强制快照——增量恢复会把旧区间 delta 重放给
            // 同一订阅的所有消费者（页面）；快照对官方 store 是权威替换语义，永远安全。
            return resyncImpl(resyncFamily, arg0 ?? {}, ownerId);
          }
          if (command === 'sendConversationCommandV4') {
            // 调用方（Codex 数据层/nativeRequest）本身已在统一队列的临界区内
            //（server 的 callFor→upstream.call→drain 槽）——这里直接提交，
            // 不再二次入队（DEF-011 同型重入；提交走 submit 的同一登记/回执语义，仅跳过 enqueue）
            return submitDirect(arg0, token);
          }
          if (command === 'queryConversationCommandsV4') {
            if (arg0?.clock) return agentChannel().call(command, wireArgs, token); // 纯时钟探测走桌面
            const results = (arg0?.commands ?? []).map(item => {
              const entry = item?.commandId ? ledger.get(item.commandId) : null;
              return {
                key: { sessionId: item?.sessionId ?? null, commandId: item?.commandId ?? '' },
                result: entry?.ack ?? 'unknown',
              };
            });
            return { results };
          }
          if (command === 'setConnectionFlowStateV4') {
            // 上游 terminal-client 拒绝 flowState；本地消纳（直连调用方不依赖它）。
            return {};
          }
          return agentChannel().call(command, wireArgs, token); // 其余方法 wire 形状透传
        },
        listen: (event, arg) => agentChannel().listen(event, arg),
      };
    },

    // ---- 观察快照（DEV-07，只读；不含令牌/正文） ----
    observeSubscriptions() {
      return [...subs.values()].map(sub => ({
        family: sub.family,
        topic: sub.topic,
        upstreamSubscriptionId: sub.upstreamSubscriptionId,
        refs: [...sub.refs],
        pendingResync: sub.resyncChain && typeof sub.resyncChain.then === 'function' ? 'maybe-inflight' : 'idle',
      }));
    },
    observeFlows() {
      return [...ownerFlows.entries()].map(([owner, state]) => ({ owner, state }));
    },
    observeLedgerStats() {
      let settled = 0;
      let pending = 0;
      for (const entry of ledger.values()) entry.ack ? settled += 1 : pending += 1;
      return { size: ledger.size, settled, pending };
    },

    /** 页面侧订阅（gateway zcode-agent 通道 handler）。 */
    subscribe: (family, params, ownerId, workspaceRef) => subscribeImpl(family, params, ownerId, workspaceRef),
    unsubscribe: (family, params, ownerId) => unsubscribeImpl(family, params, ownerId),
    resync: (family, params, ownerId) => resyncImpl(family, params, ownerId),
    /** 页面断开清理（gateway dispose 调用）：摘除该 owner 的全部订阅引用，归零才向上游退订。 */
    dropClient,

    /**
     * 页面帧事件（gateway listen handler）：注册 sink，fanout 原始 wire 帧。
     * 返回 Event 风格订阅函数（listener => disposable），签名与 IChannel.listen 一致。
     */
    pageFrameListener(family, ownerId) {
      return listener => {
        const sinkId = randomUUID();
        let familySinks = sinks.get(family);
        if (!familySinks) { familySinks = new Map(); sinks.set(family, familySinks); }
        familySinks.set(sinkId, { ownerId, sink: wire => listener(wire) });
        ensureFrameSource(family);
        return {
          dispose: () => {
            familySinks?.delete(sinkId);
            if (!familySinks?.size) sinks.delete(family);
            releaseFrameSource(family);
          },
        };
      };
    },

    /** 页面命令：重写 clientId → 统一队列（DEV-08/10）→ 上游（数组 wire 形状）→ 台账。 */
    async sendCommand(args) {
      return submitCommand(args);
    },

    /** 本地对账查询；clock 探测返回 null（调用方转上游）。 */
    queryCommands(args) {
      if (args?.clock) return null;
      const results = (args?.commands ?? []).map(item => {
        const entry = item?.commandId ? ledger.get(item.commandId) : null;
        return {
          key: { sessionId: item?.sessionId ?? null, commandId: item?.commandId ?? '' },
          result: entry?.ack ?? 'unknown',
        };
      });
      return { results };
    },

    /** R29-0：桌面命令台账直查（clock 探测形态，绕过 RPC 层 queryConversationCommandsV4 的
     *  本地台账拦截直达桌面；桌面实现见 app.asar——带 clock 的查询不经 workspace 绑定校验
     *  直达底层台账）。hub 本地台账只记自己收到的回执，回执在传输层丢失时桌面记录是唯一
     *  权威。查询失败返回 null（调用方按「未知」处理，回落桌面队列/历史核对）。 */
    async desktopCommandStatus(args) {
      try {
        return await agentChannel().call('queryConversationCommandsV4',
          [{ workspacePath: args?.workspacePath ?? null, commands: args?.commands ?? [], clock: { sentAt: Date.now() } }]);
      } catch { return null; }
    },

    /** 页面 flowState 终结：记录 per-connection 状态，gateway 据此门控下行队列；
     *  绝不透传上游（terminal-client 固定拒绝）。 */
    flowState(params) {
      if (!params?.connectionId) return {};
      if (params.state === 'saturated' || params.state === 'drained') ownerFlows.set(params.connectionId, params.state);
      else if (params.state === 'closed') ownerFlows.delete(params.connectionId);
      return {};
    },

    flowOf: connectionId => ownerFlows.get(connectionId) ?? 'drained',

    upstreamHello,

    /** 上游换代清理：全部托管订阅与 flow 状态作废（它们挂在已死的上游订阅上）。 */
    resetForGeneration() {
      subs.clear();
      for (const source of frameSources.values()) {
        try { source.disposable?.dispose?.(); } catch { /* 已断开 */ }
      }
      frameSources.clear();
      familyListenArgs.clear();
      earlyFrames.clear();
      earlyFramesBytes = 0;
      ownerFlows.clear();
      helloPromise = null;
      // R29-1：等待观察者的订阅同代作废——代失配让 healthy() 转假，各观察者按自身退避重建；
      // 运行时退出 listen 随旧连接死亡，下一次订阅成功重挂。
      generation += 1;
      runtimeExitDisposable = null;
      for (const feed of feeds.values()) {
        feed.subState = 'recovering';
        feed.gen = generation;
        wakeFeedIfWaiting(feed);
      }
      // 台账保留：commandId 对账跨换代有效（INV-06：回执不明先对账，不盲目重发）。
    },

    // R28-A：hub 队列受理/派发时登记同一 commandId 的对账结果（页面 queryConversationCommandsV4 可见）
    recordCommand: (commandId, sessionId, ack, sourceClientId = null) =>
      recordCommand(commandId, sessionId, ack, sourceClientId),

    stats() {
      return {
        subs: [...subs.values()].map(sub => ({
          family: sub.family, topic: sub.topic,
          subscriptionId: sub.upstreamSubscriptionId?.slice(0, 8),
          refs: sub.refs.size,
        })),
        sinks: Object.fromEntries([...sinks.entries()].map(([family, map]) => [family, map.size])),
        ledger: ledger.size,
        flows: Object.fromEntries(ownerFlows),
      };
    },

    dispose() {
      disposed = true;
      this.resetForGeneration();
    },
  };
}
