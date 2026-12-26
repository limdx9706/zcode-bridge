import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// Hub 面的任务记录：一个任务一个完整 JSON，内存只留白名单摘要。Direct 仍用整份数组文件。
// 摘要只保留排序与归属所需字段，历史尝试和冻结证据留在分片里按需读取。
const KEEP = ['task_id', 'session_id', 'device', 'workspace', 'status', 'attempt', 'version',
  'operation_id', 'command_id', 'queued_at', 'depends_on', 'last_error', 'model', 'effort', 'policy',
  'order'];
export const metaOf = (task) => Object.fromEntries(KEEP.filter(key => task[key] !== undefined)
  .map(key => [key, task[key]]));
// 采证成功由 handleTask 写证据的同次事务里的 digest + evidence 派生，作为 Hub 内部标记（不对外暴露）。
export const collectedOf = task => !!(task?.digest && task?.evidence);
const digest = text => createHash('sha256').update(text).digest('hex');
const corrupt = (file, reason) => Object.assign(new Error(`任务记录损坏，已停止加载且不改动原文件：${file}（${reason}）`),
  { code: 'task-store-corrupt' });
const parse = (file, text) => {
  try { return JSON.parse(text); }
  catch (error) { throw corrupt(file, error.message); }
};
// 分片信封带 key 与 order：key 与文件名互证，order 在重启后还原派单先后。
const writeTask = (file, key, order, task) => {
  const tmp = `${file}.${randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify({ key, order, task }), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
};
const readTask = (file, key) => {
  const raw = parse(file, fs.readFileSync(file, 'utf8'));
  if (raw?.key !== key || digest(raw.task?.task_id ?? '') !== key)
    throw corrupt(file, 'key mismatch');
  return raw;
};

// 旧数组只迁移一次：整份写进临时目录后原子发布，原文件保留供核对。中断后重开即重试。
function migrate(file, dir) {
  if (fs.existsSync(dir)) return;
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const staging = `${dir}.migrating-${randomUUID()}`;
  fs.mkdirSync(path.join(staging, 'tasks'), { recursive: true, mode: 0o700 });
  try {
    if (fs.existsSync(file)) {
      const rows = parse(file, fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(rows)) throw corrupt(file, 'not an array');
      const seen = new Set();
      rows.forEach((task, order) => {
        if (!task?.task_id) throw corrupt(file, 'row without task_id');
        if (seen.has(task.task_id)) throw corrupt(file, `duplicate task_id ${task.task_id}`);
        seen.add(task.task_id);
        const key = digest(task.task_id);
        writeTask(path.join(staging, 'tasks', key + '.json'), key, order, task);
      });
    }
    try { fs.renameSync(staging, dir); }
    catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

export function fileStore(root, owner) {
  const file = path.join(root, 'tasks-' + digest(JSON.stringify(owner)) + '.json');
  const dir = file.slice(0, -'.json'.length) + '.d';
  const tasksDir = path.join(dir, 'tasks');
  migrate(file, dir);
  const fileOf = id => path.join(tasksDir, digest(id) + '.json');
  // 重开逐条读完整分片、只留摘要，再按 order 排序：同毫秒与重启后顺序一致。
  const index = new Map();
  const operations = new Map();
  const queued = new Set();
  const remember = (task, key, order) => {
    const id = task.task_id;
    const previous = index.get(id);
    if (previous?.operation_id) operations.delete(previous.operation_id);
    if (task.operation_id) operations.set(task.operation_id, id);
    if (task.status === 'queued') queued.add(id);
    else queued.delete(id);
    index.set(id, { ...metaOf(task), order, key, collected: collectedOf(task) });
  };
  let maxOrder = -1;
  for (const name of fs.readdirSync(tasksDir).filter(name => /^[0-9a-f]{64}\.json$/.test(name))) {
    const target = path.join(tasksDir, name);
    const { key, order, task } = readTask(target, name.slice(0, -'.json'.length));
    const id = task.task_id;
    if (index.has(id)) throw corrupt(target, `duplicate task_id ${id}`);
    if (!Number.isSafeInteger(order)) throw corrupt(target, 'missing order');
    remember(task, key, order);
    maxOrder = Math.max(maxOrder, order);
  }
  // key/order/collected 都是内部字段，对外的 all/meta/pending 一律剥掉。
  const strip = ({ key, collected, ...meta }) => meta;
  const ordered = () => [...index.values()].sort((a, b) => a.order - b.order).map(strip);
  const full = id => {
    if (!index.has(id)) return undefined;
    const { task } = readTask(fileOf(id), digest(id));
    return task;
  };
  return {
    hub: true,
    all: ordered,
    queued: () => [...queued].map(id => strip(index.get(id))),
    byOperation: operation => {
      const row = index.get(operations.get(operation));
      return row && strip(row);
    },
    meta: id => { const meta = index.get(id); return meta ? strip(meta) : undefined; },
    full,
    // 仅供 collector：执行中/刚结束且尚未采到证据的摘要（采证标记来自 digest + evidence）。
    pending: operation => {
      const rows = operation ? [index.get(operations.get(operation))] : [...index.values()];
      return rows.filter(meta => meta && ['running', 'evidence_incomplete'].includes(meta.status) && !meta.collected)
        .sort((a, b) => a.order - b.order).map(strip);
    },
    put(task) {
      const id = task.task_id, key = digest(id), prev = index.get(id);
      // 普通更新留在原位；新派与重新派发（attempt 增大）进队尾。落盘成功后才换摘要。
      const order = !prev || (task.attempt ?? 0) > (prev.attempt ?? 0) ? maxOrder + 1 : prev.order;
      writeTask(fileOf(id), key, order, task);
      maxOrder = Math.max(maxOrder, order);
      remember(task, key, order);
    },
  };
}
