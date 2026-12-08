// hub 面等待引擎（0.7.0，R11 hub 面接线）：把剩余预算透传 service.inspect（readState）。
// 可独立导入测试；server.mjs 用 contextFor 注入目标解析。
// P3（0.8.0）：startSweeper 后台推进器——无调用方挂等也把 working 操作推进到终态并落盘
//（调用方断开重连秒回、tasks/get 与 GET /v1/operations/:id 直读缓存快照）。间隔 ZCODE_WAIT_SWEEP_MS。
import { waitSweepIntervalMs } from '../lib/execution-wait.mjs';

export function createHubWaitEngine({ waitEngine, service, getContextByRef } = {}) {
  // 按句柄登记目标构造读者（wait 与 sweeper 共用一份路由逻辑）
  const readersFor = entry => {
    const targetCtx = getContextByRef(entry.target);
    return {
      readHistory: op => targetCtx.up.callRead(`hist-summ:${op.session_id}`, 20,
        environment => service.history(environment, { session_id: op.session_id, limit: 60 })),
      readState: (op, { budgetMs } = {}) => targetCtx.up.call(10,
        environment => service.inspect(environment, { session_id: op.session_id, budgetMs: budgetMs ?? null })),
    };
  };
  let sweeperTimer = null;
  let sweeping = false;
  const sweepOnce = async ({ chunkMs }) => {
    if (sweeping) return; // 上轮未结束不重入（大量长任务时防止 tick 堆积）
    sweeping = true;
    try {
      // workingOperationIds 已排除正在被 waiter 驱动（inflight）的条目；单条失败不阻断其余
      for (const operationId of waitEngine.workingOperationIds()) {
        const entry = waitEngine.get(operationId);
        if (!entry) continue;
        try { await waitEngine.wait(readersFor(entry), operationId, { budgetMs: chunkMs }); }
        catch { /* 读取失败下轮再试 */ }
      }
    } finally { sweeping = false; }
  };
  return {
    register: fields => waitEngine.register(fields),
    get: operationId => waitEngine.get(operationId),
    wait: async (_binder, operationId, options = {}) => {
      const entry = waitEngine.get(operationId);
      if (!entry) throw Object.assign(new Error(`等待句柄不存在：${operationId}`), { code: 'operation-unknown' });
      return waitEngine.wait(readersFor(entry), operationId, options);
    },
    /** P3 后台推进器：周期扫描 working 条目，逐条做一小片合并等待（复用同一 drive/inflight 合并），
     *  终态写回并落盘。返回 stop()；默认间隔 ZCODE_WAIT_SWEEP_MS（默认 5s），计时器 unref 不阻塞退出。
     *  R14：chunkMs 默认 30000——真实桌面实测 readHistory ≈3s、readState（attach→detail）≈4.7–5.6s，
     *  首次推进还含 cap 阶梯（2000/4000 超时）与轮询退避，一轮完整推进 ≈10–25s；chunk 必须
     *  容得下它，否则条目永远推进不到终态（调用方重连无法秒回缓存）。 */
    startSweeper({ intervalMs = waitSweepIntervalMs(), chunkMs = 30000 } = {}) {
      this.stopSweeper();
      sweeperTimer = setInterval(() => { void sweepOnce({ chunkMs }).catch(() => {}); }, intervalMs);
      sweeperTimer.unref?.();
      return () => this.stopSweeper();
    },
    stopSweeper() {
      if (sweeperTimer) { clearInterval(sweeperTimer); sweeperTimer = null; }
    },
  };
}
