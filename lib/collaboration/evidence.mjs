import { summarizeMessage } from '../terminal.mjs';
import { redact } from '../presentation/receipts.mjs';
import { hash } from './store.mjs';

// Test summaries as build tools print them. Desktop events carry no exit code,
// so a command without one is judged by its output.
export const FAILED_TEST =
  /(^# fail [1-9]|ℹ fail [1-9]|^not ok |\b[1-9]\d* failed\b|BUILD FAILURE|BUILD FAILED|test result: FAILED|^--- FAIL|^FAIL\b|Tests run:.*(?:Failures|Errors): [1-9])/im;
export const PASSED_TEST =
  /(\[INFO\] BUILD SUCCESS|BUILD SUCCESSFUL|^# fail 0|^# pass [1-9]|\b[1-9]\d* passed\b|^ok\s+\S+\s+[\d.]+s|test result: ok)/im;
const SHELL = /^(bash|shell|terminal|exec_command|powershell)$/i;
const DOCS = /\.(md|rst|txt|adoc)$/i;

const squash = (s) => String(s).trim().replace(/\s+/g, ' ');
// The test command runs as a whole command, on its own or inside a longer
// command line such as cd <repo> && <test>.
export function ranTest(cmd, test) {
  const c = squash(cmd),
    t = squash(test);
  if (c === t) return true;
  const at = c.indexOf(t);
  if (at < 0) return false;
  const before = at === 0 ? ' ' : c[at - 1],
    after = c[at + t.length] ?? ' ';
  return /[\s&;|]/.test(before) && /[\s&;|]/.test(after);
}

// Shell commands able to change the working tree after a test ran.
function writes(cmd) {
  const s = cmd.replace(/'[^']*'|"[^"]*"/g, "''");
  return (
    /\bgit\b[^&|;]*\b(?:apply|checkout|stash|reset|restore|pull|merge|rebase|cherry-pick|am|revert|clean)\b/.test(
      s,
    ) ||
    /--amend/.test(s) ||
    /\b(?:sed|perl)\s+[^&|;]*\s-[a-zA-Z]*i/.test(s) ||
    /\btee\s+(?!\/dev\/null)/.test(s) ||
    /\b(?:npm|pnpm|yarn|bun|pip|pip3|uv|cargo)\s+(?:i|install|add|update|up|ci|remove|rm)\b/.test(s) ||
    /\bgo\s+get\b/.test(s) ||
    /--(?:write|fix)\b|\b(?:prettier|eslint|gofmt|rustfmt|black)\b|\bdart\s+format\b/.test(s) ||
    /(?:^|[\s&|;])>{1,2}\s*['"]?(?!\/dev\/null|\/tmp\/|\/var\/folders\/|&)[^\s&|;]+/.test(s)
  );
}

function outcome(status, exit, output) {
  if (['error', 'failed'].includes(status)) return 'failed';
  if (FAILED_TEST.test(output)) return 'failed';
  if (exit !== null) return exit === 0 ? 'passed' : 'failed';
  return PASSED_TEST.test(output) ? 'passed' : null;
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

  const verified = new Map(),
    failures = new Map(),
    edits = new Set(),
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
      const output = String(state.output ?? '');
      const code = state.metadata?.exitCode ?? state.metadata?.exit ?? state.exitCode;
      const exit = /^-?\d+$/.test(String(code)) ? Number(code) : null;
      const truncated = !!(state.metadata?.truncated || state.truncated);
      const event = redact({
        message: row.id,
        tool,
        call: part.callID ?? part.toolCallId,
        state: state.status,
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
      event.ref = 'ev_' + hash([task.task_id, task.command_id, events.length, event]).slice(0, 24);
      counts[tool] = (counts[tool] ?? 0) + 1;
      events.push(event);
      const test = tests.find((t) => ranTest(cmd, t));
      if (test && SHELL.test(tool)) {
        verified.delete(test);
        failures.delete(test);
        const result = outcome(state.status, exit, output);
        if (result) (result === 'passed' ? verified : failures).set(test, event.ref);
      } else if (
        !/^todo_?write$/i.test(tool) && /edit|write|patch/i.test(tool)
          ? !DOCS.test(event.path ?? '')
          : cmd && writes(cmd)
      ) {
        verified.clear();
        failures.clear();
      }
      if (event.path && /edit|write|patch/i.test(tool) && !/^todo_?write$/i.test(tool)) edits.add(event.path);
    }
  }
  for (const test of tests) if (!verified.has(test) && !failures.has(test)) missing.push('test:' + test);
  const refs = Object.fromEntries(verified);
  const digest = hash([task.task_id, task.attempt, task.contract, events, missing]);
  return {
    digest,
    missing,
    edited_paths: [...edits].slice(0, 80),
    failed: Object.fromEntries(failures),
    counts,
    refs,
    events,
  };
}
