import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import os from 'node:os';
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
// Keep a bounded fingerprint of existing edits only in the dispatching process.
async function mark(root, file) {
  try {
    const path = join(root,file);
    const info = await lstat(path);
    if (!info.isFile() || info.size > 1024 * 1024) return;
    return info.mode + ':' + createHash('sha256').update(await readFile(path)).digest('hex');
  } catch (e) {
    if (e.code === 'ENOENT') return 'absent';
  }
}
async function snapshot(root) {
  const head = (await git(root, 'rev-parse', 'HEAD')).trim();
  const [tracked, untracked] = await Promise.all([
    git(root, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', head, '--'),
    git(root, 'ls-files', '--others', '--exclude-standard', '-z'),
  ]);
  const fresh = paths(untracked);
  return { head, dirty: [...paths(tracked), ...fresh], fresh };
}

async function fingerprints(root, files) {
  const marks = new Map();
  for (let i = 0; i < Math.min(files.length, 100); i += 4) {
    const batch = files.slice(i, i + 4);
    const values = await Promise.all(batch.map(file => mark(root, file)));
    batch.forEach((file, index) => marks.set(file, values[index]));
  }
  return marks;
}
export async function startIncrement(baseline) {
  const dir = baseline?.repository || baseline?.workspace;
  if (!dir || !isAbsolute(dir)) return;
  try {
    const root = await realpath(dir);
    if ((await realpath((await git(root, 'rev-parse', '--show-toplevel')).trim())) !== root) return;
    const start = await snapshot(root);
    if (baseline.head !== undefined && (!/^[0-9a-f]{7,64}$/.test(baseline.head) || !start.head.startsWith(baseline.head))) return;
    start.marks = await fingerprints(root, start.dirty);
    return { root, ...start };
  } catch {
    return;
  }
}
const machines = new WeakMap();
const machineName = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.local$/, '');
// Names the device's own host gave it: what the relay reported, the name in its
// saved official link, and the display name when it is one of those. An alias
// is chosen by the account owner, so it says nothing about where it runs.
const ownNames = (device) =>
  [device.original_name, device.saved_link_name, device.name_source === 'alias' ? null : device.display_name]
    .map(machineName)
    .filter(Boolean);
const keysOf = (device) => [
  device.device_ref,
  device.device_mid,
  device.device_sid,
  ...(Array.isArray(device.connections) ? device.connections.map((row) => row.device_sid) : []),
];
function hostDevices(list) {
  const hosts = new Map();
  const defaults = [];
  for (const device of Array.isArray(list) ? list : []) {
    const names = ownNames(device);
    for (const key of keysOf(device)) if (key) hosts.set(key, names);
    if (device.is_default) defaults.push(names);
  }
  // A call without a device goes to the hub's one default target.
  if (defaults.length === 1) hosts.set('default', defaults[0]);
  return hosts;
}

// Whether the selected device is the machine this process runs on. Only then
// do its repository and test logs exist here.
export async function runsHere(bridge, device) {
  // Direct without a choice reaches the desktop paired on this machine.
  if (!device && bridge.selectedTransport?.() === 'direct') return true;
  let cached = machines.get(bridge);
  if (!cached || Date.now() - cached.at > 60000) {
    cached = {
      at: Date.now(),
      hosts: Promise.resolve()
        .then(() => bridge.call('zcode_list_devices', {}))
        .then(
          (data) => hostDevices(data?.devices),
          () => new Map(),
        ),
    };
    machines.set(bridge, cached);
  }
  const hosts = await cached.hosts;
  return (hosts.get(device || 'default') ?? []).includes(machineName(os.hostname()));
}

export async function finishIncrement(start) {
  const unavailable = { source: 'local-git', status: 'inspect_repository' };
  if (!start) return unavailable;
  try {
    const { root, head, dirty } = start;
    const end = await snapshot(root);
    if (head !== end.head) await git(root, 'merge-base', '--is-ancestor', head, end.head);
    const options = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color'];
    const [diff, after] = await Promise.all([
      git(root, ...options, '--name-only', '-z', head, '--'),
      fingerprints(root, dirty),
    ]);
    const existing = new Set(dirty);
    const fresh = new Set(end.fresh);
    const files = [...new Set([...paths(diff), ...fresh])].filter(file => !existing.has(file));
    const overlaps = dirty.filter(file => start.marks.get(file) === undefined || start.marks.get(file) !== after.get(file));
    const rank = (f) => (/\.(md|rst|txt)$/i.test(f) ? 2 : /test|spec/i.test(f) ? 1 : 0);
    const candidates = files.filter(f => rank(f) < 2 && !fresh.has(f))
      .sort((a, b) => rank(a) - rank(b)).slice(0, 6);
    const patches = await Promise.allSettled(candidates.map(file =>
      git(root, ...options, '-U1', head, '--', file)));
    const previews = patches.flatMap((patch, i) => patch.status === 'fulfilled'
      ? [{ file: candidates[i], text: patch.value.slice(0, 1200), more: patch.value.length > 1200 }] : []);
    if ((await git(root, 'rev-parse', 'HEAD')).trim() !== end.head) return unavailable;
    // What the previews did not show in full still has to be read before review.
    const shown = new Set(previews.filter((p) => !p.more).map((p) => p.file));
    const unread = [...overlaps, ...files.filter((file) => !shown.has(file))];
    const review = unread.length ? {
      action: 'read_full_diff',
      files: unread.slice(0, 80),
      omitted: Math.max(0, unread.length - 80),
      instruction: 'Use git diff from the starting commit, open untracked files and separate prior edits in overlaps.',
    } : undefined;
    return redact({
      source: 'local-git',
      repository: root,
      from: head,
      to: end.head,
      files: files.slice(0, 80),
      total: files.length,
      preexisting: dirty.slice(0, 30),
      overlaps: overlaps.slice(0,80), overlap_count: overlaps.length,
      untracked: end.fresh.filter((f) => !existing.has(f)).slice(0, 30),
      previews,
      ...(review && { review }),
      status: files.length ? 'observed' : 'inspect_repository',
    });
  } catch {
    return unavailable;
  }
}
