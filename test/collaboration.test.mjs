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


test('review requires a fresh version, successful observed tests and all checks', async (t) => {
  const store = taskStore(temp(t), 'A');
  await store.submit(args, send);
  const task = store.get('T1');
  const state = {
    input: { command: task.contract.tests },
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
  const spec = { review_id: first.review_id, decision: 'accepted', checks: [] };
  assert.equal((await call('review', spec)).error, 'review-required');
  spec.checks = [{ id: 'A01', result: 'pass', reason: 'seen', evidence: ['fake'] }];
  const unmet = await call('review', spec);
  assert.equal(unmet.error, 'review-required');
  assert.deepEqual(unmet.check_gaps, { A01: 'unknown-evidence fake' });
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
  assert.match(archived.event.output,/# fail 0/);
  assert.equal(store.guard(session_id), null);
  assert.equal((await store.submit({ ...args, task_id: 'T2', depends_on: ['T1'] }, send)).status, 'running');
});

test('an unrelated history cannot pass review, rework uses a new attempt', async (t) => {
  const store = taskStore(temp(t), 'A');
  const submitted = await store.submit({ ...args, goal: true }, (a) => {
    assert.ok(a.goal);
    // The implementer gets the design and the plan in reading order.
    const headings = ['## 背景与现状', '## 范围', '## 行为要求', '## 自测'].map((h) =>
      a.text.indexOf(h),
    );
    assert.ok(headings.every((i) => i >= 0) && headings.every((i, n) => n === 0 || i > headings[n - 1]), a.text);
    assert.match(a.text, /R1\. work\n/);
    assert.match(a.text, /    npm test\n/);
    assert.ok(a.text.endsWith(
      '完成实现和自测，修复发现的问题，按项目习惯提交，最后简述做了什么、测试结果和待解决的问题。'));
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
      status:'completed',input:{command:task.contract.tests},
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
  assert.equal(afterCompact.evidence.history[0].cmd,task.contract.tests.slice(0,160));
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
  const parts = task.contract.tests.map((cmd,i) => {
    const part=bash(cmd);
    part.state.exitCode=i;
    return part;
  });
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
  const request={review_id:pack.review_id,decision:'changes_requested',rework:true,
    checks:[{id:'A01',result:'fail',reason:'repair empty input',evidence:['private']}]};
  const results=await Promise.all([call('review',request),call('review',request)]);
  assert.equal(results.filter(r=>r.status==='running').length,1);
  assert.equal(sent.length,2);
  assert.equal(
    sent[1],
    sent[0].replace('\n## 自测', '\n## 本轮修复\n- repair empty input\n\n## 自测'),
  );
  assert.equal(store.get('T1').attempt,2);
  // The lead reviewed the second result itself and found another defect, with
  // a requirement and a test the correction must add.
  const second=await call('inspect',{view:'evidence'});
  const corrected=await call('review',{decision:'changes_requested',review_id:second.review_id,rework:true,
    fix:{requirements:['R2 相同退款单重放复用原记录'],tests:['node --test replay.test.mjs']},
    checks:[{id:'A01',result:'fail',reason:'second refund posted'}]});
  assert.equal(corrected.status,'running');
  assert.match(sent[2],/## 本轮修复\n- R2 相同退款单重放复用原记录\n- second refund posted\n/);
  assert.match(sent[2],/    node --test replay\.test\.mjs\n/);
  assert.deepEqual(store.get('T1').contract.tests,['npm test','node --test replay.test.mjs']);
  assert.equal(store.get('T1').attempt,3);
  const third=await call('inspect',{view:'evidence'});
  const review={decision:'accepted',review_id:third.review_id,
    checks:[{id:'A01',result:'pass',reason:'verified empty input',evidence:['reviewer:0']}]};
  assert.equal((await call('review',review)).error,'review-required');
  review.reviewer_tests=[{command:'npm test',revision:'123abcd',exit:0,summary:'8 passed'},
    {command:'node --test replay.test.mjs',revision:'123abcd',exit:0,summary:'1 passed'}];
  review.checks[0].evidence=['reviewer:0','reviewer:1'];
  const partial=await call('review',{...review,checks:[{...review.checks[0],evidence:['reviewer:0','fake']}]});
  assert.deepEqual([partial.error,partial.missing_checks,partial.check_gaps,partial.missing],
    ['review-required',['A01'],{A01:'unknown-evidence fake'},[]]);
  assert.equal((await call('review',review)).status,'accepted');
  // An accepted task is closed; a fix object is checked when it is sent.
  const closed=await call('review',{...review,review_id:'x',rework:true,fix:{tests:'npm test'}});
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
  assert.equal((await call('review',{decision:'abandoned'})).error,'invalid-abandon');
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
  const numbered=dispatchText({contract:{...contract,requirements:['R1 重复回调只记账一次','超时重试同样只记一次']}});
  assert.match(numbered,/R1\. 重复回调只记账一次\nR2\. 超时重试同样只记一次\n/);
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
  assert.ok(observed.refs['npm test']);
  state.output='finished';
  assert.deepEqual(evidenceFor(task,history).missing,['test:npm test']);
  state.exitCode=1;
  assert.ok(evidenceFor(task,history).failed['npm test']);
});
import {evidenceFor, ranTest} from '../lib/collaboration/evidence.mjs';
import {dispatchText, missing} from '../lib/collaboration/contract.mjs';

test('high risk contracts carry the design, and the plan reaches the implementer whole',()=>{
  const design={...contract,intent:'one reversal per use',non_goals:['reports'],approach:'lock the use row',
    plan:[{title:'lock',files:['修改 src/refund.js'],steps:['write the failing test','implement']}],
    edge_cases:['retry'],compatibility:['response codes'],blockers:['missing trade id']};
  assert.deepEqual(missing(design),[]);
  assert.deepEqual(missing({...design,risk:'high',approach:undefined}),['approach']);
  assert.deepEqual(missing({...design,plan:[{title:'lock'}]}),['plan[0].steps']);
  const verify={title:'全量回归',files:[],interfaces:[],steps:['运行全量测试，全部通过']};
  assert.deepEqual(missing({...design,plan:[...design.plan,verify]}),[]);
  assert.deepEqual(missing({...design,plan:[verify,{files:['f.js'],steps:['write']}]}),['plan[1].title']);
  assert.deepEqual(missing({...design,plan:[{...verify,interfaces:['']}]}),['plan[0].interfaces']);
  assert.deepEqual(missing({...design,plan:[]}),['plan']);
  const text=dispatchText({contract:{...design,risk:'high'},fix:['R1 add the second-id case']});
  const at=[text.indexOf('## 目的'),text.indexOf('## 方案'),text.indexOf('### 任务 1：lock'),
    text.indexOf('1. write the failing test'),text.indexOf('## 本轮修复'),text.indexOf('## 自测')];
  assert.ok(at.every((i)=>i>=0)&&at.every((i,n)=>n===0||i>at[n-1]),text);
  assert.match(text,/- 非目标：reports\n/);
  assert.match(text,/- R1 add the second-id case\n/);
  assert.equal(ranTest("cd '/w/pay' && export A=1 && npm test > /tmp/a.log 2>&1",'npm test > /tmp/a.log 2>&1'),true);
  assert.equal(ranTest('npm test:unit','npm test'),false);
});

test('a rejected contract names the step and field to correct',async(t)=>{
  const store=taskStore(temp(t),'A');
  const verify={title:'全量回归',files:[],interfaces:[],steps:['运行全量测试，全部通过']};
  const unnamed={...verify,title:undefined,files:['src/a.js']};
  const rejected=await store.submit({...args,task_id:'T-plan-1',contract:{...contract,plan:[verify,unnamed]}},assert.fail);
  assert.deepEqual([rejected.error,rejected.missing],['invalid-contract',['plan[1].title']]);
  assert.equal(store.list().length,0);
  const accepted=await store.submit({...args,task_id:'T-plan-2',contract:{...contract,plan:[verify]}},send);
  assert.equal(accepted.operation_id,'op_1');
  const text=dispatchText({contract:{...contract,plan:[verify]}});
  assert.match(text,/### 任务 1：全量回归\n步骤\n1\. 运行全量测试，全部通过\n/);
  assert.doesNotMatch(text,/\n(文件|接口)\n/);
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
  assert.equal(pack.status,'evidence_incomplete');
  services.send=async()=>({operation_id:'op_2'});
  const retry=await handleTask(store,'zcode_task_review',{task_id:'T1',review_id:pack.review_id,
    decision:'changes_requested',rework:true,checks:[{id:'A01',result:'fail',reason:'missing branch'}]},services);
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
  assert.match(pack.evidence.refs['npm test'],/^ev_/);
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

test('a correction may name a test the contract already runs', async t => {
  const store=taskStore(temp(t),'A');
  const first=await store.submit({...args,task_id:'T9'},send);
  assert.equal(first.status,'running');
  const settled=store.sync('op_1',{state:'completed'});
  const retry=await store.submit({...args,task_id:'T9',version:settled.version,
    fix:['handle the empty input'],added_tests:[contract.tests]},async()=>({operation_id:'op_9'}));
  assert.equal(retry.error,undefined);
  assert.equal(retry.attempt,2);
  assert.equal(retry.operation_id,'op_9');
  assert.equal(store.get('T9').contract.tests,contract.tests);
  assert.equal((await store.submit({...args,task_id:'T10',added_tests:['  ']},send)).error,'invalid-contract');
});
