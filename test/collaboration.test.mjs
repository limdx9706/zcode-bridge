import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { taskStore } from '../lib/collaboration/store.mjs';

const session_id = 'sess_fixture-a',
  workspace = '/tmp/fixture-workspace';
const contract = {
  task:'fix',self_test:'npm test',acceptance:'verify behavior',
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

test('a send that stopped before it was written names its reason and the task may move to another session', async (t) => {
  const store = taskStore(temp(t), 'A');
  const gone = await store.submit(args, () => {
    throw Object.assign(new Error('会话不存在或已归档'), { code: 'session-not-found' });
  });
  assert.equal(gone.ok, false);
  assert.equal(gone.error, 'session-not-found');
  assert.equal(gone.status, 'blocked');
  assert.equal(gone.next_action, 'inspect_blocker');
  assert.match(gone.message, /归档/);
  const moved = await store.submit({ ...args, session_id: 'sess_fixture-b', version: gone.version }, send);
  assert.equal(moved.operation_id, 'op_1');
  assert.equal(moved.session_id, 'sess_fixture-b');
  // A connection lost after the request may have reached the desktop stays
  // unconfirmed, with the call that settles it.
  const lost = await taskStore(temp(t), 'A').submit(args, () => {
    throw Object.assign(new Error('upstream-task-timeout'), { code: 'upstream-task-timeout' });
  });
  assert.equal(lost.error, 'send-unconfirmed');
  assert.equal(lost.status, 'prepared');
  assert.equal(lost.reconcile.session_id, session_id);
  assert.equal(lost.reconcile.command_id, lost.command_id);
  assert.equal(lost.reconcile.device, 'A');
});


test('review requires a current attempt and written judgment', async (t) => {
  const store = taskStore(temp(t), 'A');
  await store.submit(args, send);
  const task = store.get('T1');
  const state = {
    input: { command: task.contract.self_test },
    status: 'completed',
    exitCode:0, output:'# fail 0',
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
  const spec = { review_id: first.review_id, decision:'accepted' };
  assert.equal((await call('review',spec)).error,'invalid-review');
  spec.review='checked implementation and test output';
  state.output = state.output.replace('fail 0', 'fail 1');
  assert.equal((await call('review', spec)).error, 'review-stale');
  assert.equal((await inspect()).evidence.history[0].summary,'# fail 1');
  state.metadata = { providerIsError: true, serialization: { truncated: true } };
  const flagged = (await inspect()).evidence;
  assert.equal(flagged.records[0].provider_error, true);
  assert.equal(flagged.records[0].truncated, true);
  const match = await call('inspect', {view:'execution', q:'# fail 1'});
  assert.equal(match.events[0].ref, flagged.records[0].ref);
  const batch = await call('inspect', {view:'execution', refs:[match.events[0].ref]});
  assert.equal(batch.outputs[0].provider_error, true);
  delete state.metadata;
  state.output = state.output.replace('fail 1', 'fail 0');
  messages[1].parts.push({ type: 'tool', tool: 'Edit' });
  assert.equal((await inspect()).evidence.history.length,2);
  messages[1].parts.pop();
  spec.review_id = (await inspect()).review_id;
  const decisions = await Promise.all([call('review', spec), call('review', spec)]);
  assert.equal(decisions.filter((r) => r.status === 'accepted' && r.ok).length, 1);
  const archived=await call('inspect',{view:'execution',ref:first.evidence.history[0].ref});
  assert.match(archived.event.output,/# fail 0/);
  assert.equal(store.guard(session_id), null);
  assert.equal((await store.submit({ ...args, task_id: 'T2', depends_on: ['T1'] }, send)).status, 'running');
});

test('an unrelated history cannot pass review, rework uses a new attempt', async (t) => {
  const store = taskStore(temp(t), 'A');
  const submitted = await store.submit({ ...args, goal: true }, (a) => {
    assert.ok(a.goal);
    assert.ok(a.text.includes(contract.task) && a.text.includes(contract.self_test));
    assert.ok(!a.text.includes(contract.acceptance));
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
        send: async a => {
          assert.match(a.text, /missing test/);
          return { operation_id: 'op_2' };
        },
      },
    );
  const inspection = await call('inspect', { view: 'evidence' });
  assert.equal(inspection.evidence.missing[0], 'input-outside-history');
  const request = { review_id: inspection.review_id, decision: 'rework', review: 'missing test' };
  assert.equal((await call('review', request)).error, 'invalid-review');
  assert.equal((await call('review', { ...request, fix: 'x'.repeat(4001) })).error, 'contract-too-long');
  assert.equal(store.get('T1').review_id, inspection.review_id);
  const res = await call('review', { ...request, fix: 'Add the missing test' });
  assert.equal(res.attempt, 2);
  assert.equal(store.get('T1').attempts[0].review.decision, 'rework');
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
      status:'completed',input:{command:task.contract.self_test},
      exitCode:0,output:'ok'
    }}]}
  ];
  let count=0;
  const inspect=()=>handleTask(store,'zcode_task_inspect',{view:'evidence',task_id:'T1'},{
    getRun:()=>({state:'completed'}),history:async()=>({messages}),
    compact:async(t,id)=>{
      count++;
      assert.equal(taskStore(root,'device').get('T1').frozen.events[0].exit,0);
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
  assert.equal(afterCompact.evidence.history[0].cmd,task.contract.self_test.slice(0,160));
  // Independently simulate an unavailable history window.
  messages.length=0;
  const b=await inspect();
  assert.equal(count,1);
  assert.equal(a.compaction.state,'accepted');
  assert.equal(b.review_id,a.review_id);
  assert.equal(b.evidence.history.length,1);
});

test('a finished attempt keeps its record once its input left the live window, and while the session is offline', async t => {
  const store = taskStore(temp(t), 'A');
  await store.submit({ ...args, auto_compact: true }, send);
  const call = { type: 'tool', tool: 'Bash', callID: 'c1', state: {
    status: 'completed', input: { command: 'npm test' }, exitCode: 0, output: '# fail 0' } };
  const input = { info: { id: 'u', role: 'user', metadata: { inputIntent: { sourceCommandId: 'input-1' } } } };
  const live = { ok: true, messages: [input,
    { info: { id: 'a', role: 'assistant', parentID: 'u' }, parts: [call] }] };
  // The rows of the session once compacted: the same call, named by its row.
  const rows = { ok: true, source: 'v4-rows', messages: [
    { info: { id: '7001', role: 'user', metadata: { inputIntent: { sourceCommandId: 'input-1' } } } },
    { info: { id: '7002', role: 'assistant', parentID: '7001' }, parts: [
      { type: 'tool', tool: 'Bash', callID: 'c1', state: { status: 'completed', input: { command: 'npm test' }, output: '# fail 0' } }] }] };
  let read = live;
  const services = { getRun: () => ({ state: 'completed' }), history: async () => read, compact: async () => 'accepted' };
  const evidence = () => handleTask(store, 'zcode_task_inspect', { task_id: 'T1', view: 'evidence' }, services);
  const first = await evidence();
  assert.equal(first.status, 'ready_for_review');
  const ref = first.evidence.history[0].ref;
  read = rows;
  const compacted = await evidence();
  assert.equal(compacted.review_id, first.review_id);
  assert.equal(compacted.status, 'ready_for_review');
  assert.equal(compacted.evidence.history[0].ref, ref);
  // A read of the rows alone names every event by its row, which changes the refs.
  assert.equal(evidenceFor(store.get('T1'), rows).events[0].ref !== ref, true);
  // The executor's desktop is offline while the lead reads and reviews.
  read = { ok: false, error: 'device-offline' };
  const offline = await evidence();
  assert.equal(offline.review_id, first.review_id);
  const event = await handleTask(store, 'zcode_task_inspect', { task_id: 'T1', view: 'execution', ref }, services);
  assert.match(event.event.output, /# fail 0/);
  const accepted = await handleTask(store, 'zcode_task_review', { task_id: 'T1', review_id: first.review_id,
    decision: 'accepted', review:'verified the change' }, services);
  assert.equal(accepted.status, 'accepted');
  assert.equal(store.guard(session_id), null);
});
test('a read that shows other work replaces the record of a finished attempt', async t => {
  const store = taskStore(temp(t), 'A');
  await store.submit(args, send);
  const messages = [
    { info: { id: 'u', role: 'user', metadata: { inputIntent: { sourceCommandId: 'input-1' } } } },
    { info: { id: 'a', role: 'assistant', parentID: 'u' }, parts: [{ type: 'tool', tool: 'Bash', state: {
      status: 'completed', input: { command: 'npm test' }, exitCode: 0, output: '# fail 0' } }] },
  ];
  const services = { getRun: () => ({ state: 'completed' }), history: async () => ({ messages }) };
  const evidence = () => handleTask(store, 'zcode_task_inspect', { task_id: 'T1', view: 'evidence' }, services);
  const first = await evidence();
  // One call more than the record holds: the attempt did other work.
  messages[1].parts.push({ type: 'tool', tool: 'Edit', state: { status: 'completed', input: { filePath: 'lib/a.js' } } });
  const changed = await evidence();
  assert.notEqual(changed.review_id, first.review_id);
  assert.equal(changed.status, 'ready_for_review');
  const stale = await handleTask(store, 'zcode_task_review', { task_id: 'T1', review_id: first.review_id,
    decision: 'accepted', review:'verified the change' }, services);
  assert.equal(stale.error, 'review-stale');
});
import { evidenceFor } from '../lib/collaboration/evidence.mjs';
test('observations preserve retries, literal output, times and later edits in order',()=>{
  const bash=(command,output,exitCode)=>({type:'tool',tool:'Bash',state:{
    status:'completed',input:{command},output,exitCode,time:{start:10,end:20}}});
  const pack=evidenceFor({task_id:'T1',command_id:'x',workspace,contract},{messages:[
    {info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'x'}}}},
    {info:{id:'a',role:'assistant',parentID:'u'},parts:[
      bash('echo npm test 35 passed','npm test 35 passed'),
      bash('npm test','one failure',1),
      bash('npm run test','',0),
      {type:'tool',tool:'Edit',state:{status:'completed',input:{filePath:'a.js'}}},
      bash('cat /tmp/a-eslint.log','0 problems'),
    ]},
  ]});
  assert.deepEqual(pack.events.map(e=>e.exit),[null,1,0,null,null]);
  assert.deepEqual(pack.events.map(e=>e.index),[0,1,2,3,4]);
  assert.equal(pack.events[0].output,'npm test 35 passed');
  assert.equal(pack.events[2].ended_at,20);
  assert.deepEqual(pack.edited_paths,['a.js']);
  assert.deepEqual(pack.missing,[]);
});

