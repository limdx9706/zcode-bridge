import fs from 'node:fs';
import path from 'node:path';
import { FAILED_TEST, PASSED_TEST } from '../lib/collaboration/evidence.mjs';
import { hash } from '../lib/collaboration/store.mjs';

const DOCS = /\.(md|rst|txt|adoc)$/i;
const SUMMARY = /^✓ built in |Tests run:|BUILD|FAIL|pass|fail|test result|^ok\b/i;
const TAIL_BYTES = 65536;

// The file a test command writes its full output to, when it names one.
export function logPath(command) {
  const pattern = /(?:^|[\s;&|])>{1,2}\s*('[^']+'|"[^"]+"|[^\s&|;]+)/g;
  for (const match of command.matchAll(pattern)) {
    const file = match[1].replace(/^['"]|['"]$/g, '');
    if (file.startsWith('/') && !file.includes('$') && file !== '/dev/null') return file;
  }
  return null;
}

function readTail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    if (length) fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// Desktop events carry neither an exit code nor redirected output. This process
// sits on the same machine as the repository, so it reads the logs the test
// commands wrote during the current attempt and judges them by their summary.
export async function readTestReports({ pending, increment, attempted_at, now = Date.now() }) {
  const reports = [];
  for (const command of pending) {
    const log = logPath(command);
    if (!log) continue;
    let stat;
    try {
      stat = fs.statSync(log);
    } catch {
      continue;
    }
    if (!stat.size || stat.mtimeMs < attempted_at || stat.mtimeMs > now + 300000) continue;
    const output = readTail(log);
    const result = FAILED_TEST.test(output) ? 'failed' : PASSED_TEST.test(output) ? 'passed' : 'unrecognized';
    const summary = output
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => SUMMARY.test(line))
      .slice(-8)
      .map((line) => line.slice(0, 200));
    reports.push({
      ref: 'log_' + hash([command, log, stat.mtimeMs, stat.size]).slice(0, 12),
      command,
      log,
      written_at: Math.round(stat.mtimeMs),
      result,
      summary,
      stale: false,
    });
  }
  // Source changed after the log was written, so the log describes older code.
  const source = (increment?.status === 'observed' ? increment.files : []).filter((f) => !DOCS.test(f));
  for (const report of reports) {
    if (report.result !== 'passed') continue;
    report.stale = source.some((file) => {
      try {
        return fs.statSync(path.join(increment.repository, file)).mtimeMs > report.written_at + 2000;
      } catch {
        return false;
      }
    });
  }
  return reports;
}
