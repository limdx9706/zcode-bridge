import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

test('mobile Hub serves negotiated assets and isolates concurrent workspace and limit reads', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-mobile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const webDist = path.join(root, 'web');
  await mkdir(path.join(webDist, 'assets'), { recursive: true });
  const js = 'console.log("mobile");\n'.repeat(1000);
  await writeFile(path.join(webDist, 'assets/index-hash.js'), js);
  await writeFile(path.join(webDist, 'index.html'), 'mobile');
  execFileSync(process.execPath, [fileURLToPath(new URL('../hub/precompress.mjs', import.meta.url)), webDist]);
  const stack = await startControlledStack({webDist});
  t.after(() => stack.stop());
  const asset = stack.baseUrl + '/assets/index-hash.js';
  const compressed = await fetch(asset, {headers:{'accept-encoding':'gzip, br'}});
  assert.equal(compressed.headers.get('content-encoding'), 'br');
  assert.match(compressed.headers.get('vary'), /Accept-Encoding/i);
  assert.match(compressed.headers.get('cache-control'), /immutable/);
  assert.equal(await compressed.text(), js);
  const plain = await fetch(asset, {headers:{'accept-encoding':'br;q=0, identity'}});
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(await plain.text(), js);
  assert.equal(await (await fetch(stack.baseUrl + '/remote')).text(), 'mobile');
  assert.equal((await fetch(stack.baseUrl + '/assets/missing.js')).status, 404);

  const headers = {authorization: 'Bearer ' + stack.tokens.phone};
  const list = async query => {
    const response = await fetch(stack.baseUrl + '/v1/sessions?' + query, {headers});
    const data = await response.json();
    assert.equal(data.ok, true);
    return data.sessions.map(s => s.sessionId);
  };
  assert.deepEqual(await Promise.all([
    list('workspace=/tmp/fixture-workspace&limit=1'),
    list('workspace=/tmp/fixture-workspace&limit=2'),
    list('workspace=/tmp/fixture-project-b&limit=2'),
  ]), [['sess_fixture-a'], ['sess_fixture-a','sess_fixture-b'], ['sess_fixture-c']]);
});
