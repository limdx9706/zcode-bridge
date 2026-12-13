import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRpcHandler } from '../mcp/server.mjs';
import { taskStore } from '../lib/collaboration/store.mjs';
import { handleTask } from '../lib/collaboration/service.mjs';
import { createReceipts } from '../lib/presentation/receipts.mjs';

// One task through the MCP handler with a real repository. The implementer is
// replaced by a program that commits code and runs a real test. Like desktop
// events, the test event carries neither an exit code nor redirected output,
// so the result comes from the log the command wrote.
test('MCP reviews a real Git increment, waits for a correction and accepts its test', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-review-'));
  const timeout = process.env.ZCODE_CLIENT_TIMEOUT_MS;
  process.env.ZCODE_CLIENT_TIMEOUT_MS = '10860000';
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    if (timeout === undefined) delete process.env.ZCODE_CLIENT_TIMEOUT_MS;
    else process.env.ZCODE_CLIENT_TIMEOUT_MS = timeout;
  });
  const cwd = join(root, 'repo');
  execFileSync('git', ['init', '-q', cwd]);
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], {
      cwd,
      encoding: 'utf8',
    }).trim();
  const save = (file, body) => writeFileSync(join(cwd, file), body);
  save(
    'refund.test.mjs',
    "import assert from 'node:assert/strict';import allow from './refund.mjs';assert.equal(allow(1),false);",
  );
  git('add', '.');
  git('commit', '-qm', 'test');
  const baseline = {
    workspace: cwd,
    branch: git('branch', '--show-current'),
    head: git('rev-parse', 'HEAD'),
    dirty: false,
  };
  const log = join(root, 'run.log');
  const command = 'node --test refund.test.mjs > ' + log + ' 2>&1';
  const store = taskStore(root, 'device');
  const sent = [];
  let messages;
  const services = {
    async send({ text, command_id }) {
      sent.push(text);
      save(
        'refund.mjs',
        sent.length === 1 ? 'export default count=>count<2' : 'export default count=>count===0',
      );
      git('add', '.');
      git('commit', '-qm', 'implementation');
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const run = spawnSync(process.execPath, ['--test', 'refund.test.mjs'], { cwd, env, encoding: 'utf8' });
      writeFileSync(log, run.stdout + run.stderr);
      messages = [
        {
          info: { id: 'u', role: 'user', metadata: { inputIntent: { sourceCommandId: command_id } } },
        },
        {
          info: { id: 'a', role: 'assistant', parentID: 'u' },
          parts: [
            {
              type: 'tool',
              tool: 'Bash',
              state: {
                status: 'completed',
                input: { command: "cd '" + cwd + "' && " + command },
                output: '',
              },
            },
          ],
        },
      ];
      return { operation_id: 'op_' + sent.length };
    },
    getRun: () => ({ state: 'completed' }),
    history: async () => ({ messages }),
    compact: async () => 'accepted',
  };
  const route = (name, args) =>
    name === 'zcode_wait'
      ? { ok: true, status: 'completed' }
      : name === 'zcode_list_devices'
        ? { ok: true, devices: [{ device_ref: 'dev-local', display_name: hostname(), is_default: true }] }
        : handleTask(store, name, args, services);
  const attest = (args) => handleTask(store, 'zcode_task_attest', args, services);
  // One handler stands for one MCP process, with its own bridge and ledger.
  const started = () =>
    createRpcHandler({ call: route, attest, receipts: createReceipts({ dir: join(root, 'recall') }) });
  const callWith = (client) => async (name, data) => {
    const reply = await client({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'zcode_task_' + name, arguments: { task_id: 'refund', ...data } },
    });
    assert.ok(reply.result, JSON.stringify(reply.error));
    const result = JSON.parse(reply.result.content[0].text);
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
    return result;
  };
  const call = callWith(started());

  const first = await call('submit', {
    session_id: 'sess_fixture-0001',
    contract: {
      baseline,
      goal: '修复退款重复入账',
      intent: '每笔支付只冲回一次',
      facts: 'allow(count) 在第二笔退款时仍返回 true',
      scope: 'refund.mjs',
      requirements: ['count 为 1 时返回 false'],
      tests: [command],
      checks: [{ id: 'once', title: '独立核验' }],
    },
  });
  assert.equal(first.compaction.state, 'accepted');
  assert.ok(first.evidence.failed[command], JSON.stringify(first.evidence).slice(0, 700));
  assert.equal(first.evidence.test_reports[0].result, 'failed');
  assert.deepEqual(first.evidence.increment.files, ['refund.mjs']);
  // The implementer received the design and the test. The review stays with the lead.
  assert.ok(sent[0].includes('## 行为要求\nR1. count 为 1 时返回 false\n'), sent[0]);
  assert.ok(sent[0].includes('    ' + command + '\n'), sent[0]);
  assert.equal(sent[0].includes('独立核验'), false);

  const next = await call('review', {
    decision: 'changes_requested',
    review_id: first.review_id,
    rework: true,
    checks: [{ id: 'once', result: 'fail', reason: 'allow(1) 返回 true，预期 false' }],
  });
  assert.equal(sent.length, 2);
  assert.ok(sent[1].includes('## 修复要求（历次累计，逐条有效）\n- allow(1) 返回 true，预期 false\n'), sent[1]);
  assert.equal(next.evidence.increment.from, first.evidence.increment.to);
  assert.match(next.evidence.increment.previews[0].text, /count===0/);
  assert.equal(next.evidence.test_reports[0].result, 'passed');
  assert.equal(next.review_status, 'ready_for_review');

  // The lead restarts before it accepts. A process that never saw the dispatch
  // reads the record and cites the ref the receipt lists for the test.
  const restarted = callWith(started());
  const pack = await restarted('inspect', { view: 'evidence' });
  assert.equal(pack.review_id, next.review_id);
  assert.match(pack.evidence.refs[command], /^log_/);
  assert.deepEqual(pack.evidence.missing, []);
  const end = await restarted('review', {
    decision: 'accepted',
    review_id: pack.review_id,
    checks: [
      {
        id: 'once',
        result: 'pass',
        reason: 'allow(1) 返回 false，refund.test.mjs 断言通过',
        evidence: [pack.evidence.refs[command]],
      },
    ],
  });
  assert.equal(end.status, 'accepted');
  assert.match(readFileSync(log, 'utf8'), /# fail 0/);
});
