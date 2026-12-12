import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { taskStore } from '../lib/collaboration/store.mjs';

const session_id = 'sess_fixture-a',
  workspace = '/tmp/fixture-workspace';
const contract = {
  goal: 'fix',
  facts: ['repro'],
  scope: 'lib',
  requirements: 'work',
  tests: 'npm test',
  checks: [{ id: 'A01', title: 'works' }],
  baseline: { workspace, branch: 'main', head: 'abcdef1', dirty: false },
};
const args = { task_id: 'T1', session_id, contract, device: 'A' };
const send = async () => ({ operation_id: 'op_1', inputId: 'input-1' });
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}
test('persistent task reservation isolates owners, blocks races and duplicate dispatch', async (t) => {
  const dir = temp(t),
    store = taskStore(dir, 'A');
  assert.equal((await store.submit({ ...args, contract: {} }, send)).error, 'invalid-contract');
  const first = store.submit(args, send);
  const other = taskStore(dir, 'A');
  assert.equal((await other.submit(args, assert.fail)).replayed, true);
  assert.equal((await first).operation_id, 'op_1');
  assert.equal(other.list()[0].status, 'running');
  assert.equal(other.guard(session_id).error, 'review-required');
  assert.equal(taskStore(dir, 'B').list().length, 0);
  const before = store.get('T1');
  assert.equal(other.sync('op_1', { state: 'cancelled' }).status, 'interrupted');
  assert.equal(store.update(before, assert.fail).error, 'task-stale');
  assert.equal(
    (
      await store.submit(
        { ...args, task_id: 'T2', session_id: 'sess_fixture-b', depends_on: ['T1'] },
        assert.fail,
      )
    ).error,
    'dependency-pending',
  );
});
test('unconfirmed delivery reconciles by original command without resending', async (t) => {
  const store = taskStore(temp(t), 'A');
  const prep = await store.submit(args, () => {
    throw Error();
  });
  assert.equal(prep.status, 'prepared');
  assert.equal(store.reconcile(prep, await send()).task.status, 'running');
  assert.equal((await store.submit(args, assert.fail)).operation_id, 'op_1');
});
import { handleTask } from '../lib/collaboration/service.mjs';
import { verificationCommands } from '../lib/collaboration/contract.mjs';

test('review requires a fresh version, successful observed tests and all checks', async (t) => {
  const store = taskStore(temp(t), 'A');
  await store.submit(args, send);
  const task = store.get('T1');
  const state = {
    input: { command: verificationCommands(task)[0] },
    status: 'completed',
    output: 'a'.repeat(40) + '\n 1 file changed\n# fail 0\nBRIDGE_EXIT_' + task.command_id + '=0',
  };
  const messages = [
    { info: { id: 'u', role: 'user', metadata: { inputIntent: { sourceCommandId: 'input-1' } } } },
    { info: { id: 'a', role: 'assistant', parentID: 'u' }, parts: [{ type: 'tool', tool: 'Bash', state }] },
  ];
  const call = (name, fields = {}) =>
    handleTask(
      store,
      'zcode_task_' + name,
      { task_id: 'T1', ...fields },
      {
        getRun: () => ({ state: 'completed', result: { text: 'passed' } }),
        history: async () => ({ messages }),
      },
    );
  const inspect = () => call('inspect', { view: 'evidence' });
  const first = await inspect();
  assert.equal(first.status, 'ready_for_review');
  const spec = { review_id: first.review_id, decision: 'accepted', checks: [] };
  assert.equal((await call('review', spec)).error, 'review-required');
  spec.checks = [{ id: 'A01', result: 'pass', reason: 'seen', evidence: ['fake'] }];
  assert.equal((await call('review', spec)).error, 'review-required');
  spec.checks[0].evidence = Object.values(first.evidence.refs);
  state.output = state.output.replace('fail 0', 'fail 1');
  assert.equal((await call('review', spec)).error, 'review-stale');
  assert.ok((await inspect()).evidence.failed['npm test']);
  state.output = state.output.replace('fail 1', 'fail 0');
  messages[1].parts.push({ type: 'tool', tool: 'Edit' });
  assert.equal((await inspect()).status, 'evidence_incomplete');
  messages[1].parts.pop();
  spec.review_id = (await inspect()).review_id;
  const decisions = await Promise.all([call('review', spec), call('review', spec)]);
  assert.equal(decisions.filter((r) => r.status === 'accepted' && r.ok).length, 1);
  const archived=await call('inspect',{view:'execution',ref:spec.checks[0].evidence[0]});
  assert.match(archived.event.output,/BRIDGE_EXIT_/);
  assert.equal(store.guard(session_id), null);
  assert.equal((await store.submit({ ...args, task_id: 'T2', depends_on: ['T1'] }, send)).status, 'running');
});

