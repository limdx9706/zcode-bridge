import { summarizeMessage } from '../terminal.mjs';
import { redact } from '../presentation/receipts.mjs';
import { verificationCommands } from './contract.mjs';
import { hash } from './store.mjs';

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
  const verified = new Map(),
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
        if (sha !== head) verified.clear();
        head = sha ?? null;
        verified.delete(test);
        if (
          marker === 'BRIDGE_EXIT_' + task.command_id + '=0' &&
          sha &&
          !sha.startsWith(task.contract.baseline.head) &&
          /\d+ files? changed/.test(output) &&
          state.status === 'completed' &&
          !truncated &&
          (exit === 0 || exit === '0') &&
          !/(^# fail [1-9]|^not ok |[1-9]\d* failed\b)/im.test(testOutput)
        )
          verified.set(test, event.ref);
      } else if (
        /edit|write|patch/i.test(tool) ||
        (cmd && !/^git (status|show|log|diff|rev-parse)\b[^;&|>]*$/.test(cmd))
      ) {
        verified.clear();
      } else if (cmd === 'git rev-parse HEAD' && sha !== head) verified.clear();
    }
  }
  for (const test of tests) if (!verified.has(test)) missing.push('test:' + test);
  const refs = Object.fromEntries(verified);
  const digest = hash([task.task_id, task.attempt, task.contract, head, events, missing]);
  return { digest, head, missing, counts, refs, events };
}
