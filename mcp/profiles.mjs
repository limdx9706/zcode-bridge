import { TOOLS } from './tools.mjs';
import { taskTools } from '../lib/collaboration/tools.mjs';

const daily = ['zcode_resolve_interaction', 'zcode_stop_session'];
const help = {
  zcode_resolve_interaction: 'Answer a pending question or approval, then resume the same operation.',
  zcode_stop_session: 'Stop foreground work in the specified session.',
};
export function profileTools(profile) {
  if (profile === 'full') return [...TOOLS, ...taskTools];
  if (profile === 'readonly') {
    const inspect = structuredClone(taskTools.find((t) => t.name === 'zcode_task_inspect'));
    inspect.inputSchema.properties.view.enum = ['devices', 'sessions', 'history', 'status', 'models', 'goal'];
    inspect.description = 'Inspect device, session, model, Goal and history data.';
    return [inspect];
  }
  if (!['minimal', 'collaboration'].includes(profile)) throw Error('invalid profile');
  return [
    ...taskTools,
    ...TOOLS.filter(
      (t) => daily.includes(t.name) && (profile !== 'minimal' || t.name !== 'zcode_stop_session'),
    ).map((t) => ({ ...t, description: help[t.name] })),
  ];
}

export function instructions(profile) {
  if (profile === 'readonly') return 'Read session evidence and report findings with their limitations.';
  return [
    'On install inspect your effective tool and idle timeouts. Configure 3h + 60s or more, reload, verify with zcode_task_inspect(view=probe, timeout_ms) and confirm the returned ref. Investigate fixes before reporting limits.',
    'You are the lead on development work: research, design, dispatch, independent review and the decision to continue. ZCode implements, tests and summarizes.',
    'Locate work with zcode_task_inspect: view=list for tasks, view=devices and view=sessions for the target, view=execution with offset, limit and q for one attempt, view=history for a session.',
    'For money and permissions, resolve business rules and give a concrete counterexample with expected behavior. Before dispatch, read the request, the repository and the history until you can explain current behavior, what the change touches and what must keep working. Set the intent, the non-goals and the boundaries. Compare the real approaches in this code, choose one and record why. Ask the user one question at a time, only when the answer changes what gets built. Send one task at a time and review it before you send the next.',
    'Write each contract for an implementer who has only the repository and your text: goal, intent, facts with paths and revisions, baseline, approach, requirements R1.., plan tasks with exact files, signatures, values and test assertions, test commands and blockers. Send it with zcode_task_submit.',
    'Submit holds the call until ZCode finishes, asks a question or fails, and returns evidence.increment, execution history, test results and missing items. That call is the whole wait, and a call left pending is the progress report: leave timeout_ms unset and let it return. Resume the same way with zcode_task_inspect(view=wait, task_id). Finish other work before or after a wait; wait=false is for a task you resume later. Reconcile an unknown delivery with view=reconcile. A stopped task keeps its execution readable and resumes with the same task_id, session_id and version. Pass model with a value from view=models when the current provider is rate-limited or the user names another model, and effort with one of the efforts that model lists when the task calls for a thinking level; effort alone applies to the model the session uses now.',
    'Review as a senior reviewer. Read the contract, the full diff of the increment and the tests. Map each requirement to code and test, then check error handling, concurrency, data, compatibility, and whether the tests prove real behavior at the final revision. For behavior the contract leaves unstated, judge by what a reasonable user expects. Read the diffs and run the tests you could not verify. Use unique check names. Read execution results in batches. Record each check by its id, result and reason with zcode_task_review. Bridge tracks the review version and evidence automatically. A Critical or Important defect takes changes_requested, rework=true and a reason with file, trigger, actual and expected result. Accept work that is ready to merge, then send the next task. A task that will not be continued takes decision abandoned with its reason.',
  ].join(' ');
}
