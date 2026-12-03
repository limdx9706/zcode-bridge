// 会话快照夹具的合法性迭代：真实 SessionDataLayer + 真实 ChannelServer/Client 内存对，
// fixture 服务面喂快照帧，store 必须 status='live' 且 snapshot 字段可投影。
// 该夹具是 PW E/F 组（问答/审批/实时消息）的自动化基座。
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  Emitter,
  ChannelClient,
  ChannelServer,
  ProxyChannel,
  ServiceChannels,
  createAcknowledgedWebRemoteControlRelayProtocol,
  SessionDataLayer,
  createAgentConversationTransport,
} from '../../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';
import { createFixtureChannels } from './fixture-services.mjs';

const D = () => Date.now();

/** 构建最小合法会话快照（形状对齐 vendor Dw schema；字段依据 zod 反推，逐项注释来源）。 */
export function buildConversationSnapshot(sessionId, {
  title = '夹具会话',
  phase = 'completedSuccess',
  pendingInteractions = [],
  rows = [],
  provider = 'provider-glm',
  model = 'glm-5.4',
  thought = 'off',
} = {}) {
  const allowed = { allowed: true };
  return {
    protocolVersion: 1,
    sessionId,
    logEpoch: 'fixture-epoch-1',
    seq: 1,
    revision: 1,
    control: {
      phase, // Di 枚举
      sessionEnded: phase !== 'running',
      canStop: phase === 'running',
      stopState: phase === 'running' ? 'stoppable' : 'idle', // idle|stoppable|stopping
      stopTargetKind: 'unknown', // DD 枚举
      activeWorks: [], // zw[]
      lastError: null, // jD nullable
      apiRetry: null, // UD nullable
    },
    availability: { // nh：全部 dn（allowed 判别联合）
      fork: allowed, compact: allowed, switchModelConfig: allowed, setFollowupMode: allowed,
      queueEdit: allowed, sendQueuedNow: allowed, pauseGoal: allowed, resumeGoal: allowed,
    },
    inputRouting: { mode: 'startNow' }, // oh
    meta: { title, titleSource: 'default' },
    config: {
      provider, model, thought, thoughtLevels: ['off', 'low', 'medium', 'high'],
      followupMode: 'queue', mode: 'build',
    },
    modelTransition: null,
    usage: {
      contextWindow: { usedTokens: 1200, maxTokens: 128000, autoCompactThresholdTokens: null },
      cumulative: { inputTokens: 800, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, totalRequests: 2 },
    },
    queue: { items: [], autoDrain: true },
    pendingInteractions,
    pendingCommands: [],
    backgroundWorks: [],
    goal: null,
    plan: null,
    rows,
  };
}

/** 最小对话行：turnHeader + userInput + assistantText（覆盖首屏渲染所需的三类）。 */
export function buildBasicRows({ userText = '夹具用户消息一', assistantText = '夹具助手回复一。' } = {}) {
  const base = (rowId, turnId) => ({
    rowId, turnId, createdAt: D(), createdAtSeq: rowId,
  });
  return [
    { ...base(1, 'turn-1'), kind: 'userInput', text: userText, origin: 'realUser' },
    { ...base(2, 'turn-1'), kind: 'assistantText', text: assistantText, state: 'complete' },
  ];
}

