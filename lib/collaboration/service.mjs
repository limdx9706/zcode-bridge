import { summarizeMessage } from '../terminal.mjs';
import { randomUUID } from 'node:crypto';
import { evidenceFor, sameWork } from './evidence.mjs';
import { actions, isOpen } from './contract.mjs';
import { needsAttention, redact } from '../presentation/receipts.mjs';

const error = (error, extra = {}) => ({ ok: false, error, next_action: 'inspect_evidence', ...extra });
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
  const { decision, review, fix } = args;
  if (!['accepted','changes_requested'].includes(decision) || typeof review !== 'string' || !review.trim())
    return error('invalid-review');
  if (decision === 'accepted' && task.policy === 'strict' && pack.missing.length)
    return error('review-required', { missing:pack.missing });
  const result = store.update(task, t => {
    t.status = decision;
    t.review = redact({ decision, review, fix, time: Date.now(), review_id: t.review_id });
    delete t.review_id;
  });
  return result.ok ? { ...result, next_action: actions[result.status] } : result;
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
export async function handleTask(store, name, args, services) {
  const run = () => processTask(store, name, args, services);
  if (name !== 'zcode_task_inspect' || args.view !== 'evidence') return run();
  const key = store.meta(args.task_id)?.command_id;
  if (!key) return run();
  if (!capturing.has(key)) capturing.set(key, run().finally(() => capturing.delete(key)));
  return capturing.get(key);
}
async function processTask(store, name, args, { send, getRun, history,compact,inspect }) {
  for (const task of store.queued()) driveQueue(store, task, send);
  if (name === 'zcode_task_submit'){
    const receipt=await store.submit(args,send);
    if(receipt.status==='queued')driveQueue(store,receipt,send);
    return receipt;
  }
  if (name === 'zcode_task_inspect' && args.view === 'list') {
    const { offset = 0, limit, session_id, workspace, open_only, q } = args;
    const query = q?.toLowerCase();
    const tasks = store.list(workspace)
      .filter(t => (!session_id || t.session_id === session_id) && (!query || t.task_id.toLowerCase().includes(query)))
      .reverse()
      .map(t => {
        if (t.status !== 'running') return t;
        store.sync(t.operation_id, getRun(t.operation_id));
        return store.meta(t.task_id) ?? t;
      });
    const open = tasks.filter(isOpen);
    const matching = open_only ? open : tasks;
    const page = matching.slice(offset, limit == null ? undefined : offset + limit);
    return {
      ok: true, total: matching.length, open: open.length, offset,
      next_offset: offset + page.length < matching.length ? offset + page.length : null,
      tasks: page.map(t => ({ ...t, next_action: actions[t.status] })),
    };
  }
  const statusOnly = name === 'zcode_task_inspect' && args.view === 'status';
  const lookup = statusOnly ? store.meta : store.get;
  let task = lookup(args.task_id);
  if (!task)
    return error('task-not-found', { next_action: 'inspect_list',
      message: '任务按设备保存。任务在另一台设备上时带上它的 device 参数再查，设备用 view=devices 查看' });
  if (task.status === 'running') {
    store.sync(task.operation_id, getRun(task.operation_id));
    task = lookup(task.task_id);
  }
  if (statusOnly) return { ok: true, ...task, next_action: actions[task.status] };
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
  const { contract, fix: corrections, result } = task;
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
  if (name === 'zcode_task_inspect' && args.view === 'contract') {
    const { task: brief, self_test, acceptance, baseline: { workspace, repository, head } } = contract;
    return { ...current, workspace, repository, head, task: brief, self_test, acceptance,
      fix: corrections, review: task.review };
  }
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
    pack = recorded;
  if (name === 'zcode_task_review') {
    if (args.rework !== undefined && (typeof args.rework !== 'boolean' ||
        (args.rework && args.decision !== 'changes_requested'))) return error('invalid-rework');
    if(args.model!==undefined && (!args.rework||typeof args.model!=='string'||!args.model.includes('/')))return error('invalid-model');
    if(args.model!==undefined && task.goal)return error('invalid-model',{message:'A Goal runs with the model and thinking level of the session. Omit model for goal=true.'});
    if(args.effort!==undefined && (!args.rework||typeof args.effort!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(args.effort)))return error('invalid-effort');
    if(args.effort!==undefined && task.goal)return error('invalid-effort',{message:'A Goal runs with the model and thinking level of the session. Omit effort for goal=true.'});
    if(args.retry_head!==undefined&&!/^[0-9a-f]{7,64}$/i.test(args.retry_head))return error('invalid-revision');
    if ((args.rework || args.fix !== undefined) &&
        (args.decision !== 'changes_requested' || typeof args.fix !== 'string' || !args.fix.trim()))
      return error('invalid-rework');
    const result = review(store, task, args, pack);
    if (!result.ok || !args.rework) return result;
    const {task_id,session_id,device,depends_on,policy,goal,auto_compact,auto_approve}=task;
    const retry = await store.submit({task_id,session_id,device,depends_on,policy,goal,
      auto_compact,auto_approve,contract,version:result.version,
      model:args.model, effort:args.effort, retry_head:args.retry_head, fix:args.fix},send);
    if(retry.status==='queued') driveQueue(store,retry,send);
    return retry;
  }
  const { events, ...index } = pack;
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
      return {...current, outputs:selected.map(({ref,tool,state,exit,provider_error,truncated,output})=>({
        ref,tool,state,exit,provider_error,truncated,output:output.slice(0,cap),next_offset:output.length>cap?cap:null
      }))};
    }
    if (!args.ref) {
      const offset=args.offset??0, limit=Math.min(args.limit??32,100);
      if (!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||
          (args.q!==undefined && typeof args.q!=='string')||
          (args.fields!==undefined && !Array.isArray(args.fields))) return error('invalid-arguments');
      const query=args.q?.toLowerCase();
      const rows=query?events.filter(e=>[e.cmd,e.path,e.tool,e.state,e.summary,e.output].some(v=>v?.toLowerCase().includes(query))):events;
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
      const unsafe = pack.missing.length;
      if(!unsafe && compact && t.auto_compact && !t.compaction)
        t.compaction={id:randomUUID(),state:'requested'};
      if(!unsafe)t.frozen=pack;
      else delete t.frozen;
      t.digest = pack.digest;
      t.review_id = 'rev_' + randomUUID();
      const important = events.filter(needsAttention);
      const trace = events.slice(-32).map(({index,ref,tool,state,exit,provider_error,path,cmd,summary,started_at,ended_at,truncated,output})=>({
        index,ref,tool,state,exit,provider_error,path,cmd:cmd.slice(0,180),started_at,ended_at,truncated,
        summary: summary || (cmd || provider_error || state !== 'completed' ? output.trim().slice(-180) : undefined),
      }));
      t.evidence = { ...index, records:important.slice(0,20).map(({ref,tool,cmd,exit,state,provider_error,truncated}) =>
          ({ref,tool,cmd:cmd.slice(0,180),exit,state,provider_error,truncated})),
        history:trace,omitted:{history:events.length-trace.length,
        records:Math.max(0,important.length-20)},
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
      pack.missing[0]??'unavailable'},
    acceptance: contract.acceptance,
    evidence: task.evidence,
    executor_claim: result,
    next_action: pack.missing.length ? 'collect_evidence' : 'zcode_task_review',
  };
}
