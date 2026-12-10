// 常驻上游管理器：与桌面 ZCode 保持一座共享桥，所有下游请求复用到这一条上。
// 这是阶段 2 的核心：阶段 1 里每个请求都连一次上游，会踢掉手机远控；阶段 2 常驻一座桥。
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRelay } from '../vendor/codex-mobile-bridge/zcode-official/runtime.mjs';
import { nativeRequest } from '../vendor/codex-mobile-bridge/renderer.mjs';
import { ProxyChannel, ServiceChannels, SessionDataLayer, createAgentConversationTransport } from '../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';
import { createRpcTiming } from './rpc-timing.mjs';

const log = (...parts) => process.stderr.write(`[upstream] ${parts.join(' ')}\n`);

// DEV-08/09：调度优先级（数值小先执行）。临界区必须短（提交/读快照）——模型长等待
// 由 HTTP 轮询独立入队，绝不进队列占执行位（INV-04）。
export const PRIORITY = { CODEX: 0, PHONE: 10, PHONE_BACKGROUND: 20 };
const taskTimeoutError = () => Object.assign(new Error('upstream-task-timeout'), { code: 'upstream-task-timeout', retryable: true });
const MAX_QUEUE = 128; // 计划 4.5/PW-F07 默认：待调度业务队列上限，超限拒绝（可重试）
const positiveInt = (name, fallback) => { const value = Number(process.env[name]); return Number.isInteger(value) && value > 0 ? value : fallback; };

// 调度的两种执行形态（0.5.0）。优先级只决定"下一个派发谁"：
//   exclusive（默认）：HTTP / CLI / MCP 的多步临界区（attach→…→detach、target→wake→…），彼此互斥——
//       它们共享 environment.contexts 与上游的单一会话绑定，交错会串会话。开始前等在途任务让出，
//       最多等 exclusiveGraceMs（页面的某个 RPC 卡死也不拖住 CLI / MCP；到点与它并行开始）。
//   concurrent：页面网关的无状态透传 RPC 与页面命令。官方页面本来就在一条连接上并发发几十个 RPC，
//       桌面按请求 id 多路复用；0.4.x 把它们排进单执行位逐个执行，页面的每个依赖层从 max(往返)
//       变成 Σ(往返)——列表 / 会话 / 发送都慢的主因。并发任务之间不互斥（在途上限 maxConcurrent），
//       与执行中的独占任务互不阻塞（独占任务只在彼此之间严格先后；开始前等在途的并发任务让出，见下）。
export const DEFAULT_RPC_CONCURRENCY = 32;
export const DEFAULT_EXCLUSIVE_GRACE_MS = 2_000;