test('快照夹具经真实 SessionDataLayer 达到 live', async () => {
  const state = { received: [], subscribes: [], unsubscribes: [], resyncs: [], commands: [], bridgesOpened: 0, bridgeDisposes: [], frameListenArgs: [], kicked: false };
  const frameEmitter = new Emitter();
  let lastSubscriptionId = null;
  const channels = createFixtureChannels({
    state,
    overrides: {
      channels: {
        [ServiceChannels.ZCodeAgent]: {
          call: async (ctx, command, args) => {
            state.received.push(`agent.${command}`);
            if (command === 'helloConversationV4') {
              return { kind: 'hello', protocolVersion: 3, connectionId: 'conn-fx', clientMode: 'web-remote-replayable', deliveryProfile: 'replayable', serverTime: D(), capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: 'none' }, auth: {} };
            }
            if (command === 'initializeConversationV4') return undefined;
            if (command === 'subscribeConversationV4') {
              state.subscribes.push(args?.[0]);
              lastSubscriptionId = `sub-${state.subscribes.length}`;
              const sessionId = args?.[0]?.sessionId;
              // 桌面行为：订阅 ack 后推快照帧
              setTimeout(() => {
                console.error('fire frame; listeners-registered=', state.frameListenArgs.length);
                frameEmitter.fire({
                  topic: `conversation/${sessionId}`,
                  subscriptionId: lastSubscriptionId,
                  fromSeq: 0, toSeq: 1,
                  sentAt: D(),
                  payload: { kind: 'snapshot', snapshot: buildConversationSnapshot(sessionId, { rows: buildBasicRows() }) },
                });
              }, 30);
              return { ack: { subscriptionId: lastSubscriptionId, mode: 'snapshot', logEpoch: 'fixture-epoch-1' } };
            }
            if (/^unsubscribe/.test(command)) return undefined;
            if (/^resync/.test(command)) return { ack: { subscriptionId: args?.[0]?.subscriptionId ?? 'sub-x', mode: 'snapshot', logEpoch: 'fixture-epoch-1' } };
            if (command === 'sendConversationCommandV4') {
              state.commands.push(args?.[0]?.envelope);
              return { commandId: args?.[0]?.envelope?.commandId, status: 'accepted', revisionAtDecision: 1 };
            }
            if (command === 'getWorkspaceRuntimeIdentity') {
              const wp = args?.[0]?.workspacePath ?? '/tmp/fixture-workspace';
              return { identity: `runtime-${wp}`, workspaceKey: wp, state: 'available' };
            }
            if (command === 'ensureSessionReady') return { ready: true };
            if (command === 'readSession') {
              const sessionId = args?.[0]?.sessionId;
              return {
                session: { sessionId, workspace: { workspacePath: args?.[0]?.workspacePath } },
                messages: [],
                revision: 1,
              };
            }
            return undefined;
          },
          listen: (ctx, event) => {
            if (event === 'onDynamicConversationFrame') {
              state.frameListenArgs.push({ channel: 'agent', event });
              return listener => frameEmitter.event(listener);
            }
            return () => ({ dispose() {} });
          },
        },
      },
    },
  });

  // 内存对：真实 ChannelServer（fixture 桌面）+ 真实 ChannelClient（transport 用）
  let wireToClient = null;
  let wireToDesktop = null;
  const desktopAdapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId: randomUUID(),
    measureFrameBytes: p => Buffer.byteLength(JSON.stringify({ payload: p })),
    sendFrame: p => wireToClient?.(p),
  });
  const clientLinkAdapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId: desktopAdapter.getBridgeSessionId(),
    measureFrameBytes: p => Buffer.byteLength(JSON.stringify({ payload: p })),
    sendFrame: p => wireToDesktop?.(p),
  });
  wireToClient = p => clientLinkAdapter.acceptPayload(p);
  wireToDesktop = p => desktopAdapter.acceptPayload(p);
  const client = new ChannelClient(clientLinkAdapter.protocol);
  const server = new ChannelServer(desktopAdapter.protocol, 'fixture-desktop');
  for (const [name, handler] of Object.entries(channels)) server.registerChannel(name, handler);

  const agent = ProxyChannel.toService(client.getChannel(ServiceChannels.ZCodeAgent));
  const transport = createAgentConversationTransport(agent, { workspacePath: '/tmp/fixture-workspace' });
  const layer = new SessionDataLayer({ transport });
  const lease = layer.acquire('sess_fixture-a');
  // 等 store live（快照帧 30ms 后到；给 3s 预算）
  let live = false;
  let lastState = null;
  for (let i = 0; i < 60; i += 1) {
    await new Promise(r => setTimeout(r, 50));
    lastState = lease.store.getState();
    if (lastState.status === 'live') { live = true; break; }
    if (lastState.status === 'error') break;
  }
  assert.equal(live, true, `store 未 live：status=${lastState?.status} lastError=${lastState?.lastError ?? '-'}`);
  console.error('store state keys:', Object.keys(lastState ?? {}));
  console.error('store state sample:', JSON.stringify(lastState).slice(0, 500));
  console.error('frameListenArgs:', JSON.stringify(state.frameListenArgs), 'subscribes:', JSON.stringify(state.subscribes));
  const rows = lastState.snapshot?.rows?.window ?? [];
  assert.equal(rows.length, 2, '快照两行可投影');
  assert.equal(rows[0]?.kind, 'userInput');
  assert.equal(rows[1]?.kind, 'assistantText');
  lease.release();
  layer.dispose();
});
