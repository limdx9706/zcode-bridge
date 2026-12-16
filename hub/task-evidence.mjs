import { handleTask } from '../lib/collaboration/service.mjs';
import { collectedOf } from '../lib/collaboration/task-files.mjs';

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const finished = entry => TERMINAL.has(entry?.state ?? entry?.status);

// 任务收尾：本次执行落到 running 时登记一次核对，等待引擎的 driver 终态通知与启动对账共同收口。
// 按 entry.target 定向找 store，按目标 + command_id 去重，是否已采证从 digest + evidence 派生。
export function createTaskCollector({ entries, storeFor, engine, services, warn = () => {} }) {
  const collecting = new Set();
  const keyOf = (ref, commandId) => `${ref}\0${commandId}`;
  async function settle(ref, store, task, entry) {
    const key = keyOf(ref, task.command_id);
    if (collecting.has(key)) return false;
    collecting.add(key);
    try {
      store.settle(task.operation_id, entry, { ...entry, status: entry.state ?? entry.status });
      // 采集期间若已换到新尝试，旧执行的结论与证据都留在历史尝试里，不写进当前尝试。
      const live = store.get(task.task_id);
      if (live?.command_id !== task.command_id || live.status !== 'evidence_incomplete' || collectedOf(live)) return false;
      await handleTask(store, 'zcode_task_inspect', { task_id: task.task_id, view: 'evidence' }, services(ref));
      // 成功与否由 handleTask 同次事务写入的 digest + evidence 决定：失败不写，留待 inspect/启动重试。
      return true;
    } catch (error) {
      warn(error?.code ?? 'unavailable');
      return false;
    } finally { collecting.delete(key); }
  }
  // 启动、晚登记与终态共用：核对目标与会话，按 operation_id 精准定位本次尝试。
  async function check(operationId, ref, store = storeFor(ref)) {
    const entry = engine.get(operationId);
    if (!finished(entry)) return;
    if (entry.target && entry.target !== ref) return;
    if (!store) { warn('target-store-missing'); return; }
    const task = store.pendingEvidence().find(t => t.operation_id === operationId
      && (!entry.session_id || t.session_id === entry.session_id));
    if (task) await settle(ref, store, task, entry);
  }
  // 启动一次性对账：仍在运行、执行却已结束且没有证据的记录。每个目标独立隔离。
  async function reconcile() {
    for (const { ref } of entries()) {
      try {
        const store = storeFor(ref);
        if (!store) { warn('target-store-missing'); continue; }
        for (const task of store.pendingEvidence()) {
          if (!task.operation_id || collecting.has(keyOf(ref, task.command_id))) continue;
          await check(task.operation_id, ref, store);
        }
      } catch (error) { warn(error?.code ?? 'unavailable'); }
    }
  }
  async function onTerminal(operationId) {
    const entry = engine.get(operationId);
    if (!finished(entry)) return;
    // 正常路径按句柄目标定向；旧句柄没带 target 时只在已登记目标里按 operation_id 找。
    const targets = entry.target ? [{ ref: entry.target }] : entries();
    for (const { ref } of targets) {
      try { await check(operationId, ref); }
      catch (error) { warn(error?.code ?? 'unavailable'); }
    }
  }
  // 终态可能早于任务登记句柄：本次尝试第一次落到 running 后补查一次，不轮询。
  function onRunning(ref, task) {
    if (!task?.operation_id) return;
    setTimeout(() => { void check(task.operation_id, ref).catch(error => warn(error?.code ?? 'unavailable')); }, 0).unref?.();
  }
  return { onTerminal, onRunning, reconcile };
}