test('one review dispatches one focused correction with original test and private criteria',async t=>{
  const store=taskStore(temp(t),'A');
  const sent=[];
  const services={send:async a=>{
    sent.push(a.text);
    return {operation_id:'op_'+sent.length,inputId:'input-1'};
  },getRun:()=>({state:'completed'}),history:async()=>({messages:[
    {info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'input-1'}}}}
  ]})};
  const call=(name,data)=>handleTask(store,'zcode_task_'+name,{task_id:'T1',...data},services);
  await call('submit',args);
  const pack=await call('inspect',{view:'evidence'});
  const request={review_id:pack.review_id,decision:'rework',
    review:'private',fix:'repair empty input'};
  const results=await Promise.all([call('review',request),call('review',request)]);
  assert.equal(results.filter(r=>r.status==='running').length,1);
  assert.equal(sent.length,2);
  assert.match(sent[1],/repair empty input/);
  assert.ok(!sent[1].includes('private'));
  assert.equal(store.get('T1').attempt,2);
  // The lead reviewed the second result itself and found another defect, with
  // a requirement and a test the correction must add.
  const second=await call('inspect',{view:'evidence'});
  const corrected=await call('review',{decision:'rework',review_id:second.review_id,
    fix:'相同退款单重放复用原记录。运行 node --test replay.test.mjs',review:'second refund posted'});
  assert.equal(corrected.status,'running');
  assert.match(sent[2],/repair empty input/);
  assert.match(sent[2],/node --test replay.test.mjs/);
  assert.equal(store.get('T1').attempt,3);
  const third=await call('inspect',{view:'evidence'});
  const review={decision:'accepted',review_id:third.review_id,review:'verified empty input and replay'};
  assert.equal((await call('review',review)).status,'accepted');
  const closed=await call('review',{...review,review_id:'x',decision:'rework',fix:'run npm test'});
  assert.equal(closed.error,'review-required');
});

