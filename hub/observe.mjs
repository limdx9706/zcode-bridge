// 可观察性（DEV-07）：只读事件环 + 采集器。事件只含 actor/类型/代际/原因等元数据，
// 绝不记录令牌或消息正文；观察不能反向决定业务状态（只读）。
const RING_MAX_DEFAULT = 512;

export function createObserver({ ringMax = RING_MAX_DEFAULT, now = Date.now } = {}) {
  const ring = [];
  let dropped = 0;
  const push = event => {
    if (ring.length >= ringMax) {
      // 有界：丢最旧并计数，不无界增长
      ring.shift();
      dropped += 1;
    }
    ring.push(event);
  };
  return {
    /** event(type, fields) —— fields 必须已脱敏（调用方责任） */
    event(type, fields = {}) {
      push({ type, at: now(), ...fields });
    },
    tail(n = 100) {
      return ring.slice(-Math.max(1, Math.min(n, ringMax)));
    },
    stats() {
      return { ringSize: ring.length, ringMax, droppedOldest: dropped };
    },
  };
}

/** 组装 /v1/admin/observe 响应（只读装配；不触发任何业务动作）。 */
export function assembleObserveReport({ registry, upstreams, broker, bridges, queueStats, observer, waitFeeds }) {
  return {
    at: new Date().toISOString(),
    targets: registry.snapshot(),
    queue: queueStats,
    bridges: bridges(),
    upstreams: upstreams ?? null,
    subscriptions: broker?.observeSubscriptions?.() ?? [],
    // R30-4：等待引擎的会话订阅观察者（在用计数/闲置时长/帧龄）——与 subscriptions 的上游
    // 引用对照，诊断「挂等中的订阅是否被回收」这类等待面问题。
    waitFeeds: waitFeeds ?? [],
    flows: broker?.observeFlows?.() ?? [],
    ledger: broker?.observeLedgerStats?.() ?? { size: 0, settled: 0, pending: 0 },
    process: { rssBytes: process.memoryUsage().rss, pid: process.pid },
    events: observer.tail(150),
    eventStats: observer.stats(),
  };
}
