import { handleTask } from '../lib/collaboration/service.mjs';

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const finished = entry => TERMINAL.has(entry?.state ?? entry?.status);

// 任务收尾：一次执行到达终态后，按目标和 operation_id 找到同一次尝试，先落前台等待的结论，
// 再采集证据与压缩。调用来源是终态事件、任务路由后的补查和启动对账。
export function createTaskCollector({ entries, engine, services, warn = () => {} }) {
  const collecting = new Set();
  // 本次进程内已采集过（成功、缺材料或失败）的尝试：之后的终态事件与补查不再读它的会话。
  const collected = new Set();
  const unmatched = new Set();
  // 运行中的任务，以及前台等待已结算、尚无证据的任务。
  const pending = t => ['running', 'evidence_incomplete'].includes(t.status) && !collected.has(t.command_id);
  const holding = (store, operationId) => store.list().find(t => pending(t) && t.operation_id === operationId);
  async function settle(ref, store, task, entry) {
    if (collecting.has(task.command_id)) return false;
    collecting.add(task.command_id);
    try {
      store.settle(task.operation_id, entry, { ...entry, status: entry.state ?? entry.status });
      // 采集期间若已换到新尝试，旧执行的结论与证据都留在历史尝试里，不写进当前尝试。
      const live = store.list().find(t => t.task_id === task.task_id);
      if (live?.command_id !== task.command_id || live.status !== 'evidence_incomplete') return false;
      await handleTask(store, 'zcode_task_inspect', { task_id: task.task_id, view: 'evidence' }, services(ref));
      return true;
    } catch (error) {
      // 采集失败的任务停在 evidence_incomplete，原 inspect 调用会重新采集。
      warn(error?.code ?? 'unavailable');
      return false;
    } finally { collected.add(task.command_id); collecting.delete(task.command_id); }
  }
  let reconciling = false;
  async function reconcile() {
    if (reconciling) return;
    reconciling = true;
    try {
      for (const { ref, store } of entries())
        for (const task of store.list()) {
          if (!task.operation_id || !pending(task) || collecting.has(task.command_id)) continue;
          const entry = engine.get(task.operation_id);
          if (finished(entry)) await settle(ref, store, task, entry);
        }
    } catch (error) { warn(error?.code ?? 'unavailable'); } finally { reconciling = false; }
  }
  async function onTerminal(operationId) {
    let found = false;
    for (const { ref, store } of entries()) {
      const task = holding(store, operationId);
      if (!task) continue;
      found = true;
      const entry = engine.get(operationId);
      if (finished(entry)) await settle(ref, store, task, entry);
    }
    // 执行先于任务登记句柄结束：稍后补查一次，不轮询。
    if (!found && !unmatched.has(operationId)) {
      unmatched.add(operationId);
      setTimeout(() => { if (unmatched.delete(operationId)) void reconcile(); }, 3000).unref?.();
    }
  }
  return { onTerminal, reconcile };
}