test('an interrupted task is closed with a reason, frees its session and stays unmet for dependents',async t=>{
  const store=taskStore(temp(t),'A');
  let sent=0;
  const services={send:async()=>({operation_id:'op_'+ ++sent,inputId:'input-1'}),
    history:async()=>({messages:[]})};
  const call=(name,data)=>handleTask(store,'zcode_task_'+name,{task_id:'T1',...data},services);
  await call('submit',args);
  store.sync('op_1',{state:'unknown',unknown_reason:'stale'});
  assert.equal(store.get('T1').status,'interrupted');
  assert.equal((await call('submit',{...args,task_id:'T2'})).error,'review-required');
  assert.equal((await call('review',{decision:'abandoned'})).error,'invalid-review');
  const closed=await call('review',{decision:'abandoned',reason:'自测任务，随自测结束关闭'});
  assert.equal(closed.status,'abandoned');
  assert.equal(closed.next_action,'continue');
  assert.equal(sent,1);
  assert.equal((await call('submit',{...args,task_id:'T3',depends_on:['T1']})).error,'dependency-pending');
  assert.equal((await call('submit',{...args,task_id:'T4'})).status,'running');
  assert.equal((await call('submit',{...args,version:closed.version})).error,'task-conflict');
  // The next task holds the session until it is reviewed.
  assert.equal(store.guard(session_id).task_id,'T4');
  // Edit events name their file as file_path; the trace keeps it.
  const edit={info:{id:'a',role:'assistant',parentID:'u'},parts:[{type:'tool',tool:'Edit',state:{
    status:'completed',input:{file_path:'/repo/src/fee.mjs',old_string:'a',new_string:'b'}}}]};
  const task={task_id:'T',command_id:'x',workspace,contract};
  assert.deepEqual(evidenceFor(task,{messages:[{info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'x'}}}},edit]}).edited_paths,['/repo/src/fee.mjs']);
});
test('remote review retains edit locations and identifies ordinary test output in repository',()=>{
  const task={task_id:'T',command_id:'x',workspace,contract};
  const state={status:'completed',input:{command:'cd '+workspace+' && npm test'},output:'# fail 0'};
  const history={messages:[
    {info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'x'}}}},
    {info:{id:'a',role:'assistant',parentID:'u'},parts:[
      {type:'tool',tool:'Edit',state:{status:'completed',input:{filePath:'src/refund.js'}}},
      {type:'tool',tool:'Bash',state}
    ]}
  ]};
  const observed=evidenceFor(task,history);
  assert.deepEqual(observed.edited_paths,['src/refund.js']);
  assert.equal(observed.events[1].output,'# fail 0');
  assert.equal(observed.events[1].exit,null);
});

