// 会话快照夹具的合法性测试：真实 SessionDataLayer + 真实 ChannelServer/Client 内存对，
// fixture 服务面喂逻辑帧包装的快照帧，store 必须 status='live' 且 snapshot 字段可投影。
// 该夹具是 PW E/F 组（问答/审批/实时消息）的自动化基座；构建器见 ./fixtures/snapshot-builders.mjs。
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
} from '../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';
import { createFixtureChannels } from './fixtures/fixture-services.mjs';
import { buildConversationSnapshot, buildBasicRows } from './fixtures/snapshot-builders.mjs';

const D = () => Date.now();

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
              // 桌面行为：订阅 ack 后推快照帧。事件参数是逻辑帧包装（vendor il schema，
              // strict：wireVersion=3/kind/deliveryKind/logicalFrameId/Ordinal + frame 内层帧）
              setTimeout(() => {
                console.error('fire frame; listeners-registered=', state.frameListenArgs.length);
                const inner = {
                  topic: `conversation/${sessionId}`,
                  subscriptionId: lastSubscriptionId,
                  fromSeq: 0, toSeq: 1,
                  sentAt: Date.now(), // epoch 毫秒数字（真实捕获实证）
                  payload: { kind: 'snapshot', snapshot: buildConversationSnapshot(sessionId, { rows: buildBasicRows() }) },
                };
                frameEmitter.fire({
                  wireVersion: 3,
                  kind: 'complete',
                  deliveryKind: 'online',
                  logicalFrameId: `fx-${state.subscribes.length}`,
                  logicalFrameOrdinal: 1,
                  topic: inner.topic,
                  subscriptionId: inner.subscriptionId,
                  frame: inner,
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
  // 等 store 就绪：live 且快照已投影（projectionReady）。只等 status==='live' 会踩到
  // "live 但快照帧尚未应用"的窗口（并行负载下必现）——renderer attach 的判据同样是 live+snapshot。
  let live = false;
  let lastState = null;
  for (let i = 0; i < 60; i += 1) {
    await new Promise(r => setTimeout(r, 50));
    lastState = lease.store.getState();
    if (lastState.status === 'live' && lastState.projectionReady && lastState.snapshot) { live = true; break; }
    if (lastState.status === 'error') break;
  }
  assert.equal(live, true, `store 未就绪：status=${lastState?.status} projectionReady=${lastState?.projectionReady} lastError=${lastState?.lastError ?? '-'}`);
  const rows = lastState.snapshot?.rows?.window ?? [];
  assert.equal(rows.length, 3, '快照三行可投影');
  assert.equal(rows[0]?.kind, 'turnHeader');
  assert.equal(rows[1]?.kind, 'userInput');
  assert.equal(rows[2]?.kind, 'assistantText');
  assert.equal(lastState.snapshot?.meta?.title, '夹具会话');
  assert.equal(lastState.projectionReady, true, 'projectionReady');
  lease.release();
  layer.dispose();
});
