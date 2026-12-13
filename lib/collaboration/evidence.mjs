import { posix, win32 } from 'node:path';
import { summarizeMessage } from '../terminal.mjs';
import { redact } from '../presentation/receipts.mjs';
import { hash } from './store.mjs';

// Test summaries as build tools print them. Desktop events carry no exit code,
// so a command without one is judged by its output.
export const FAILED_TEST =
  /(^# fail [1-9]|ℹ fail [1-9]|^not ok |\b[1-9]\d* failed\b|BUILD FAILURE|BUILD FAILED|test result: FAILED|^--- FAIL|^FAIL\b|Tests run:.*(?:Failures|Errors): [1-9]|\b[1-9]\d* problems? \(\d+ errors?, \d+ warnings?\)|Found [1-9]\d* errors?\b)/im;
export const PASSED_TEST =
  /(^✓ built in \d+(?:\.\d+)?(?:ms|s|m(?: \d+(?:\.\d+)?s)?)\s*$|\[INFO\] BUILD SUCCESS|BUILD SUCCESSFUL|^# fail 0|^# pass [1-9]|\b[1-9]\d* passed\b|^ok\s+\S+\s+[\d.]+s|test result: ok|\b0 problems\b|\b0 errors, 0 warnings\b|Found 0 errors\b)/im;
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

// Paths belong to the executor, which can be running a different OS than the hub.
// The session workspace can contain several sibling repositories.
function outsideProject(file, task, cwd) {
  const { repository, workspace = task.workspace } = task.contract.baseline ?? {};
  const root = repository || workspace;
  const dynamic = /[$%*?{}<>]|\x60/;
  if (!root || !file || dynamic.test(file)) return false;
  const paths = /^[a-z]:[\\/]/i.test(root) ? win32 : posix;
  if (!paths.isAbsolute(root)) return false;
  if (!paths.isAbsolute(file)) {
    if (!cwd || dynamic.test(cwd) || !paths.isAbsolute(cwd) || /^[~]|^[a-z]:/i.test(file)) return false;
    file = paths.join(cwd, file);
  }
  if (paths === posix && file.includes('\\')) return false;
  const relative = paths.relative(root.toLowerCase(), file.toLowerCase());
  return relative === '..' || relative.startsWith('..' + paths.sep) || paths.isAbsolute(relative);
}

// The text a heredoc feeds to a command is data until its terminator line.
function withoutHeredocs(cmd) {
  const kept = [];
  let end = null;
  for (const line of cmd.split('\n')) {
    if (end !== null) {
      if (line.trim() === end) end = null;
      continue;
    }
    const mark = /<<-?\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|\\?([A-Za-z_]\w*))/.exec(line);
    if (mark) end = mark[1] ?? mark[2] ?? mark[3];
    kept.push(mark ? line.slice(0, mark.index) + ' ' + line.slice(mark.index + mark[0].length) : line);
  }
  return kept.join('\n');
}

// Quoted words keep their place and length, so a match on this text locates
// the same words in the command.
function maskQuotes(cmd) {
  return cmd.replace(/'[^'\n]*'|"[^"\n]*"/g, (q) => q[0] + 'x'.repeat(q.length - 2) + q[0]);
}

function redirectsToProject(cmd, task) {
  cmd = withoutHeredocs(cmd);
  // A successful leading cd fixes the directory for the immediately following command.
  const cd = cmd.match(/^\s*cd\s+(?:'([^']+)'|"([^"]+)"|([^\s&|;]+))\s*&&/);
  const targets = /(?:^|[\s&|;])\d*>{1,2}\s*(?!&)(?:'[^']+'|"[^"]+"|[^\s&|;]+)/g;
  for (const match of maskQuotes(cmd).matchAll(targets)) {
    const file = cmd
      .slice(match.index, match.index + match[0].length)
      .replace(/^\s*[\s&|;]?\d*>{1,2}\s*/, '')
      .replace(/^['"]|['"]$/g, '');
    const cwd = cd && match.index >= cd[0].length && !/[&|;\n()]/.test(cmd.slice(cd[0].length, match.index + 1))
      ? cd[1] ?? cd[2] ?? cd[3] : undefined;
    if (file !== '/dev/null' && !outsideProject(file, task, cwd)) return true;
  }
  return false;
}

// Commands as the shell runs them decide whether the working tree can have
// changed. Heredocs, quoted text and file names are data.
const SKIPPED = new Set(['sudo', 'env', 'nohup', 'time', 'command', 'exec', 'xargs', 'do', 'then', 'else', 'elif', '!', 'if', 'while', 'until']);
const PACKAGES = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INSTALL = /^(?:i|install|add|update|up|ci)$/;
const SCRIPT = /^(?:exec|run|run-script|dlx|x)$/;
const FLAG_TOOLS = new Set(['node', 'bun', 'deno', 'python', 'python3', 'py', 'pytest', 'cargo', 'go', 'dart', 'prettier', 'eslint']);
const GIT_WRITES = /^(?:apply|checkout|switch|stash|reset|restore|pull|merge|rebase|cherry-pick|am|revert|clean)$/;
const GIT_OPTIONS = /^-{1,2}(?:C|c|git-dir|work-tree|namespace|exec-path)$/;
const word = (token) => String(token ?? '').replace(/^.*\//, '').split('@')[0];

function changesTree(program, args, viaRunner, task) {
  if (program === 'uv' && args[0] === 'pip') return changesTree('pip', args.slice(1), viaRunner, task);
  const [first, second] = args;
  if (program === 'git') {
    let i = 0;
    while (args[i]?.startsWith('-')) i += GIT_OPTIONS.test(args[i]) ? 2 : 1;
    const rest = args.slice(i);
    return (
      (GIT_WRITES.test(rest[0] ?? '') && !(rest[0] === 'stash' && /^(?:list|show)$/.test(rest[1] ?? ''))) ||
      rest.includes('--amend')
    );
  }
  if (/^(?:sed|perl)$/.test(program) && args.some((a) => /^-{1,2}[a-zA-Z]*i/.test(a))) return true;
  if (program === 'tee')
    return args.filter((a) => !a.startsWith('-')).some((file) => file !== '/dev/null' && !outsideProject(file, task));
  if (
    (PACKAGES.has(program) || /^(?:pip|pip3|cargo)$/.test(program)) &&
    /^(?:i|install|add|update|up|ci|remove|rm)$/.test(first ?? '')
  )
    return true;
  if (program === 'go' && first === 'get') return true;
  if ((viaRunner || FLAG_TOOLS.has(program)) && (args.includes('--write') || args.includes('--fix'))) return true;
  if (program === 'gofmt' && args.includes('-w')) return true;
  if (program === 'rustfmt') return !args.some((a) => a === '--check' || a.startsWith('--print-config'));
  if (program === 'black') return !args.some((a) => a === '--check' || a === '--diff');
  return program === 'dart' && first === 'format' && !args.some((a) => a.startsWith('--output'));
}

function writes(cmd, task) {
  const text = withoutHeredocs(cmd).replace(/'[^'\n]*'|"[^"\n]*"/g, "''");
  for (const part of text.split(/\|\||&&|-exec(?:dir)?\b|[;&|()\x60\n]/)) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    while (tokens.length && (/^\w+=/.test(tokens[0]) || tokens[0] === "''")) tokens.shift();
    let program = word(tokens[0]),
      args = tokens.slice(1),
      viaRunner = false;
    for (let hops = 0; hops < 4; hops++) {
      let next = -1;
      if (PACKAGES.has(program)) {
        viaRunner = true;
        if (SCRIPT.test(args[0] ?? '')) next = args[1] === '--' ? 2 : 1;
        else if (!INSTALL.test(args[0] ?? '') && args[0] !== '--') next = 0;
      } else if (/^(?:npx|bunx)$/.test(program)) {
        viaRunner = true;
        next = args.findIndex((a) => !a.startsWith('-'));
      } else if (SKIPPED.has(program))
        next = args.findIndex((a) => (program === 'xargs' ? !a.startsWith('-') : a !== "''" && !/^\w+=/.test(a)));
      if (next < 0) break;
      program = word(args[next]);
      args = args.slice(next + 1);
      if (program === '--' && args.length) {
        program = word(args[0]);
        args = args.slice(1);
      }
    }
    if (program && changesTree(program, args, viaRunner, task)) return true;
  }
  return redirectsToProject(cmd, task);
}


function outcome(status, exit, output) {
  if (['error', 'failed'].includes(status)) return 'failed';
  if (FAILED_TEST.test(output)) return 'failed';
  if (exit !== null) return exit === 0 ? 'passed' : 'failed';
  return PASSED_TEST.test(output) ? 'passed' : null;
}

// Whether an event changed the working tree, by the file its tool wrote or by
// the command it ran.
function changed({ tool, path, cmd }, task) {
  if (!/^todo_?write$/i.test(tool) && /edit|write|patch/i.test(tool))
    return !DOCS.test(path ?? '') && !outsideProject(path, task);
  return !!cmd && writes(cmd, task);
}

// Where each test last ran among a pack's events, and where the working tree
// last changed after that.
function lastRuns(events, tests, task) {
  const run = {};
  let clear = -1;
  events.forEach((event, i) => {
    const test = tests.find((t) => ranTest(event.cmd ?? '', t));
    if (test && SHELL.test(event.tool)) run[test] = i;
    else if (changed(event, task)) clear = i;
  });
  return { run, clear };
}

// The test logs read on the lead's machine are on record with the task. A
// report settles a test the events left without a result, while no change to
// the working tree came after the run it describes. The events stay the first
// source: a result they carry stands.
export function withReports(task, pack) {
  const tests = [task.contract.tests].flat().map((s) => s.trim());
  const { run, clear } = lastRuns(pack.events ?? [], tests, task);
  const refs = { ...(pack.refs ?? {}) },
    failed = { ...(pack.failed ?? {}) },
    reports = [];
  for (const [test, report] of Object.entries(task.attested ?? {})) {
    if (!tests.includes(test)) continue;
    const settled = refs[test] !== undefined || failed[test] !== undefined;
    if (!settled) {
      if (clear > (run[test] ?? -1)) continue;
      (report.result === 'passed' ? refs : failed)[test] = report.ref;
    }
    if (refs[test] !== report.ref && failed[test] !== report.ref) continue;
    reports.push({ command: test, ...report });
  }
  const missing = (pack.missing ?? []).filter((issue) => {
    const test = issue.startsWith('test:') && issue.slice(5);
    return !(test && (refs[test] !== undefined || failed[test] !== undefined));
  });
  return {
    ...pack,
    refs,
    failed,
    missing,
    test_reports: reports,
    digest: hash([task.task_id, task.attempt, task.contract, pack.events ?? [], missing]),
  };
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
      if (/playwright|browser_/i.test(tool)) {
        // Extract observed results, never infer success from a completed tool call.
        const result = event.output.split('### Ran Playwright code')[0].replace(/^### Result\s*/, '').trim();
        const hint = result || String(state.input?.element ?? state.input?.action ?? '');
        if (hint) event.summary = redact(hint).replace(/\s+/g,' ').slice(0,160);
      }
      event.ref = 'ev_' + hash([task.task_id, task.command_id, events.length, event]).slice(0, 24);
      counts[tool] = (counts[tool] ?? 0) + 1;
      events.push(event);
      const test = tests.find((t) => ranTest(cmd, t));
      if (test && SHELL.test(tool)) {
        verified.delete(test);
        failures.delete(test);
        const result = outcome(state.status, exit, output);
        if (result) (result === 'passed' ? verified : failures).set(test, event.ref);
      } else if (changed(event, task)) {
        verified.clear();
        failures.clear();
      }
      if (event.path && /edit|write|patch/i.test(tool) && !/^todo_?write$/i.test(tool)) edits.add(event.path);
    }
  }
  for (const test of tests) if (!verified.has(test) && !failures.has(test)) missing.push('test:' + test);
  return withReports(task, {
    missing,
    edited_paths: [...edits].slice(0, 80),
    failed: Object.fromEntries(failures),
    counts,
    refs: Object.fromEntries(verified),
    events,
  });
}

// Whether a later read of a finished attempt found the work on record. The
// tool calls of a finished attempt do not change. The live history window and
// the rows of a session each list them with their outputs, and name each
// event by a different message id. A read that lists the same calls and adds
// no failure, test result or worse ending describes the attempt on record.
export function sameWork(record, pack) {
  const a = record?.events ?? [],
    b = pack?.events ?? [];
  if (!a.length || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i],
      y = b[i];
    if (x.tool !== y.tool || x.cmd !== y.cmd || (x.path && y.path && x.path !== y.path)) return false;
    if (x.state === 'completed' && y.state && y.state !== 'completed') return false;
  }
  return !Object.keys(pack.failed ?? {}).some((t) => !record.failed?.[t]) &&
    !Object.keys(pack.refs ?? {}).some((t) => !record.refs?.[t]);
}