test('a task needs a self-test and independent acceptance criteria',async t=>{
  const store=taskStore(temp(t),'A');
  const invalid=await store.submit({...args,contract:{...contract,self_test:' ',acceptance:null}},assert.fail);
  assert.deepEqual(invalid.missing,['self_test','acceptance']);
});

test('lost boundary survives restart and recovers only the idle, matching turn before rework', async t => {
  const dir=temp(t);
  await taskStore(dir,'A').submit(args,send);
  const store=taskStore(dir,'A');
  const services={
    getRun:()=>({state:'unknown',confirmed:true,unknown_reason:'boundary-scrolled-out'}),
    inspect:async()=>({phase:'completedSuccess',running:true}),
    history:async()=>({ok:true,session:{workspace,sessionId:session_id,status:'idle'},messages:[
      {info:{id:'a',role:'user',metadata:{inputIntent:{sourceCommandId:'input-1'}}}},
      {info:{id:'b',role:'assistant',parentID:'a',time:{completed:100}},
        parts:[{type:'text',text:'done'}]}
    ]}),
    send:assert.fail,
  };
  const read=()=>handleTask(store,'zcode_task_inspect',{task_id:'T1',view:'evidence'},services);
  const busy=await read();
  assert.equal(busy.reason,'active-or-pending');
  assert.equal(busy.next_action,'resume_wait');
  assert.equal(store.get('T1').status,'tracking_lost');
  services.inspect=async()=>({phase:'completedSuccess',running:false});
  const h=await services.history();
  services.history=async()=>h;
  h.messages.push({info:{role:'user',id:'other'}});
  assert.equal((await read()).reason,'later-input');
  h.messages.pop();
  h.messages[0].info.metadata.inputIntent.sourceCommandId='wrong';
  assert.equal((await read()).reason,'input-outside-history');
  h.messages[0].info.metadata.inputIntent.sourceCommandId='input-1';
  // A continuation row names a synthetic parent; the turn's own last row decides.
  delete h.messages[1].info.time.completed;
  h.messages.push({info:{id:'c',role:'assistant',parentID:'synthetic-wake',time:{completed:300}},parts:[{type:'text',text:'later'}]});
  assert.equal((await read()).reason,'reply-unconfirmed');
  h.messages[1].info.time.completed=100;
  h.messages.pop();
  const [pack,same]=await Promise.all([read(),read()]);
  assert.ok(pack.review_id);
  assert.equal(pack.review_id,same.review_id);
  assert.equal(pack.executor_claim.text,'done');
  assert.equal(pack.status,'ready_for_review');
  services.send=async()=>({operation_id:'op_2'});
  const retry=await handleTask(store,'zcode_task_review',{task_id:'T1',review_id:pack.review_id,
    decision:'rework',review:'missing branch',fix:'handle missing branch'},services);
  assert.equal(retry.operation_id,'op_2');
  assert.equal(retry.attempt,2);
});

