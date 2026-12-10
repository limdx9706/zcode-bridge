// hub 面等待引擎（0.7.0，R11 hub 面接线）：把剩余预算透传 service.inspect（readState）。
// 可独立导入测试；server.mjs 用 contextFor 注入目标解析。
// P3（0.8.0）：startSweeper 后台推进器——无调用方挂等也把 working 操作推进到终态并落盘
//（调用方断开重连秒回、tasks/get 与 GET /v1/operations/:id 直读缓存快照）。间隔 ZCODE_WAIT_SWEEP_MS。
import { waitSweepIntervalMs, waitMaxBudgetMs } from '../lib/execution-wait.mjs';
import { feedViewOf } from '../lib/session-service.mjs';

// R21：等待引擎读取的单任务上限。引擎 2–15s 就放弃一次读取，但被放弃的 RPC 仍占该目标的独占执行位
//（attach→detail→detach 是临界区，不能并发），原先要占到默认上限 90s——下一轮读取排在它后面，
// 桌面一慢完成检测就拖到分钟级。读取上限与引擎预算对齐：history 20s（常规 2–3s），状态读取 = 本轮预算 + 5s。
export const WAIT_READ_HISTORY_TIMEOUT_MS = 20_000;
export const WAIT_READ_STATE_SLACK_MS = 5_000;

// R29-1：等待观察者缓存闲置上限——最后一个 waiter 结束后保留 60s（短间隔续等复用同一订阅），过期释放。
const FEED_IDLE_MS = 60_000;

