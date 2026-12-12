import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { redact } from '../lib/presentation/receipts.mjs';

const run = promisify(execFile);
async function git(cwd, ...args) {
  const { stdout } = await run(
    'git',
    ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args],
    { cwd, timeout: 4000, maxBuffer: 1024 * 1024 },
  );
  return stdout;
}
const paths = (output) => output.split('\0').filter(Boolean);
async function snapshot(root) {
  const head = (await git(root, 'rev-parse', 'HEAD')).trim();
  const dirty = paths(
    await git(
      root,
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--name-only',
      '-z',
      head,
      '--',
    ),
  );
  const fresh = paths(await git(root, 'ls-files', '--others', '--exclude-standard', '-z'));
  return { head, dirty: [...dirty, ...fresh], fresh };
}
export async function startIncrement(baseline) {
  const dir = baseline?.repository || baseline?.workspace;
  if (!dir || !isAbsolute(dir)) return;
  try {
    const root = await realpath(dir);
    if ((await realpath((await git(root, 'rev-parse', '--show-toplevel')).trim())) !== root) return;
    const start = await snapshot(root);
    if (!/^[0-9a-f]{7,64}$/.test(baseline.head) || !start.head.startsWith(baseline.head)) return;
    return { root, ...start };
  } catch {
    return;
  }
}
export async function finishIncrement(start) {
  const unavailable = { source: 'local-git', status: 'inspect_repository' };
  if (!start) return unavailable;
  try {
    const { root, head, dirty } = start;
    const end = await snapshot(root);
    if (head !== end.head) await git(root, 'merge-base', '--is-ancestor', head, end.head);
    const options = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color'];
    const changed = paths(await git(root, ...options, '--name-only', '-z', head, '--'));
    const files = [...new Set([...changed, ...end.fresh])].filter((f) => !dirty.includes(f));
    const rank = (f) => (/\.(md|rst|txt)$/i.test(f) ? 2 : /test|spec/i.test(f) ? 1 : 0);
    const previews = [];
    for (const file of files
      .filter((f) => rank(f) < 2 && !end.fresh.includes(f))
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, 6)) {
      const patch = await git(root, ...options, '-U1', head, '--', file);
      previews.push({ file, text: patch.slice(0, 1200), more: patch.length > 1200 });
    }
    if ((await git(root, 'rev-parse', 'HEAD')).trim() !== end.head) return unavailable;
    return redact({
      source: 'local-git',
      repository: root,
      from: head,
      to: end.head,
      files: files.slice(0, 80),
      total: files.length,
      preexisting: dirty.slice(0, 30),
      untracked: end.fresh.filter((f) => files.includes(f)).slice(0, 30),
      previews,
      status: files.length ? 'observed' : 'inspect_repository',
    });
  } catch {
    return unavailable;
  }
}
