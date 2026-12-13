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
      { status: 'failed', title: 'error' },
    ],
  };
  const slim = p.project('wait', r, 'compact');
  assert.ok(JSON.stringify(slim).length < JSON.stringify(r).length * 0.4);
  assert.equal(slim.result_partial, true);
  assert.equal(slim.background.exceptions[0].title, 'error');
  const ref = slim.recall_ref;
  assert.deepEqual(JSON.parse(p.recall(ref, 0, 50).text + p.recall(ref, 50).text), r);
  assert.equal(p.metrics()[0].recalls, 1);
  assert.equal(createReceipts({ dir, days: -1 }).recall(ref).error, 'recall-expired');
});
test('history cursor stays stable when a message arrives', () => {
  const messages = ['a', 'b', 'c'].map((id) => ({ id, text: id }));
  const cursor = historyPage({ messages }, { limit: 2 }).next_cursor;
  messages.push({ id: 'd' });
  assert.deepEqual(historyPage({ messages }, { cursor, fields: ['text'] }).messages, [{ text: 'a' }]);
  assert.equal(historyPage({ messages }, { message_id: 'gone' }).error, 'history-window-miss');
});
