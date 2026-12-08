// RPC 调度时延采样（只读观测，DEV-07 同族）：每个经 Upstream.call 入队的任务记「排队等待」与「执行」两段。
// 用来核对"hub 引入的等待≈0"——页面 RPC 的 waitedMs 应接近 0（并发派发），ranMs 是上游
//（中继 + 桌面）的往返，不属于 hub 的增量。只记标签（通道.方法）与毫秒数，不记参数与正文；环有界。
const RING_MAX_DEFAULT = 256;

const sum = values => values.reduce((total, value) => total + value, 0);
const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};
const block = values => ({
  mean: Math.round(sum(values) / values.length), p50: percentile(values, 0.5), p95: percentile(values, 0.95),
  max: Math.max(...values), sum: sum(values),
});
const summarize = rows => (rows.length
  ? { n: rows.length, wait: block(rows.map(row => row.waitedMs)), run: block(rows.map(row => row.ranMs)), failures: rows.filter(row => !row.ok).length }
  : null);

export function createRpcTiming({ ringMax = RING_MAX_DEFAULT } = {}) {
  const ring = [];
  return {
    /** entry: { label, priority, concurrent, waitedMs, ranMs, ok } */
    record(entry) {
      if (ring.length >= ringMax) ring.shift();
      ring.push(entry);
    },
    snapshot({ recent = 30 } = {}) {
      return {
        window: ring.length,
        concurrent: summarize(ring.filter(row => row.concurrent)),
        exclusive: summarize(ring.filter(row => !row.concurrent)),
        recent: ring.slice(-recent),
      };
    },
    reset() { ring.length = 0; },
  };
}