test('rows paged from the desktop store recover a turn whose input left the history window', async t => {
  const store=taskStore(temp(t),'A');
  await store.submit(args,send);
  store.sync('op_1',{state:'unknown',confirmed:true,unknown_reason:'no-progress'});
  const services={
    inspect:async()=>({phase:'completedSuccess'}),
    history:async()=>({ok:true,source:'v4-rows',session:{workspace,sessionId:session_id},messages:[
      {info:{id:'7001',role:'user',metadata:{inputIntent:{sourceCommandId:'input-1'}}}},
      {info:{id:'7002',role:'assistant',parentID:'7001'},parts:[{type:'tool',tool:'bash',callID:'c1',
        state:{status:'completed',input:{command:'npm test'},exitCode:0,output:'ok'}}]}
    ]}),
    send:assert.fail,
  };
  const pack=await handleTask(store,'zcode_task_inspect',{task_id:'T1',view:'evidence'},services);
  assert.ok(pack.review_id);
  assert.equal(pack.recovered_from,'no-progress');
  assert.equal(pack.status,'ready_for_review');
  assert.equal(pack.evidence.counts.bash,1);
  assert.ok(pack.evidence.history.some(e=>e.cmd.includes('npm test')));
  const other=taskStore(temp(t),'B');
  await other.submit({...args,device:'B'},send);
  other.sync('op_1',{state:'unknown',confirmed:true,unknown_reason:'boundary-scrolled-out'});
  services.inspect=async()=>({phase:'running',running:true});
  const running=await handleTask(other,'zcode_task_inspect',{task_id:'T1',view:'evidence'},services);
  assert.equal(running.reason,'active-or-pending');
  services.inspect=async()=>({phase:'completedSuccess',running:false});
  services.history=async()=>({ok:true,session:{workspace,sessionId:session_id,status:'running'},messages:[]});
  const elsewhere=await handleTask(other,'zcode_task_inspect',{task_id:'T1',view:'evidence'},services);
  assert.equal(elsewhere.reason,'session-unconfirmed');
  assert.equal(other.get('T1').status,'tracking_lost');
});

