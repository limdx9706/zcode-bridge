// 桥接网关 v2（FIX-01/02/06/07/08/10/15，关闭 REV-01/02/03/04/08）：
// 页面 ↔ [downstream acknowledged adapter + ChannelServer(deferInit)] ↔ broker/lease ↔ 上游 ChannelClient ↔ 桌面。
//
// 与 v1 的关键差异：
//   REV-02  连接有效性只看 upstream lease（lease.valid），绝不读 ChannelClient.connected
//           （官方 ChannelClient 没有该属性，v1 的检查让真实链路恒拒绝）。
//   REV-03  ChannelServer 以 deferInit 构造：构造即发 Initialize（v1）与官方页面
//           "先收 workspace-bridge-ready 再建 ChannelClient" 的时序相反。v2 先 ready 后
//           activate()（server.ready()），Initialize 只在页面接收路径建立后发出。
//   REV-04  V4 身份在网关终结：hello/initialize 不透传（页面 clientId 在本地绑定，
//           命令 envelope.clientId 重写为上游绑定值），订阅经 broker 合并托管。
//   REV-05  通道调用经统一调度入口 schedule（与 Codex 同一优先级队列）。
//   REV-08  白名单带方法级收口：gen-ui 只读 listState、highspeed-card 五方法、
//           mcp-sync 四方法（windowHostAttachmentRpcPolicy.ts:93-99/185-213）。
import { randomUUID } from 'node:crypto';
import {
  createAcknowledgedWebRemoteControlRelayProtocol,
  ChannelServer,
  ServiceChannels,
} from '../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';

const log = (...parts) => process.stderr.write(`[gateway] ${parts.join(' ')}\n`);

// 页面 bridge-degraded 只接受官方枚举（shared/src/validation.ts:524）。adapter 的
// remote.rpcFrame.* 细粒度码留在日志里，发给页面的原因在这一点收口。
const INVALIDATION_REASONS = new Set([
  'rpc-transport-fault', 'rpc-frame-gap', 'buffer-overflow', 'buffer-timeout',
  'source-session-replaced', 'terminal-owner-ended',
]);
export function mapInvalidationReason(code) {
  if (INVALIDATION_REASONS.has(code)) return code;
  const text = String(code ?? '');
  if (/replayBufferExceeded|envelopeTooLarge|buffer/i.test(text)) return 'buffer-overflow';
  if (/deliveryFailed|timeout|deadline/i.test(text)) return 'buffer-timeout';
  if (/gap|futureAck|sequence/i.test(text)) return 'rpc-frame-gap';
  return 'rpc-transport-fault';
}

// ---------- 白名单（通道级 + 方法级，fail-closed） ----------
// 通道集合 = 官方 WEB_REMOTE_REPLAYABLE_ALLOWED_CHANNELS（windowHostAttachmentRpcPolicy.ts:21-78）。
const MOBILE_ALLOWED_CHANNELS = new Set([
  ServiceChannels.File, ServiceChannels.MediaPreview, ServiceChannels.System, ServiceChannels.Terminal,
  ServiceChannels.Git, ServiceChannels.GitCheckpoint, ServiceChannels.Setting, ServiceChannels.OnboardingRecord,
  ServiceChannels.Credential, ServiceChannels.CuaPermission, ServiceChannels.CuaPipSession, ServiceChannels.Broadcast,
  ServiceChannels.ZCodeTask, ServiceChannels.WindowController, ServiceChannels.ZCodeAgent, ServiceChannels.ZCodeSession,
  ServiceChannels.Project, ServiceChannels.TaskGroups, ServiceChannels.RemoteProjects, ServiceChannels.WindowProject,
  ServiceChannels.WindowRemoteProjects, ServiceChannels.WindowProjectChanges, ServiceChannels.ConversationShare,
  ServiceChannels.FileWatcher, ServiceChannels.OAuth, ServiceChannels.ProviderSettings, ServiceChannels.ModelSelection,
  ServiceChannels.SourceServerWorkspace, ServiceChannels.UsageStats, ServiceChannels.CodingPlanSubscription,
  ServiceChannels.ClientScenes, ServiceChannels.ClientConfig, ServiceChannels.Skills, ServiceChannels.McpSync,
  ServiceChannels.Plugins, ServiceChannels.PluginManagement, ServiceChannels.Subagents, ServiceChannels.Commands,
  ServiceChannels.Hooks, ServiceChannels.Memory, ServiceChannels.OutputStyle, ServiceChannels.SettingsSync,
  ServiceChannels.Bots, ServiceChannels.Feedback, ServiceChannels.PromptAttachmentTransfer, ServiceChannels.OffPeakTask,
  // 按方法补发的两条（REV-08）：官方在同文件对 web-remote-replayable attachment 追加注册。
  'gen-ui',            // IGenUiService.channelName（gen-ui/contract.ts:27）——只读 listState
  ServiceChannels.HighspeedCard, // highspeed-card —— 本地 attachment 五个受限方法
]);

