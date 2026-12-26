// A dispatch names its thinking level with effort: with model it selects both,
// alone it applies to the model the session uses now. Real hub and stdio MCP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startControlledStack } from './fixtures/controlled-stack.mjs';
import { DEFAULT_MODEL_SELECTION } from './fixtures/provider-catalog.mjs';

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
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('MCP ' + method + ' timeout')); }, timeoutMs);
    pending.set(id, { resolve, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n');
  });
}

test('a dispatch carries the thinking level it names, with its model or for the model of the session', { timeout: 120_000 }, async t => {
  const stack = await startControlledStack({});
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-effort-'));
  const child = spawn(process.execPath, [BIN, 'mcp', '--transport', 'hub'], {
    cwd: ROOT,
    env: { ...process.env, ZCODE_REMOTE_HOME: home, ZCODE_HUB_URL: stack.baseUrl,
      ZCODE_HUB_TOKEN: stack.tokens.codex, ZCODE_CLIENT_TIMEOUT_MS: '10860000', ZCODE_TRANSPORT: '', ZCODE_HUB_DEVICE: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.stdin.end(); child.kill('SIGKILL');
    await rm(home, { recursive: true, force: true });
    await stack.stop();
  });
  const client = mcpClient(child);
  const tool = async (name, args) => {
    const row = await client('tools/call', { name, arguments: args });
    assert.ok(row.result, name + ' has no result');
    return JSON.parse(row.result.content[0].text);
  };
  const catalog = await tool('zcode_task_inspect', { view: 'models' });
  const model = catalog.models.find((row) => (row.efforts ?? []).length >= 3);
  assert.ok(model, JSON.stringify(catalog).slice(0, 300));
  // The model the session of the fixture uses now.
  const current = catalog.models.find((row) => row.provider === DEFAULT_MODEL_SELECTION.providerId && row.model === DEFAULT_MODEL_SELECTION.modelId);
  assert.ok(current, JSON.stringify(catalog).slice(0, 300));
  const sends = () => stack.state.commands.filter((row) => row?.type === 'sendText');
  const session_id = 'sess_fixture-a';
  const selected = await tool('zcode_task_inspect', { view: 'models', q: current.id, session_id, limit: 1 });
  assert.deepEqual(selected.models.map(m => m.id), [current.id]);
  assert.equal(selected.selection_source, 'session');
  assert.equal(selected.currentModel, current.id);
  assert.equal(sends().length, 0);
  const brief={task:'QA_174',self_test:'verify',acceptance:'model selection',workspace:'/tmp/fixture-workspace'};
  const first = await tool('zcode_task_submit', { session_id, task_id: 'EFFORT1', model: model.id, effort: model.efforts[0], ...brief });
  assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300));
  assert.deepEqual([first.model, first.effort], [model.id, model.efforts[0]]);
  assert.deepEqual(sends().at(-1).payload.modelSelection,
    { providerId: model.provider, modelId: model.model, options: { reasoningLevel: model.efforts[0] } });
  const accepted=await tool('zcode_task_review',{task_id:'EFFORT1',decision:'accepted',review:'Verified model selection.'});
  assert.equal(accepted.status,'accepted',JSON.stringify(accepted).slice(0,300));
  const second = await tool('zcode_task_submit', { session_id, task_id: 'EFFORT2', effort: current.efforts[0], ...brief });
  assert.equal(second.ok, true, JSON.stringify(second).slice(0, 300));
  assert.equal(second.effort, current.efforts[0]);
  assert.deepEqual(sends().at(-1).payload.modelSelection,
    { providerId: current.provider, modelId: current.model, options: { reasoningLevel: current.efforts[0] } });
  // A level outside the model stops the dispatch before a task exists.
  const refused = await tool('zcode_task_submit', { session_id, task_id: 'EFFORT3', model: model.id, effort: 'ultra', ...brief });
  assert.equal(refused.error, 'invalid-effort');
  assert.deepEqual(refused.efforts, model.efforts);
  assert.equal(sends().length, 2);
  // A Goal keeps the selection of its session: a level for it stops with the reason.
  const forGoal = await tool('zcode_task_submit', { session_id, task_id: 'EFFORT4', goal: true, effort: model.efforts[0], ...brief });
  assert.equal(forGoal.error, 'invalid-effort');
  assert.match(forGoal.message ?? '', /Goal/);
  assert.equal(sends().length, 2);
});
