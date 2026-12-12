import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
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
    const changed = paths(await git(root, ...options, '--name-only', '-z', head, '--'));
    const files = [...new Set([...changed, ...end.fresh])].filter((f) => !dirty.includes(f));
    const rank = (f) => (/\.(md|rst|txt)$/i.test(f) ? 2 : /test|spec/i.test(f) ? 1 : 0);
    const previews = [];
    for (const file of files
      .filter((f) => rank(f) < 2 && !end.fresh.includes(f))
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, 6)) {
      let patch;
      try {
        patch = await git(root, ...options, '-U1', head, '--', file);
      } catch {
        continue; // keep the file in the list for independent inspection
      }
      previews.push({ file, text: patch.slice(0, 1200), more: patch.length > 1200 });
    }
    if ((await git(root, 'rev-parse', 'HEAD')).trim() !== end.head) return unavailable;
    const shown = new Set(previews.filter(p => !p.more && !p.text.includes('Binary files ')).map(p => p.file));
    const unread = files.filter(file => !shown.has(file));
    const review = unread.length ? {
      action: 'read_full_diff',
      files: unread.slice(0, 80),
      total: unread.length,
      omitted: Math.max(0, unread.length - 80),
      instruction: 'Read the full diff for these files from increment.from in increment.repository before review. Open untracked files directly. For omitted paths list the full increment with git diff --name-only and git ls-files --others --exclude-standard.',
    } : undefined;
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
      ...(review && { review, truncated: true }),
      status: files.length ? 'observed' : 'inspect_repository',
    });
  } catch {
    return unavailable;
  }
}