// 方法级收口（官方 scope 函数逐字对齐；未列出的方法一律 feature_disabled，不是静默放行）。
const METHOD_ALLOW = new Map([
  // scopeGenUi：SessionPane 发送前 listState 只读上下文（windowHostAttachmentRpcPolicy.ts:206-213）
  ['gen-ui', new Set(['listState'])],
  // 本地 Highspeed：读卡/调档入口（:185-195）
  [ServiceChannels.HighspeedCard, new Set(['getSnapshot', 'prepareTurn', 'invalidateCard', 'getCurrentOwnerKey', 'healthy'])],
  // McpSync：手机设置页在用的配置方法（:93-99）
  [ServiceChannels.McpSync, new Set(['loadMcpFromUserDirectory', 'saveMcpToUserDirectory', 'listWorkspaceMcpServerStatuses', 'setWorkspaceMcpTrust'])],
]);

// 官方 V4 conversation 订阅 family ↔ 通道命令名（与 broker 共用一套事实）。
const FAMILY_BY_COMMAND = new Map([
  ['subscribeConversationV4', 'conversation'],
  ['subscribeSessionsIndexV4', 'sessions-index'],
  ['subscribeWorkspaceConfigV4', 'workspace-config'],
  ['unsubscribeConversationV4', 'conversation'],
  ['unsubscribeSessionsIndexV4', 'sessions-index'],
  ['unsubscribeWorkspaceConfigV4', 'workspace-config'],
  ['resyncConversationV4', 'conversation'],
  ['resyncSessionsIndexV4', 'sessions-index'],
  ['resyncWorkspaceConfigV4', 'workspace-config'],
]);

const featureDisabledError = method => {
  const error = new Error(`feature_disabled: ${method} is not exposed to mobile`);
  error.kind = 'feature_disabled';
  error.name = 'FeatureDisabled';
  return error;
};

/**
 * 创建一个页面桥会话。
 * params:
 *   getLease():  当前上游 lease（upstream.acquire()）；lease.valid 失真即按断线处理
 *   session:     ws2 会话（push(payload) 下发；measureDataFrame(payload) 计量最终序列化）
 *   target:      {workspacePath, taskId?} 桥绑定目标
 *   broker:      订阅 broker（hub 进程级单例）
 *   schedule(task, { label }): 统一调度入口（页面 RPC 以并发形态入队——见 upstream.mjs 文件头；默认直接执行）
 *   generation / recoveryId / bridgeSessionId: 桥身份三元组（与页面适配器严格一致）
 *   notifyDegraded(fault): 失效通知统一交给服务闩锁；正常切换/关页只清理不通知。
 * 返回 {bridgeSessionId, bridge, acceptPayload, activate, degraded, dispose}
 */
