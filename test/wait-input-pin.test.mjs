// A turn followed through a live subscription is read only when it can settle.
// The desktop history window holds about 80 rows, so a turn longer than that
// loses its input row unless the engine records the row while the turn is young.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createExecutionWait } from '../lib/execution-wait.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const row = (id, role, text, extra = {}) => ({
  id, role, created: 1, completed: role === 'assistant' ? 2 : null, parentId: null, text, tools: [], ...extra,
});

async function longTurn(t, pinTries) {
  fs.mkdtempSync(path.join(os.tmpdir(), 'wait-pin-'));
  const engine = createExecutionWait({ load: () => [], persist: () => {}, feedChunkMs: 20, pollStartMs: 20, pollMaxMs: 20,
    inputPinStartMs: 5, inputPinStepMs: 10, inputPinTries: pinTries });
  const handle = engine.register({ session_id: 'sess_pin', workspace: '/w', input_id: 'cmd-pin',
    after_message_id: 'old', confirmed: true });
  let running = true;
  let reads = 0;
  const young = [
    row('old', 'assistant', '上一轮回复'),
    row('u1', 'user', '长任务', { sourceCommandId: 'cmd-pin', created: 1000 }),
    row('a1', 'assistant', '第一步', { parentId: 'u1', created: 1010, completed: 1020 }),
  ];
  // The same turn after 80 more rows: the window holds neither the input row nor the row before it.
  const aged = [
    ...Array.from({ length: 80 }, (_, i) =>
      row('r' + i, 'assistant', '步骤' + i, { parentId: 'u1', created: 2000 + i, completed: 2100 + i })),
    row('last', 'assistant', '长任务完成', { parentId: 'u1', created: 5000, completed: 5100 }),
  ];
  const feed = {
    healthy: () => true, silentFor: () => 0, loss: () => null,
    view: () => (running ? { running: true, phase: 'running', pending: [] }
      : { running: false, phase: 'completedSuccess', pending: [] }),
    waitForChange: () => sleep(20), status: () => ({ frames: 1 }), dispose() {},
  };
  const readers = {
    feed: () => feed,
    readHistory: async () => { reads += 1; return { ok: true, messages: running ? young : aged }; },
    readState: async () => feed.view(),
  };
  const waiting = engine.wait(readers, handle.operation_id, { budgetMs: 4000 });
  await sleep(150);
  const recorded = engine.get(handle.operation_id).input_created ?? null;
  const readsWhileRunning = reads;
  running = false;
  return { out: await waiting, recorded, readsWhileRunning };
}

test('a long turn followed through a live subscription keeps its input row and completes', async t => {
  const { out, recorded, readsWhileRunning } = await longTurn(t, 4);
  assert.equal(recorded, 1000, 'the input row is recorded while the desktop window still shows it');
  assert.equal(readsWhileRunning, 1, 'one read while the turn runs');
  assert.equal(out.status, 'completed');
  assert.equal(out.result.text, '长任务完成');
});

test('without that read the same turn ends as boundary-scrolled-out', async t => {
  const { out, recorded, readsWhileRunning } = await longTurn(t, 0);
  assert.equal(recorded, null);
  assert.equal(readsWhileRunning, 0);
  assert.equal(out.status, 'unknown');
  assert.equal(out.unknown_reason, 'boundary-scrolled-out');
});