test('execution pages and searches a long attempt, with usable event refs',async t=>{
 const store=taskStore(temp(t),'A');
 await store.submit(args,send);
 const parts=Array.from({length:194},(_,i)=>({type:'tool',tool:'Bash',state:{input:{command:i===59?'npm run dev':i===193?'npm test':'ls'},status:'completed',output:'✓ built in 1m 4s'}}));
 const messages=[{info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'input-1'}}}},{info:{id:'a',role:'assistant',parentID:'u'},parts}];
 const inspect=opts=>handleTask(store,'zcode_task_inspect',{task_id:'T1',view:'execution',...opts},{getRun:()=>({state:'completed',result:{text:'ok'}}),history:async()=>({messages})});
 const pack=await inspect({view:'evidence'});
 assert.equal(pack.status,'ready_for_review');
 const page=await inspect({offset:44,limit:30});
 assert.equal(page.next_offset,74);
 const hit=await inspect({q:'npm run dev',fields:['cmd']});
 assert.deepEqual(hit.events,[{cmd:'npm run dev',ref:page.events[15].ref}]);
});
test('rework keeps earlier fixes while switching models',async t=>{
 const store=taskStore(temp(t),'A');
 let sent;
 for(const fix of ['keep page','ignore late replies']){
 const result=await store.submit({...args,version:store.get('T1')?.version,model:'provider/flash',effort:'low',fix:[fix]},async a=>{sent=a;return send()});
 assert.ok(result.ok);
 assert.equal(result.model,'provider/flash');
 assert.equal(result.effort,'low');
 store.sync('op_1',{state:'cancelled'});
 }
 assert.equal(sent.model,'provider/flash');
 assert.equal(sent.effort,'low');
 assert.equal(store.get('T1').attempt,2);
 assert.match(sent.text,/keep page/);
 assert.match(sent.text,/ignore late replies/);
});

test('a stopped attempt keeps its events and changes readable',async t=>{
 const store=taskStore(temp(t),'A');
 const run={state:'working'};
 await store.submit(args,send);
 run.state='failed';
 assert.equal(store.sync('op_1',run).status,'blocked');
 const messages=[
  {info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'input-1'}}}},
  {info:{id:'a',role:'assistant',parentID:'u'},parts:[
   {type:'tool',tool:'Bash',state:{input:{command:'npm test'},status:'completed',output:'ok'}},
   {type:'tool',tool:'Read',state:{input:{filePath:'a.js'},status:'completed',output:'a'}}]},
 ];
 const call=(name,fields={})=>handleTask(store,'zcode_task_'+name,{task_id:'T1',...fields},{getRun:()=>run,history:async()=>({messages})});
 const page=await call('inspect',{view:'execution',limit:1});
 assert.equal(page.status,'blocked');
 assert.equal(page.next_action,'inspect_blocker');
 assert.equal(page.events.length,1);
 assert.equal(page.next_offset,1);
 const pack=await call('inspect',{view:'evidence'});
 assert.equal(pack.review_id,undefined);
 assert.equal(pack.next_action,'inspect_blocker');
 assert.equal((await call('review',{decision:'accepted',review_id:'none',review:'checked'})).error,'review-required');
});
test('task reads name the model and the thinking level a dispatch runs on',async t=>{
 const store=taskStore(temp(t),'A');
 let input;
 const first=await store.submit({...args,model:'provider/flash',effort:'low'},async a=>{input=a;return send()});
 assert.equal(first.model,'provider/flash');
 assert.equal(first.effort,'low');
 assert.equal(input.effort,'low');
 const read=await handleTask(store,'zcode_task_inspect',{task_id:'T1',view:'contract'},{getRun:()=>({state:'working'}),history:async()=>({})});
 assert.equal(read.model,'provider/flash');
 assert.equal(read.effort,'low');
 assert.equal(store.list()[0].effort,'low');
});
test('model selection is validated before a dispatch changes the task',async t=>{
 const store=taskStore(temp(t),'A');
 const bad=await store.submit({...args,model:'flash'},assert.fail);
 assert.equal(bad.error,'invalid-model');
 const goal=await store.submit({...args,goal:true,model:'provider/flash'},assert.fail);
 assert.equal(goal.error,'invalid-model');
 const level=await store.submit({...args,effort:'not a level'},assert.fail);
 assert.equal(level.error,'invalid-effort');
 const goalLevel=await store.submit({...args,goal:true,effort:'low'},assert.fail);
 assert.equal(goalLevel.error,'invalid-effort');
 assert.equal(store.list().length,0);
});

test('a resubmission keeps its dependencies and a conflict names the fields',async t=>{
 const store=taskStore(temp(t),'A');
 const gate=await store.submit({...args,task_id:'T0'},send);
 assert.equal(store.update(gate,x=>{x.status='accepted'}).ok,true);
 const spec={...args,task_id:'T1',session_id:'sess_fixture-b',depends_on:['T0']};
 const stopped=await store.submit(spec,()=>{throw Object.assign(new Error('offline'),{code:'device-offline'})});
 assert.equal(stopped.status,'blocked');
 assert.equal(store.update(store.get('T0'),x=>{x.status='running'}).ok,true);
 // Without depends_on the task still waits for T0.
 const {depends_on,...resend}=spec;
 assert.equal((await store.submit({...resend,version:store.get('T1').version},send)).error,'dependency-pending');
 assert.equal(store.update(store.get('T0'),x=>{x.status='accepted'}).ok,true);
  const changed=await store.submit({...spec,version:store.get('T1').version,contract:{...args.contract,baseline:{workspace,repository:'/other'}}},assert.fail);
 assert.equal(changed.error,'task-conflict');
 assert.deepEqual(changed.conflicts,['repository']);
 assert.equal((await store.submit({...resend,version:store.get('T1').version},send)).status,'running');
});

