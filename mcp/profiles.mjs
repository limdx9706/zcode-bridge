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
    'On install inspect the effective tool and idle timeouts. Configure 3h + 60s or more, reload, verify with zcode_task_inspect(view=probe, timeout_ms) and confirm the returned ref. Investigate fixes before reporting limits.',
    'Work as one party with the user: research, design, dispatch, independent review and the decision to continue are owned together, and open problems are discussed together. ZCode implements, tests and summarizes. Whatever is sent to ZCode is written in the voice of the user.',
    'Locate work with zcode_task_inspect: view=list for tasks, view=devices and view=sessions for the target, view=execution with offset, limit and q for one attempt, view=history for a session.',
    'For money and permissions, resolve business rules and give a concrete counterexample with expected behavior. Before dispatch, read the request, the repository and the history until current behavior can be explained, along with what the change touches and what must keep working. Set the intent, the non-goals and the boundaries. Compare the real approaches in this code, choose one and record why. Ask the user one question at a time, only when the answer changes what gets built. Send one task at a time and review it before the next one is sent.',
    'Give ZCode a self-contained Markdown brief in contract.task, written in the voice of the user, first person, as the user asking for the work: explain the problem, scope, decisions, relevant paths, behavior, boundaries and implementation steps. Set contract.baseline.workspace and the repository if different. Describe concrete self-tests and expected results in self_test. Keep independent criteria in acceptance. Use zcode_task_submit.',
    'Submit holds the call until ZCode finishes, asks a question or fails, and returns evidence.increment, execution history, output excerpts and gaps. That call is the whole wait, and a call left pending is the progress report: leave timeout_ms unset and let it return. Resume the same way with zcode_task_inspect(view=wait, task_id). Finish other work before or after a wait; wait=false is for a task resumed later. Reconcile an unknown delivery with view=reconcile. A stopped task keeps its execution readable and resumes with the same task_id, session_id and version. Pass model with a value from view=models when the current provider is rate-limited or the user names another model, and effort with one of the efforts that model lists when the task calls for a thinking level; effort alone applies to the model the session uses now.',
    'Independently verify the delivery against acceptance. Read the full diff including overlaps and untracked files. Inspect chronological execution and actual test outputs, including failures and retries. Fetch earlier or clipped events with view=execution and refs. Check effects of later edits on test coverage. Run targeted checks where proof is missing. Review correctness, error handling, concurrency, data and compatibility. Record a concise judgment with findings and limits in zcode_task_review.review. Use accepted when ready, changes_requested with rework=true and fix for concrete corrections and retests, abandoned with reason to close. Bridge binds the attempt automatically.',
  ].join(' ');
}
