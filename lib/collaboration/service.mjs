import { summarizeMessage } from '../terminal.mjs';
import { randomUUID } from 'node:crypto';
import { evidenceFor, sameWork, withReports } from './evidence.mjs';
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
    return error('invalid-check', {
      unknown_checks: checks.filter(c=>!expected.includes(c?.id)).map(c=>c?.id),
      missing_checks: expected.filter(id=>!checks.some(c=>c?.id===id)),
      expected_checks:task.contract.checks, next_action:'correct_checks',
    });
  const manual = args.reviewer_tests ?? [];
  // A test on record is cited by its ref. reviewer_tests lists the ones still missing.
  const onRecord = (r) => r && typeof r.command === 'string' &&
    (pack.refs?.[r.command] !== undefined || pack.failed?.[r.command] !== undefined);
  const listed = () => {
    const commands = (Array.isArray(manual) ? manual : []).filter(onRecord).map((r) => r.command);
    return commands.length ? { on_record: commands,
      message: 'These tests are on record. Cite for each the ref that evidence.refs or evidence.failed lists.' } : {};
  };
  if (!Array.isArray(manual) || manual.some(r =>
    !r || typeof r.command !== 'string' || onRecord(r) ||
    r.exit !== 0 || ![r.revision,r.summary].every(x=>typeof x==='string' && x.trim())) ||
    new Set(manual.map(r=>r.command)).size !== manual.length) return error('invalid-reviewer-tests', listed());
  const missing = pack.missing.filter(issue=>!manual.some(r=>'test:'+r.command===issue));
  const refs = new Set([...Object.values(pack.refs), ...(pack.events??[]).map(e=>e.ref).filter(Boolean), ...manual.map((_,i)=>'reviewer:'+i)]);
  // What an unmet check still needs, so the reviewer corrects it where it is.
  const gapOf = (check) => {
    if (!check || typeof check.reason !== 'string' || !check.reason.trim()) return 'missing-check-or-reason';
    if (check.result === 'skip')
      return typeof check.authorization === 'string' && check.authorization.trim() ? null : 'authorization-required';
    if (check.result === 'fail') return accepted ? 'failed-check' : null;
    if (check.result !== 'pass') return 'result-must-be-pass';
    if (!Array.isArray(check.evidence) || !check.evidence.length) return 'evidence-required';
    const unknown = check.evidence.filter((ref) => !refs.has(ref));
    // A log report is on record with the task, under the ref the receipt lists.
    return unknown.length
      ? 'unknown-evidence ' + unknown.join(', ') +
        (unknown.some((ref) => String(ref).startsWith('log_'))
          ? '; a log report is cited by the ref evidence.refs or evidence.failed lists for its test'
          : '')
      : null;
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
// A test log read on the lead's machine is recorded with the attempt it
// names. Every later read of the task serves that record, from any process,
// and a review cites the report by the ref the receipt lists.
const LOG_REF = /^log_[0-9a-f]{12}$/;
async function attest(store, args, services) {
  const task = store.get(args.task_id);
  if (!task) return error('task-not-found', { next_action: 'inspect_list' });
  if (!task.operation_id || task.operation_id !== args.operation_id)
    return error('operation-mismatch');
  if (!['evidence_incomplete', 'ready_for_review'].includes(task.status))
    return error('task-not-finished', { status: task.status, next_action: actions[task.status] });
  const tests = [task.contract.tests].flat().map((s) => s.trim());
  const reports = Array.isArray(args.reports) ? args.reports : [];
  if (!reports.length || reports.length > 20 || reports.some((r) =>
    !r || !tests.includes(r.command) || !LOG_REF.test(r.ref ?? '') ||
    !['passed', 'failed'].includes(r.result) || !Number.isFinite(r.written_at) ||
    (r.summary !== undefined && (!Array.isArray(r.summary) || r.summary.some((line) => typeof line !== 'string'))) ||
    (r.log !== undefined && typeof r.log !== 'string')))
    return error('invalid-attest');
  const change = store.update(task, (t) => {
    const attested = { ...(t.attested ?? {}) };
    for (const { command, ref, result, summary = [], log, written_at } of reports)
      attested[command] = redact({ ref, result, log, written_at,
        summary: summary.map((line) => line.slice(0, 200)).slice(-8), at: Date.now() });
    t.attested = attested;
  });
  if (!change.ok) return change;
  // A capture of the attempt that started before this record holds none of
  // it, so this read is its own.
  return processTask(store, 'zcode_task_inspect',
    { task_id: task.task_id, view: 'evidence', ...(args.device ? { device: args.device } : {}) }, services);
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
  if (name === 'zcode_task_attest') return attest(store, args, services);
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
    const listed = () => store.list(args.workspace).filter(t=>!args.session_id || t.session_id===args.session_id);
    for (const t of listed())
      if (t.status === 'running') store.sync(t.operation_id, getRun(t.operation_id));
    return {
      ok: true,
      tasks: listed().slice(-(args.limit ?? Infinity)).map((t) => ({ ...t, next_action: actions[t.status] })),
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
    ...(task.model ? { model: task.model } : {}),
    ...(task.effort ? { effort: task.effort } : {}),
  };
  if (name === 'zcode_task_inspect' && args.view === 'contract') return { ...current, contract, feedback };
  if (name === 'zcode_task_review' && args.decision === 'abandoned') return abandon(store, task, args);
  const savedExecution = name === 'zcode_task_inspect' && args.view === 'execution' && task.frozen;
  // A stopped attempt keeps its events readable so the lead can see what ran
  // before the stop. Reading them leaves the task where it is.
  const stoppedTrace =
    name === 'zcode_task_inspect' &&
    args.view === 'execution' &&
    ['blocked', 'interrupted'].includes(task.status);
  if (!savedExecution && !stoppedTrace && !['evidence_incomplete', 'ready_for_review'].includes(task.status)) {
    if (name === 'zcode_task_review') return error('review-required', { status: task.status, next_action: actions[task.status] });
    return { ...current, last_error: task.last_error, review: task.review, evidence: task.evidence };
  }
  // A finished attempt is on record from the moment it ended. Later reads serve
  // that record: once compaction or growth has moved its input out of the live
  // window, the rows of the session list the same calls under other event ids,
  // and a session that cannot be read adds nothing. The record gives way to a
  // read that shows other work.
  const recorded = ['evidence_incomplete', 'ready_for_review'].includes(task.status) ? task.frozen : undefined;
  let historyData = savedExecution ? {} : recovered ?? (recorded ? null : await history(task.session_id,task));
  if (historyData == null && recorded) {
    historyData = await history(task.session_id, task).catch(() => null);
    if (!historyData || historyData.ok === false) historyData = { unreadable: true };
  }
  if (historyData?.ok === false) return historyData;
  let pack = savedExecution || evidenceFor(task, historyData);
  if (historyData.unreadable || (recorded && !pack.missing.includes('workspace-mismatch') &&
      (pack.missing.includes('input-outside-history') || pack.missing.includes('later-input') || sameWork(recorded, pack))))
    pack = withReports(task, recorded);
  if (name === 'zcode_task_review') {
    if (args.rework !== undefined && (typeof args.rework !== 'boolean' ||
        (args.rework && args.decision !== 'changes_requested'))) return error('invalid-rework');
    if(args.model!==undefined && (!args.rework||typeof args.model!=='string'||!args.model.includes('/')))return error('invalid-model');
    if(args.model!==undefined && task.goal)return error('invalid-model',{message:'A Goal runs with the model and thinking level of the session. Omit model for goal=true.'});
    if(args.effort!==undefined && (!args.rework||typeof args.effort!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(args.effort)))return error('invalid-effort');
    if(args.effort!==undefined && task.goal)return error('invalid-effort',{message:'A Goal runs with the model and thinking level of the session. Omit effort for goal=true.'});
    if(args.retry_head!==undefined&&!/^[0-9a-f]{7,64}$/i.test(args.retry_head))return error('invalid-revision');
    const fix = args.rework ? reworkFix(args.fix) : { requirements: [], tests: [] };
    if (fix.error) return error('invalid-rework');
    const result = review(store, task, args, pack);
    if (!result.ok || !args.rework) return result;
    const {task_id,session_id,device,depends_on,policy,goal,auto_compact,auto_approve}=task;
    const retry = await store.submit({task_id,session_id,device,depends_on,policy,goal,
      auto_compact,auto_approve,contract,version:result.version,
      model:args.model, effort:args.effort, retry_head:args.retry_head, fix: fix.requirements, added_tests: fix.tests},send);
    if(retry.status==='queued') driveQueue(store,retry,send);
    return retry;
  }
  const { events, ...index } = pack;
  const records = events
    .filter((e) => e.exit != null || e.state !== 'completed' || e.truncated)
    .map(({ ref, tool, cmd, exit, state, truncated }) => ({ ref, tool, cmd, exit, state, truncated }));
  if (args.view === 'execution') {
    current.review_id = task.review_id;
    if (args.refs !== undefined) {
      const refs=args.refs;
      const invalid = message => error('invalid-arguments', { message, next_action: 'inspect_execution' });
      if (!Array.isArray(refs) || !refs.length || refs.length>20 || new Set(refs).size!==refs.length)
        return invalid('Pass 1–20 distinct event IDs in refs.');
      const conflicts = ['ref','q','fields','offset'].filter(key => args[key] !== undefined);
      if (conflicts.length)
        return invalid('Remove ' + conflicts.join(', ') + ' when using refs. Continue one output with ref and offset.');
      if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1))
        return invalid('Use a positive integer for limit (characters per output).');
      const selected=refs.map(ref=>events.find(e=>e.ref===ref));
      if (selected.some(e=>!e)) return error('evidence-not-found');
      const cap=Math.min(args.limit ?? 16000, Math.floor(16000/refs.length));
      return {...current, outputs:selected.map(({ref,tool,state,exit,truncated,output})=>({
        ref,tool,state,exit,truncated,output:output.slice(0,cap),next_offset:output.length>cap?cap:null
      }))};
    }
    if (!args.ref) {
      const offset=args.offset??0, limit=Math.min(args.limit??32,100);
      if (!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||
          (args.q!==undefined && typeof args.q!=='string')||
          (args.fields!==undefined && !Array.isArray(args.fields))) return error('invalid-arguments');
      const query=args.q?.toLowerCase();
      const rows=query?events.filter(e=>[e.cmd,e.path,e.tool,e.state,e.summary].some(v=>v?.toLowerCase().includes(query))):events;
      const page=[];
      let size=0;
      for(const {output,...event} of rows.slice(offset,offset+limit)){
        const row=args.fields?.length?Object.fromEntries(Object.entries(event).filter(([k])=>k==='ref'||args.fields.includes(k))):event;
        if(row.cmd?.length>500){row.cmd=row.cmd.slice(0,500);row.command_clipped=true;}
        size+=JSON.stringify(row).length;
        if(size>12000&&page.length)break;
        page.push(row);
      }
      return {...current,counts:pack.counts,total:rows.length,offset,events:page,
        next_offset:offset+page.length<rows.length?offset+page.length:null};
    }
    if(args.q!==undefined||args.fields!==undefined)return error('invalid-arguments',{message:'Use q and fields without ref'});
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
        path:e.path,cmd:e.cmd.slice(0,160),summary:e.summary}));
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
