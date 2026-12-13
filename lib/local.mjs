// 只读查询本地 ZCode 会话库：按会话 ID 找它所属的工作区。库一律只读打开。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Node 22 的 node:sqlite 仍带实验性警告；只静默这一类，其它警告照常打印。
const warningHandlers = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', warning => {
  if (warning.name !== 'ExperimentalWarning') warningHandlers.forEach(handler => handler.call(process, warning));
});
const { DatabaseSync } = await import('node:sqlite');

export const SESSION_ID = /^sess_[A-Za-z0-9-]{8,}$/;

export function dbPath() {
  return process.env.ZCODE_SESSION_DB_PATH || path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite');
}

export function openReadonly() {
  const file = dbPath();
  if (!fs.existsSync(file)) throw Object.assign(new Error('zcode-db-not-found'), { code: 'db-not-found' });
  return new DatabaseSync(file, { readOnly: true });
}

/** 返回 { sessionId, directory, title, timeUpdated }；找不到返回 null。 */
export function lookupSession(sessionId) {
  if (!SESSION_ID.test(sessionId)) throw Object.assign(new Error('invalid-session-id'), { code: 'invalid-session-id' });
  const db = openReadonly();
  try {
    const row = db.prepare(
      'select id, directory, title, time_updated from session where id = ? and time_deleted is null',
    ).get(sessionId);
    return row ? { sessionId: row.id, directory: row.directory, title: row.title, timeUpdated: row.time_updated } : null;
  } finally {
    db.close();
  }
}

/** 某工作区最近更新的会话 ID（给需要“锚点会话”的列表动作用）。 */
export function latestSessionId(directory) {
  const db = openReadonly();
  try {
    const row = db.prepare(
      'select id from session where directory = ? and time_deleted is null order by time_updated desc limit 1',
    ).get(directory);
    return row?.id ?? null;
  } finally {
    db.close();
  }
}
