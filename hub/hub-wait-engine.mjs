// hub 面等待引擎（0.7.0，R11 hub 面接线）：把剩余预算透传 service.inspect（readState）。
// 可独立导入测试；server.mjs 用 contextFor 注入目标解析。
// P3（0.8.0）：startSweeper 后台推进器——无调用方挂等也把 working 操作推进到终态并落盘
//（调用方断开重连秒回、tasks/get 与 GET /v1/operations/:id 直读缓存快照）。间隔 ZCODE_WAIT_SWEEP_MS。
import { waitSweepIntervalMs, waitMaxBudgetMs } from '../lib/execution-wait.mjs';
import { feedViewOf, inspectViewOf } from '../lib/session-service.mjs';

// R21：等待引擎读取的单任务上限。引擎 2–15s 就放弃一次读取，但被放弃的 RPC 仍占该目标的独占执行位
//（attach→detail→detach 是临界区，不能并发），原先要占到默认上限 90s——下一轮读取排在它后面，
// 桌面一慢完成检测就拖到分钟级。读取上限与引擎预算对齐：history 20s（常规 2–3s），状态读取 = 本轮预算 + 5s。
export const WAIT_READ_HISTORY_TIMEOUT_MS = 20_000;
export const WAIT_READ_STATE_SLACK_MS = 5_000;