export function createHubWaitEngine({ waitEngine, service, getContextByRef } = {}) {
  // R29-1：会话订阅观察者缓存（目标\0会话 → feed 句柄）。同会话多 waiter / sweeper 与页面消费者
  // 共享同一条上游托管订阅（broker refs 计数）；观察者闲置到期由 sweeper 释放（引用归零向上游退订）。
  const feedCache = new Map();
  const feedFor = (entry, targetCtx) => {
    const broker = targetCtx?.broker ?? null;
    if (!broker || typeof broker.conversationFeed !== 'function') return null;
    const key = `${entry.target ?? ''}\0${entry.session_id}`;
    let cached = feedCache.get(key);
    if (!cached) { cached = { handle: null, lastUsedAt: 0 }; feedCache.set(key, cached); }
    cached.lastUsedAt = Date.now();
    if (!cached.handle) {
      const handle = broker.conversationFeed(entry.session_id, {
        workspacePath: entry.workspace ?? null,
        // 句柄没带 workspace（旧登记）时经一次权威读取解析（feed 建立后不再需要）。
        resolveWorkspacePath: async () => {
          const state = await targetCtx.up.call(10,
            environment => service.state(environment, { session_id: entry.session_id }),
            { timeoutMs: 15_000 });
          return state?.session?.workspace ?? null;
        },
      });
      handle.observeRuntimeExit();
      // 引擎的门控与 readState 都吃「权威投影视图」——挂到句柄上（投影未就绪/待复核返回 null）。
      cached.handle = Object.assign(handle, { view: () => feedViewOf(handle) });
    }
    return cached.handle;
  };
  const evictIdleFeeds = () => {
    const cutoff = Date.now() - FEED_IDLE_MS;
    for (const [key, cached] of feedCache) {
      if (cached.lastUsedAt >= cutoff) continue;
      try { cached.handle?.dispose?.(); } catch { /* 已失效 */ }
      feedCache.delete(key);
    }
  };
  // 按句柄登记目标构造读者（wait 与 sweeper 共用一份路由逻辑）
  const readersFor = entry => {
    const targetCtx = getContextByRef(entry.target);
    const feed = feedFor(entry, targetCtx);
    return {
      readHistory: op => targetCtx.up.callRead(`hist-summ:${op.session_id}`, 20,
        environment => service.history(environment, { session_id: op.session_id, limit: 60 }),
        { timeoutMs: WAIT_READ_HISTORY_TIMEOUT_MS }),
      readState: (op, { budgetMs } = {}) => {
        // R29-1：订阅健康且投影就绪 → 权威视图直接来自订阅投影（零 RPC，不占独占执行位）；
        // 建立/恢复期或投影待复核时回落 attach→detail 权威读取（既有路径）。
        const view = feedViewOf(feed);
        if (view) return { ...view, verdict_source: 'subscription' };
        return targetCtx.up.call(10,
          environment => service.inspect(environment, { session_id: op.session_id, budgetMs: budgetMs ?? null }),
          { timeoutMs: Math.ceil(Number(budgetMs) > 0 ? Number(budgetMs) : WAIT_READ_HISTORY_TIMEOUT_MS) + WAIT_READ_STATE_SLACK_MS });
      },
      feed: () => feed,
      // R29-2：句柄回合内的 permission 审批自动批准走 respond（与 zcode_resolve_interaction 同一条命令链）
      resolve: (op, answer) => targetCtx.up.call(10,
        environment => service.respond(environment, { session_id: op.session_id,
          interaction_id: answer.interactionId, option_id: answer.optionId }),
        { timeoutMs: 30_000 }),
    };
  };
  let sweeperTimer = null;
  let sweeping = false;
  // R15/R17：无进展降级。指纹含 fresh 内容信号（条数/末条 id/末条状态）与分类字段，但**不含
  // _stableCount**（静默重复计数的变化不算进展——流式任务里它被反复重置，曾致活任务被误判）。
  // 判定条件（R17-3）：连续 NO_PROGRESS_CHUNKS 个 chunk 指纹不变 **且** 距上次真实进展
  // （entry._lastProgressAt，writeBack 随 fresh 变化刷新）≥ ZCODE_WAIT_NO_PROGRESS_MS（默认 10 分钟）。
  const NO_PROGRESS_CHUNKS = 3;
  const noProgressMinMs = () => {
    const raw = Number(process.env.ZCODE_WAIT_NO_PROGRESS_MS);
    return Number.isInteger(raw) && raw > 0 ? raw : 600_000;
  };
  const noProgressCounts = new Map();
  const progressFingerprint = entry =>
    `${entry.state}|${entry._classifyTimeouts ?? ''}|${entry._classifyCapMs ?? ''}|${entry.verdict_source ?? ''}|${entry._freshCount ?? ''}|${entry._freshLastId ?? ''}|${entry._freshLastStatus ?? ''}`;
  const sweepOnce = async ({ chunkMs, noProgressMinMs: minProgressMs = noProgressMinMs(), maxTrackMs = waitMaxBudgetMs() } = {}) => {
    if (sweeping) return; // 上轮未结束不重入（大量长任务时防止 tick 堆积）
    sweeping = true;
    try {
      evictIdleFeeds(); // R29-1：闲置观察者释放（引用归零向上游退订）
      // workingOperationIds 已排除正在被 waiter 驱动（inflight）的条目；单条失败不阻断其余。
      // R15：按注册先后倒序（新 op 优先，created_seq 决胜同毫秒）——旧僵尸条目不再排在新 op 前面拖死整轮推进。
      const inflight = new Set(waitEngine.inflightOperationIds());
      const ordered = waitEngine.workingOperationIds()
        .map(id => waitEngine.get(id))
        .filter(Boolean)
        .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0) || (b.created_seq ?? 0) - (a.created_seq ?? 0))
        .map(entry => entry.operation_id);
      for (const operationId of ordered) {
        // R17-2：竞态防御——取集合与本条目处理之间的窗口里若有 waiter 开始驱动，跳过本 tick：
        // 客户端挂等中的条目绝不参与 no-progress 计数（ sweeper 自己驱动造成的 inflight 不影响
        // 「驱动前/驱动后」指纹比较的既有结构）。
        if (inflight.has(operationId) || waitEngine.inflightOperationIds().includes(operationId)) continue;
        const entry = waitEngine.get(operationId);
        if (!entry) continue;
        // 上限保护：单个句柄「最后一次有人等待」起最长追踪 3 小时（与 ZCODE_WAIT_MAX_MS 同源），
        // 无人续等满上限转 unknown/stale（不是 completed——追踪超时不代表执行完成）；有调用方
        // 持续续等就一直追踪（last_waited_at 随每次 API 等待刷新、落盘，重启后同样适用）。
        if (Date.now() - (entry.last_waited_at ?? entry.created_at ?? 0) >= maxTrackMs) {
          waitEngine.markUntracked(operationId, 'stale');
          noProgressCounts.delete(operationId);
          continue;
        }
        const fingerprint = progressFingerprint(entry);
        try { await waitEngine.wait(readersFor(entry), operationId, { budgetMs: chunkMs }); }
        catch { /* 读取失败下轮再试 */ }
        const after = waitEngine.get(operationId);
        if (!after || after.state !== 'working') { noProgressCounts.delete(operationId); continue; }
        const lastProgressAt = after._lastProgressAt ?? after.created_at ?? Date.now();
        // R18-5：存在在途工作（waiting_on=background）不判 no-progress——任务活着，
        // 只是在等后台 shell / 子代理 / Goal；后台签名变化已在引擎侧刷新 _lastProgressAt。
        // R25-B：排队中的延迟输入（waiting_on=queue）同样不判 no-progress——输入还没开始，是可解释的等待
        const stagnant = after.waiting_on !== 'background' && after.waiting_on !== 'queue'
          && progressFingerprint(after) === fingerprint
          && Date.now() - lastProgressAt >= minProgressMs;
        if (stagnant) {
          const count = (noProgressCounts.get(operationId) ?? 0) + 1;
          noProgressCounts.set(operationId, count);
          if (count >= NO_PROGRESS_CHUNKS) {
            waitEngine.markUntracked(operationId, 'no-progress');
            noProgressCounts.delete(operationId);
          }
        } else {
          noProgressCounts.delete(operationId);
        }
      }
    } finally { sweeping = false; }
  };
  return {
    register: fields => waitEngine.register(fields),
    // R25-D：hub 排队输入的归位与失败（service.submitSend 经 engine 调用）
    adoptDeferred: (...args) => waitEngine.adoptDeferred(...args),
    failDeferred: (...args) => waitEngine.failDeferred(...args),
    // R28-A：取消未派发的排队输入；等待路由仍按句柄原目标，不受调用方默认设备影响
    cancelDeferred: (...args) => waitEngine.cancelDeferred(...args),
    get: operationId => waitEngine.get(operationId),
    wait: async (_binder, operationId, options = {}) => {
      const entry = waitEngine.get(operationId);
      if (!entry) throw Object.assign(new Error(`等待句柄不存在：${operationId}`), { code: 'operation-unknown' });
      // 走到这里的是真实调用方的等待（后台推进器直接调 waitEngine.wait，不经本包装）：
      // 刷新追踪锚点 last_waited_at——「最后一次有人等待起 3 小时无人续等才过期」。
      return waitEngine.wait(readersFor(entry), operationId, { ...options, callerWait: true });
    },
    /** P3 后台推进器：周期扫描 working 条目，逐条做一小片合并等待（复用同一 drive/inflight 合并），
     *  终态写回并落盘。返回 stop()；默认间隔 ZCODE_WAIT_SWEEP_MS（默认 5s），计时器 unref 不阻塞退出。
     *  R14：chunkMs 默认 30000——真实桌面实测 readHistory ≈3s、readState（attach→detail）≈4.7–5.6s，
     *  首次推进还含 cap 阶梯（2000/4000 超时）与轮询退避，一轮完整推进 ≈10–25s；chunk 必须
     *  容得下它，否则条目永远推进不到终态（调用方重连无法秒回缓存）。 */
    startSweeper({ intervalMs = waitSweepIntervalMs(), chunkMs = 30000, noProgressMinMs, maxTrackMs } = {}) {
      this.stopSweeper();
      sweeperTimer = setInterval(() => { void sweepOnce({ chunkMs, noProgressMinMs, maxTrackMs }).catch(() => {}); }, intervalMs);
      sweeperTimer.unref?.();
      return () => this.stopSweeper();
    },
    stopSweeper() {
      if (sweeperTimer) { clearInterval(sweeperTimer); sweeperTimer = null; }
    },
    /** R29-3 返工：Goal CAS 重发用的最新绑定——同会话已有健康订阅投影时取 raw 快照的
     *  revision/logEpoch（零 RPC，比 attach→detail 重读新，流式会话里是唯一追得上的来源）。
     *  投影未建立/未就绪返回 null，调用方回落 stale ACK 的 revisionAtDecision 或重读 detail。 */
    goalBindingFor(sessionId) {
      for (const cached of feedCache.values()) {
        const handle = cached?.handle;
        if (!handle || typeof handle.rawState !== 'function' || typeof handle.healthy !== 'function') continue;
        if (handle.healthy() === false) continue;
        if (typeof handle.viewFresh === 'function' && handle.viewFresh() === false) continue;
        const raw = handle.rawState();
        if (!raw || raw.sessionId !== sessionId || !raw.control) continue;
        return { revision: Number.isSafeInteger(raw.revision) ? raw.revision : null,
          logEpoch: typeof raw.logEpoch === 'string' ? raw.logEpoch : null };
      }
      return null;
    },
  };
}
