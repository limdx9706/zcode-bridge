import fs from 'node:fs';
import { redact } from '../presentation/receipts.mjs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { actions, dispatchText, isOpen, missing, idOk } from './contract.mjs';
import { fileStore, collectedOf } from './task-files.mjs';
export const hash = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const error = (error, more = {}) => ({ ok: false, error, ...more });
// A thinking level as the model catalog names it.
const EFFORT = /^[A-Za-z0-9_-]{1,64}$/;
const GOAL_SELECTION = 'A Goal runs with the model and thinking level of the session.';
// Reasons a send stops before its request is written to the desktop. Every
// other failure may have reached it, so it stays unconfirmed until reconciled.
const NOT_SENT = new Set([
  'session-not-found', 'invalid-arguments', 'invalid-text', 'auth-required', 'credentials-missing',
  'device-not-found', 'device-offline', 'device-selection-required', 'device-window-ambiguous',
  'device-ambiguous', 'target-not-found', 'queue-full',
]);
const summary = ({
  task_id,
  session_id,
  device,
  workspace,
  status,
  attempt,
  version,
  operation_id,
  command_id,
  queued_at,
  depends_on,
  last_error,
  model,
  effort,
}) => ({
  task_id,
  session_id,
  device,
  workspace,
  status,
  attempt,
  version,
  operation_id,
  command_id,
  depends_on,
  last_error,
  ...(queued_at ? { queued_at } : {}),
  ...(model ? { model } : {}),
  ...(effort ? { effort } : {}),
});
export function taskStore(root, owner, hooks = {}) {
  const file = path.join(root, 'tasks-' + hash(owner) + '.json');
  const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []);
  let ids;
  // Hub 单进程单写：按任务分文件、内存只留摘要。Direct 保留整份数组、PID 锁与多进程行为。
  const hub = owner[0] === 'hub';
  const files = hub ? fileStore(root, owner) : null;
  const has = id => files ? files.meta(id) !== undefined : (ids ??= new Set(read().map(t => t.task_id))).has(id);
  function commit(fn) {
    const rows = read(), result = fn(rows);
    if (result.ok) {
      const tmp = file + '.' + randomUUID();
      fs.writeFileSync(tmp, JSON.stringify(rows), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
      if (ids) ids = new Set(rows.map(t => t.task_id));
    }
    return result;
  }
  // 两种存放方式共用的读写面：all/full 是摘要与完整记录，put 原位替换或追加，move 后 put 才移到队尾。
  const view = rows => ({
    all: () => rows, full: id => find(rows, id),
    put: task => { const at = rows.findIndex(t => t.task_id === task.task_id); if (at < 0) rows.push(task); else rows.splice(at, 1, task); },
    move: id => { const at = rows.findIndex(t => t.task_id === id); if (at >= 0) rows.splice(at, 1); },
  });
  function transaction(fn) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    // Publish a fully written PID atomically. Only reclaim a dead writer.
    const claim = file + '.owner-' + randomUUID();
    fs.writeFileSync(claim, String(process.pid), { flag: 'wx', mode: 0o600 });
    try {
      fs.linkSync(claim, file + '.lock');
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        process.kill(Number(fs.readFileSync(file + '.lock', 'utf8')), 0);
      } catch (err) {
        if (err.code === 'ESRCH') fs.rmSync(file + '.lock', { force: true });
      }
      return error('task-store-busy', { next_action: 'retry' });
    } finally {
      fs.unlinkSync(claim);
    }
    try {
      return commit(fn);
    } finally {
      fs.unlinkSync(file + '.lock');
    }
  }
  const find = (rows, id) => rows.find((t) => t.task_id === id);
  const pending = task => error('review-required', { ...summary(task), next_action: actions[task.status] });
  function guard(session, rows = files ? files.all() : read()) {
    const task = rows.find(
      (t) => t.session_id === session && isOpen(t) && t.policy === 'strict',
    );
    return task ? pending(task) : null;
  }
  const change = (db, task, fn) => {
    const live = db.full(task.task_id);
    if (!live || live.version !== task.version) return error('task-stale');
    const result = fn(live);
    if (result?.error) return result;
    live.version++;
    db.put(live);
    return { ok: true, ...summary(live) };
  };
  const update = (task, fn) => hub
    ? change(files, task, fn)
    : transaction(rows => change(view(rows), task, fn));
  async function submit(args, send, correction) {
    const { task_id, session_id, policy = 'strict' } = args;
    const contract = args.contract;
    // A resubmission keeps the task's dependencies unless it names new ones.
    const depends_on = args.depends_on ?? (files ? files.meta(task_id) : find(read(), task_id))?.depends_on ?? [];
    const gaps = missing(contract);
    if(args.model!==undefined && args.goal)return error('invalid-model',{message:GOAL_SELECTION+' Omit model for goal=true.'});
    if(args.model!==undefined && (typeof args.model!=='string'||!args.model.includes('/')))return error('invalid-model');
    if(args.effort!==undefined && args.goal)return error('invalid-effort',{message:GOAL_SELECTION+' Omit effort for goal=true.'});
    if(args.effort!==undefined && (typeof args.effort!=='string'||!EFFORT.test(args.effort)))
      return error('invalid-effort',{message:'effort is a thinking level that view=models lists for the model.'});
    if (args.retry_head !== undefined && !/^[0-9a-f]{7,64}$/i.test(args.retry_head)) return error('invalid-revision');
    const fix = [args.fix ?? []].flat();
    if (
      !idOk(task_id) ||
      typeof session_id !== 'string' ||
      !/^sess_[a-zA-Z0-9-]{8,}$/.test(session_id) ||
      gaps.length ||
      !Array.isArray(depends_on) ||
      depends_on.includes(task_id) ||
      !depends_on.every(idOk) ||
      !['strict', 'guided', 'off'].includes(policy)
    )
      return error('invalid-contract', { missing: gaps });
    const fingerprint = hash([
      session_id,
      contract,
      depends_on,
      args.version,
      policy,
      args.goal === true,
      args.model,
      args.effort,
      args.auto_approve,
      fix,
    ]);
    const prepare = db => {
      const metas = db.all();
      const current = db.full(task_id);
      // The review is archived with its replacement in one write. Until put()
      // succeeds the original attempt and its review token stay usable.
      if (correction && (!current || current.version !== args.version || current.review_id !== correction.review_id))
        return error('review-stale', { next_action: 'inspect_evidence' });
      const prev = correction
        ? { ...current, status: 'changes_requested', review: correction, review_id: undefined }
        : current;
      if (prev?.fingerprint === fingerprint) return { ok: true, replayed: true, ...summary(prev) };
      // A task that never ran may move to another session once its blocker is solved.
      const neverRan = prev?.status === 'blocked' && !prev.operation_id;
      // What a resubmission may keep as it is. The receipt names each field
      // that differs, so the caller corrects it where it is.
      // 重新派单要用上一条的完整记录（历史尝试、累计修正）：只读这一个任务。
      const conflicts = prev && [
        ...(prev.session_id !== session_id && !neverRan ? ['session'] : []),
        ...(prev.workspace !== contract.baseline.workspace ? ['workspace'] : []),
        ...(prev.policy !== policy ? ['policy'] : []),
        ...(hash(prev.depends_on ?? []) !== hash(depends_on) ? ['depends_on'] : []),
        ...((prev.contract.baseline.repository || prev.workspace) !==
          (contract.baseline.repository || contract.baseline.workspace) ? ['repository'] : []),
        ...(prev.version !== args.version ? ['version'] : []),
        ...(!['changes_requested', 'blocked', 'interrupted', 'evidence_incomplete'].includes(prev.status)
          ? ['status']
          : []),
      ];
      if (conflicts?.length) return error('task-conflict', { current: summary(prev), conflicts });
      const active = metas.find(
        (t) => t.task_id !== task_id && t.session_id === session_id && isOpen(t) && t.policy === 'strict',
      );
      if (active) return pending(active);
      // 依赖状态在摘要里，Hub 不需要为此打开其它任务的完整分片。
      const unmet = depends_on.filter((id) => metas.find(t => t.task_id === id)?.status !== 'accepted');
      if (unmet.length && policy === 'strict') return error('dependency-pending', { unmet });
      const task = {
        task_id,
        session_id,
        device: args.device,
        workspace: contract.baseline.workspace,
        contract,
        fix: [...new Set([...(prev?.fix??[]),...(prev?.review?.fix ? [prev.review.fix] : []),...fix].reverse())].reverse(),
        model:args.model,
        effort:args.effort,
        retry_head:args.retry_head,
        depends_on,
        policy,
        goal: args.goal === true,
        auto_compact:args.auto_compact===true,
        auto_approve:args.auto_approve,
        fingerprint,
        attempt: (prev?.attempt ?? 0) + 1,
        version: (prev?.version ?? 0) + 1,
        status: 'prepared',
        command_id: randomUUID(),
        created_at: Date.now(),
        attempts: prev ? [...(prev.attempts ?? []), { ...prev, attempts: undefined }] : [],
      };
      if (dispatchText(task).length > (task.goal ? 4000 : 100000)) return error('contract-too-long');
      // 重新派发：Direct 旧数组当前记录移到队尾（历史尝试留在 attempts）；普通 update 保持原位。
      // Hub 分片由 put 按 attempt 增大自行进队尾，move 只在 Direct 的 view 里存在。
      db.move?.(task.task_id);
      db.put(task);
      return { ok: true, task, unmet };
    };
    const prepared = hub ? prepare(files) : transaction(rows => prepare(view(rows)));
    if (!prepared.task) {
      if (prepared.replayed && prepared.last_error)
        return {
          ...prepared,
          ok: false,
          error: prepared.last_error,
          next_action: prepared.status === 'prepared' ? 'reconcile_send' : 'inspect_blocker',
        };
      return prepared;
    }
    return deliver(prepared.task,send,prepared.unmet);
  }
  async function deliver(task,send,unmet=[]){
    const session_id=task.session_id;
    let receipt;
    try {
      receipt = await send({
        session_id,
        text: dispatchText(task),
        mode: 'send',
        command_id: task.command_id,
        wait_seconds: 0,
        goal: task.goal, model:task.model, effort:task.effort,
        expected_workspace: task.workspace,
        auto_approve: task.auto_approve,
      });
    } catch (failure) {
      receipt = NOT_SENT.has(failure?.code)
        ? { ok: false, error: failure.code, message: String(failure.message || failure.code), command_id: task.command_id }
        : error('send-unconfirmed', { command_id: task.command_id });
    }
    const result = update(task, (t) => {
      delete t.lease_until;
      if(receipt.waiting_compact){
        t.status='queued';
        t.queued_at??=Date.now();
        return;
      }
      t.operation_id = receipt.operation_id;
      t.input_id = receipt.inputId ?? null;
      t.status = t.operation_id ? 'running' : receipt.error === 'send-unconfirmed' ? 'prepared' : 'blocked';
      if (!t.operation_id) t.last_error = receipt.error;
    });
    // 本次尝试第一次落到 running：安排一次异步核对，覆盖直发、队列、返工与终态先到的登记竞态。
    if (result.ok && result.status === 'running' && task.status !== 'running') hooks.onRunning?.(result);
    return {
      ...receipt,
      ...result,
      ok: !!(receipt.operation_id||receipt.waiting_compact) && result.ok,
      unmet,
      ...(receipt.error === 'send-unconfirmed'
        ? { reconcile: { view: 'reconcile', session_id, command_id: task.command_id, ...(task.device ? { device: task.device } : {}) } }
        : {}),
      next_action: receipt.operation_id||receipt.waiting_compact
        ? 'wait'
        : receipt.error === 'send-unconfirmed'
          ? 'reconcile_send'
          : 'inspect_blocker',
    };
  }
  const get = (id) => (files ? files.full(id) : find(read(), id));
  const meta = id => {
    const row = files ? files.meta(id) : get(id);
    return row && summary(row);
  };
  const queued = () => files ? files.queued() : read().filter(t => t.status === 'queued').map(summary);
  const list = (workspace) =>
    (files ? files.all() : read())
      .filter((t) => !workspace || t.workspace === workspace)
      .map(summary);
  // 仅供 collector：尚未采到证据的执行中/刚结束任务；Hub 摘要已派生 collected，Direct 从完整记录判断。
  const pendingEvidence = operation => files ? files.pending(operation)
    : read().filter(t => (!operation || t.operation_id === operation) &&
      ['running', 'evidence_incomplete'].includes(t.status) && !collectedOf(t));
  function sync(operation_id, run) {
    if (!operation_id) return null;
    const t = files ? files.byOperation(operation_id) : read().find(x => x.operation_id === operation_id);
    if (!t) return null;
    if (t.status === 'running' && run?.state === 'unknown' && run.confirmed &&
        ['boundary-scrolled-out', 'state-unconfirmed', 'no-progress'].includes(run.unknown_reason))
      return update(t, x => {
        x.status = 'tracking_lost';
        x.last_error = run.unknown_reason;
        x.input_row_id = run.input_row_id;
        x.input_id = run.input_id ?? x.input_id;
      });
    if (!run || (run.state === 'unknown' && run.unknown_reason === 'stale'))
      return t.status === 'running'
        ? update(t, (x) => {
            x.status = 'interrupted';
            x.last_error = 'operation-unknown';
          })
        : null;
    if (t.status !== 'running') return summary(t);
    const status = run.status ?? run.state;
    if (!['completed', 'failed', 'cancelled'].includes(status)) return summary(t);
    return update(t, (live) => {
      live.status =
        status === 'completed' ? 'evidence_incomplete' : status === 'failed' ? 'blocked' : 'interrupted';
      live.last_error = redact(run.last_error ?? null);
      live.partial = !!(run.result_partial || run.result_expired);
      live.input_row_id = run.input_row_id;
      live.input_id = run.input_id ?? live.input_id;
      live.result = redact(run.result ?? null);
    });
  }
  function reconcile(args, receipt) {
    const task = (files ? files.all() : read()).find(
      (t) => t.status === 'prepared' && t.command_id === args.command_id && t.session_id === args.session_id,
    );
    if (!task || (!receipt.operation_id && receipt.error !== 'send-not-landed')) return receipt;
    const change = update(task, (t) => {
      t.operation_id = receipt.operation_id;
      t.status = t.operation_id ? 'running' : 'blocked';
      t.last_error = receipt.error;
    });
    if (change.ok && change.status === 'running' && task.status !== 'running') hooks.onRunning?.(change);
    return { ...receipt, task: change };
  }
  function settle(operation_id, entry, outcome) {
    if (!['completed', 'cancelled', 'failed'].includes(outcome?.status)) return outcome;
    const stage = sync(operation_id, { ...entry, ...outcome });
    if (!stage?.task_id) return outcome;
    return {
      ...outcome,
      task_id: stage.task_id,
      review_status: stage.status,
      ...(stage.status === 'accepted' ? { next_action: 'continue' } : {}),
    };
  }
  async function drain(task,send){
    if(task.status!=='queued')return;
    const claimed=update(task,t=>{
      if(t.lease_until>Date.now())return error('task-store-busy');
      t.lease_until=Date.now()+180000;
    });
    if(!claimed.ok)return;
    return deliver(get(task.task_id),send);
  }
  return { submit, drain, get, meta, has, list, queued, pendingEvidence, guard, update, sync, reconcile, settle };
}