test('an unrelated history cannot pass review, rework uses a new attempt', async (t) => {
  const store = taskStore(temp(t), 'A');
  const submitted = await store.submit({ ...args, goal: true }, (a) => {
    assert.ok(a.goal);
    assert.ok(a.text.includes('BRIDGE_EXIT_'));
    return send();
  });
  const call = (name, fields) =>
    handleTask(
      store,
      'zcode_task_' + name,
      { task_id: 'T1', ...fields },
      {
        getRun: () => ({ state: 'completed' }),
        history: async () => ({ messages: [] }),
      },
    );
  const inspection = await call('inspect', { view: 'evidence' });
  assert.equal(inspection.evidence.missing[0], 'input-outside-history');
  const review = await call('review', {
    review_id: inspection.review_id,
    decision: 'changes_requested',
    checks: [{ id: 'A01', result: 'fail', reason: 'missing test' }],
  });
  assert.equal(review.status, 'changes_requested');
  const res = await store.submit({ ...args, version: review.version }, (a) => {
    assert.match(a.text, /missing test/);
    return { operation_id: 'op_2' };
  });
  assert.equal(res.attempt, 2);
  assert.notEqual(submitted.command_id, res.command_id);
});

test('V4 recovery walks earlier pages and scopes commands to the originating turn',async()=>{
  const {taskHistory}=await import('../lib/collaboration/history.mjs');
  const task={workspace:'/a',session_id:'sess_1',command_id:'X'};
  const recent={messages:[]};
  const env={services:{zcodeAgentService:{conversationRowsRangeV4:async({beforeRowId})=>({
    atLogEpoch:'one',hasMore:!beforeRowId,rows:beforeRowId?
      [{rowId:1,turnId:'a',kind:'userInput',sourceCommandId:'X'}]:
      ['b','a'].map((turnId,i)=>({rowId:i+2,turnId,kind:'toolCall',toolName:'Bash',
        input:{command:'git status'},output:{text:turnId},status:'success'}))
  })}}};
  const {messages}=await taskHistory(env,task,recent);
  assert.equal(messages.length,2);
  assert.equal(messages[1].parts[0].state.output,'a');
});

test('compact queue survives reopen and concurrent drain retains command and policy',async t=>{
  const dir=temp(t),store=taskStore(dir,'direct');
  const stage=await store.submit({...args,goal:true,auto_approve:false},async()=>({ok:true,waiting_compact:true}));
  assert.equal(stage.status,'queued');
  const other=taskStore(dir,'direct');
  const seen=[];
  const deliver=async input=>{seen.push(input);return send()};
  await Promise.all([store.drain(stage,deliver),other.drain(stage,deliver)]);
  assert.equal(seen.length,1);
  assert.equal(seen[0].command_id,stage.command_id);
  assert.equal(seen[0].goal,true);
  assert.equal(seen[0].auto_approve,false);
  assert.equal(other.get('T1').status,'running');
});

