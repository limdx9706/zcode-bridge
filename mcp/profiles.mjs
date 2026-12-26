import { TOOLS } from './tools.mjs';
import { inspectionTool, taskTools } from '../lib/collaboration/tools.mjs';

const daily = ['zcode_resolve_interaction', 'zcode_stop_session'];
const help = {
  zcode_resolve_interaction: 'Answer a pending question or approval, then resume the same operation.',
  zcode_stop_session: 'Stop foreground work in the specified session.',
};
export function profileTools(profile) {
  if (profile === 'full') return [...TOOLS, ...taskTools];
  if (profile === 'readonly') return [inspectionTool(true)];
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
    'You lead research, design and independent review. ZCode implements, tests and summarizes.',
    'Read the source requirement, current code and history. Choose the smallest existing pattern that delivers the requested behavior. Justify added UX, storage or safeguards with a real use case or a reachable failure. For money and permissions resolve the rule and give a counterexample with its expected result.',
    'Use zcode_task_inspect to find work and targets. Send one independently useful outcome per zcode_task_submit, keeping related implementation steps together. Write task in the user’s first person with paths, decisions, steps and boundaries so the repository and brief suffice. In self_test specify the inputs, expected behavior and stopping point. Expand checks for shared risks, failures or project requirements. Keep your review criteria in acceptance.',
    'Submit waits and returns evidence. Leave timeout_ms unset. Resume an interrupted wait with view=wait and task_id. Reconcile uncertain delivery with view=reconcile. If the host repeatedly ends calls early, use wait=false, report task_id and finish the turn. At installation configure tool and idle timeouts for at least 10860s, reload and confirm view=probe with its ref.',
    'Treat the report as a claim. Read the full changes in evidence.increment including overlaps and untracked files. Check callers, assertions and actual output. Use view=execution with q or refs for gaps, failures, retries, side effects and later edits. Record findings and limits with zcode_task_review. Accept verified work or send concrete corrections and retests with changes_requested, rework=true and fix.',
    'When resuming, changing phases or closing, compare the whole user request and latest decisions with the final code. Trace every promised trigger through writes and consumers, including work outside the dispatched tasks. Resolve omissions and keep agreed deferrals in the existing plan.',
  ].join(' ');
}
