import { startIncrement, finishIncrement, runsHere } from './increment.mjs';
import { readTestReports } from './test-reports.mjs';
import { waitMaxBudgetMs } from '../lib/execution-wait.mjs';

// One record per task and session for the life of this MCP process: the
// repository state at dispatch, the operation it tracks, and the test logs
// verified locally. The session names the device the task runs on, so one
// lead can drive several devices that reuse a task id.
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
  if (!spent.has(bridge)) spent.set(bridge, new Set());
  const set = spent.get(bridge);
  set.add(operation);
  if (set.size > 256) set.delete(set.values().next().value);
}
// How often a resumed call checks a desktop that is still busy after the wait
// engine stopped following the task.
export const timing = { lostPollMs: 10_000 };

// Adds what only this process can see: the Git increment of the local
// repository, and the test logs the task's commands wrote.
export async function completeEvidence(bridge, pack, args = {}) {
  if (pack.status === 'tracking_lost' || pack.status === 'running') return pack;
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

  const pending = (pack.evidence?.missing ?? [])
    .filter((issue) => issue.startsWith('test:'))
    .map((issue) => issue.slice(5));
  const reports = Number.isFinite(pack.attempted_at)
    ? await readTestReports({ pending, increment, attempted_at: pack.attempted_at })
    : [];
  const evidence = {
    ...pack.evidence,
    missing: pack.evidence?.missing ?? [],
    refs: { ...(pack.evidence?.refs ?? {}) },
    failed: { ...(pack.evidence?.failed ?? {}) },
    increment,
  };
  if (reports.length) {
    evidence.test_reports = reports;
    const settled = new Set(
      reports
        .filter((r) => r.result === 'failed' || (r.result === 'passed' && !r.stale))
        .map((r) => 'test:' + r.command),
    );
    evidence.missing = evidence.missing.filter((issue) => !settled.has(issue));
    for (const report of reports) {
      if (report.result === 'failed') evidence.failed[report.command] = report.ref;
      else if (report.result === 'passed' && !report.stale) evidence.refs[report.command] = report.ref;
    }
  }
  if (tracked) {
    entry.reports = reports.filter((r) => r.result === 'passed' && !r.stale);
    entry.revision = increment.to ?? 'working-tree';
    entry.review_id = pack.review_id;
  }
  const ready =
    evidence.missing.length === 0 && ['evidence_incomplete', 'ready_for_review'].includes(pack.status);
  return {
    ...pack,
    status: ready ? 'ready_for_review' : pack.status,
    review_status: ready ? 'ready_for_review' : pack.review_status,
    next_action: increment.review?.action ?? (evidence.missing.length ? 'collect_evidence' : 'zcode_task_review'),
    evidence,
  };
}

// The task service accepts a test it could not observe only as a reviewer's
// own record. Logs this process verified travel as those records.
export function translateReview(bridge, args) {
  if (args.decision === 'abandoned') return args;
  const entry = entryFor(bridge, {
    task_id: args.task_id,
    device: args.device,
    review_id: args.review_id,
  });
  const own = args.reviewer_tests ?? [];
  const extra = (entry?.reports ?? []).filter((r) => !own.some((t) => t?.command === r.command));
  if (!extra.length) return args;
  const index = (ref) => {
    const at = extra.findIndex((r) => r.ref === ref);
    return at < 0 ? null : own.length + at;
  };
  const checks = (args.checks ?? []).map((check) => ({
    ...check,
    evidence: (check?.evidence ?? []).map((ref) => {
      const at = index(ref);
      return at === null ? ref : 'reviewer:' + at;
    }),
  }));
  return {
    ...args,
    checks,
    reviewer_tests: [
      ...own,
      ...extra.map((r) => ({
        command: r.command,
        revision: entry.revision,
        exit: 0,
        summary: r.summary.join(' | ').slice(0, 300),
      })),
    ],
  };
}

export async function workflow(bridge, name, args, report) {
  const retry = name === 'zcode_task_review' && args.rework === true;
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
        ? args
        : {
            ...args,
            auto_compact: args.auto_compact ?? (wait && process.env.ZCODE_AUTO_COMPACT !== 'false'),
          },
    );
    if (!task.ok) return task;
    if (start && !task.replayed && task.task_id)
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
    task = await call(name, { view: 'contract', task_id: args.task_id });
    if (!task.ok) return task;
    if (args.operation_id && args.operation_id !== task.operation_id)
      return { ok: false, error: 'operation-mismatch' };
  }
  while (task.status === 'queued' || (task.status === 'prepared' && task.queued_at)) {
    if (Date.now() + 2000 >= deadline) return { ...task, wait_timed_out: true, next_action: 'resume_wait' };
    await new Promise((resolve) => setTimeout(resolve, 2000));
    task = await call('zcode_task_inspect', { view: 'contract', task_id: task.task_id });
    if (!task.ok) return task;
  }
  if (task.status === 'tracking_lost') {
    // The wait engine stopped following this attempt, so Bridge rebuilds its
    // outcome from the session. While the desktop is still busy this call keeps waiting.
    for (;;) {
      const pack = await call('zcode_task_inspect', {view:'evidence', task_id:task.task_id});
      if (pack.ok)
        return { ...await completeEvidence(bridge, pack), structured:true, status:'completed',
          verdict_source:'task-history' };
      if (pack.reason !== 'active-or-pending') return pack;
      if (Date.now() + timing.lostPollMs >= deadline) {
        markSpent(bridge, task.operation_id);
        return { ...pack, wait_timed_out:true };
      }
      await new Promise(resolve => setTimeout(resolve, timing.lostPollMs));
    }
  }
  if (!task.operation_id) return { ...task, ok: false, error: task.last_error ?? 'operation-unavailable' };
  const { task_id, operation_id } = task;
  const identity = { task_id, operation_id };
  const until = held(bridge, operation_id, report) ? Date.now() + waitMaxBudgetMs() : deadline;
  const left = until - Date.now();
  if (left < 250) return { ok: true, ...identity, status: 'working', wait_timed_out: true };
  let result = ['ready_for_review', 'evidence_incomplete'].includes(task.status)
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
    const pack = await bridge.call('zcode_task_inspect', {
      view: 'evidence',
      task_id: final.task_id,
      device: task.device ?? device,
    });
    if (lost && (!pack.ok || !pack.review_id || pack.operation_id !== operation_id)) {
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
      review_status: complete.status,
      review_id: complete.review_id,
      checks: complete.checks,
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
