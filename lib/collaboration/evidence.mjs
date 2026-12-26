import { summarizeMessage } from '../terminal.mjs';
import { redact } from '../presentation/receipts.mjs';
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
  const edits = new Set(),
    events = [],
    counts = {},
    missing = [];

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
      const output = String(state.output ?? state.error ?? '');
      const code = state.metadata?.exitCode ?? state.metadata?.exit ?? state.exitCode;
      const exit = /^-?\d+$/.test(String(code)) ? Number(code) : null;
      const truncated = !!(state.metadata?.serialization?.truncated || state.metadata?.truncated || state.truncated);
      const event = redact({
        index: events.length,
        started_at: state.time?.start,
        ended_at: state.time?.end,
        message: row.id,
        tool,
        call: part.callID ?? part.toolCallId,
        state: state.status,
        ...(state.metadata?.providerIsError === true ? { provider_error: true } : {}),
        cmd,
        path:
          String(
            state.input?.filePath ??
              state.input?.file_path ??
              state.input?.path ??
              state.metadata?.display?.filePath ??
              '',
          ).slice(0, 240) || undefined,
        exit,
        truncated,
        output,
      });
      if (/playwright|browser_/i.test(tool)) {
        // Extract observed results, never infer success from a completed tool call.
        const result = event.output.split('### Ran Playwright code')[0].replace(/^### Result\s*/, '').trim();
        const hint = result || String(state.input?.element ?? state.input?.action ?? '');
        if (hint) event.summary = redact(hint).replace(/\s+/g,' ').slice(0,160);
      }
      event.ref = 'ev_' + hash([task.task_id, task.command_id, events.length, event]).slice(0, 24);
      counts[tool] = (counts[tool] ?? 0) + 1;
      events.push(event);
      if (event.path && /edit|write|patch/i.test(tool) && !/^todo_?write$/i.test(tool)) edits.add(event.path);
    }
  }
  return {
    missing, edited_paths: [...edits].slice(0, 80), events, counts,
    digest: hash([task.task_id, task.attempt, task.contract, events, missing]),
  };
}

// Live and archived history can assign different IDs to the same output.
export function sameWork(record, pack) {
  const before = record?.events ?? [], after = pack?.events ?? [];
  return before.length === after.length && before.every((a, i) => {
    const b = after[i];
    return a.tool === b.tool && a.cmd === b.cmd && a.path === b.path &&
      a.state === b.state && (!b.provider_error || a.provider_error) && (b.exit === null || a.exit === b.exit) && a.output === b.output && a.truncated === b.truncated;
  });
}