import {reviewSession} from '../mcp/review-session.mjs';

test('batch results and automatic review survive a client restart by reading evidence', async t=>{
  const store=taskStore(temp(t),'A');
  await store.submit(args,send);
  const tool=(tool,output,command)=>({type:'tool',tool,state:{input:{command},output,status:'completed',exitCode:0}});
  const parts=[tool('playwright__browser_run_code','### Result\n{"saved":1}\n### Ran Playwright code\n...'),
    tool('Bash','# fail 0','npm test')];
  const call=(verb,data)=>handleTask(store,'zcode_task_'+verb,{task_id:'T1',...data},{
    getRun:()=>({state:'completed',result:{text:'ok'}}),
    history:async()=>({messages:[
      {info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'input-1'}}}},
      {info:{id:'a',role:'assistant',parentID:'u'},parts}]})});
  const pack=await call('inspect',{view:'evidence'});
  const client=reviewSession();
  const review={task_id:'T1',decision:'accepted',review:'one save request and passing build'};
  assert.equal(client.prepare(review).error,'read-evidence-first');
  client.observe(pack,{},'compact');
  const search=await call('inspect',{view:'execution',q:'saved'});
  assert.equal(search.total,1);
  const refs=pack.evidence.history.map(x=>x.ref);
  const batch=await call('inspect',{view:'execution',refs});
  const limited=await call('inspect',{view:'execution',refs,limit:5});
  assert.deepEqual(limited.outputs.map(o=>o.output),batch.outputs.map(o=>o.output.slice(0,5)));
  const first=limited.outputs[0];
  assert.equal(first.next_offset,5);
  const rest=await call('inspect',{view:'execution',ref:first.ref,offset:first.next_offset});
  assert.equal(first.output+rest.event.output,batch.outputs[0].output);
  assert.match((await call('inspect',{view:'execution',refs,offset:2})).message,/offset/);
  assert.match((await call('inspect',{view:'execution',refs,limit:0})).message,/limit/);
  assert.equal((await call('inspect',{view:'execution',refs:['foreign']})).error,'evidence-not-found');
  const thin=client.observe(batch,{view:'execution'},'compact');
  assert.equal(thin.device,undefined);
  assert.match(thin.outputs[0].output,/saved/);
  const ready=client.prepare(review).args;
  parts.push(tool('Edit','changed'));
  assert.equal((await call('review',ready)).error,'review-stale');
  const newPack=await call('inspect',{view:'evidence'});
  client.observe(newPack,{},'compact');
  assert.equal(client.prepare(review).args.review_id,newPack.review_id);
  parts.push(tool('Bash','# fail 0','npm test'));
  const final=await call('inspect',{view:'evidence'});
  const fresh=reviewSession();
  fresh.observe(final,{},'compact');
  assert.equal((await call('review',fresh.prepare(review).args)).status,'accepted');
});

test('automatic bindings isolate devices and reset after rework',()=>{
  const session=reviewSession();
  const pack={ok:true,task_id:'t',session_id:'s',review_id:'rev1',device:'A',operation_id:'op',
    evidence:{},status:'ready_for_review'};
  session.observe(pack,{},'compact');
  session.observe({...pack,session_id:'s2',device:'B',review_id:'rev2'}, {},'compact');
  const request={task_id:'t',decision:'accepted',review:'checked'};
  assert.equal(session.prepare(request).error,'read-evidence-first');
  assert.equal(session.prepare({...request,device:'B'}).args.review_id,'rev2');
  session.observe({...pack,review_id:'rev3',evidence:{}},{},'compact');
  assert.equal(session.prepare({...request,device:'A'}).args.review_id,'rev3');
});
