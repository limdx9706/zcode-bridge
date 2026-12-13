import fs from 'node:fs';
import { redact } from '../presentation/receipts.mjs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { dispatchText, missing, idOk } from './contract.mjs';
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
  ...(model ? { model } : {}),
  ...(effort ? { effort } : {}),
});
export function taskStore(root, owner) {
  const file = path.join(root, 'tasks-' + hash(owner) + '.json');
  const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []);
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
      const rows = read(),
        result = fn(rows);
      if (result.ok) {
        const tmp = file + '.' + randomUUID();
        fs.writeFileSync(tmp, JSON.stringify(rows), { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, file);
      }
      return result;
    } finally {
      fs.unlinkSync(file + '.lock');
    }
  }
  const find = (rows, id) => rows.find((t) => t.task_id === id);
  function guard(session, rows = read()) {
    const task = rows.find(
      (t) => t.session_id === session && !['accepted', 'abandoned'].includes(t.status) && t.policy === 'strict',
    );
    return task ? error('review-required', { ...summary(task), next_action: 'inspect_evidence' }) : null;
  }
  function update(task, fn) {
    return transaction((rows) => {
      const live = find(rows, task.task_id);
      if (!live || live.version !== task.version) return error('task-stale');
      const result = fn(live);
      if (result?.error) return result;
      live.version++;
      return { ok: true, ...summary(live) };
    });
  }
  async function submit(args, send) {
    const { task_id, session_id, policy = 'strict' } = args;
    let contract = args.contract;
    if (Array.isArray(contract?.checks) && contract.checks.every(c => typeof c === 'string')) {
      const titles = contract.checks.map(s => s.trim());
      if (new Set(titles).size !== titles.length) return error('invalid-contract', {missing:['unique check titles']});
      contract = {...contract, checks:titles.map((title,i) => ({id:'C'+(i+1),title}))};
    }
    // A resubmission keeps the task's dependencies unless it names new ones.
    const depends_on = args.depends_on ?? find(read(), task_id)?.depends_on ?? [];
    const gaps = missing(contract);
    if(args.model!==undefined && args.goal)return error('invalid-model',{message:GOAL_SELECTION+' Omit model for goal=true.'});
    if(args.model!==undefined && (typeof args.model!=='string'||!args.model.includes('/')))return error('invalid-model');
    if(args.effort!==undefined && args.goal)return error('invalid-effort',{message:GOAL_SELECTION+' Omit effort for goal=true.'});
    if(args.effort!==undefined && (typeof args.effort!=='string'||!EFFORT.test(args.effort)))
      return error('invalid-effort',{message:'effort is a thinking level that view=models lists for the model.'});
    const fix = [args.fix ?? []].flat();
    const listed = [contract?.tests].flat().map((t) => String(t).trim());
    // A correction names the tests to run on its final revision. One the contract
    // already runs, such as the full suite, stays where it is.
    const added = [...new Set([args.added_tests ?? []].flat().map((t) => String(t).trim()))]
      .filter((t) => t && !listed.includes(t));
    if ([args.added_tests ?? []].flat().some((t) => !String(t).trim())) gaps.push('tests');
    const tests = [...listed, ...added];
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
      added,
      fix,
    ]);
    const prepared = transaction((rows) => {
      const prev = find(rows, task_id);
      if (prev?.fingerprint === fingerprint) return { ok: true, replayed: true, ...summary(prev) };
      // A task that never ran may move to another session once its blocker is solved.
      const neverRan = prev?.status === 'blocked' && !prev.operation_id;
      // What a resubmission may keep as it is. The receipt names each field
      // that differs, so the caller corrects it where it is.
      const conflicts = prev && [
        ...(prev.session_id !== session_id && !neverRan ? ['session'] : []),
        ...(prev.workspace !== contract.baseline.workspace ? ['workspace'] : []),
        ...(prev.policy !== policy ? ['policy'] : []),
        ...(hash(prev.depends_on) !== hash(depends_on) ? ['depends_on'] : []),
        ...(hash(prev.contract.checks) !== hash(contract.checks) ? ['checks'] : []),
        ...(hash(prev.contract.tests) !== hash(contract.tests) ? ['tests'] : []),
        ...(prev.version !== args.version ? ['version'] : []),
        ...(!['changes_requested', 'blocked', 'interrupted', 'evidence_incomplete'].includes(prev.status)
          ? ['status']
          : []),
      ];
      if (conflicts?.length) return error('task-conflict', { current: summary(prev), conflicts });
      const active = rows.find(
        (t) => t !== prev && t.session_id === session_id && !['accepted', 'abandoned'].includes(t.status) && t.policy === 'strict',
      );
      if (active) return error('review-required', { task_id: active.task_id });
      const unmet = depends_on.filter((id) => find(rows, id)?.status !== 'accepted');
      if (unmet.length && policy === 'strict') return error('dependency-pending', { unmet });
      const task = {
        task_id,
        session_id,
        device: args.device,
        workspace: contract.baseline.workspace,
        contract: added.length ? { ...contract, tests } : contract,
        fix: [...new Set([...(prev?.fix??[]),...fix])],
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
        feedback: prev?.review?.checks?.filter(c=>c.result==="fail").map(({id,reason})=>({id,reason,result:"fail"})),
        attempts: prev ? [...prev.attempts, { ...prev, attempts: undefined }] : [],
      };
      if (dispatchText(task).length > (task.goal ? 4000 : 100000)) return error('contract-too-long');
      if (prev) rows.splice(rows.indexOf(prev), 1);
      rows.push(task);
      return { ok: true, task, unmet };
    });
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
  const get = (id) => find(read(), id);
  const list = (workspace) =>
    read()
      .filter((t) => !workspace || t.workspace === workspace)
      .map(summary);
  function sync(operation_id, run) {
    const t = read().find((x) => x.operation_id === operation_id);
    if (!operation_id || !t) return null;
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
    const task = read().find(
      (t) => t.status === 'prepared' && t.command_id === args.command_id && t.session_id === args.session_id,
    );
    if (!task || (!receipt.operation_id && receipt.error !== 'send-not-landed')) return receipt;
    const change = update(task, (t) => {
      t.operation_id = receipt.operation_id;
      t.status = t.operation_id ? 'running' : 'blocked';
      t.last_error = receipt.error;
    });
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
  return { submit, drain, get, list, guard, update, sync, reconcile, settle };
}
