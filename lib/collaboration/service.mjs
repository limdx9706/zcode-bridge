import { summarizeMessage } from '../terminal.mjs';
import { randomUUID } from 'node:crypto';
import { evidenceFor } from './evidence.mjs';
import { redact } from '../presentation/receipts.mjs';

const error = (error, extra = {}) => ({ ok: false, error, next_action: 'inspect_evidence', ...extra });
const actions = {
  queued:'wait', prepared: 'reconcile_send',
  running: 'wait',
  tracking_lost: 'inspect_evidence',
  blocked: 'inspect_blocker',
  interrupted: 'inspect_interruption',
  evidence_incomplete: 'collect_evidence',
  ready_for_review: 'inspect_evidence',
  changes_requested: 'request_changes',
  accepted: 'continue',
  abandoned: 'continue',
};
// The lead closes a task that will not be continued. It stops holding its
// session and stays unmet for the tasks that depend on it.
function abandon(store, task, args) {
  if (task.status === 'accepted' || typeof args.reason !== 'string' || !args.reason.trim())
    return error('invalid-abandon');
  if (task.status === 'running')
    return { ok: false, error: 'task-running', task_id: task.task_id, next_action: 'stop_session' };
  const result = store.update(task, (t) => {
    t.status = 'abandoned';
    t.review = redact({ decision: 'abandoned', reason: args.reason.trim(), time: Date.now() });
    delete t.review_id;
  });
  return { ...result, next_action: actions.abandoned };
}
function review(store, task, args, pack) {
  if (!task.review_id || task.review_id !== args.review_id || task.digest !== pack.digest)
    return error('review-stale');
  const { decision, checks } = args;
  if (!['accepted', 'changes_requested'].includes(decision) || !Array.isArray(checks))
    return error('invalid-review');
  const accepted = decision === 'accepted',
    strict = task.policy === 'strict';
  const expected = task.contract.checks.map((c) => c.id);
  if (
    checks.some((c) => !expected.includes(c?.id)) ||
    new Set(checks.map((c) => c.id)).size !== checks.length
  )
    return error('invalid-check');
  const manual = args.reviewer_tests ?? [];
  if (!Array.isArray(manual) || manual.some(r =>
    !r || typeof r.command !== 'string' || pack.refs?.[r.command] !== undefined || pack.failed?.[r.command] !== undefined ||
    r.exit !== 0 || ![r.revision,r.summary].every(x=>typeof x==='string' && x.trim())) ||
    new Set(manual.map(r=>r.command)).size !== manual.length) return error('invalid-reviewer-tests');
  const missing = pack.missing.filter(issue=>!manual.some(r=>'test:'+r.command===issue));
  const refs = new Set([...Object.values(pack.refs), ...manual.map((_,i)=>'reviewer:'+i)]);
  // What an unmet check still needs, so the reviewer corrects it where it is.
  const gapOf = (check) => {
    if (!check || typeof check.reason !== 'string' || !check.reason.trim()) return 'missing-check-or-reason';
    if (check.result === 'skip')
      return typeof check.authorization === 'string' && check.authorization.trim() ? null : 'authorization-required';
    if (check.result === 'fail') return accepted ? 'failed-check' : null;
    if (check.result !== 'pass') return 'result-must-be-pass';
    if (!Array.isArray(check.evidence) || !check.evidence.length) return 'evidence-required';
    const unknown = check.evidence.filter((ref) => !refs.has(ref));
    return unknown.length ? 'unknown-evidence ' + unknown.join(', ') : null;
  };
  const check_gaps = {};
  const gaps = expected.filter((id) => {
    const gap = gapOf(checks.find((c) => c.id === id));
    if (gap) check_gaps[id] = gap;
    return gap;
  });
  if (
    !accepted &&
    !checks.some((c) => c.result === 'fail' && typeof c.reason === 'string' && c.reason.trim())
  )
    return error('defect-required');
  if (accepted && strict && (gaps.length || ((missing.length || Object.keys(pack.failed ?? {}).length) && checks.some((c) => c.result !== 'skip'))))
    return error('review-required', { missing_checks: gaps, check_gaps, missing, failed:pack.failed });
  const result = store.update(task, (t) => {
    t.status = accepted ? 'accepted' : 'changes_requested';
    t.review = redact({
      decision,
      checks,
      gaps,
      reviewer_tests:manual,
      missing: pack.missing,
      time: Date.now(),
      review_id: t.review_id,
    });
    delete t.review_id;
  });
  return {
    ...result,
    unverified: checks.filter((c) => c.result === 'skip').map((c) => c.id),
    warnings: gaps,
    next_action: actions[result.status],
  };
}

