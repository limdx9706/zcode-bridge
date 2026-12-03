// ws2 测试客户端：包一层 JSON 收发与条件等待。
import { once } from 'node:events';

export function createWs2Client(url) {
  const ws = new WebSocket(url);
  const messages = [];
  ws.onmessage = event => { messages.push(JSON.parse(event.data)); };
  return {
    ws,
    messages,
    async open() { await once(ws, 'open'); },
    sendJson(obj) { ws.send(JSON.stringify(obj)); },
    /** 等到第一条匹配 filter 的消息（轮询 5s 上限）。 */
    async next(filter, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = this.messages.find(filter);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`ws2 message not found in ${timeoutMs}ms; got: ${JSON.stringify(messages.map(m => m.type)).slice(0, 300)}`);
        await new Promise(r => setTimeout(r, 50));
      }
    },
    close() { try { ws.close(); } catch { /* 未 open */ } },
  };
}
