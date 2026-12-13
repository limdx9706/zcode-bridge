// 页面侧 V4 代理（官方页面的 Node 等价物）：ws2 连接 + 官方 acknowledged adapter + ChannelClient。
// 用于不经浏览器、直接驱动 hub 网关上的 zcode-agent 通道（订阅 / 帧监听 / 恢复）。
// 顺序与官方页面一致：ticket → auth → bootstrap → 开桥 → 收到 ready 后才建 adapter 与 ChannelClient。
import crypto from 'node:crypto';
import {
  createAcknowledgedWebRemoteControlRelayProtocol,
  ChannelClient,
  ProxyChannel,
  ServiceChannels,
} from '../../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';
import { createWs2Client } from './ws2-client.mjs';

export async function openPageAgent(stack, { device = stack.devices[0], tag = 'page' } = {}) {
  const ticket = await fetch(`${stack.baseUrl}/v1/ws-ticket?sid=${device.sid}&mid=${device.mid}`, {
    headers: { authorization: `Bearer ${stack.tokens.phone}` },
  }).then(r => r.json());
  const ws = createWs2Client(`ws://127.0.0.1:${new URL(stack.baseUrl).port}/ws2/terminal?token=${encodeURIComponent(ticket.token)}`);
  await ws.open();
  ws.sendJson({ type: 'auth_init', device_sid: device.sid });
  await ws.next(m => m.type === 'auth_ack');
  ws.sendJson({ type: 'data', payload: { zcode_type: 'bootstrap-request', requestId: `boot-${tag}` } });
  await ws.next(m => m.payload?.zcode_type === 'bootstrap-response');
  const bridgeSessionId = crypto.randomUUID();
  ws.sendJson({ type: 'data', payload: { zcode_type: 'workspace-bridge-open', requestId: `open-${tag}`, bridgeSessionId, workspaceKey: device.workspacePath } });
  const ready = (await ws.next(m => m.payload?.zcode_type === 'workspace-bridge-ready')).payload;
  const adapter = createAcknowledgedWebRemoteControlRelayProtocol({
    bridgeSessionId, bridgeGeneration: ready.bridgeGeneration, recoveryId: ready.recoveryId,
    measureFrameBytes: payload => Buffer.byteLength(JSON.stringify(payload)),
    sendFrame: frame => { ws.sendJson({ type: 'data', payload: frame }); return true; },
  });
  // 入站 rpc-frame / rpc-frame-ack → 页面 adapter。ChannelClient 要先于 Initialize 帧挂到协议上
  // （官方页面在处理 ready 的同一个消息回合里建好 adapter + client），所以先建 client，
  // 再回放 ready 之后已到达的帧（hub 在 ready 之后才 activate 发 Initialize），之后逐帧跟随。
  const frameOf = message => (message.type === 'data' && (message.payload?.zcode_type === 'rpc-frame' || message.payload?.zcode_type === 'rpc-frame-ack'))
    ? message.payload : null;
  const readyIndex = ws.messages.findIndex(message => message.payload === ready || message.payload?.requestId === `open-${tag}`);
  const client = new ChannelClient(adapter.protocol);
  const agent = ProxyChannel.toService(client.getChannel(ServiceChannels.ZCodeAgent));
  for (const message of ws.messages.slice(readyIndex + 1)) {
    const frame = frameOf(message);
    if (frame) adapter.acceptPayload(frame);
  }
  const inbound = ws.ws.onmessage;
  ws.ws.onmessage = event => {
    inbound(event);
    const frame = frameOf(JSON.parse(event.data));
    if (frame) adapter.acceptPayload(frame);
  };
  return {
    ws, adapter, agent, bridgeSessionId, workspacePath: device.workspacePath,
    close() { ws.close(); },
  };
}
