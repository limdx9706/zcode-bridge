import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// Hub 面的任务记录：一个任务一个完整 JSON，内存只留摘要。Direct 仍用整份数组文件。
const HEAVY = ['contract', 'attempts', 'frozen', 'evidence', 'result'];
export const metaOf = (task) => Object.fromEntries(Object.entries(task).filter(([key]) => !HEAVY.includes(key)));
const digest = text => createHash('sha256').update(text).digest('hex');
const corrupt = (file, reason) => Object.assign(new Error(`任务记录损坏，已停止加载且不改动原文件：${file}（${reason}）`),
  { code: 'task-store-corrupt' });
const parse = (file, text) => {
  try { return JSON.parse(text); }
  catch (error) { throw corrupt(file, error.message); }
};
const writeTask = (file, task) => {
  const tmp = `${file}.${randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify(task), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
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
      for (const task of rows) {
        if (!task?.task_id) throw corrupt(file, 'row without task_id');
        writeTask(path.join(staging, 'tasks', digest(task.task_id) + '.json'), task);
      }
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
  // 摘要按最近一次派单先后排列；重开后按 created_at 还原同一顺序。
  const index = new Map();
  const rows = fs.readdirSync(tasksDir).filter(name => /^[0-9a-f]{64}\.json$/.test(name))
    .map(name => {
      const task = parse(path.join(tasksDir, name), fs.readFileSync(path.join(tasksDir, name), 'utf8'));
      if (!task?.task_id) throw corrupt(path.join(tasksDir, name), 'missing task_id');
      return task;
    })
    .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
  for (const task of rows) index.set(task.task_id, metaOf(task));
  const full = id => {
    if (!index.has(id)) return undefined;
    const target = fileOf(id);
    const task = parse(target, fs.readFileSync(target, 'utf8'));
    if (task?.task_id !== id) throw corrupt(target, 'task_id mismatch');
    return task;
  };
  return {
    hub: true,
    all: () => [...index.values()],
    meta: id => index.get(id),
    full,
    put(task) {
      // 落盘成功后才换摘要；已有任务移到队尾，与派单后的列表顺序一致。
      writeTask(fileOf(task.task_id), task);
      index.delete(task.task_id);
      index.set(task.task_id, metaOf(task));
    },
  };
}
