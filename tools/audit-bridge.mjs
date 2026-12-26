import { createReadStream, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { inspectionTool } from '../lib/collaboration/tools.mjs';

const { positionals, values } = parseArgs({ allowPositionals: true, options: { since: { type: 'string' } } });
const since = values.since == null ? -Infinity : Date.parse(values.since);
if (positionals.length !== 1 || Number.isNaN(since)) {
  console.error('Usage: node tools/audit-bridge.mjs [--since YYYY-MM-DD] <rollout.jsonl or folder>');
  process.exit(2);
}

function* files(root) {
  if (statSync(root).isFile()) {
    yield root;
    return;
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) yield* files(join(root, entry.name));
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield join(root, entry.name);
  }
}

const views = new Set(inspectionTool().inputSchema.properties.view.enum);
const report = { files: 0, withBridge: 0, malformed: 0, calls: 0, replies: 0, byTool: Object.create(null) };
function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}
function length(text) {
  return text.length - (text.match(/[\uDC00-\uDFFF]/g)?.length ?? 0);
}
function group(call) {
  const name = call.name?.replace(/^mcp__zcode_bridge__/, '');
  if (!/^zcode_[a-z_]+$/.test(name)) return;
  if (name !== 'zcode_task_inspect') return name;
  const view = parse(call.arguments)?.view;
  return name + '.' + (views.has(view) ? view : 'other');
}
function classify(text) {
  if (/^aborted by user\b/i.test(text)) return 'user_cancelled';
  if (/^tool call error:/i.test(text)) return text.includes('-32602') ? 'invalid_params' : 'call_error';
  const reply = parse(text);
  if (!reply || typeof reply !== 'object')
    return /…\d+ tokens truncated…/.test(text) ? 'host_truncated' : 'unparsed';
  if (reply.ok === false || reply.error) {
    return /^[a-z][a-z0-9-]{1,48}$/.test(reply.error) ? 'error.' + reply.error : 'error.other';
  }
  if (['failed', 'interrupted', 'blocked', 'unknown'].includes(reply.status)) return 'task.' + reply.status;
  return 'returned';
}

for (const path of files(positionals[0])) {
  report.files++;
  const pending = new Map();
  let previous;
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.includes('response_item') || !line.includes('function_call')) continue;
    const item = parse(line);
    if (!item) { report.malformed++; continue; }
    const call = item.payload;
    if (item.type !== 'response_item' || !call?.call_id) continue;
    if (call.type === 'function_call') {
      const key = group(call);
      if (!key || Date.parse(item.timestamp) < since) continue;
      const row = report.byTool[key] ??= { calls: 0, replies: 0, adjacentSame: 0, argumentChars: 0, replyChars: 0, outcomes: {} };
      row.calls++;
      report.calls++;
      row.argumentChars += length(call.arguments ?? '');
      if (previous?.key === key && previous.args === call.arguments) row.adjacentSame++;
      previous = { key, args: call.arguments };
      pending.set(call.call_id, row);
    } else if (call.type === 'function_call_output' && pending.has(call.call_id)) {
      const row = pending.get(call.call_id);
      pending.delete(call.call_id);
      const raw = Array.isArray(call.output) ? call.output.map(part => part?.text).join('') : String(call.output ?? '');
      const body = raw.replace(/^Wall time:[\s\S]*?\nOutput:\s*/, '').trim();
      const outcome = classify(body);
      row.outcomes[outcome] = (row.outcomes[outcome] ?? 0) + 1;
      row.replies++;
      report.replies++;
      row.replyChars += length(body);
    }
  }
  if (previous) report.withBridge++;
}
console.log(JSON.stringify(report, null, 2));
