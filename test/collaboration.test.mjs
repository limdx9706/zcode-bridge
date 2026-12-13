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
  const ref = first.evidence.refs['npm test'];
  read = rows;
  const compacted = await evidence();
  assert.equal(compacted.review_id, first.review_id);
  assert.equal(compacted.status, 'ready_for_review');
  assert.equal(compacted.evidence.refs['npm test'], ref);
  // A read of the rows alone names every event by its row, which changes the refs.
  assert.equal(evidenceFor(store.get('T1'), rows).events[0].ref !== ref, true);
  // The executor's desktop is offline while the lead reads and reviews.
  read = { ok: false, error: 'device-offline' };
  const offline = await evidence();
  assert.equal(offline.review_id, first.review_id);
  const event = await handleTask(store, 'zcode_task_inspect', { task_id: 'T1', view: 'execution', ref }, services);
  assert.match(event.event.output, /# fail 0/);
  const accepted = await handleTask(store, 'zcode_task_review', { task_id: 'T1', review_id: first.review_id,
    decision: 'accepted', checks: [{ id: 'A01', result: 'pass', reason: 'seen', evidence: [ref] }] }, services);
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
  assert.equal(changed.status, 'evidence_incomplete');
  const stale = await handleTask(store, 'zcode_task_review', { task_id: 'T1', review_id: first.review_id,
    decision: 'accepted', checks: [{ id: 'A01', result: 'pass', reason: 'seen', evidence: [] }] }, services);
  assert.equal(stale.error, 'review-stale');
});
test('a test log read on the lead machine is on record with the attempt, and a review cites its ref', async t => {
  const store = taskStore(temp(t), 'A');
  const command = 'npm test > /tmp/run.log 2>&1';
  await store.submit({...args, contract:{...contract, tests:[command]}}, send);
  const messages = [
    { info: { id: 'u', role: 'user', metadata: { inputIntent: { sourceCommandId: 'input-1' } } } },
    { info: { id: 'a', role: 'assistant', parentID: 'u' }, parts: [{ type: 'tool', tool: 'Bash', state: {
      status: 'completed', input: { command } } }] },
  ];
  let read = { messages };
  const services = { getRun: () => ({ state: 'completed' }), history: async () => read };
  const call = (name, fields = {}) =>
    handleTask(store, 'zcode_task_' + name, { task_id: 'T1', ...fields }, services);
  const first = await call('inspect', { view: 'evidence' });
  assert.deepEqual(first.evidence.missing, ['test:' + command]);
  const report = { ref: 'log_0123456789ab', command, result: 'passed', summary: ['# pass 9', '# fail 0'],
    log: '/tmp/run.log', written_at: Date.now() };
  // The record names the attempt, its tests and a finished attempt.
  assert.equal((await call('attest', { operation_id: 'op_other', reports: [report] })).error, 'operation-mismatch');
  assert.equal((await call('attest', { operation_id: 'op_1', reports: [{ ...report, command: 'npm run other' }] })).error, 'invalid-attest');
  assert.equal((await call('attest', { operation_id: 'op_1', reports: [{ ...report, ref: 'ev_0123456789ab' }] })).error, 'invalid-attest');
  const recorded = await call('attest', { operation_id: 'op_1', reports: [report] });
  assert.equal(recorded.ok, true, JSON.stringify(recorded).slice(0, 300));
  assert.equal(recorded.status, 'ready_for_review');
  assert.deepEqual(recorded.evidence.missing, []);
  assert.equal(recorded.evidence.refs[command], report.ref);
  const { at, ...saved } = recorded.evidence.test_reports[0];
  assert.deepEqual(saved, report);
  assert.equal(typeof at, 'number');
  assert.notEqual(recorded.review_id, first.review_id);
  // The desktop of the implementer is offline from here. The record made
  // before the log was read serves the report, and the review of the earlier
  // version is stale.
  read = { ok: false, error: 'device-offline' };
  const again = await call('inspect', { view: 'evidence' });
  assert.equal(again.review_id, recorded.review_id);
  assert.equal(again.evidence.refs[command], report.ref);
  assert.equal((await review(first.review_id, report.ref)).error, 'review-stale');
  // A test on record is cited by its ref. reviewer_tests lists the tests still missing.
  const twice = await call('review', { review_id: recorded.review_id, decision: 'accepted',
    reviewer_tests: [{ command, revision: '123abcd', exit: 0, summary: '9 passed' }],
    checks: [{ id: 'A01', result: 'pass', reason: 'seen', evidence: ['reviewer:0'] }] });
  assert.equal(twice.error, 'invalid-reviewer-tests');
  assert.deepEqual(twice.on_record, [command]);
  const unknown = await review(recorded.review_id, 'log_abc123');
  assert.equal(unknown.error, 'review-required');
  assert.match(unknown.check_gaps.A01, /^unknown-evidence log_abc123; a log report is cited by the ref evidence\.refs/);
  assert.equal((await review(recorded.review_id, report.ref)).status, 'accepted');

  function review(review_id, ref) {
    return call('review', { review_id, decision: 'accepted',
      checks: [{ id: 'A01', result: 'pass', reason: 'seen', evidence: [ref] }] });
  }
});
test('a failed log blocks acceptance, and a change after the run keeps the log out of the record', async t => {
  const store = taskStore(temp(t), 'A');
  const command = 'npm test > /tmp/run.log 2>&1';
  await store.submit({...args, contract:{...contract, tests:[command, 'npm run lint']}}, send);
  const messages = [
    { info: { id: 'u', role: 'user', metadata: { inputIntent: { sourceCommandId: 'input-1' } } } },
    { info: { id: 'a', role: 'assistant', parentID: 'u' }, parts: [
      { type: 'tool', tool: 'Bash', state: { status: 'completed', input: { command } } }] },
  ];
  const services = { getRun: () => ({ state: 'completed' }), history: async () => ({ messages }) };
  const call = (name, fields = {}) =>
    handleTask(store, 'zcode_task_' + name, { task_id: 'T1', ...fields }, services);
  const report = { ref: 'log_0123456789ab', command, result: 'failed', summary: ['# fail 1'], written_at: Date.now() };
  await call('inspect', { view: 'evidence' });
  const failed = await call('attest', { operation_id: 'op_1', reports: [report] });
  assert.equal(failed.evidence.failed[command], report.ref);
  assert.deepEqual(failed.evidence.missing, ['test:npm run lint']);
  const blocked = await call('review', { review_id: failed.review_id, decision: 'accepted', reviewer_tests: [
    { command: 'npm run lint', revision: '123abcd', exit: 0, summary: 'clean' }],
    checks: [{ id: 'A01', result: 'pass', reason: 'seen', evidence: [report.ref, 'reviewer:0'] }] });
  assert.equal(blocked.error, 'review-required');
  assert.deepEqual(blocked.failed, { [command]: report.ref });
  // The implementer changed the source after the run the log describes.
  messages[1].parts.push({ type: 'tool', tool: 'Edit', state: { status: 'completed', input: { filePath: 'lib/a.js' } } });
  const changed = await call('inspect', { view: 'evidence' });
  assert.equal(changed.evidence.failed[command], undefined);
  assert.ok(changed.evidence.missing.includes('test:' + command));
  assert.deepEqual(changed.evidence.test_reports, []);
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
    sent[0].replace('\n## 自测', '\n## 修复要求（历次累计，逐条有效）\n- repair empty input\n\n## 自测'),
  );
  assert.equal(store.get('T1').attempt,2);
  // The lead reviewed the second result itself and found another defect, with
  // a requirement and a test the correction must add.
  const second=await call('inspect',{view:'evidence'});
  const corrected=await call('review',{decision:'changes_requested',review_id:second.review_id,rework:true,
    fix:{requirements:['R2 相同退款单重放复用原记录'],tests:['node --test replay.test.mjs']},
    checks:[{id:'A01',result:'fail',reason:'second refund posted'}]});
  assert.equal(corrected.status,'running');
  assert.match(sent[2],/## 修复要求（历次累计，逐条有效）\n- R2 相同退款单重放复用原记录\n- second refund posted\n/);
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
test('a write outside the project preserves tool results and local reports, including failures', () => {
  const task = { task_id:'T', command_id:'x', workspace, contract: { ...contract,
    tests: ['npm test', 'npm run build'], baseline: { ...contract.baseline, repository: workspace + '/app' },
  }, attested: { 'npm run build': {ref:'log_123456789abc', result:'passed'} } };
  const shell = (command, output = '') => ({type:'tool', tool:'Bash',
    state:{status:'completed', input:{command}, output}});
  const result = (after, output = '# fail 0') => evidenceFor(task, {messages:[
    {info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'x'}}}},
    {info:{id:'a',role:'assistant',parentID:'u'}, parts:[
      shell('npm test', output), shell('npm run build'), after,
    ]},
  ]});
  const memory = shell("mv /tmp/a.log /tmp/b.log && cat > /home/user/.zcode/memory/run.md <<'END'\nnotes\nEND\ngit status --short");
  assert.deepEqual(result(memory).missing, []);
  assert.ok(result(memory, '# fail 1').failed['npm test']);
  assert.deepEqual(result(shell('echo ok >> "/home/user/My Notes/log.txt"')).missing, []);
  const scripts = workspace + '/browser scripts';
  const generate = 'cd "' + scripts + '" && cat >> helper.js';
  assert.deepEqual(result(shell(generate + " <<'END'\nconst x = 1\nEND")).missing, []);
  assert.deepEqual(result(shell('git stash list | head -3')).missing, []);
  assert.deepEqual(result(shell('git stash show -p')).missing, []);
  assert.deepEqual(result(shell('echo log > "' + scripts + '/result.log"')).missing, []);
  assert.deepEqual(result(shell('cd ' + workspace + '/browser && cat > script.js')).missing, []);
  assert.deepEqual(result({type:'tool',tool:'Write',state:{input:{file_path:'/home/user/.cache/diag.js'}}}).missing, []);
  for (const cmd of [
    'echo changed > ' + workspace + '/app/src/fee.js',
    'echo ok > /home/user/log && echo changed > src/fee.js',
    'echo changed > "$target"',
    'echo ok > /home/user/log && git restore src/fee.js',
    'cd ' + workspace + '/app && cat > src/fee.js',
    'cd "' + scripts + '" && cat > ../app/src/fee.js',
    generate + ' && cd ../app && cat > src/fee.js',
    'cd "$target" && cat > result.js',
    'git stash pop',
    'git stash list && git stash apply',
  ]) assert.deepEqual(result(shell(cmd)).missing, ['test:npm test','test:npm run build'], cmd);
  task.contract.baseline = {workspace:'C:\\work\\app'};
  task.workspace = task.contract.baseline.workspace;
  assert.deepEqual(result(shell('echo ok > "D:\\notes\\report.log"')).missing, []);
  assert.equal(result(shell('echo changed > "c:\\WORK\\app\\src\\fee.js"')).missing.length, 2);
});
test('lint summaries with zero problems read as passed and counted problems as failed', () => {
  const passed = ['0 problems, 0 errors, 0 warnings', '✖ 0 problems', 'Found 0 errors.', '35 passed, 0 failed'];
  const failed = ['✖ 2 problems (2 errors, 0 warnings)', 'Found 3 errors.'];
  for (const line of passed) {
    assert.equal(FAILED_TEST.test(line), false, line);
    assert.ok(PASSED_TEST.test(line), line);
  }
  for (const line of failed) {
    assert.equal(PASSED_TEST.test(line), false, line);
    assert.ok(FAILED_TEST.test(line), line);
  }
  assert.equal(PASSED_TEST.test('eslint ok'), false);
  assert.equal(FAILED_TEST.test('eslint ok'), false);
});
import {evidenceFor, ranTest, FAILED_TEST, PASSED_TEST} from '../lib/collaboration/evidence.mjs';
test('only commands that change the project invalidate earlier test results', () => {
  const task = { task_id:'T', command_id:'x', workspace, contract: { ...contract,
    tests: ['npm test', 'npm run build'], baseline: { ...contract.baseline, repository: workspace + '/app' },
  } };
  const missing = (after) => evidenceFor(task, {messages:[
    {info:{id:'u',role:'user',metadata:{inputIntent:{sourceCommandId:'x'}}}},
    {info:{id:'a',role:'assistant',parentID:'u'}, parts:[
      {type:'tool',tool:'Bash',state:{status:'completed',input:{command:'npm test'},output:'# fail 0'}},
      {type:'tool',tool:'Bash',state:{status:'completed',input:{command:'npm run build'},output:'BUILD SUCCESSFUL'}},
      {type:'tool',tool:'Bash',state:{status:'completed',input:{command:after},output:''}},
    ]},
  ]}).missing;
  const app = 'cd ' + workspace + '/app && ';
  const kept = [
    'cat /tmp/city-admin-front-10c6c-eslint.log',
    app + 'git status --short && git log -2 --oneline && git diff -w --exit-code f82e4431 -- src/fee.js',
    app + "sed -n 9,22p README.md && python3 - <<'PY'\nimport re\nif len(re.findall('x', s)) > 0:\n    print('eslint --fix prettier --write')\nPY",
    app + "awk '$3 > 5' src/fee.js",
    'echo eslint=0; cat notes.md | grep -c prettier',
    app + 'cat x | tee /tmp/out.log',
    app + 'sed -n 1,5p src/fee.js',
    app + 'git stash list | head -3',
    app + 'git add src/fee.js && git commit -m "fix: lint" && git stash show -p',
    app + 'npx eslint --no-color --format compact src/fee.js > /tmp/eslint.log 2>&1',
    app + 'npx prettier --check src',
    app + 'python3 /tmp/build.js && ls -l /tmp/out',
    'echo x > "/home/user/My Notes/log.txt"',
  ];
  for (const cmd of kept) assert.deepEqual(missing(cmd), [], cmd);
  const changed = [
    app + 'npx eslint --fix src/fee.js',
    app + 'npx -y prettier@3.2 --write src',
    app + './node_modules/.bin/prettier --write src',
    app + 'yarn prettier --write src',
    app + 'gofmt -w src/main.go',
    app + 'rustfmt src/lib.rs',
    app + 'black src',
    app + 'dart format lib',
    app + 'cat x | tee src/out.js',
    app + "sed -i 's/a/b/' src/fee.js",
    app + 'perl -pi -e s/a/b/ src/fee.js',
    app + "find src -name '*.js' -exec sed -i s/a/b/ {} +",
    app + 'npm install',
    app + 'pnpm add left-pad',
    app + 'pip install -r requirements.txt',
    app + 'uv pip install requests',
    app + 'go get ./...',
    app + 'git checkout -- src/fee.js',
    app + 'git switch other',
    app + 'git stash',
    app + 'git stash pop',
    app + 'git commit --amend',
    app + 'git -C ' + workspace + '/app restore src/fee.js',
    app + 'node tool.js --write',
    app + 'python3 tool.py --fix',
    'sudo sed -i s/a/b/ src/fee.js',
    app + 'echo x > "src/my file.js"',
  ];
  for (const cmd of changed) assert.deepEqual(missing(cmd), ['test:npm test','test:npm run build'], cmd);
});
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
    text.indexOf('1. write the failing test'),text.indexOf('## 修复要求（历次累计，逐条有效）'),text.indexOf('## 自测')];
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
 assert.equal((await call('review',{decision:'accepted',review_id:'none',checks:[]})).error,'review-required');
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
 const changed=await store.submit({...spec,version:store.get('T1').version,contract:{...args.contract,checks:[{id:'B01',title:'other'}]}},assert.fail);
 assert.equal(changed.error,'task-conflict');
 assert.deepEqual(changed.conflicts,['checks']);
 assert.equal((await store.submit({...resend,version:store.get('T1').version},send)).status,'running');
});

