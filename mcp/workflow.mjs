import { startIncrement, finishIncrement, runsHere } from './increment.mjs';
import { waitMaxBudgetMs } from '../lib/execution-wait.mjs';

// One record per task and session for the life of this MCP process: the
// repository state at dispatch and the operation it tracks. The session names
// the device the task runs on, so one lead can drive several devices that
// reuse a task id.
const runs = new WeakMap();
const tasksOf = (bridge) => {
  if (!runs.has(bridge)) runs.set(bridge, new Map());
  return runs.get(bridge);
};
// The record of one attempt. The session is exact; an attempt is also named by
// its operation, its command before it starts, or the review it waits for.
function entryFor(bridge, { task_id, session_id, device, operation_id, command_id, review_id }) {
  const sessions = tasksOf(bridge).get(task_id);
  if (!sessions) return undefined;
  if (session_id) return sessions.get(session_id);
  const all = [...sessions.values()];
  const one = (matches) => all.find(matches);
  return (
    one((entry) => operation_id && entry.operation === operation_id) ??
    one((entry) => !operation_id && command_id && entry.command === command_id) ??
    one((entry) => review_id && entry.review_id === review_id) ??
    one((entry) => device && entry.device === device) ??
    (all.length === 1 ? all[0] : undefined)
  );
}
function remember(bridge, task, record) {
  if (!task.session_id) return;
  const tasks = tasksOf(bridge);
  if (!tasks.has(task.task_id)) tasks.set(task.task_id, new Map());
  tasks.get(task.task_id).set(task.session_id, { ...record, device: task.device });
  if (tasks.size > 128) tasks.delete(tasks.keys().next().value);
}

// Operations whose last wait used its whole budget and found the task still
// working. On a host that can hold the whole budget, the next wait on one of
// them holds for the whole budget whatever timeout it names: each return that
// only says "still working" costs the caller a full request.
const spent = new WeakMap();
function held(bridge, operation, report) {
  return !!operation && !!report?.ready && spent.get(bridge)?.has(operation) === true;
}
export async function hold(bridge, args, report) {
  const whole = !!report?.ready && (args.timeout_ms === undefined || held(bridge, args.operation_id, report));
  const result = await bridge.call('zcode_wait', whole ? { ...args, timeout_ms: waitMaxBudgetMs() } : args);
  if (result?.status === 'working' && result.wait_timed_out === true) markSpent(bridge, args.operation_id);
  return result;
}

function markSpent(bridge, operation) {
  if (!operation) return;
  if (!spent.has(bridge)) spent.set(bridge, new Set());
  const set = spent.get(bridge);
  set.add(operation);
  if (set.size > 256) set.delete(set.values().next().value);
}
// How often a resumed call checks a desktop that is still busy after the wait
// engine stopped following the task.
export const timing = { lostPollMs: 10_000 };

const delivered = status => status === 'evidence_incomplete' || status === 'ready_for_review';

export async function completeEvidence(bridge, pack, args = {}) {
  const finished = delivered(pack.status);
  const stopped = ['blocked', 'interrupted'].includes(pack.status);
  // A stopped attempt still reports what it changed. Its next step comes from
  // its own status, since there is nothing to review yet.
  if (!finished && !stopped && pack.status !== undefined) return pack;
  const entry = entryFor(bridge, {
    task_id: args.task_id ?? pack.task_id,
    session_id: pack.session_id,
    device: args.device ?? pack.device,
    operation_id: args.operation_id ?? pack.operation_id,
    command_id: pack.command_id,
    review_id: pack.review_id,
  });
  const tracked =
    entry &&
    (entry.operation
      ? entry.operation === (args.operation_id ?? pack.operation_id)
      : entry.command === pack.command_id);
  const increment = await finishIncrement(tracked ? entry.start : null);
  if (tracked && increment.to) entry.baseline.head = increment.to;

  const evidence = { ...pack.evidence, increment };
  if (tracked) entry.review_id = pack.review_id;
  const ready = finished && evidence.missing.length === 0;
  return {
    ...pack,
    status: ready ? 'ready_for_review' : pack.status,
    review_status: ready ? 'ready_for_review' : pack.review_status,
    next_action: finished || pack.status === undefined
      ? increment.review?.action ?? (evidence.missing.length ? 'collect_evidence' : 'zcode_task_review')
      : pack.next_action,
    evidence,
  };
}

