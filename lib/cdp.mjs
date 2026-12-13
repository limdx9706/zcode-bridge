// 最小 CDP 客户端：只用 Node 内置的 fetch / WebSocket，不引入依赖。
// 仅用于一件事——在专用 Chrome profile 里读取官方远控页面的登录态（进程内，不经过对话）。

export async function httpJson(port, route) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`);
  if (!response.ok) throw Object.assign(new Error(`cdp-http-${response.status}`), { code: 'cdp-http' });
  return response.json();
}

export class CdpSession {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    socket.addEventListener('message', event => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const item = this.pending.get(message.id);
      if (!item) return;
      this.pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(Object.assign(new Error(message.error.message || 'cdp-error'), { code: 'cdp-error' }));
      else item.resolve(message.result);
    });
  }

  static async connect(url, { timeoutMs = 8000 } = {}) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error('cdp-connect-timeout'), { code: 'cdp-timeout' })), timeoutMs);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(Object.assign(new Error('cdp-connect-failed'), { code: 'cdp-failed' })); }, { once: true });
    });
    return new CdpSession(socket);
  }

  send(method, params = {}, timeoutMs = 8000) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`cdp-timeout:${method}`), { code: 'cdp-timeout' }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.socket.close();
    } catch {
      // 已关闭
    }
  }
}

export async function evaluate(url, expression) {
  const session = await CdpSession.connect(url);
  try {
    const result = await session.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error('cdp-evaluate-failed');
    return result.result?.value;
  } finally {
    session.close();
  }
}

export async function closeBrowser(port) {
  const version = await httpJson(port, '/json/version');
  if (!version.webSocketDebuggerUrl) return false;
  const session = await CdpSession.connect(version.webSocketDebuggerUrl);
  try {
    await session.send('Browser.close', {}, 4000);
  } catch {
    // 浏览器在回包前退出属正常
  } finally {
    session.close();
  }
  return true;
}
