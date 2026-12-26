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
  const issued = (await fs.readFile(path.join(home, 'codex-token'), 'utf8')).trim();
  assert.notEqual(issued, codex);
  const second = await fetch(base + '/v1/admin/codex-token', {headers:{authorization:'Bearer ' + admin}});
  const other = (await second.json()).token;
  assert.ok(other && other !== issued && other !== codex);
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
  assert.equal((await fs.readFile(path.join(home, 'codex-token'), 'utf8')).trim(), issued);
});

test('Hub credentials remember independent accepted devices across restart and preserve task routing', async t => {
  const {clientCredentials} = await import('../hub/client-credentials.mjs');
  const {taskStore, hash} = await import('../lib/collaboration/store.mjs');
  const {createTargetStore} = await import('../hub/target-store.mjs');
  const {canonicalAccountId,deviceRefOf} = await import('../lib/device-directory.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-devices-'));
  const targets = createTargetStore({file:path.join(dir,'targets.json')});
  const credentials = clientCredentials(path.join(dir,'codex-clients.json'));
  const tokens = [credentials.issue(),credentials.issue()];
  const devices = [];
  for (const [i, token] of tokens.entries()) {
    const mid = '00000000-0000-4000-8000-00000000000'+i;
    const creds = {provider:'zai', name:'fixture', jwt:'fixture', link:'https://zcode.z.ai/remote/v4?sid=d_fixture_device_'+i+'&mid='+mid};
    const {ref} = targets.put(creds);
    const device = deviceRefOf(canonicalAccountId({...creds,legacyName:creds.name}).accountId,mid);
    devices.push(device);
    const owner = ['hub',ref,mid,'codex'];
    await fs.writeFile(path.join(dir,'tasks-'+hash(owner)+'.json.lock'),String(process.pid));
    const store = taskStore(dir,owner);
    const args = {task_id:'T'+i,session_id:'sess_fixture-'+i,device,
      contract:{task:'fix',self_test:'check',acceptance:'verify',baseline:{workspace:'/tmp/fixture'}}};
    const receipt = await store.submit(args,async()=>({operation_id:'op_'+i}));
    assert.equal(receipt.ok,true);
    const id = credentials.identify(token);
    credentials.remember(id,device,receipt);
    credentials.remember(id,'other',{...receipt,ok:false});
    credentials.remember(id,'other',{...receipt,replayed:true});
    assert.equal(credentials.device(id),device);
  }
  const port = await freePort();
  const hub = spawn(process.execPath,['hub/server.mjs'],{cwd:root,env:{...process.env,
    ZCODE_HUB_ADMIN_TOKEN:'a'.repeat(48),ZCODE_HUB_CODEX_TOKEN:'c'.repeat(48),
    ZCODE_HUB_PHONE_TOKEN:'p'.repeat(48),ZCODE_HUB_PORT:String(port),ZCODE_HUB_DATA:dir,
    ZCODE_HUB_ALWAYS_RECONNECT:'0'},stdio:'ignore'});
  t.after(async()=>{if(hub.exitCode===null){hub.kill();await once(hub,'exit')}await fs.rm(dir,{recursive:true,force:true})});
  const base = 'http://127.0.0.1:'+port;
  for(let n=0;n<80;n++){try{if((await fetch(base+'/healthz')).ok)break}catch{} await new Promise(r=>setTimeout(r,50))}
  for (const [i,token] of tokens.entries()) {
    const headers={authorization:'Bearer '+token,'content-type':'application/json'};
    const contract=await fetch(base+'/v1/tasks/inspect',{method:'POST',headers,body:JSON.stringify({task_id:'T'+(1-i),view:'contract'})});
    assert.equal((await contract.json()).device,devices[1-i]);
    const bound = await fetch(base+'/v1/tasks/inspect', { method: 'POST', headers,
      body: JSON.stringify({task_id:'T'+(1-i), device:devices[1-i], view:'status'}) });
    const brief = await bound.json();
    assert.equal(brief.device, devices[1-i]);
    assert.equal(brief.task, undefined);
    const status=await fetch(base+'/v1/status',{headers});
    assert.equal((await status.json()).device.device_ref,devices[i]);
  }
});
