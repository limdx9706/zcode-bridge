import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const exec = (args, env, input = '') => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, args, { cwd: root, env, stdio: 'pipe' });
  let stdout = '', stderr = ''; p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
  p.stdout.on('data', x => { stdout += x; }); p.stderr.on('data', x => { stderr += x; });
  p.on('error', reject); p.on('close', status => resolve({ status, stdout, stderr })); p.stdin.end(input);
});
const freePort = async () => { const s = net.createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening'); const p = s.address().port; await new Promise(r => s.close(r)); return p; };

test('real Hub issues and redeems a one-time code; CLI preserves config and authenticates', { timeout: 30000 }, async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-pairing-'));
  const data = path.join(tmp, 'data'); const home = path.join(tmp, 'client'); const port = await freePort();
  const admin = 'a'.repeat(48), codex = 'c'.repeat(48), phone = 'p'.repeat(48);
  const env = { ...process.env, ZCODE_HUB_ADMIN_TOKEN: admin, ZCODE_HUB_CODEX_TOKEN: codex,
    ZCODE_HUB_PHONE_TOKEN: phone, ZCODE_HUB_PORT: String(port), ZCODE_HUB_DATA: data, ZCODE_HUB_ALWAYS_RECONNECT: '0',
    ZCODE_REMOTE_HOME: home, ZCODE_HUB_URL: '', ZCODE_HUB_TOKEN: '' };
  const hub = spawn(process.execPath, ['hub/server.mjs'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = ''; hub.stderr.on('data', c => { errors += c; });
  t.after(async () => { hub.kill(); await once(hub, 'exit').catch(() => {}); await fs.rm(tmp, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/healthz')).ok) { ready = true; break; } } catch {} await new Promise(r => setTimeout(r, 50)); }
  assert.ok(ready, errors);
  const unauthorized = await fetch(base + '/v1/admin/pair-code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(unauthorized.status, 401);
  const noPrivilege = await fetch(base + '/v1/admin/pair-code', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${phone}` }, body: '{}' });
  assert.notEqual(noPrivilege.status, 200);
  const issuance = await exec(['hub/pair-code.mjs'], env);
  assert.equal(issuance.status, 0, issuance.stderr);
  const code = issuance.stdout.match(/[A-Za-z0-9_-]{43}/)?.[0]; assert.ok(code);
  assert.ok(!issuance.stdout.includes(admin) && !issuance.stdout.includes(codex));
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(path.join(home, 'hub.json'), JSON.stringify({ url: 'https://different.example', custom: 'keep' }));
  const refused = await exec(['bin/zcode-remote.mjs', 'pair', '--hub', base, '--code'], env, code + '\n');
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /different-hub-configured/);
  assert.equal(JSON.parse(await fs.readFile(path.join(home, 'hub.json'), 'utf8')).url, 'https://different.example');
  await fs.writeFile(path.join(home, 'hub.json'), JSON.stringify({ url: base, custom: 'keep' }));
  const pair = await exec(['bin/zcode-remote.mjs', 'pair', '--hub', base, '--code'], env, code + '\n');
  assert.equal(pair.status, 0, pair.stderr);
  assert.equal(JSON.parse(pair.stdout).codexTokenSaved, true);
  assert.ok(!pair.stdout.includes(codex) && !pair.stderr.includes(codex) && !pair.stdout.includes(code));
  assert.equal((await fs.readFile(path.join(home, 'codex-token'), 'utf8')).trim(), codex);
  if (process.platform === 'win32') {
    const acl = spawnSync('icacls.exe', [path.join(home, 'codex-token')], { encoding: 'utf8' });
    assert.equal(acl.status, 0);
    assert.doesNotMatch(acl.stdout, /\(I\)/, 'credential must not inherit broader ACLs');
  }
  assert.equal(JSON.parse(await fs.readFile(path.join(home, 'hub.json'), 'utf8')).custom, 'keep');
  const cliStatus = await exec(['bin/zcode-remote.mjs', 'status', '--transport', 'hub', '--json'], env);
  assert.equal(cliStatus.status, 0, cliStatus.stderr);
  assert.equal(JSON.parse(cliStatus.stdout).ok, true);
  assert.ok(!cliStatus.stdout.includes(codex));
  const status = await fetch(base + '/v1/status', { headers: { authorization: `Bearer ${codex}` } });
  assert.equal(status.status, 200);
  const replay = await exec(['bin/zcode-remote.mjs', 'pair', '--hub', base, '--code'], env, code + '\n');
  assert.notEqual(replay.status, 0); assert.match(replay.stderr, /pairing-code-invalid-or-expired/);
  assert.equal((await fs.readFile(path.join(home, 'codex-token'), 'utf8')).trim(), codex);
});