// R29-1：等待观察者缓存闲置上限——最后一个使用者结束后保留 60s（短间隔续等复用同一订阅），过期释放。
// R30-1：闲置阈值可注入（ZCODE_WAIT_FEED_IDLE_MS，默认 60s 不变），受控测试用 1–2s 复现回收周期。
const feedIdleMs = () => {
  const raw = Number(process.env.ZCODE_WAIT_FEED_IDLE_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : 60_000;
};

// R30-4：订阅回收/新建各记一行（含原因与会话末 8 位）——E1 类「等待片挂到预算耗尽」
// 的事后对账依据（当时无日志，只能靠桌面日志的订阅时刻反推）。
const logFeed = (action, entry, detail = '') =>
  process.stderr.write(`[feed] ${action} session=${String(entry?.session_id ?? '').slice(-8)}${detail ? ` ${detail}` : ''}\n`);

export function createHubWaitEngine({ waitEngine, service, getContextByRef } = {}) {
  // R29-1：会话订阅观察者缓存（目标\0会话 → feed 句柄）。同会话多 waiter / sweeper 与页面消费者
  // 共享同一条上游托管订阅（broker refs 计数）；观察者闲置到期由 sweeper 释放（引用归零向上游退订）。
  // R30-1：inUse = 正在进行的 waitEngine.wait 调用数（调用方等待片与 sweeper 推进片都算）。
  const feedKeyOf = entry => `${entry.target ?? ''}\0${entry.session_id}`;
  const feedCache = new Map();
  const feedFor = (entry, targetCtx) => {
    const broker = targetCtx?.broker ?? null;
    if (!broker || typeof broker.conversationFeed !== 'function') return null;
    const key = feedKeyOf(entry);
    let cached = feedCache.get(key);
    if (!cached) { cached = { handle: null, lastUsedAt: 0, inUse: 0 }; feedCache.set(key, cached); }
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
      cached.handle = Object.assign(handle, {
        view: () => feedViewOf(handle),
        // R31-1：运行时退出时刻「在途与否」的判据——退出前最后一份权威投影的留底。退出事件到达
        // 后投影即失权（view() 为 null），在途工作只能从这里或引擎自己的观察判断；broker 无留底
        //（投影在退出时不权威）或句柄已失效返回 null。
        preExitView: () => {
          const raw = typeof handle.preExitState === 'function' ? handle.preExitState() : null;
          return raw && typeof raw === 'object' ? inspectViewOf(raw) : null;
        },
      });
      logFeed('create', entry, `target=${entry.target ?? '-'} idleMs=${feedIdleMs()}`);
    }
    return cached.handle;
  };
  // R30-1：在用计数。等待调用开始 +1、结束（返回/抛错/abort/预算耗尽）-1，调用方用 try/finally；
  // R30 缺陷根因即「回收只看 lastUsedAt、不看是否有等待片在用」——挂等中的订阅被闲置回收后，
  // 已失效句柄冒充健康，投影冻结到预算耗尽。闲置自最后一个使用者结束起算（release 归零时重置）。
  const acquireFeed = (entry, targetCtx) => {
    feedFor(entry, targetCtx); // 确保缓存条目存在（无 broker 环境不建条目，返回 null 即纯轮询路径）
    const cached = feedCache.get(feedKeyOf(entry));
    if (!cached) return null;
    cached.inUse += 1;
    cached.lastUsedAt = Date.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      cached.inUse = Math.max(0, cached.inUse - 1);
      if (cached.inUse === 0) cached.lastUsedAt = Date.now();
    };
  };
  const evictIdleFeeds = () => {
    const cutoff = Date.now() - feedIdleMs();
    for (const [key, cached] of feedCache) {
      if (cached.inUse > 0) continue; // R30-1：有等待片在用，绝不回收
      if (cached.lastUsedAt >= cutoff) continue;
      try { cached.handle?.dispose?.(); } catch { /* 已失效 */ }
      feedCache.delete(key);
      logFeed('evict', { session_id: key.split('\0')[1] },
        `target=${key.split('\0')[0] || '-'} idleMs=${Date.now() - cached.lastUsedAt} reason=idle-expired`);
    }
  };
  // 按句柄登记目标构造读者（wait 与 sweeper 共用一份路由逻辑）
  const readersFor = entry => {
    const targetCtx = getContextByRef(entry.target);
    const feed = feedFor(entry, targetCtx);
    return {
      // R31-2：kind='exit'（运行时退出后的读取）按引擎给的短上限设单任务上限，并换读取键——
      // callRead 同键合并的在途读可能正是被引擎放弃的那次常规读取（20 秒上限），不能并上去。
      readHistory: (op, { timeoutMs = null, kind = 'normal' } = {}) => targetCtx.up.callRead(
        kind === 'exit' ? `hist-exit:${op.session_id}` : `hist-summ:${op.session_id}`, 20,
        environment => service.history(environment, { session_id: op.session_id, limit: 60 }),
        { timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : WAIT_READ_HISTORY_TIMEOUT_MS }),
      readState: (op, { budgetMs, authoritative = false } = {}) => {
        // R29-1：订阅健康且投影就绪 → 权威视图直接来自订阅投影（零 RPC，不占独占执行位）；
        // 建立/恢复期或投影待复核时回落 attach→detail 权威读取（既有路径）。
        // R32-3：静默探测必须绕过投影——冻结的运行中投影会掩盖回合已结束；直接走 service.inspect。
        const view = authoritative ? null : feedViewOf(feed);
        if (view) return { ...view, verdict_source: 'subscription' };
        return targetCtx.up.call(10,
          environment => service.inspect(environment, { session_id: op.session_id, budgetMs: budgetMs ?? null }),
          { timeoutMs: Math.ceil(Number(budgetMs) > 0 ? Number(budgetMs) : WAIT_READ_HISTORY_TIMEOUT_MS) + WAIT_READ_STATE_SLACK_MS });
      },
      feed: () => feedFor(entry, targetCtx), // R30-1：每次取都重解析——drive 逐轮重取时拿到的是当前有效句柄
      // R29-2：句柄回合内的 permission 审批自动批准走 respond（与 zcode_resolve_interaction 同一条命令链）
      resolve: (op, answer) => targetCtx.up.call(10,
        environment => service.respond(environment, { session_id: op.session_id,
          interaction_id: answer.interactionId, option_id: answer.optionId }),
        { timeoutMs: 30_000 }),
    };
  };
  // 终态通知：前台等待与后台推进到达终态时各发一次，任务收尾按句柄定位同一次尝试。
  const terminalListeners = new Set();
  const notifyTerminal = (operationId, outcome) => {
    if (!['completed', 'failed', 'cancelled'].includes(outcome?.status)) return;
    for (const listener of terminalListeners) void Promise.resolve(listener(operationId, outcome)).catch(() => {});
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
        // R30-1：推进片同样是在用者——整片持有在用计数，任何结束路径（含读取抛错）经 finally 归还
        const release = acquireFeed(entry, getContextByRef(entry.target));
        let outcome = null;
        try { outcome = await waitEngine.wait(readersFor(entry), operationId, { budgetMs: chunkMs }); }
        catch { /* 读取失败下轮再试 */ }
        finally { release?.(); }
        notifyTerminal(operationId, outcome);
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
      // R30-1：整个等待片期间持有在用计数；`return await` 是刻意的——finally 必须等
      // 等待真正结束（返回/抛错/abort/预算耗尽）才归还计数。
      const release = acquireFeed(entry, getContextByRef(entry.target));
      let outcome;
      try { outcome = await waitEngine.wait(readersFor(entry), operationId, { ...options, callerWait: true }); }
      finally { release?.(); }
      notifyTerminal(operationId, outcome);
      return outcome;
    },
    sweepOnce,
    /** driver 自己落终态时转发通知（调用方可能已 abort，见 execution-wait 的 onSettled）。 */
    notifyTerminal,
    /** 终态事件的窄钩子；返回取消函数。 */
    onTerminal(listener) { terminalListeners.add(listener); return () => terminalListeners.delete(listener); },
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
    /** R30-4：等待引擎的订阅观察者列表（admin observe 用；只读、不含正文/令牌）。
     *  在用计数与闲置时长来自本引擎缓存；订阅状态/帧数/帧龄来自句柄 status。 */
    feedObservations() {
      return [...feedCache.entries()].map(([key, cached]) => {
        const [, sessionId = ''] = key.split('\0');
        const status = typeof cached.handle?.status === 'function' ? cached.handle.status() : null;
        return {
          session_id: sessionId.slice(-8),
          in_use: cached.inUse,
          refs: status?.refs ?? 0,
          sub_state: status?.subState ?? 'none',
          frames: status?.frames ?? 0,
          last_frame_age_s: status?.lastFrameAt > 0 ? Math.round((Date.now() - status.lastFrameAt) / 1000) : null,
          idle_ms: cached.inUse > 0 ? 0 : Math.max(0, Date.now() - cached.lastUsedAt),
          disposed: status?.disposed ?? false,
        };
      });
    },
  };
}
