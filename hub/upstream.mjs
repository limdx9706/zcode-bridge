// 常驻上游管理器：与桌面 ZCode 保持一座共享桥，所有下游请求复用到这一条上。
// 这是阶段 2 的核心：阶段 1 里每个请求都连一次上游，会踢掉手机远控；阶段 2 常驻一座桥。
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRelay } from '../vendor/codex-mobile-bridge/zcode-official/runtime.mjs';
import { nativeRequest } from '../vendor/codex-mobile-bridge/renderer.mjs';

const log = (...parts) => process.stderr.write(`[upstream] ${parts.join(' ')}\n`);

// 常驻上游：建立一次连接，后续所有调用都在同一座桥上执行。
// 连接断开时自动重建；重建期间到来的调用会等到恢复（上限 reconnectBudgetMs）。
export class Upstream {
  constructor({ jwt, link, timeoutMs = 60_000, reconnectBudgetMs = 90_000, onGenerationChanged = null }) {
    this.jwt = jwt;
    this.link = link;
    this.timeoutMs = timeoutMs;
    this.reconnectBudgetMs = reconnectBudgetMs;
    this.onGenerationChanged = onGenerationChanged;
    this.relay = null;
    this.environment = null;
    this.connecting = null;
    this.generation = 0;
    this.queue = [];
    this.draining = false;
    this.closed = false;
    this.state = { connected: false, connecting: false, desktopAppVersion: null, bridgeWorkspace: null, error: null };
  }

  /** 当前上游 ChannelClient（ws2 网关按需解析通道用）；未连接返回 null。 */
  getClient() {
    return this.relay?.connected ? (this.relay.client ?? null) : null;
  }

  /** 当前桥工作区（协议在连接时选定的本地工作区，动态事实）。 */
  get workspacePath() {
    return this.relay?.connected ? (this.relay.bridge?.workspaceKey ?? null) : null;
  }

  get info() {
    return { ...this.state, queued: this.queue.length };
  }

  async connect() {
    if (this.closed) throw Object.assign(new Error('upstream-closed'), { code: 'upstream-closed' });
    if (this.relay?.connected && this.environment) return this.environment;
    if (this.connecting) return this.connecting;
    const generation = ++this.generation;
    this.state = { ...this.state, connecting: true, error: null };
    this.connecting = (async () => {
      const deadline = Date.now() + this.reconnectBudgetMs;
      let lastError;
      for (;;) {
        try {
          log(`连接上游（第 ${generation} 代）…`);
          const relay = await createRelay({ jwt: this.jwt, link: this.link, timeoutMs: this.timeoutMs, waitForDevice: true });
          if (this.closed || generation !== this.generation) {
            relay.dispose();
            throw Object.assign(new Error('upstream-superseded'), { code: 'upstream-superseded' });
          }
          const environment = {
            services: relay.services,
            contexts: [],
            state: relay.state,
            storage: relay.storage,
            acquireWorkspace: relay.acquireWorkspace,
            clientMode: 'web-remote-replayable',
          };
          this.relay = relay;
          this.environment = environment;
          this.state = { connected: true, connecting: false, desktopAppVersion: relay.bootstrap?.desktopAppVersion ?? null, bridgeWorkspace: relay.bridge?.workspaceKey ?? null, error: null };
          log(`已连接：desktop=${this.state.desktopAppVersion}，bridge=${this.state.bridgeWorkspace}`);
          try { this.onGenerationChanged?.(generation); } catch { /* 观察者不阻断连接 */ }
          return environment;
        } catch (error) {
          lastError = error;
          const code = error?.code || error?.reason || error?.message || 'unknown';
          if (this.closed || generation !== this.generation) throw lastError;
          if (code === 'auth-required') {
            this.state = { ...this.state, connecting: false, connected: false, error: 'auth-required' };
            throw Object.assign(new Error('auth-required'), { code: 'auth-required' });
          }
          const left = deadline - Date.now();
          if (left <= 0) {
            this.state = { ...this.state, connecting: false, connected: false, error: code };
            throw lastError;
          }
          log(`连接失败（${code}），${Math.min(8000, left)}ms 内重试：${String(error?.message || error).slice(0, 120)}`);
          await delay(Math.min(2000 * (1 + Math.random()), left));
        }
      }
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  // 所有调用都经这里进入：先确保连接，再在共享桥上执行。
  // priority 数值小的先执行；相同优先级按到达顺序。
  call(priority, task) {
    if (this.closed) return Promise.reject(Object.assign(new Error('upstream-closed'), { code: 'upstream-closed' }));
    return new Promise((resolve, reject) => {
      this.queue.push({ priority, seq: Upstream.#seq++, task, resolve, reject });
      this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      void this.#drain();
    });
  }

  static #seq = 0;

  async #drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        try {
          const environment = await this.connect();
          job.resolve(await job.task(environment));
        } catch (error) {
          job.reject(error);
          // 连接失败：把断掉的这一代清掉，下一次调用会重建
          if (this.relay && !this.relay.connected) this.#teardown();
          if (['upstream-superseded', 'upstream-closed', 'auth-required'].includes(error?.code)) {
            // 连接级失败：把队列里剩余的全部拒绝，避免挂在半断的连接上
            while (this.queue.length) this.queue.shift().reject(error);
          }
        }
      }
    } finally {
      this.draining = false;
    }
  }

  #teardown() {
    try { this.relay?.dispose(); } catch {}
    this.relay = null;
    this.environment = null;
    this.state = { ...this.state, connected: false };
    log('这一代连接已断开');
  }

  close() {
    this.closed = true;
    this.#teardown();
    while (this.queue.length) this.queue.shift().reject(Object.assign(new Error('upstream-closed'), { code: 'upstream-closed' }));
  }
}

// 供 server 使用的原生调用：唤醒、读、发、列。
export const callNative = (environment, action, fields, ttlMs = 20_000) =>
  nativeRequest({ action, expiresAt: Date.now() + ttlMs, ...fields }, environment);

export const resolveWorkspace = async (environment, sessionId) =>
  (await callNative(environment, 'target', { sessionId })).workspace;

export const wakeSession = (environment, { workspace, sessionId }) =>
  environment.services.zcodeAgentService.ensureSessionReady({ workspacePath: workspace, sessionId });
