import { summarizeMessage } from '../terminal.mjs';
import { redact } from '../presentation/receipts.mjs';
import { verificationCommands } from './contract.mjs';
import { hash } from './store.mjs';

// Only recognize read-only diagnostics. Unknown shell syntax invalidates verification.
function diagnostic(command) {
  if (/[`$\n\r]/.test(command)) return false;
  const literal = command.replace(/'[^']*'/g, "''");
  const steps = literal.split(/\s+&&\s+/);
  if (/^cd (?:''|\/[\w./-]+)$/.test(steps[0])) steps.shift();
  return steps.length > 0 && steps.every(step =>
    /^git (?:status|show|log|diff|rev-parse)\b[\w ./@~^'-]*$/.test(step) && !/--(?:output|exec|ext-diff)/.test(step) ||
    /^grep (?:-[EFn]+ )?'' [\w./-]+(?: \| tail -\d+)?$/.test(step) ||
    /^docker exec [\w.-]+ mysql [\w .-]+ -e "SHOW DATABASES LIKE ''"(?: 2>\/dev\/null)?(?: \|\| true)?$/i.test(step)
  );
}

export function evidenceFor(task, history) {
  const messages = history?.messages ?? [];
  const rows = messages.map(summarizeMessage);
  const start = rows.findIndex(
    (row) =>
      row.role === 'user' &&
      ((row.sourceCommandId && [task.input_id, task.command_id].includes(row.sourceCommandId)) ||
        (task.input_row_id && row.id === task.input_row_id)),
  );
  const tests = [task.contract.tests].flat().map((s) => s.trim());
  const commands = verificationCommands(task);
  const verified = new Map(), failures = new Map(),
    events = [],
    counts = {},
    missing = [];
  let head = null;
  if (start < 0) missing.push('input-outside-history');
  if (task.partial) missing.push('partial-result');
  if (history?.session?.workspace && history.session.workspace !== task.workspace)
    missing.push('workspace-mismatch');
  for (let i = start + 1; start >= 0 && i < rows.length; i++) {
    const row = rows[i];
    if (row.role === 'user' && !row.steer) {
      missing.push('later-input');
      break;
    }
    if (row.role !== 'assistant' || (row.parentId && row.parentId !== rows[start].id)) continue;
    for (const part of messages[i].parts ?? []) {
      if (part.type !== 'tool') continue;
      const { tool, state = {} } = part;
      const cmd = String(state.input?.command ?? '').trim();
      const output = String(state.output ?? '');
      const marker = output.trimEnd().split('\n').at(-1);
      const exit =
        state.metadata?.exitCode ??
        state.metadata?.exit ??
        state.exitCode ??
        (marker.startsWith('BRIDGE_EXIT_' + task.command_id + '=') ? Number(marker.split('=').at(-1)) : null);
      const truncated = !!(state.metadata?.truncated || state.truncated);
      const event = redact({
        message: row.id,
        tool,
        call: part.callID ?? part.toolCallId,
        state: state.status,
        cmd,
        path:String(state.input?.filePath??state.input?.path??'').slice(0,240)||undefined,
        exit,
        truncated,
        output,
      });
      event.ref = 'ev_' + hash([task.task_id, task.command_id, events.length, event]).slice(0, 24);
      counts[tool] = (counts[tool] ?? 0) + 1;
      events.push(event);
      const test = tests[commands.indexOf(cmd)];
      const testOutput = task.diff_preview ? output.split('BRIDGE_TEST_'+task.command_id+'\n').at(-1) : output;
      const sha = output.match(/^([a-f0-9]{40,64})\s*$/m)?.[1];
      if (test && tests.includes(test) && /^(bash|shell|terminal|exec_command)$/i.test(tool)) {
        if (sha !== head) { verified.clear(); failures.clear(); }
        head = sha ?? null;
        verified.delete(test);
        failures.delete(test);
        if (
          /^\d+$/.test(String(exit)) && marker === 'BRIDGE_EXIT_' + task.command_id + '=' + exit &&
          sha &&
          !sha.startsWith(task.contract.baseline.head) &&
          /\d+ files? changed/.test(output) &&
          state.status === 'completed' &&
          !truncated
        ) {
          if (Number(exit) !== 0 || /(^# fail [1-9]|^not ok |[1-9]\d* failed\b)/im.test(testOutput))
            failures.set(test, event.ref);
          else verified.set(test, event.ref);
        }
      } else if (
        (!/^todo_?write$/i.test(tool) && /edit|write|patch/i.test(tool)) ||
        (cmd && !diagnostic(cmd)) ||
        (cmd === 'git rev-parse HEAD' && sha !== head)
      ) {
        verified.clear();
        failures.clear();
      }
    }
  }
  for (const test of tests) if (!verified.has(test) && !failures.has(test)) missing.push('test:' + test);
  const refs = Object.fromEntries(verified);
  const digest = hash([task.task_id, task.attempt, task.contract, head, events, missing]);
  return { digest, head, missing, failed: Object.fromEntries(failures), counts, refs, events };
}