import {reviewSession} from '../mcp/review-session.mjs';

test('named criteria, batch results and automatic review survive a client restart by reading evidence', async t=>{
  const store=taskStore(temp(t),'A');
  const submit=checks=>store.submit({...args,contract:{...contract,checks}},send);
  assert.equal((await submit(['build','build'])).error,'invalid-contract');
  await submit(['build','form']);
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
  const review={task_id:'T1',decision:'accepted',checks:[
    {check:'form',result:'pass',reason:'one save request'},{check:'build',result:'pass',reason:'npm test passed'}]};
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
  const bad=client.prepare({...review,checks:[{check:'unknown'}]});
  assert.deepEqual(bad.missing_checks,['build','form']);
  const ready=client.prepare(review).args;
  assert.ok(ready.checks[0].evidence.includes(refs[0]));
  parts.push(tool('Edit','changed'));
  assert.equal((await call('review',ready)).error,'review-stale');
  const newPack=await call('inspect',{view:'evidence'});
  client.observe(newPack,{},'compact');
  assert.equal(client.prepare(review).error,'review-required');
  const changed=await call('inspect',{view:'execution',ref:newPack.evidence.history.at(-1).ref});
  client.observe(changed,{view:'execution'},'compact');
  assert.equal((await call('review',client.prepare(review).args)).error,'review-required');
  parts.push(tool('Bash','# fail 0','npm test'));
  const final=await call('inspect',{view:'evidence'});
  const fresh=reviewSession();
  fresh.observe(final,{},'compact');
  assert.equal((await call('review',fresh.prepare(review).args)).status,'accepted');
});

test('automatic bindings isolate devices and reset after rework',()=>{
  const session=reviewSession();
  const pack={ok:true,task_id:'t',session_id:'s',review_id:'rev1',device:'A',operation_id:'op',
    checks:[{title:'works',id:'one'}],evidence:{refs:{build:'a'}},status:'ready_for_review'};
  session.observe(pack,{},'compact');
  session.observe({...pack,session_id:'s2',device:'B',review_id:'rev2'}, {},'compact');
  const request={task_id:'t',decision:'accepted',checks:[{check:'works',result:'pass',reason:'checked'}]};
  assert.equal(session.prepare(request).error,'read-evidence-first');
  assert.equal(session.prepare({...request,device:'B'}).args.review_id,'rev2');
  session.observe({...pack,review_id:'rev3',evidence:{}},{},'compact');
  assert.equal(session.prepare({...request,device:'A'}).error,'review-required');
});
