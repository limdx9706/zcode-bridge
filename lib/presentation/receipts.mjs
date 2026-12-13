import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { home } from '../auth.mjs';

export function redact(value) {
  return JSON.parse(
    JSON.stringify(value, (k, v) => {
      if (/^(authorization|cookie|password|token|secret|api[_-]?key|jwt|adminToken|access_token)$/i.test(k))
        return '[redacted]';
      return typeof v === 'string'
        ? v.replace(/\bBearer\s+\S+|(?:password|token|api[_-]?key|secret)\s*[=:]\s*\S+/gi, '[redacted]')
        : v;
    }),
  );
}
export function nextAction(r) {
  if (r.next_action) return r.next_action;
  if (/rate_limited|quota|额度不足|insufficient_quota/i.test(JSON.stringify(r.last_error ?? r.error)))
    return 'resolve_provider';
  if (r.error === 'send-unconfirmed') return 'reconcile_send';
  if (r.status === 'unknown')
    return r.connection_lost || r.error === 'upstream-unreachable' ? 'resume_wait' : 'inspect_history';
  if (r.error) return 'diagnose';
  return (
    {
      working: 'resume_wait',
      input_required: 'resolve_interaction',
      stalled: 'inspect_blocker',
      completed: 'inspect_evidence',
      failed: 'diagnose',
      cancelled: 'inspect_interruption',
    }[r.status] ?? (r.operation_id ? 'wait' : undefined)
  );
}
export function compact(r) {
  const out = { ...r };
  if (r.preexisting_background) out.preexisting_background = { count: r.preexisting_background.count };
  if (Array.isArray(r.background) && r.status === 'completed') {
    const exceptions = r.background.filter(
      (w) => !['completed', 'resultPending', 'succeeded'].includes(w.status),
    );
    const counts = {};
    for (const w of r.background) {
      if (w.startedAt && w.startedAt < r.operation?.created_at) continue;
      counts[w.status] = (counts[w.status] ?? 0) + 1;
    }
    out.background = { observed_since_registration: counts, exceptions };
  }
  if (r.operation?.operation_id) {
    out.operation_id = r.operation.operation_id;
    delete out.operation;
  }
  if (r.status === 'completed') {
    delete out.requested_budget_ms;
    delete out.wait_budget_ms;
    delete out.wait_timed_out;
  }
  if (Array.isArray(r.messages))
    out.messages = r.messages.map((row) => {
      if (!row.role) return row;
      const { reasoningChars, parentId, sourceCommandId, ...rest } = row;
      return Object.fromEntries(
        Object.entries(rest).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length)),
      );
    });
  return out;
}
const measures = (obj) => {
  const s = JSON.stringify(obj);
  return { chars: Array.from(s).length, bytes: Buffer.byteLength(s) };
};
export function createReceipts({
  dir,
  days = Number(process.env.ZCODE_RECALL_DAYS || 7),
  capacity = Number(process.env.ZCODE_RECALL_BYTES || 64 * 1024 * 1024),
} = {}) {
  const directory = () => dir ?? path.join(home(), 'recall');
  function files() {
    const base = directory();
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    let bytes = 0;
    return fs
      .readdirSync(base)
      .filter((f) => /^rc_[a-f0-9]{32}$/.test(f))
      .map((f) => {
        const file = path.join(base, f);
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        return stat && { file, time: stat.mtimeMs, size: stat.size };
      })
      .filter(Boolean)
      .sort((a, b) => b.time - a.time)
      .filter((row) => {
        if (Date.now() - row.time <= days * 86400000 && (bytes += row.size) <= capacity) return true;
        fs.rmSync(row.file, { force: true });
        fs.rmSync(row.file + '.hits', { force: true });
        return false;
      });
  }
  function recall(ref, offset = 0, limit = 12000) {
    if (
      !/^rc_[a-f0-9]{32}$/.test(ref) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50000
    )
      return { ok: false, error: 'invalid-recall' };
    const item = files().find((x) => path.basename(x.file) === ref);
    if (!item) return { ok: false, error: 'recall-expired' };
    const record = JSON.parse(fs.readFileSync(item.file, 'utf8'));
    const raw = Array.from(JSON.stringify(record.data));
    if (offset === 0) fs.appendFileSync(item.file + '.hits', '1', { mode: 0o600 });
    return {
      ok: true,
      ref,
      offset,
      text: raw.slice(offset, offset + limit).join(''),
      next_offset: offset + limit < raw.length ? offset + limit : null,
    };
  }
  function metrics() {
    const totals = new Map();
    for (const { file } of files()) {
      const { tool, project, source, returned, truncated } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const key = JSON.stringify([project, tool]);
      const item = totals.get(key) ?? {
        project,
        tool,
        raw_chars: 0,
        raw_bytes: 0,
        returned_chars: 0,
        returned_bytes: 0,
        recalls: 0,
        truncated: 0,
      };
      item.raw_chars += source.chars;
      item.raw_bytes += source.bytes;
      item.returned_chars += returned.chars;
      item.returned_bytes += returned.bytes;
      item.recalls += fs.statSync(file + '.hits', { throwIfNoEntry: false })?.size ?? 0;
      item.truncated += Number(truncated);
      item.saved_fraction = 1 - item.returned_bytes / item.raw_bytes;
      totals.set(key, item);
    }
    return [...totals.values()];
  }
  function project(tool, r, detail) {
    if (detail !== 'compact') return r;
    const slim = compact(r);
    const ref = 'rc_' + randomBytes(16).toString('hex');
    const source = measures(r);
    const out = { ...slim, recall_ref: ref };
    const returned = measures(out);
    if (returned.bytes >= source.bytes) return r;
    try {
      const record = JSON.stringify({
        tool,
        source,
        returned,
        project: r.operation?.workspace ?? r.session?.workspace ?? null,
        truncated: !!(r.result_partial || r.result?.truncated),
        data: redact(r),
      });
      if (Buffer.byteLength(record) > capacity || !(days > 0)) return r;
      files();
      const file = path.join(directory(), ref);
      fs.writeFileSync(file + '.tmp', record, { mode: 0o600, flag: 'wx' });
      fs.renameSync(file + '.tmp', file);
      return out;
    } catch {
      return r;
    } // A cache failure must not turn an accepted send into an error.
  }
  return { project, recall, metrics };
}
