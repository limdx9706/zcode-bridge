// 桥接网关：把候选手机页面的官方 ChannelClient 接到 hub 的唯一上游。
// 两侧独立终结：页面 ↔ [downstream acknowledged adapter + ChannelServer] ↔ 懒转发 ↔ 上游 ChannelClient ↔ 桌面。
// 服务面按官方手机白名单 fail-closed（desktop/src/host/windowHostAttachmentRpcPolicy.ts:21-78）。
import { randomUUID } from 'node:crypto';
import {
  createAcknowledgedWebRemoteControlRelayProtocol,
  ChannelServer,
  ProxyChannel,
  ServiceChannels,
} from '../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';

const log = (...parts) => process.stderr.write(`[gateway] ${parts.join(' ')}\n`);

// 官方手机白名单（方法级裁剪的通道在 DEV-11 单独收口；当前整通道放行与官方粒度一致）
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
]);

/**
 * 创建一个页面桥会话。
 * params:
 *   getClient(): 当前上游 ChannelClient（代际失效时抛错）
 *   session:    ws2 会话（push(payload) 下发）
 *   target:     {workspacePath, taskId?} 桥绑定目标
 * 返回 {bridgeSessionId, bridge, acceptPayload, degraded, dispose}
 */
export function createBridgeGateway({ getClient, session, target, generation = 1, recoveryId = 'rec-' + randomUUID(), bridgeSessionId = randomUUID() }) {
  // 桥身份三元组 {bridgeSessionId, bridgeGeneration, recoveryId} 必须与下游页面适配器完全一致
  // （rawIdentityMatches 严格相等；真实链路三值随 workspace-bridge-ready 下发，hub 场景由 hub 分配并在此暴露）
  let disposed = false;
  let degraded = false;
  const adapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId,
    bridgeGeneration: generation,
    recoveryId,
    measureFrameBytes: payload => Buffer.byteLength(JSON.stringify({ type: 'data', payload })),
    sendFrame: payload => {
      if (disposed || session.tornDown) return false;
      return session.push(payload);
    },
  });
  adapter.onDegraded(fault => {
    degraded = true;
    log(`bridge ${bridgeSessionId.slice(0, 8)} degraded: ${fault?.reasonCode}`);
  });
  const server = new ChannelServer(adapter.protocol, 'hub-gateway');
  // 懒转发通道：每次调用重新解析当前上游；白名单外的通道名直接拒绝（fail-closed）
  const upstreamChannel = name => {
    if (disposed) throw new Error('bridge disposed');
    if (!MOBILE_ALLOWED_CHANNELS.has(name)) throw new Error(`channel not allowed for mobile: ${name}`);
    const client = getClient();
    if (!client?.connected) throw new Error('upstream disconnected');
    return client.getChannel(name);
  };
  for (const name of MOBILE_ALLOWED_CHANNELS) {
    // IServerChannel 签名：call(ctx, command, arg, token) / listen(ctx, event, arg)——ctx 在首位；
    // listen 必须返回"接收器"（server 调 sink(data) 转发给页面），上游 IChannel.listen 返回的是 Event 订阅函数。
    server.registerChannel(name, {
      call: async (ctx, command, args, token) => upstreamChannel(name).call(command, args, token),
      listen: (ctx, event, arg) => upstreamChannel(name).listen(event, arg),
      // 上游 IChannel.listen 返回 Event 订阅函数（server 调 sink(data) 注册本地监听并向上游发 EventListen）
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
    get degraded() { return degraded || adapter.isDegraded(); },
    /** 上游换代/页面断开时终结；发 bridge-degraded 让页面走官方恢复 */
    dispose(reason = 'terminal-owner-ended') {
      if (disposed) return;
      disposed = true;
      try {
        if (!degraded) session.push({ zcode_type: 'bridge-degraded', bridgeSessionId, bridgeGeneration: generation, recoveryId, reason });
      } catch { /* 页面已断开 */ }
      try { adapter.dispose(); } catch { /* 已释放 */ }
      try { server.dispose(); } catch { /* 已释放 */ }
      log(`bridge ${bridgeSessionId.slice(0, 8)} disposed: ${reason}`);
    },
  };
}
