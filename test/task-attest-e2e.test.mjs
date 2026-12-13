// A test that writes its log is settled by the record of the task on the hub.
// Real stdio MCP processes and a real hub: the process that dispatched reads
// the log, and a process started afterwards reviews by the ref of the receipt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin/zcode-remote.mjs');

function mcpClient(child, timeoutMs = 45_000) {
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      let row; try { row = JSON.parse(line); } catch { continue; }
      if (row.id === undefined || row.id === null) continue;
      const entry = pending.get(row.id);
      if (entry) { pending.delete(row.id); clearTimeout(entry.timer); entry.resolve(row); }
    }
  });
  return (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} 超时`)); }, timeoutMs);
    pending.set(id, { resolve, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n');
  });
}

test('a log read on the lead machine settles the test for a review from a later process', { timeout: 120_000 }, async t => {
  const stack = await startControlledStack({});
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-attest-'));
  const log = path.join(home, 'run.log');
  const command = 'node --test > ' + log + ' 2>&1';
  const children = [];
  const start = () => {
    const child = spawn(process.execPath, [BIN, 'mcp', '--transport', 'hub'], {
      cwd: ROOT,
      env: { ...process.env, ZCODE_REMOTE_HOME: home, ZCODE_HUB_URL: stack.baseUrl,
        ZCODE_HUB_TOKEN: stack.tokens.codex, ZCODE_CLIENT_TIMEOUT_MS: '10860000', ZCODE_TRANSPORT: '', ZCODE_HUB_DEVICE: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);
    return mcpClient(child);
  };
  t.after(async () => {
    for (const child of children) { child.stdin.end(); child.kill('SIGKILL'); }
    await rm(home, { recursive: true, force: true });
    await stack.stop();
  });
  const tool = (client) => async (name, args) => {
    const row = await client('tools/call', { name, arguments: args });
    assert.ok(row.result, `${name} 无 result：${JSON.stringify(row).slice(0, 300)}`);
    return JSON.parse(row.result.content[0].text);
  };
  const status = await fetch(stack.baseUrl + '/v1/status', { headers: { authorization: `Bearer ${stack.tokens.codex}` } }).then(r => r.json());
  assert.equal(status.capabilities.taskAttest, true);
  const refused = await fetch(stack.baseUrl + '/v1/tasks/attest', { method: 'POST',
    headers: { authorization: `Bearer ${stack.tokens.admin}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(refused.status, 403);

  // The implementer runs the test while the turn is open.
  stack.state.replyDelayMs = 1500;
  const first = tool(start());
  const sent = first('zcode_task_submit', { session_id: 'sess_fixture-a', task_id: 'ATTEST1', contract: {
    goal: 'QA_170', facts: 'fixture', requirements: 'verify', scope: 'workspace', tests: [command],
    baseline: { workspace: '/tmp/fixture-workspace', head: 'ffffff1', branch: 'main', dirty: false },
    checks: [{ id: 'A01', title: 'verify' }] } });
  for (let i = 0; i < 100 && !stack.state.commands.some(e => e?.type === 'sendText'); i++)
    await new Promise(resolve => setTimeout(resolve, 20));
  await writeFile(log, '# tests 3\n# pass 3\n# fail 0\n');
  const receipt = await sent;
  assert.equal(receipt.ok, true, JSON.stringify(receipt).slice(0, 400));
  assert.equal(receipt.review_status, 'ready_for_review', JSON.stringify(receipt.evidence).slice(0, 400));
  assert.deepEqual(receipt.evidence.missing, []);
  assert.match(receipt.evidence.refs[command], /^log_/);
  assert.equal(receipt.evidence.test_reports[0].result, 'passed');

  // A process that starts after the dispatch reads the record and accepts.
  const later = tool(start());
  const pack = await later('zcode_task_inspect', { task_id: 'ATTEST1', view: 'evidence' });
  assert.equal(pack.review_id, receipt.review_id);
  assert.equal(pack.evidence.refs[command], receipt.evidence.refs[command]);
  const end = await later('zcode_task_review', { task_id: 'ATTEST1', review_id: pack.review_id, decision: 'accepted',
    checks: [{ id: 'A01', result: 'pass', reason: '3 tests passed in the log of the run', evidence: [pack.evidence.refs[command]] }] });
  assert.equal(end.status, 'accepted', JSON.stringify(end).slice(0, 400));
});