const drivers=new Set();
export function driveQueue(store,task,send){
  const key=task.command_id;
  if(drivers.has(key))return;
  drivers.add(key);
  const run=async()=>{
    try{
      const t=store.get(task.task_id);
      if(t?.command_id!==key||t.status!=='queued')return;
      if(Date.now()-t.queued_at>10800000){
        store.update(t,x=>{x.status='blocked';x.last_error='compact-timeout'});
        return;
      }
      await store.drain(t,send);
    }finally{
      drivers.delete(key);
      const next=store.get(task.task_id);
      if(next?.status==='queued')driveQueue(store,next,send);
    }
  };
  setTimeout(()=>run().catch(()=>{}),3000).unref();
}
// Foreground wait and background completion can converge on the same attempt.
const capturing = new Map();
// What the correction adds beyond the failed checks. Both lists are optional.
function reworkFix(value) {
  if (value === undefined) return { requirements: [], tests: [] };
  const list = (rows) => [rows ?? []].flat().every((x) => typeof x === 'string' && x.trim());
  if (typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((k) => !['requirements', 'tests'].includes(k)) ||
      !list(value.requirements) || !list(value.tests)) return { error: true };
  return { requirements: [value.requirements ?? []].flat(), tests: [value.tests ?? []].flat() };
}