// 常驻上游：建立一次连接，后续所有调用都在同一座桥上执行。
// 连接断开时自动重建；重建期间到来的调用会等到恢复（上限 reconnectBudgetMs）。
export class Upstream {
  constructor({ jwt, link, timeoutMs = 60_000, taskTimeoutMs = 90_000, reconnectBudgetMs = 90_000, onGenerationChanged = null, channelWrapper = null, relayDeps = null, onLost = null, keepReconnecting = null, maxConcurrent = null, exclusiveGraceMs = null }) {
    this.jwt = jwt;
    this.link = link;
    this.timeoutMs = timeoutMs;
    // 上游被动断开（DEF-021）：onLost(reason) 在断连瞬间同步通知（页面桥立即降级、配对状态同步）；
    // keepReconnecting() 为真期间后台持续重连（有页面在等这台设备时，恢复不依赖外部调用触发）。
    this.onLost = onLost;
    this.keepReconnecting = keepReconnecting;
    // 数据层接入 broker（OBS-04）：dataLayerChannelFor(ownerId) 给出该层的 broker 包装通道，
    // dataLayerRelease(ownerId) 在层销毁时摘除其全部订阅引用。server 注入；缺省走 vendored 原版数据层。
    this.dataLayerChannelFor = null;
    this.dataLayerRelease = null;
    // 队列单任务上限（DEF-010）：上游 RPC 自身无超时，桌面不回时不得无限占执行位。
    // 等待模型回复的轮询在队列外，不适用。attach(≤60s)+send+detach(≤5s) 的最坏合法路径须留足余量。
    this.taskTimeoutMs = taskTimeoutMs;
    // 执行槽上下文（DEF-011）：标记"当前是否在 drain 任务内"。任务内再 call() 同一队列
    // 必须内联——再入队会等待自己让出执行位（draining=true 期间 #drain 直接返回）→ 自锁。
    this.taskContext = new AsyncLocalStorage();
    this.reconnectBudgetMs = reconnectBudgetMs;
    this.onGenerationChanged = onGenerationChanged;
    // channelWrapper(name, rawChannel)：环境服务经它包装（broker 拦截订阅/命令面，FIX-06/07）。
    this.channelWrapper = channelWrapper;
    this.maxConcurrent = maxConcurrent ?? positiveInt('ZCODE_HUB_RPC_CONCURRENCY', DEFAULT_RPC_CONCURRENCY);
    this.exclusiveGraceMs = exclusiveGraceMs ?? positiveInt('ZCODE_HUB_EXCLUSIVE_GRACE_MS', DEFAULT_EXCLUSIVE_GRACE_MS);
    this.timing = createRpcTiming();
    // 受控夹具注入点（计划 4.4）：{fetcher, createSocket} 透传 createRelay→connectProtocol；
    // 生产为 null（默认真实 zcode 端点）。测试夹具只替换桌面/relay 边界。
    this.relayDeps = relayDeps;
    this.relay = null;
    this.environment = null;
    this.connecting = null;
    this.background = null;
    this.generation = 0;
    this.queue = [];
    this.draining = false; // 派发循环进行中（任务在途不算）
    this.running = 0; // 在途任务数（两类合计）
    this.runningConcurrent = 0;
    this.runningExclusive = 0;
    this.graceTimer = null;
    this.closed = false;
    // R-U1/U2（0.8.2）：可解释的重连状态。lastError 只表示「当前未连接的原因」，
    // 不表示不可恢复——后台重连与下一次请求都会继续尝试。lastLost* 记录最近一次被动断开。
    this.state = { connected: false, connecting: false, desktopAppVersion: null, bridgeWorkspace: null,
      error: null, lastError: null, lastLostReason: null, lastLostAt: null,
      reconnectAttempts: 0, nextRetryAt: null };
  }