export function createBridgeGateway({
  getLease,
  session,
  target,
  broker,
  // R28-A：由页面目标注入的 Hub 队列面；未注入（旧调用方/无 hub）时按原样走桌面，不静默改路由
  hubQueue = null,
  schedule = async (task, _meta) => task(),
  generation = 1,
  recoveryId = 'rec-' + randomUUID(),
  bridgeSessionId = randomUUID(),
  notifyDegraded = null,
}) {
  if (typeof getLease !== 'function') throw new Error('gateway 需要 getLease');
  if (!broker) throw new Error('gateway 需要 broker');

  let disposed = false;
  let degraded = false;
  let readyAnnounced = false; // 官方同款闸门：webRemoteControlManager.ts:1289 sendFrame 在 ready 前返回 false
  let downstreamClientId = null; // 页面 V4 身份：hello 后 initialize 绑定，clientChanged 即拒绝
  // 订阅 owner / flow 身份：取完整 bridgeSessionId（每次开桥唯一）。截短成 "bridge-"+1 位十六进制
  // 只有 16 种取值，两个页面会撞成同一 owner——引用计数被合并，一方断开即退订另一方的订阅。
  const pageConnectionId = `page-${bridgeSessionId}`;

  // 计量与最终发送用同一序列化形状（REV-07 尾）：ws2 服务端出站帧 = {type:'data', payload, server_ts}。
  const measureFrameBytes = payload => (typeof session.measureDataFrame === 'function'
    ? session.measureDataFrame(payload)
    : Buffer.byteLength(JSON.stringify({ type: 'data', payload, server_ts: 1700000000 })));

  const adapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId,
    bridgeGeneration: generation,
    recoveryId,
    measureFrameBytes,
    sendFrame: payload => {
      // 官方桌面同款闸门（webRemoteControlManager.ts:1289-1296）：workspace-bridge-ready
      // 交付之前出站帧一律返回 false——acknowledged adapter 把帧保留在自己的重放缓冲里，
      // activate() 开闸后 flushPendingFrames() 按序重放。这保证页面在拿到 ready、建好
      // adapter/ChannelClient 之后才会收到 Initialize 及任何后续帧（REV-03）。
      if (disposed || !readyAnnounced || session.tornDown) return false;
      return session.push(payload);
    },
  });
  adapter.onDegraded(fault => {
    degraded = true;
    const reason = mapInvalidationReason(fault?.reasonCode);
    log(`bridge ${bridgeSessionId.slice(0, 8)} degraded: ${fault?.reasonCode} -> ${reason}`);
    // 只通知服务闩锁；页面侧 adapter 已由同一 fault 终结，不再直接推一条重复失效。
    try { notifyDegraded?.({ bridgeSessionId, generation, recoveryId, reason }); }
    catch (error) { log(`degraded 通知失败: ${error?.message}`); }
  });

  // 终结桥：notify=true 才推页面失效（上游换代/协议故障）；正常切换与关页只清理。
  // 定义在队列门控之前，超限路径不再调用未定义的 dispose。
  function disposeBridge(reason = 'terminal-owner-ended', { notify = false } = {}) {
    if (disposed) return;
    disposed = true;
    if (notify) {
      const pageReason = mapInvalidationReason(reason);
      try { session.push({ zcode_type: 'bridge-degraded', bridgeSessionId, bridgeGeneration: generation, recoveryId, reason: pageReason }); }
      catch { /* 页面已断开 */ }
      try { notifyDegraded?.({ bridgeSessionId, generation, recoveryId, reason: pageReason }); }
      catch (error) { log(`degraded 通知失败: ${error?.message}`); }
    }
    try { adapter.dispose(); } catch { /* 已释放 */ }
    try { server.dispose(); } catch { /* 已释放 */ }
    // 页面断开清理（DEF-009）：摘除该页面的全部订阅引用，归零才向上游退订——
    // 死页面的引用残留，会让后来者订阅同一会话时走"共享订阅"分支、上游订阅永不释放。
    // 清理失败必须落日志：静默吞掉等于没有清理。
    try {
      void broker.dropClient(pageConnectionId).catch(error => log(`dropClient 失败: ${error?.message}`));
    } catch (error) {
      log(`dropClient 调用异常: ${error?.message}`);
    }
    log(`bridge ${bridgeSessionId.slice(0, 8)} disposed: ${reason}`);
  }

  // 页面下行帧的 flow 门控（REV-04 收尾）：页面 saturated 时入队，drained 放行；队列有界。
  // 注意门控包的是 ChannelServer 的 sink（listener）——帧必须经 server → adapter 编码成
  // rpc-frame 下发，绝不能绕过 adapter 直写 ws2。
  const outboundQueue = [];
  let outboundQueueBytes = 0;
  const OUTBOUND_BYTES_MAX = 4 * 1024 * 1024; // 计划 4.5：单下游事件待发送预算
  const flushOutbound = () => {
    while (!disposed && !session.tornDown && outboundQueue.length && broker.flowOf(pageConnectionId) !== 'saturated') {
      const { listener, wire } = outboundQueue.shift();
      outboundQueueBytes -= wire.__bytes ?? measureFrameBytes(wire);
      try { listener(wire); } catch (error) { log(`帧 sink 失败: ${error?.message}`); }
    }
  };
  const gatedFrameListener = listener => wire => {
    if (disposed || session.tornDown) return;
    if (process.env.ZCODE_HUB_DEBUG) log(`debug: 页面下行帧 topic=${wire?.topic ?? '?'} bytes=${measureFrameBytes(wire)}`);
    if (broker.flowOf(pageConnectionId) !== 'saturated') {
      try { listener(wire); } catch (error) { log(`帧 sink 失败: ${error?.message}`); }
      return;
    }
    const bytes = measureFrameBytes(wire);
    if (outboundQueueBytes + bytes > OUTBOUND_BYTES_MAX) {
      log(`bridge ${bridgeSessionId.slice(0, 8)} 页面 saturated 且队列超限 → 官方 buffer-overflow 降级`);
      disposeBridge('buffer-overflow', { notify: true });
      return;
    }
    outboundQueue.push({ listener, wire, bytes });
    outboundQueueBytes += bytes;
  };

  // deferInit=true（REV-03）：构造不发 Initialize；activate() 在 workspace-bridge-ready 交付后调用。
  const server = new ChannelServer(adapter.protocol, 'hub-gateway', 1000, true);

  // ---- 上游通道解析：lease 有效才允许；对象只按真实接口使用 ----
  const leaseChannel = name => {
    if (disposed) throw new Error('bridge disposed');
    if (!MOBILE_ALLOWED_CHANNELS.has(name)) throw new Error(`channel not allowed for mobile: ${name}`);
    const lease = getLease();
    if (!lease?.valid) throw new Error('upstream disconnected');
    const client = lease.client;
    if (!client || typeof client.getChannel !== 'function') throw new Error('upstream disconnected');
    return client.getChannel(name);
  };

  // ---- zcode-agent 通道：V4 身份终结 + broker 托管订阅 + 命令台账 ----
  // wire 约定（vendor @zcode/rpc ProxyChannel）：toService 把方法调用的全部实参打包成
  // 数组作为 RPC arg（fromService 侧 apply 展开）。页面侧入口在此解包；向上游透传时
  // 保持原数组形状（echo 等通用转发依赖这一点）。
  const agentCall = async (command, args) => {
    const arg0 = Array.isArray(args) ? args[0] : args;
    if (process.env.ZCODE_HUB_DEBUG) {
      const brief = arg0 && typeof arg0 === 'object'
        ? { sessionId: arg0.sessionId ?? undefined, subscriptionId: arg0.subscriptionId ?? undefined, workspacePath: arg0.workspacePath ?? undefined,
          ...(arg0.envelope ? { type: arg0.envelope.type } : {}), ...(arg0.kind ? { kind: arg0.kind } : {}) }
        : arg0;
      log(`debug: call ${command} owner=${pageConnectionId} ${JSON.stringify(brief)}`);
    }
    // hello：本地应答（页面拿到下游自己的 connectionId；capabilities 透传上游真实值）。
    if (command === 'helloConversationV4') {
      const hello = await broker.upstreamHello();
      return {
        ...(hello ?? {}),
        protocolVersion: 3,
        clientMode: 'web-remote-replayable',
        connectionId: pageConnectionId,
      };
    }
    // initialize：本地绑定页面 clientId（clientChanged 语义与官方一致）；绝不透传上游。
    if (command === 'initializeConversationV4') {
      const clientId = arg0?.clientId;
      if (typeof clientId !== 'string' || !clientId) throw new Error('fault.connection.helloRequired');
      if (downstreamClientId !== null && downstreamClientId !== clientId) throw new Error('fault.connection.clientChanged');
      downstreamClientId = clientId;
      return undefined; // 官方返回 void
    }
    // 命令：broker 重写 clientId + 台账（回执不明先对账的依据）
    if (command === 'sendConversationCommandV4') {
      // R28-A：手机显式 queue 的输入交给 hub deferred 派发器——桌面队列不持久化，且 Goal 未结束时
      // 桌面不会自动发出。原 envelope（附件/上下文等全部字段）按登记句柄保存，空闲后原样重发。
      // guide（回合内插话）与 send（即时发送）保持原生路径，不改语义。
      const envelope = arg0?.envelope;
      if (hubQueue && envelope?.type === 'sendText' && envelope.payload?.requestedDelivery === 'queue') {
        const outcome = await hubQueue.enqueue({ session_id: envelope.sessionId, args: arg0 });
        const receipt = outcome?.body;
        if (!receipt?.ok) return { commandId: envelope.commandId, status: 'failed',
          reasonCode: receipt?.error ?? 'hub-queue-rejected' };
        return { commandId: envelope.commandId, status: 'accepted',
          result: { type: 'sendText', input: { delivery: 'hub-deferred', inputId: receipt.inputId }, inputId: receipt.inputId },
          revisionAtDecision: 1 };
      }
      const lease = getLease();
      if (!lease?.valid) throw new Error('upstream disconnected');
      return broker.sendCommand(arg0);
    }
    // 对账查询：本地台账（避免上游单 workspace 绑定被页面查询占死）；clock 探测转上游。
    if (command === 'queryConversationCommandsV4') {
      if (arg0?.clock) {
        const lease = getLease();
        if (!lease?.valid) throw new Error('upstream disconnected');
        return leaseChannel(ServiceChannels.ZCodeAgent).call(command, args);
      }
      return broker.queryCommands(arg0);
    }
    // flowState：本地终结（terminal 上游固定拒绝）；gateway 据此门控该页面下行队列。
    if (command === 'setConnectionFlowStateV4') {
      const result = broker.flowState({ ...arg0, connectionId: pageConnectionId });
      if (arg0?.state === 'drained') flushOutbound();
      return result;
    }
    // 订阅三族：broker 合并托管（页面参数不含 topic，broker 按官方规则推导）。
    const family = FAMILY_BY_COMMAND.get(command);
    if (family) {
      if (disposed) throw new Error('bridge disposed');
      const lease = getLease();
      if (!lease?.valid) throw new Error('upstream disconnected');
      const workspaceRef = { workspacePath: target.workspacePath };
      if (command.startsWith('subscribe')) {
        return broker.subscribe(family, arg0 ?? {}, pageConnectionId, workspaceRef);
      }
      if (command.startsWith('unsubscribe')) {
        return broker.unsubscribe(family, arg0 ?? {}, pageConnectionId);
      }
      return broker.resync(family, arg0 ?? {}, pageConnectionId, workspaceRef);
    }
    // 其余方法：统一调度后转发上游（REV-05：与 Codex 同一调度队列；无状态透传按并发形态派发）。
    // args 保持原 wire 形状。
    return schedule(async () => {
      const lease = getLease();
      if (!lease?.valid) throw new Error('upstream disconnected');
      return leaseChannel(ServiceChannels.ZCodeAgent).call(command, args);
    }, { label: `${ServiceChannels.ZCodeAgent}.${command}` });
  };

  const frameEventByFamily = {
    conversation: 'onDynamicConversationFrame',
    'sessions-index': 'onDynamicSessionsIndexFrame',
    'workspace-config': 'onDynamicWorkspaceConfigFrame',
  };
  const familyByFrameEvent = new Map(Object.entries(frameEventByFamily).map(([family, event]) => [event, family]));

  const agentListen = (event, arg) => {
    // 页面 onDynamic* 帧事件 1:1 转发上游（DEF-007 重构）：
    // 官方 wire 语义里 onDynamic* 是"带工作区过滤参数的方法，返回 Event"，桌面按参数路由；
    // 页面发出的 arg 本身就是官方形状，由页面自己的 transport 在订阅前注册 tap——快照帧
    // 不会落在 tap 注册的窗口里。hub 不再代持单一 tap（之前的 broker 帧源在真实桌面取不到帧，
    // 逆向不如让官方客户端形状原样到达桌面）。下游预算门控保留（REV-07）。
    if (familyByFrameEvent.has(event)) {
      const upstreamEvent = leaseChannel(ServiceChannels.ZCodeAgent).listen(event, arg);
      return listener => upstreamEvent(gatedFrameListener(listener));
    }
    // 其余事件按真实接口转发上游。
    return leaseChannel(ServiceChannels.ZCodeAgent).listen(event, arg);
  };

  server.registerChannel(ServiceChannels.ZCodeAgent, {
    call: (ctx, command, args) => agentCall(command, args),
    listen: (ctx, event, arg) => agentListen(event, arg),
  });

  // ---- 其余白名单通道：方法级收口 + 调度转发 ----
  for (const name of MOBILE_ALLOWED_CHANNELS) {
    if (name === ServiceChannels.ZCodeAgent) continue; // 上面已注册
    const allowedMethods = METHOD_ALLOW.get(name) ?? null;
    server.registerChannel(name, {
      call: (ctx, command, args, token) => schedule(async () => {
        if (allowedMethods && !allowedMethods.has(command)) throw featureDisabledError(`${name}.${command}`);
        return leaseChannel(name).call(command, args, token);
      }, { label: `${name}.${command}` }),
      listen: (ctx, event, arg) => {
        // listen 必须同步返回订阅函数（ChannelServer 立刻向其注册 sink）。
        // 官方只按方法注册这些通道（ProxyChannel.fromService 无事件面）：
        // 事件请求按官方行为交给上游（fromService 未注册的事件上游报错）。
        return leaseChannel(name).listen(event, arg);
      },
    });
  }

  // ---- 白名单外的已知通道：显式拒绝（对齐官方 exposure policy 的不暴露语义，fail-closed）----
  // 不注册时 ChannelServer 以 "Unknown channel" 应答并向 stderr 刷日志（页面挂载时每次一条）；
  // 这里给出可读、可断言的 feature_disabled 原因，且不污染日志。
  for (const name of Object.values(ServiceChannels)) {
    if (MOBILE_ALLOWED_CHANNELS.has(name)) continue;
    server.registerChannel(name, {
      call: async (ctx, command) => { throw featureDisabledError(`${name}.${command}`); },
      listen: () => () => ({ dispose() { /* 白名单外无事件面 */ } }),
    });
  }

  const bridge = {
    terminalOwnerId: 'hub',
    bridgeSessionId,
    bridgeGeneration: generation,
    recoveryId,
    kind: 'local',
    workspaceKey: target.workspacePath,
    workspacePath: target.workspacePath,
    ...(target.taskId ? { initialTaskId: target.taskId } : {}),
  };

  return {
    bridgeSessionId,
    bridge,
    /** ws2 收到页面的 rpc-frame / rpc-frame-ack 时调用 */
    acceptPayload(payload) {
      if (disposed) return;
      adapter.acceptPayload(payload);
    },
    /** ws2-service 在下发 workspace-bridge-ready 之后调用：开闸并发出 Initialize（REV-03）。
     *  顺序与官方一致：先 readyAnnounced=true + flushPendingFrames（重放被闸住的 ack/帧），
     *  再 server.ready() 发 Initialize。页面按官方顺序"收 ready → 建 adapter/ChannelClient"
     *  之后才可能收到 Initialize。 */
    activate() {
      if (disposed || readyAnnounced) return;
      readyAnnounced = true;
      try { adapter.flushPendingFrames(); } catch { /* 闸门刚开，无积压也正常 */ }
      server.ready();
      log(`bridge ${bridgeSessionId.slice(0, 8)} activated（ready 已交付，Initialize 已发）`);
    },
    get degraded() { return degraded || adapter.isDegraded(); },
    /** 默认只清理；上游换代/协议故障由服务闩锁统一补发失效（见 disposeBridge）。 */
    dispose: disposeBridge,
  };
}