export async function handleTask(store, name, args, services) {
  const run = () => processTask(store, name, args, services);
  if (name !== 'zcode_task_inspect' || args.view !== 'evidence') return run();
  const key = store.get(args.task_id)?.command_id;
  if (!key) return run();
  if (!capturing.has(key)) capturing.set(key, run().finally(() => capturing.delete(key)));
  return capturing.get(key);
}
async function processTask(store, name, args, { send, getRun, history,compact,inspect }) {
  for(const t of store.list())if(t.status==='queued')driveQueue(store,t,send);
  if (name === 'zcode_task_submit'){
    const receipt=await store.submit(args,send);
    if(receipt.status==='queued')driveQueue(store,receipt,send);
    return receipt;
  }
  if (name === 'zcode_task_inspect' && args.view === 'list') {
    for (const t of store.list(args.workspace))
      if (t.status === 'running') store.sync(t.operation_id, getRun(t.operation_id));
    return {
      ok: true,
      tasks: store.list(args.workspace).map((t) => ({ ...t, next_action: actions[t.status] })),
    };
  }
  let task = store.get(args.task_id);
  if (!task)
    return error('task-not-found', { next_action: 'inspect_list',
      message: '任务按设备保存。任务在另一台设备上时带上它的 device 参数再查，设备用 view=devices 查看' });
  if (task.status === 'running') {
    store.sync(task.operation_id, getRun(task.operation_id));
    task = store.get(task.task_id);
  }
  // Recover only this confirmed attempt. An idle desktop alone says nothing
  // about which message finished. Keep the write lock until work has stopped.
  let recovered;
  if (task.status === 'tracking_lost' && name === 'zcode_task_inspect' && args.view === 'evidence') {
    const identity = {task_id:task.task_id, session_id:task.session_id, operation_id:task.operation_id};
    // The desktop is still busy, or the attempt cannot be tied to one finished turn.
    const unresolved = reason => ({ok:false, error:'tracking-lost', reason, ...identity,
      status:task.status, last_error:task.last_error,
      next_action: reason === 'active-or-pending' ? 'resume_wait' : 'inspect_history'});
    const state = await inspect(task.session_id);
    if (!state || typeof state !== 'object') return unresolved('state-unavailable');
    if (state.running || state.pending?.length || state.queue?.count ||
        state.subagentsRunning || state.goalActive || state.background?.some(w =>
          w.status === 'running' || (w.status === 'resultPending' && !(w.endedAt < task.created_at))))
      return unresolved('active-or-pending');
    if (!['completedSuccess','completedInterrupted','error'].includes(state.phase))
      return unresolved('phase-unconfirmed');
    recovered = await history(task.session_id, task);
    const session = recovered?.session;
    if (!recovered?.ok || session?.workspace !== task.workspace || session.sessionId !== task.session_id ||
        (session.status != null && session.status !== 'idle'))
      return unresolved('session-unconfirmed');
    const rows = recovered.messages.map(summarizeMessage);
    const start = rows.findIndex(r => r.role === 'user' && ((r.sourceCommandId &&
      [task.command_id,task.input_id].includes(r.sourceCommandId)) ||
      (task.input_row_id && r.id === task.input_row_id)));
    const tail = rows.slice(start+1);
    if (start < 0 || tail.some(r => r.role === 'user' && !r.steer))
      return unresolved(start < 0 ? 'input-outside-history' : 'later-input');
    // A row of this turn names the input row as its parent, or carries no parent.
    const last = tail.findLast(r => r.role === 'assistant' && (!r.parentId || r.parentId === rows[start].id));
    const success = state.phase === 'completedSuccess';
    if (success && recovered.source !== 'v4-rows' && !last?.completed) return unresolved('reply-unconfirmed');
    const change = store.update(task, t => {
      t.status = success ? 'evidence_incomplete' : state.phase === 'error' ? 'blocked' : 'interrupted';
      t.recovered_from = t.last_error;
      t.last_error = success ? null : state.phase;
      t.result = success && last?.text ? redact({text:last.text}) : null;
    });
    if (!change.ok) return change;
    task = store.get(task.task_id);
    if (task.version !== change.version) return error('task-stale');
  }
  const { contract, feedback, result } = task;
  const current = {
    ok: true,
    task_id: task.task_id,
    session_id: task.session_id,
    status: task.status,
    attempt: task.attempt,
    version: task.version,
    operation_id: task.operation_id,
    command_id: task.command_id,queued_at:task.queued_at,device:task.device,
    next_action: actions[task.status],
    recovered_from: task.recovered_from,
    attempted_at: task.created_at,
  };
  if (name === 'zcode_task_inspect' && args.view === 'contract') return { ...current, contract, feedback };
  if (name === 'zcode_task_review' && args.decision === 'abandoned') return abandon(store, task, args);
  const savedExecution = name === 'zcode_task_inspect' && args.view === 'execution' && task.frozen;
  if (!savedExecution && !['evidence_incomplete', 'ready_for_review'].includes(task.status)) {
    if (name === 'zcode_task_review') return error('review-required', { status: task.status, next_action: actions[task.status] });
    return { ...current, last_error: task.last_error, review: task.review, evidence: task.evidence };
  }
  const historyData = savedExecution ? {} : recovered ?? await history(task.session_id,task);
  if (historyData?.ok === false) return historyData;
  let pack = savedExecution || evidenceFor(task, historyData);
  if(task.frozen && !pack.missing.includes('workspace-mismatch') && (pack.missing.includes('input-outside-history')||pack.missing.includes('later-input')))
    pack=task.frozen;
  if (name === 'zcode_task_review') {
    if (args.rework !== undefined && (typeof args.rework !== 'boolean' ||
        (args.rework && args.decision !== 'changes_requested'))) return error('invalid-rework');
    const fix = args.rework ? reworkFix(args.fix) : { requirements: [], tests: [] };
    if (fix.error) return error('invalid-rework');
    const result = review(store, task, args, pack);
    if (!result.ok || !args.rework) return result;
    const {task_id,session_id,device,depends_on,policy,goal,auto_compact,auto_approve}=task;
    const retry = await store.submit({task_id,session_id,device,depends_on,policy,goal,
      auto_compact,auto_approve,contract,version:result.version,
      fix: fix.requirements, added_tests: fix.tests},send);
    if(retry.status==='queued') driveQueue(store,retry,send);
    return retry;
  }
  const { events, ...index } = pack;
  const records = events
    .filter((e) => e.exit != null || e.state !== 'completed' || e.truncated)
    .map(({ ref, tool, cmd, exit, state, truncated }) => ({ ref, tool, cmd, exit, state, truncated }));
  if (args.view === 'execution') {
    if (!args.ref)
      return { ...current, counts: pack.counts, events: events.map(({ output, ...rest }) => rest) };
    const event = events.find((e) => e.ref === args.ref);
    if (!event) return error('evidence-not-found');
    const offset = args.offset ?? 0,
      limit = args.limit ?? 12000;
    return {
      ...current,
      event: { ...event, output: event.output.slice(offset, offset + limit) },
      next_offset: offset + limit < event.output.length ? offset + limit : null,
    };
  }
  if (args.view !== 'evidence') return error('invalid-view');
  if (task.digest !== pack.digest || !task.review_id) {
    const change = store.update(task, (t) => {
      const unsafe = pack.missing.find(issue => !issue.startsWith('test:'));
      if(!unsafe && compact && t.auto_compact && !t.compaction)
        t.compaction={id:randomUUID(),state:'requested'};
      if(!unsafe)t.frozen=pack;
      else delete t.frozen;
      t.digest = pack.digest;
      t.review_id = 'rev_' + randomUUID();
      const important=records.filter(r=>r.exit!==0||r.state!=='completed'||r.truncated);
      const trace=events.map(e=>({ref:e.ref,tool:e.tool,state:e.state,exit:e.exit,
        path:e.path,cmd:e.cmd.slice(0,160)}));
      const logs=events.filter(e=>Object.values({...index.refs,...index.failed}).includes(e.ref)).map(e=>({
        ref:e.ref,exit:e.exit,output:e.output.length<=2400?e.output:
          e.output.slice(0,1800)+'\n…\n'+e.output.slice(-600),more:e.output.length>2400}));
      t.evidence = { ...index, records:important.slice(0,20).map(r=>({...r,cmd:r.cmd.slice(0,180)})),
        history:trace.slice(-32),logs:logs.slice(0,4),omitted:{history:Math.max(0,trace.length-32),
        records:Math.max(0,important.length-20),logs:Math.max(0,logs.length-4)},
        source: historyData.source??'desktop-tool-events', observed_at: Date.now() };
      t.status = pack.missing.length ? 'evidence_incomplete' : 'ready_for_review';
    });
    if (!change.ok) return change;
    task = store.get(task.task_id);
    if (task.version !== change.version) return error('task-stale');
    if(task.compaction?.state==='requested'&&compact){
      const state=await Promise.resolve().then(()=>compact(task,task.compaction.id)).catch(()=>'unknown');
      const saved=store.update(task,t=>{Object.assign(t.compaction,typeof state==="string"?{state}:state)});
      if(!saved.ok)return saved;
      task=store.get(task.task_id);
    }
  }
  return {
    ...current,
    version: task.version,
    status: task.status,
    review_id: task.review_id,
    compaction:task.compaction ?? {state:'skipped',reason:!task.auto_compact?'disabled':
      pack.missing.find(issue=>!issue.startsWith('test:'))??'unavailable'},
    checks: contract.checks,
    evidence: task.evidence,
    executor_claim: result,
    next_action: pack.missing.length ? 'collect_evidence' : 'zcode_task_review',
  };
}