  #buildServices(relay) {
    // channelWrapper 是"包装后的 agent 通道对象"（broker.wrappedAgentChannel()，含 call/listen），
    // 不是包装函数（DEF-003：当函数调用会让真实上游连接永远失败，单测替身掩盖了形状）。
    return buildAgentServices(relay, this.channelWrapper);
  }

  /** 当前上游 ChannelClient（ws2 网关按需解析通道用）；未连接返回 null。
   *  注意：ChannelClient 没有 connected 属性（REV-02），连接有效性只能看持有者（relay）。 */
  getClient() {
    return this.relay?.connected ? (this.relay.client ?? null) : null;
  }

  /**
   * 连接有效性唯一事实：relay 的 getter（protocol.connected）。
   * 所有消费者（HTTP 设备、ticket、ws2、网关）必须经这里或 snapshot() 读，禁止各自判断。
   */
  get connected() {
    return Boolean(this.relay?.connected);
  }

  /** 当前桥工作区（协议在连接时选定的本地工作区，动态事实）。 */
  get workspacePath() {
    return this.relay?.connected ? (this.relay.bridge?.workspaceKey ?? null) : null;
  }

  /** 桌面 V4 握手后分配的 connectionId（上游连接身份；下游各自另配，绝不复用）。 */
  get upstreamConnectionId() {
    return this.relay?.connected ? (this.relay.ownerEpoch?.split(':')?.[1] ?? null) : null;
  }

  get info() {
    return { ...this.state, connected: this.connected, queued: this.queue.length };
  }

  /** 统一连接快照：设备列表、ticket、ws2、网关共用同一事实（REV-01）。
   *  phase: disconnected | connecting | connected；generation 用于换代对账。
   *  R29-5：status 是面向调用方的三态——online（在线）/ reconnecting（断开后正在连或已有退避计划，
   *  reconnectAttempts/nextRetryAt 可解释）/ offline（从未连过或重连已停；请求到来仍会按需再连）。 */
  snapshot() {
    const connected = this.connected;
    const phase = connected ? 'connected' : (this.connecting ? 'connecting' : 'disconnected');
    const reconnecting = !connected
      && (Boolean(this.connecting) || this.state.nextRetryAt != null || (this.state.reconnectAttempts ?? 0) > 0);
    return {
      status: connected ? 'online' : (reconnecting ? 'reconnecting' : 'offline'),
      phase,
      connected,
      connecting: Boolean(this.connecting),
      generation: this.generation,
      desktopAppVersion: connected ? (this.state.desktopAppVersion ?? null) : null,
      bridgeWorkspace: connected ? (this.state.bridgeWorkspace ?? null) : null,
      workspacePath: this.workspacePath,
      upstreamConnectionId: this.upstreamConnectionId,
      error: connected ? null : (this.state.error ?? null),
      // R-U2（0.8.2）：重连可解释性字段（/v1/status、/v1/admin/status 透出）
      lastError: connected ? null : (this.state.lastError ?? this.state.error ?? null),
      lastLostReason: this.state.lastLostReason ?? null,
      lastLostAt: this.state.lastLostAt ?? null,
      reconnectAttempts: this.state.reconnectAttempts ?? 0,
      nextRetryAt: connected ? null : (this.state.nextRetryAt ?? null),
      queued: this.queue.length,
    };
  }

  /**
   * 取得一份上游 lease（FIX-02）：把"连接有效"与"ChannelClient 对象"分开。
   * lease.valid 每次读取都对照持有者的当前 relay 与代际——换代/断线立即失真；
   * 通道对象只按真实接口使用（getChannel/call/listen），绝不读 client.connected。
   */
  acquire() {
    if (!this.relay?.connected || !this.environment) {
      throw Object.assign(new Error('upstream-disconnected'), { code: 'upstream-disconnected' });
    }
    const upstream = this;
    const relayAtAcquire = this.relay;
    const generationAtAcquire = this.generation;
    let released = false;
    return {
      generation: generationAtAcquire,
      client: this.relay.client ?? null,
      workspacePath: this.relay.bridge?.workspaceKey ?? null,
      upstreamConnectionId: this.upstreamConnectionId,
      get valid() {
        return !released && !upstream.closed && upstream.relay === relayAtAcquire &&
          generationAtAcquire === upstream.generation && Boolean(relayAtAcquire.connected);
      },
      release() { released = true; },
    };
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
          let relay;
          let lostReason = null;
          relay = await createRelay({
            jwt: this.jwt, link: this.link, timeoutMs: this.timeoutMs, waitForDevice: true,
            onState: value => {
              if (value?.connected !== false) return;
              lostReason = typeof value.reason === 'string' && value.reason ? value.reason : 'upstream-disconnected';
              this.#relayLost(generation, relay, value.reason);
            },
          }, this.relayDeps ?? undefined);
          if (this.closed || generation !== this.generation) {
            relay.dispose();
            throw Object.assign(new Error('upstream-superseded'), { code: 'upstream-superseded' });
          }
          // 握手成功后、本轮返回前连接又被动断开（socket-closed / rpc-degraded 等）：onState 里
          // this.relay 尚未指向它而被略过，这里按本轮失败处理，交给重试循环。
          if (!relay.connected) {
            relay.dispose();
            throw Object.assign(new Error(lostReason ?? 'upstream-disconnected'), { code: lostReason ?? 'upstream-disconnected' });
          }
          // zcodeAgentService 经 channelWrapper（默认原样）；其余服务用 relay 原装代理。
          const services = this.#buildServices(relay);
          // DEF-008 修复：renderer nativeRequest 的 agent = services.zcodeAgentService（包装后
          // 实例）；acquireWorkspace 的同一性校验必须锚定到它（否则 CLI/Codex 发送路径
          // 全部 identity mismatch）。底层以原版代理委托 relay.acquireWorkspace，
          // 保持官方校验语义。
          const environmentAgent = services.zcodeAgentService;
          const acquireWorkspace = this.#buildAcquireWorkspace(relay, environmentAgent);
          const environment = {
            services,
            contexts: [],
            state: relay.state,
            storage: relay.storage,
            acquireWorkspace,
            clientMode: 'web-remote-replayable',
          };
          this.relay = relay;
          this.environment = environment;
          // R-U1/U2：连上即清 lastError、重连计数归零、nextRetryAt 清空；lastLost* 保留（历史事实）
          this.state = { ...this.state, connected: true, connecting: false, desktopAppVersion: relay.bootstrap?.desktopAppVersion ?? null, bridgeWorkspace: relay.bridge?.workspaceKey ?? null, error: null, lastError: null, reconnectAttempts: 0, nextRetryAt: null };
          log(`已连接：desktop=${this.state.desktopAppVersion}，bridge=${this.state.bridgeWorkspace}`);
          try { this.onGenerationChanged?.(generation); } catch { /* 观察者不阻断连接 */ }
          return environment;
        } catch (error) {
          lastError = error;
          const code = error?.code || error?.reason || error?.message || 'unknown';
          if (this.closed || generation !== this.generation) throw lastError;
          if (code === 'auth-required') {
            this.state = { ...this.state, connecting: false, connected: false, error: 'auth-required', lastError: 'auth-required' };
            throw Object.assign(new Error('auth-required'), { code: 'auth-required' });
          }
          const left = deadline - Date.now();
          if (left <= 0) {
            this.state = { ...this.state, connecting: false, connected: false, error: code, lastError: code };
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
  // priority 数值小的先派发；相同优先级按到达顺序。
  // options.concurrent：无状态透传（页面 RPC / 页面命令），见文件头；options.label：观测用标签（通道.方法）；
  // options.timeoutMs：本任务的单任务上限（不超过 taskTimeoutMs）。R21：等待引擎的读取由引擎按预算放弃，
  // 被放弃的读取不应继续占到默认上限（90s）才释放执行位。
  call(priority, task, { concurrent = false, label = null, timeoutMs = null } = {}) {
    if (this.closed) return Promise.reject(Object.assign(new Error('upstream-closed'), { code: 'upstream-closed' }));
    // 重入（DEF-011）：已在任务内 → 同一工作单元，内联执行（沿用外层优先级与同一代 environment）。
    const parent = this.taskContext.getStore();
    if (parent?.state === 'active') {
      return Promise.resolve().then(() => task(parent.environment));
    }
    if (parent?.state === 'timedOut') {
      // 外层已被告知超时：此后的"提交"不得迟到执行（调用方不会重发，但也不该在我们报失败后投递）
      return Promise.reject(taskTimeoutError());
    }
    // state==='settled'（外层已结束的游离 continuation）或无上下文 → 正常入队
    if (this.queue.length >= MAX_QUEUE) {
      return Promise.reject(Object.assign(new Error('queue-full'), { code: 'queue-full', retryable: true }));
    }
    return new Promise((resolve, reject) => {
      const jobTimeoutMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, this.taskTimeoutMs) : this.taskTimeoutMs;
      this.queue.push({ priority, seq: Upstream.#seq++, task, resolve, reject, concurrent, label, timeoutMs: jobTimeoutMs, enqueuedAt: Date.now() });
      this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      void this.#drain();
    });
  }

  /** 该窗口可开桥的本地工作区（bootstrap/workspace-list 上报；DEV-05 多工作区）。 */
  get workspaces() {
    return (this.relay?.bootstrap?.workspaces ?? [])
      .filter(row => row?.kind === 'local' && typeof row.workspacePath === 'string' && row.workspacePath && !row.workspaceIdentity);
  }

  /** 应用层请求透传（DEV-11 平台方法代理）：走上游同一 app 通道与请求台账；连接无效即拒绝。 */
  appRequest(payload, responseType) {
    if (this.closed || !this.relay?.connected || typeof this.relay.appRequest !== 'function') {
      return Promise.reject(Object.assign(new Error('upstream-closed'), { code: 'upstream-closed' }));
    }
    return this.relay.appRequest(payload, responseType);
  }

  /** 重复读合并（DEV-09）：同 key 在途读共享一次上游调用；过期手机刷新不再各自打上游。 */
  callRead(key, priority, task, options = {}) {
    const inflight = this.reads?.get(key);
    if (inflight) return inflight;
    this.reads ??= new Map();
    const promise = this.call(priority, task, options).finally(() => this.reads?.delete(key));
    this.reads.set(key, promise);
    return promise;
  }

  /** 队列观察（DEV-07）：按优先级分类计数。 */
  queueStats() {
    const byPriority = { codex: 0, phone: 0, phoneBackground: 0 };
    for (const job of this.queue) {
      if (job.priority <= PRIORITY.CODEX) byPriority.codex += 1;
      else if (job.priority <= PRIORITY.PHONE) byPriority.phone += 1;
      else byPriority.phoneBackground += 1;
    }
    return {
      queued: this.queue.length, draining: this.draining, byPriority, maxQueue: MAX_QUEUE,
      running: this.running, runningConcurrent: this.runningConcurrent, runningExclusive: this.runningExclusive, maxConcurrent: this.maxConcurrent,
      // 调度时延采样（最近 256 个任务）：waitedMs 是 hub 引入的排队等待，ranMs 是上游往返
      timing: this.timing.snapshot(),
    };
  }

  static #seq = 0;
  #clearDataLayers = null;

  /** 任务此刻能否派发。waitMs=null 表示等在途任务的完成事件；数值表示最晚等这么久（宽限计时）。 */
  #admission(job) {
    if (job.concurrent) {
      // 并发任务与任何任务都不互斥：只看在途并发上限
      return this.runningConcurrent < this.maxConcurrent ? { ok: true } : { ok: false, waitMs: null };
    }
    if (this.running === 0) return { ok: true };
    if (this.runningExclusive > 0) return { ok: false, waitMs: null }; // 另一个独占任务在跑：等它结束
    // 只剩并发任务在途：等它们让出，最多等到宽限到期（到点照常开始——透传 RPC 没有共享状态）
    const waitMs = this.exclusiveGraceMs - (Date.now() - job.enqueuedAt);
    return waitMs > 0 ? { ok: false, waitMs } : { ok: true };
  }

  /** 派发循环：按优先级顺序扫队列，能派发的就派发（不等完成），暂时不能的留在原位等下一次事件。
   *  独占任务之间保持严格先后。排在某个独占任务后面的并发任务，要等那个独占任务开始之后才能开始——
   *  后到的页面 RPC 不延长 Codex / CLI 的等待（它的等待只取决于它入队时已在途的任务，且最多一个宽限期）；
   *  独占任务一旦开始，后续并发任务照常派发（两者不互斥）。 */
  #drain() {
    if (this.draining) return;
    this.draining = true;
    let graceWait = null;
    let holdConcurrent = false;
    try {
      for (let index = 0; index < this.queue.length;) {
        const job = this.queue[index];
        if (holdConcurrent && job.concurrent) { index += 1; continue; }
        const verdict = this.#admission(job);
        if (verdict.ok) {
          this.queue.splice(index, 1);
          void this.#run(job);
          continue; // 不前进：下一个任务补到了当前位置
        }
        if (!job.concurrent) holdConcurrent = true;
        if (verdict.waitMs !== null) graceWait = Math.min(graceWait ?? Infinity, verdict.waitMs);
        index += 1;
      }
    } finally {
      this.draining = false;
    }
    if (graceWait === null) {
      if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = null; }
      return;
    }
    // 独占任务在等在途的并发任务让出：到宽限到期时再来一次（期间有任务完成也会触发 #drain）
    if (!this.graceTimer) {
      this.graceTimer = setTimeout(() => { this.graceTimer = null; this.#drain(); }, graceWait);
      this.graceTimer.unref?.();
    }
  }

  /** 执行一个任务（独占任务由 #drain 语义保证此刻没有其他任务在途；并发任务与其他并发任务并行）。 */
  async #run(job) {
    const startedAt = Date.now();
    this.running += 1;
    if (job.concurrent) this.runningConcurrent += 1; else this.runningExclusive += 1;
    let ok = false;
    try {
      const environment = await this.connect();
      // 单任务超时（DEF-010）：队列里只该有短任务（submitSend/history/list/透传 RPC），
      // 上游 RPC 无响应时不得堵死其他任务（一次挂死=全队列停摆）。
      const slot = { state: 'active', environment };
      let timer;
      try {
        const result = await new Promise((resolveTask, rejectTask) => {
          timer = setTimeout(() => { slot.state = 'timedOut'; rejectTask(taskTimeoutError()); }, job.timeoutMs ?? this.taskTimeoutMs);
          this.taskContext.run(slot, () => Promise.resolve().then(() => job.task(environment)).then(resolveTask, rejectTask));
        });
        if (slot.state === 'active') slot.state = 'settled';
        ok = true;
        job.resolve(result);
      } catch (error) {
        if (slot.state === 'active') slot.state = 'settled';
        throw error;
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      job.reject(error);
      // 连接失败：把断掉的这一代清掉，下一次调用会重建
      if (this.relay && !this.relay.connected) this.#teardown();
      // R-U1：请求侧失败（含后台重连已停的不可重试错误）→ 恢复后台重连；
      // 已连接时为无害 no-op（循环条件 !connected 直接退出）
      this.resumeReconnecting();
      if (['upstream-superseded', 'upstream-closed', 'auth-required'].includes(error?.code)) {
        // 连接级失败：把队列里剩余的全部拒绝，避免挂在半断的连接上
        while (this.queue.length) this.queue.shift().reject(error);
      }
    } finally {
      this.running -= 1;
      if (job.concurrent) this.runningConcurrent -= 1; else this.runningExclusive -= 1;
      const ranMs = Date.now() - startedAt;
      // R21：慢任务直接落日志（队列 timing 窗口会滚动丢失）——与等待路由回执、上游心跳超时按时间对账
      if (ranMs >= 10_000) log(`慢任务 priority=${job.priority} concurrent=${job.concurrent} limit=${job.timeoutMs}ms ran=${ranMs}ms ok=${ok}${job.label ? ' ' + job.label : ''}`);
      this.timing.record({ at: startedAt, label: job.label, priority: job.priority, concurrent: job.concurrent,
        waitedMs: startedAt - job.enqueuedAt, ranMs, ok });
      this.#drain();
    }
  }

  /**
   * 数据层入口（Codex attach 的会话 store）。返回的 acquireWorkspace(scope, agent) 与 vendored
   * relay.acquireWorkspace 同签名、同校验语义（agent 必须是包装后的 agent 实例）。
   *
   * OBS-04：桌面 zcodeAgentConnectionScope.remember() 对同一条连接的 kind\0workspace\0topic 只保留
   * 最新一条订阅。hub 只有一条上游连接——数据层若直连上游另起订阅，会把页面的托管订阅顶掉
   * （反之亦然；受控复现：Codex 读会话 → 页面订阅 resync 回 notOwned、不再收帧）。
   * 所以数据层的传输面挂在 broker 包装后的 agent 上：订阅/退订/恢复走 broker 引用计数，
   * 与页面共用同一条上游订阅；帧监听仍透传上游（帧内 subscriptionId 即共享订阅 id）。
   * 每个数据层一个 owner，引用计数按层隔离。
   * 生命周期与 vendored 一致：按工作区一层、引用计数、最后一个释放后 30s 空闲回收。
   */
  #buildAcquireWorkspace(relay, environmentAgent) {
    const channelFor = this.dataLayerChannelFor;
    if (typeof channelFor !== 'function') {
      // 未接 broker（装配契约测试等）：vendored 原版数据层
      return (scope, agent) => {
        if (agent !== environmentAgent) throw Error('ZCode official relay workspace identity mismatch');
        return relay.acquireWorkspace(scope, relay.services.zcodeAgentService);
      };
    }
    const upstream = this;
    const layers = new Map();
    this.#clearDataLayers = () => { for (const row of [...layers.values()]) row.dispose(); };
    return (scope, agent) => {
      if (upstream.relay !== relay || !relay.connected) throw Error('ZCode official relay is disconnected');
      if (agent !== environmentAgent || !scope?.workspacePath || scope.workspaceIdentity || scope.remoteSessionId) {
        throw Error('ZCode official relay workspace identity mismatch');
      }
      const key = scope.workspacePath;
      let row = layers.get(key);
      if (!row) {
        const ownerId = `codex-${randomUUID()}`;
        const layer = new SessionDataLayer({
          transport: createAgentConversationTransport(ProxyChannel.toService(channelFor(ownerId)), { workspacePath: key }),
        });
        row = {
          layer, count: 0, timer: null,
          dispose: () => {
            clearTimeout(row.timer);
            layers.delete(key);
            try { layer.dispose(); } catch { /* 已释放 */ }
            // 层销毁后兜底摘净该 owner 的全部引用（在途首订等未走常规退订的登记）
            try { void Promise.resolve(upstream.dataLayerRelease?.(ownerId)).catch(() => { /* 换代时随连接清理 */ }); } catch { /* 已释放 */ }
          },
        };
        layers.set(key, row);
      }
      clearTimeout(row.timer); row.timer = null; row.count++;
      let released = false;
      return { layer: row.layer, release() {
        if (released) return;
        released = true; row.count--;
        if (row.count === 0) row.timer = setTimeout(() => {
          if (row.count || layers.get(key) !== row) return;
          row.dispose();
        }, 30_000);
        row.timer.unref?.();
      } };
    };
  }

  #teardown() {
    try { this.#clearDataLayers?.(); } catch { /* 已释放 */ }
    this.#clearDataLayers = null;
    try { this.relay?.dispose(); } catch {}
    this.relay = null;
    this.environment = null;
    this.state = { ...this.state, connected: false };
    log('这一代连接已断开');
  }

  /** 当前这一代上游被动断开（桌面关远控 / 断网 / 心跳超时）：立刻作废并通知，再后台重连。
   *  连接建立期间的失败不在这里处理——由 connect() 的重试循环负责。 */
  #relayLost(generation, relay, reason) {
    if (this.closed || generation !== this.generation || this.relay !== relay) return;
    const code = typeof reason === 'string' && reason ? reason : 'upstream-disconnected';
    log(`上游连接被动断开（${code}），第 ${generation} 代结束`);
    this.#teardown();
    // R-U2：记录最近一次被动断开的原因与时间（连上后保留，作为历史事实）
    this.state = { ...this.state, connecting: false, connected: false, error: code,
      lastError: code, lastLostReason: code, lastLostAt: Date.now() };
    try { this.onLost?.(code); } catch { /* 观察者不阻断重连 */ }
    this.#reconnectInBackground();
  }

  /** 后台重连（DEF-021 + 0.8.2 R-U1）：keepReconnecting() 为真期间持续尝试（不再以页面在线为前提，
   *  ZCODE_HUB_ALWAYS_RECONNECT=0 可关）；单轮 connect() 自带 90s 预算（含等待设备上线，期间
   *  connecting:true 的语义保持不变）。退避：首次失败立即重试一次，之后 10s 起步指数退避到
   *  上限 120s 并加抖动。可重试错误（device-offline / heartbeat-timeout / socket-closed /
   *  rpc-degraded / terminal-replaced / connection-timeout / http-failed / desktop-rejected /
   *  invalid-* 等）持续重试；不可重试（auth-required / device-not-owned，以及生命周期类
   *  upstream-closed / upstream-superseded）即停——state.error 保留，只表示「当前未连接」，
   *  不表示不可恢复；下一次请求到来时经 resumeReconnecting() 再次尝试。 */
  #reconnectInBackground() {
    if (this.background || this.closed || !this.keepReconnecting?.()) return;
    const NON_RETRYABLE = new Set(['auth-required', 'device-not-owned', 'upstream-closed', 'upstream-superseded']);
    this.background = (async () => {
      try {
        let attempts = this.state.reconnectAttempts ?? 0;
        let immediate = attempts === 0; // 首轮失败后立即重试一次，之后才进入退避
        while (!this.closed && !this.connected && this.keepReconnecting?.()) {
          attempts += 1;
          this.state = { ...this.state, reconnectAttempts: attempts, nextRetryAt: null };
          try {
            await this.connect();
            return;
          } catch (error) {
            const code = error?.code || error?.reason || error?.message || 'unknown';
            if (this.closed || !this.keepReconnecting?.()) return;
            if (NON_RETRYABLE.has(code)) {
              log(`后台重连停止（${code}）；error 只表示当前未连接，下次请求到来时会再次尝试`);
              return;
            }
            const backoff = immediate ? 0
              : Math.min(10_000 * 2 ** (attempts - 2), 120_000) * (1 + Math.random() * 0.25);
            immediate = false;
            const nextRetryAt = Date.now() + Math.round(backoff);
            this.state = { ...this.state, reconnectAttempts: attempts, nextRetryAt };
            log(`后台重连未成功（${code}），${Math.round(backoff / 1000)}s 后再试（第 ${attempts} 次）`);
            await delay(backoff);
          }
        }
      } finally {
        this.background = null;
      }
    })();
  }

  /** R-U1：请求侧恢复入口——后台重连已停（如不可重试错误）时，下一次业务请求到来会经这里
   *  再启动一轮后台重连；同一错误会再次冒泡给该请求，但重连尝试也重新开始。 */
  resumeReconnecting() {
    this.#reconnectInBackground();
  }

  close() {
    this.closed = true;
    clearTimeout(this.graceTimer); this.graceTimer = null;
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

/** 服务面装配（server.mjs 同款；导出给装配契约测试用，RVT-01b）。
 *  channelWrapper 语义 = 包装后的 agent 通道对象（broker.wrappedAgentChannel()，含 call/listen），
 *  不是包装函数（DEF-003）。 */
export function buildAgentServices(relay, channelWrapper) {
  const rawAgent = relay.client.getChannel(ServiceChannels.ZCodeAgent);
  const agentChannel = channelWrapper ?? rawAgent;
  return {
    ...relay.services,
    zcodeAgentService: ProxyChannel.toService(agentChannel),
  };
}
