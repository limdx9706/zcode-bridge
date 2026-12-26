import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReceipts } from '../lib/presentation/receipts.mjs';
import { historyPage } from '../lib/presentation/history.mjs';

test('compact preserves failures, enables paged recovery and expiry', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = createReceipts({ dir });
  const r = {
    status: 'completed',
    operation: { operation_id: 'op_1', created_at: 100 },
    result_partial: true,
    background: [
      ...Array(80).fill({ status: 'resultPending', title: 'old work', startedAt: 5 }),
      { status: 'failed', title: 'old error', startedAt: 5, endedAt: 90 },
      { status: 'failed', title: 'error' },
      { status: 'cancelled', title: 'during', startedAt: 25, endedAt: 120 },
      { status: 'running', title: 'active', startedAt: 15 },
    ],
  };
  const slim = p.project('wait', r, 'compact');
  assert.ok(JSON.stringify(slim).length < JSON.stringify(r).length * 0.4);
  assert.equal(slim.result_partial, true);
  assert.deepEqual(slim.background.exceptions.map(w => w.title), ['error','during','active']);
  const ref = slim.recall_ref;
  assert.deepEqual(JSON.parse(p.recall(ref, 0, 50).text + p.recall(ref, 50).text), r);
  assert.equal(p.metrics()[0].recalls, 1);
  assert.equal(createReceipts({ dir, days: -1 }).recall(ref).error, 'recall-expired');
});
test('compact evidence keeps a reported error, the latest action and a path back to every output', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const cache = createReceipts({dir});
  const history = Array.from({length: 32}, (_, i) => ({
    ref: 'event-' + i, state: 'completed', cmd: 'step ' + i, exit: null, summary: 'observed',
  }));
  history[0].provider_error = true;
  history[31] = { ref: 'edit', tool: 'Edit', state: 'completed' };
  const evidence = {history, omitted:{history:12}, records:[history[0]], missing:[]};
  const result = cache.project('submit', {evidence}, 'compact');
  assert.equal(result.evidence.history[0].provider_error, true);
  assert.equal(result.evidence.history.at(-1).ref, 'edit');
  assert.equal(result.evidence.history.length + result.evidence.omitted.history, 44);
  assert.deepEqual(JSON.parse(cache.recall(result.recall_ref).text).evidence, evidence);
});

test('history cursor stays stable when a message arrives', () => {
  const messages = ['a', 'b', 'c'].map((id) => ({ id, text: id }));
  const cursor = historyPage({ messages }, { limit: 2 }).next_cursor;
  messages.push({ id: 'd' });
  assert.deepEqual(historyPage({ messages }, { cursor, fields: ['text'] }).messages, [{ text: 'a' }]);
  assert.equal(historyPage({ messages }, { message_id: 'gone' }).error, 'history-window-miss');
});