// Another reviewer can start a correction while a waiter is reconnecting.
// Only the operation that produced the delivery can supply its review token.
function evidenceForOperation(task, pack) {
  if (pack.ok && pack.operation_id !== task.operation_id) {
    return { ok: false, error: 'operation-mismatch', task_id: task.task_id,
      operation_id: task.operation_id, next_action: 'inspect_status' };
  }
  return pack;
}

export async function workflow(bridge, name, args, report) {
  const retry = name === 'zcode_task_review' && args.decision === 'rework';
  const submit = name === 'zcode_task_submit' || retry;
  const resume = name === 'zcode_task_inspect' && args.view === 'wait';
  const { device } = args;
  const call = (tool, data) => bridge.call(tool, { ...data, ...(device ? { device } : {}) });
  const wait = retry ? true : (args.wait ?? process.env.ZCODE_WAIT_DEFAULT !== 'false');
  if (submit && wait && !report.ready)
    return { ok: false, error: 'setup-required', readiness: report, next_action: 'configure_host' };
  const budget = args.timeout_ms ?? waitMaxBudgetMs();
  if (
    !Number.isSafeInteger(budget) ||
    budget < 250 ||
    budget > waitMaxBudgetMs() ||
    typeof wait !== 'boolean' ||
    (args.auto_compact != null && typeof args.auto_compact !== 'boolean')
  )
    return { ok: false, error: 'invalid-arguments' };
  const deadline = Date.now() + budget;
  let task = args;
  if (submit) {
    // A Goal keeps the model and thinking level of its session.
    if (!args.goal && args.model !== undefined) {
      const catalog = await call('zcode_list_models', { q: args.model });
      if (catalog?.ok === false) return catalog;
      const chosen = catalog?.models?.find(m => m.id === args.model);
      if (!chosen)
        return { ok: false, error: 'model-not-found', model: args.model, next_action: 'inspect_models' };
      // A thinking level is one the named model lists. A level given alone is
      // checked against the model of the session when the input is sent.
      if (args.effort !== undefined && !(chosen.efforts ?? []).includes(args.effort))
        return { ok: false, error: 'invalid-effort', model: chosen.id, effort: args.effort,
          efforts: chosen.efforts ?? [], next_action: 'inspect_models' };
    }
    const local = await runsHere(bridge, args.device);
    const previous =
      local &&
      entryFor(bridge, {
        task_id: args.task_id,
        session_id: args.session_id,
        device: args.device,
        review_id: args.review_id,
      });
    const start = local
      ? await startIncrement(retry ? previous?.baseline : args.contract?.baseline)
      : undefined;
    task = await call(
      name,
      retry
        ? {...args,...(start?.head?{retry_head:start.head}:{})}
        : {
            ...args,
            auto_compact: args.auto_compact ?? (wait && process.env.ZCODE_AUTO_COMPACT !== 'false'),
          },
    );
    if (!task.ok) return task;
    if (start && !task.replayed && task.task_id &&
        (!task.device || task.device === args.device || await runsHere(bridge, task.device)))
      remember(bridge, task, {
        start,
        command: task.command_id,
        operation: task.operation_id,
        baseline: { repository: start.root, head: start.head },
      });
    if (!wait) {
      // Direct has no remote sweeper. Track only for the life of this bridge.
      if (
        bridge.selectedTransport?.() === 'direct' &&
        !task.replayed &&
        (task.operation_id || task.status === 'queued')
      ) {
        const resumeArgs = { view: 'wait', task_id: task.task_id, device: task.device ?? device };
        void workflow(bridge, 'zcode_task_inspect', resumeArgs, report).catch(() => {});
      }
      return task;
    }
  } else if (resume && args.task_id) {
    task = await call(name, { view: 'status', task_id: args.task_id });
    if (!task.ok) return task;
    if (args.operation_id && args.operation_id !== task.operation_id)
      return { ok: false, error: 'operation-mismatch' };
  }
  // One budget covers the whole attempt, including the queue and history recovery.
  // While queued, the command identifies the attempt before it has an operation.
  const resumed = held(bridge, task.operation_id, report) || held(bridge, task.command_id, report);
  const until = resumed ? Date.now() + waitMaxBudgetMs() : deadline;
  const timedOut = state => {
    markSpent(bridge, task.operation_id ?? task.command_id);
    return { ...state, wait_timed_out: true, next_action: 'resume_wait' };
  };
  while (task.status === 'queued' || (task.status === 'prepared' && task.queued_at)) {
    if (Date.now() + 2000 >= until) return timedOut(task);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    task = await bridge.call('zcode_task_inspect', { view: 'status', task_id: task.task_id, device: task.device ?? device });
    if (!task.ok) return task;
  }
  if (task.status === 'tracking_lost') {
    // The wait engine stopped following this attempt, so Bridge rebuilds its
    // outcome from the session. While the desktop is still busy this call keeps waiting.
    for (;;) {
      const pack = evidenceForOperation(task, await bridge.call('zcode_task_inspect', {
        view: 'evidence', task_id: task.task_id, device: task.device ?? device,
      }));
      if (pack.ok) {
        const complete = await completeEvidence(bridge, pack);
        return {
          ...complete, structured: true, verdict_source: 'task-history',
          ...(delivered(complete.status) ? { status: 'completed', review_status: complete.status } : {}),
        };
      }
      if (pack.reason !== 'active-or-pending') return pack;
      if (Date.now() + timing.lostPollMs >= until) return timedOut(pack);
      await new Promise(resolve => setTimeout(resolve, timing.lostPollMs));
    }
  }
  if (!task.operation_id) return { ...task, ok: false, error: task.last_error ?? 'operation-unavailable' };
  const { task_id, operation_id } = task;
  const identity = { task_id, operation_id };
  const left = until - Date.now();
  if (left < 250 && !delivered(task.status)) return timedOut({ ok: true, ...identity, status: 'working' });
  let result = delivered(task.status)
    ? { ok: true, status: 'completed' }
    : await hold(bridge, { operation_id, timeout_ms: left }, report);
  while (
    result.status === 'working' &&
    result.checkpoint === 'background-running' &&
    until - Date.now() > 1250
  ) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    result = await hold(bridge, { operation_id, timeout_ms: Math.max(250, until - Date.now()) }, report);
  }
  const final = { ...identity, ...result, structured: true };
  const lost = result.status === 'unknown' &&
    ['boundary-scrolled-out','state-unconfirmed','no-progress'].includes(result.unknown_reason);
  if ((!lost && result.status !== 'completed') || !final.task_id) return final;
  try {
    const pack = evidenceForOperation(identity, await bridge.call('zcode_task_inspect', {
      view: 'evidence',
      task_id: final.task_id,
      device: task.device ?? device,
    }));
    if (pack.error === 'operation-mismatch') return pack;
    if (lost && (!pack.ok || !pack.review_id)) {
      return { ...identity, ...pack, structured:true, unknown_reason:result.unknown_reason };
    }
    if (lost) {
      delete final.message;
      delete final.unknown_reason;
      final.status = 'completed';
      final.recovered_from = pack.recovered_from ?? result.unknown_reason;
      final.verdict_source = 'task-history';
    }
    if (!pack.ok) return { ...final, evidence_error: pack.error, next_action: 'inspect_evidence' };
    const complete = await completeEvidence(bridge, pack, { operation_id, task_id: final.task_id });
    const { result: claim, ...rest } = final;
    return {
      ...rest,
      session_id: complete.session_id, device: complete.device,
      ...(complete.model ? { model: complete.model } : {}),
      ...(complete.effort ? { effort: complete.effort } : {}),
      review_status: complete.status,
      review_id: complete.review_id,
      acceptance: complete.acceptance,
      compaction: complete.compaction,
      version: complete.version,
      evidence: complete.evidence,
      executor_claim: complete.executor_claim ?? claim,
      next_action: complete.next_action,
    };
  } catch (e) {
    return { ...final, evidence_error: e.message, next_action: 'inspect_evidence' };
  }
}
