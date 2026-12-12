import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {taskStore} from '../lib/collaboration/store.mjs';

const session_id='sess_fixture-a',workspace='/tmp/fixture-workspace';
const contract={goal:'fix',facts:['repro'],scope:'lib',requirements:'work',tests:'npm test',
  checks:[{id:'A01',title:'works'}],baseline:{workspace,branch:'main',head:'abcdef1',dirty:false}};
const args={task_id:'T1',session_id,contract,device:'A'};
const send=async()=>({operation_id:'op_1',inputId:'input-1'});
function temp(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'spec-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  return dir;
}
test('persistent task reservation isolates owners, blocks races and duplicate dispatch',async t=>{
  const dir=temp(t),store=taskStore(dir,'A');
  assert.equal((await store.submit({...args,contract:{}},send)).error,'invalid-contract');
  const first=store.submit(args,send);
  const other=taskStore(dir,'A');
  assert.equal((await other.submit(args,assert.fail)).replayed,true);
  assert.equal((await first).operation_id,'op_1');
  assert.equal(other.list()[0].status,'running');
  assert.equal(other.guard(session_id).error,'review-required');
  assert.equal(taskStore(dir,'B').list().length,0);
  const before=store.get('T1');
  assert.equal(other.sync('op_1',{state:'cancelled'}).status,'interrupted');
  assert.equal(store.update(before,assert.fail).error,'task-stale');
  assert.equal((await store.submit({...args,task_id:'T2',session_id:'sess_fixture-b',depends_on:['T1']},assert.fail)).error,'dependency-pending');
});
test('unconfirmed delivery reconciles by original command without resending',async t=>{
  const store=taskStore(temp(t),'A');
  const prep=await store.submit(args,()=>{throw Error()});
  assert.equal(prep.status,'prepared');
  assert.equal(store.reconcile(prep,await send()).task.status,'running');
  assert.equal((await store.submit(args,assert.fail)).operation_id,'op_1');
});