test('capture and persist evidence before native compaction, replay after history eviction',async t=>{
  const root=temp(t);
  const store=taskStore(root,'device');
  await store.submit({...args,auto_compact:true},send);
  const task=store.get('T1');
  const messages=[
    {info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'input-1'}}}},
    {info:{id:'a',role:'assistant',parentID:'u'},parts:[{type:'tool',tool:'Bash',state:{
      status:'completed',input:{command:verificationCommands(task)[0]},
      output:'b'.repeat(40)+'\n 1 file changed\nBRIDGE_EXIT_'+task.command_id+'=0'
    }}]}
  ];
  let count=0;
  const inspect=()=>handleTask(store,'zcode_task_inspect',{view:'evidence',task_id:'T1'},{
    getRun:()=>({state:'completed'}),history:async()=>({messages}),
    compact:async(t,id)=>{
      count++;
      assert.equal(taskStore(root,'device').get('T1').frozen.head,'b'.repeat(40));
      assert.notEqual(id,t.command_id);
      messages.push({kind:'timelineMarker',marker:{type:'compact',status:'success'}});
      return 'accepted';
    }
  });
  const [a, concurrent]=await Promise.all([inspect(),inspect()]);
  assert.equal(concurrent.review_id,a.review_id);
  const afterCompact=await inspect();
  assert.equal(messages[0].info.id,'u');
  assert.equal(afterCompact.review_id,a.review_id);
  assert.equal(afterCompact.evidence.history[0].cmd,verificationCommands(task)[0].slice(0,160));
  // Independently simulate an unavailable history window.
  messages.length=0;
  const b=await inspect();
  assert.equal(count,1);
  assert.equal(a.compaction.state,'accepted');
  assert.equal(b.review_id,a.review_id);
  assert.equal(b.evidence.history.length,1);
});

test('mixed results survive diagnostics and compaction, failed tests block acceptance', async t => {
  const root = temp(t), store = taskStore(root, 'A');
  await store.submit({...args, auto_compact:true, contract:{...contract, tests:['unit','suite']}}, send);
  const task = store.get('T1');
  const bash = (command,output='') => ({type:'tool',tool:'Bash',state:{status:'completed',input:{command},output}});
  const parts = verificationCommands(task).map((cmd,i) =>
    bash(cmd, 'b'.repeat(40)+'\n 1 file changed\nBRIDGE_EXIT_'+task.command_id+'='+i));
  parts.push(bash("cd /work && git status --short && grep -E 'BUILD (SUCCESS|FAILURE)' /tmp/run.log | tail -5 && docker exec db mysql -N -e \"SHOW DATABASES LIKE 'sample'\" 2>/dev/null || true"));
  parts.push({type:"tool",tool:"TodoWrite",state:{status:"completed"}});
  const messages = [
    {info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'input-1'}}}},
    {info:{id:'a',role:'assistant',parentID:'u'},parts}
  ];
  let calls=0;
  const services={getRun:()=>({state:'completed'}), history:async()=>({messages}), compact:async()=>{
    calls++;
    assert.ok(taskStore(root,'A').get('T1').frozen.failed.suite);
    return 'accepted';
  }};
  const inspect=()=>handleTask(store,'zcode_task_inspect',{view:'evidence',task_id:'T1'},services);
  const a=await inspect();
  assert.deepEqual(a.evidence.missing,[]);
  assert.ok(a.evidence.refs.unit);
  assert.ok(a.evidence.failed.suite);
  assert.equal(a.compaction.state,'accepted');
  assert.deepEqual(a.evidence.logs.map(x=>x.exit),[0,1]);
  const review=()=>handleTask(store,'zcode_task_review',{task_id:'T1',review_id:a.review_id,
    decision:'accepted',checks:[{id:'A01',result:'pass',reason:'unit',evidence:[a.evidence.refs.unit]}]},services);
  assert.equal((await review()).error,'review-required');
  parts.push(bash('cd /work && git status --short && echo x > src.js'));
  assert.equal((await inspect()).evidence.missing.length,2);
  assert.equal(calls,1);
});
