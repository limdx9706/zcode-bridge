import test from 'node:test';
import assert from 'node:assert/strict';
import {workflow, completeEvidence, translateReview, hold, timing} from '../mcp/workflow.mjs';
import {logPath as logPathOf} from '../mcp/test-reports.mjs';
import {runsHere} from '../mcp/increment.mjs';
import {waitMaxBudgetMs} from '../lib/execution-wait.mjs';
import os from 'node:os';
// The device this process runs on, as the hub lists it.
const localDevices=()=>({ok:true,devices:[{device_ref:'dev-local',display_name:os.hostname(),is_default:true}]});
const remoteDevices=()=>({ok:true,devices:[{device_ref:'dev-remote',display_name:'DESKTOP-REMOTE',is_default:true}]});

test('one submit waits and delivers evidence, optional background, recovery never sends',async()=>{
  const names=[];
  const bridge={async call(name,args){
    if(name==='zcode_list_devices')return remoteDevices();
    names.push(name);
    if(name==='zcode_task_submit')return {ok:true,task_id:'a',operation_id:'op_x'};
    if(name==='zcode_wait')return {ok:true,status:'completed'};
    if(args.view==='evidence')return {ok:true,task_id:'a',review_id:'rev',status:'ready_for_review',evidence:{counts:{bash:1},missing:[],refs:{},failed:{}}};
    throw Error('unexpected');
  }};
  const submit=args=>workflow(bridge,'zcode_task_submit',args,{ready:true});
  assert.equal((await workflow(bridge,'zcode_task_submit',{},{ready:false})).error,'setup-required');
  assert.equal((await submit({})).review_id,'rev');
  assert.deepEqual(names,['zcode_task_submit','zcode_wait','zcode_task_inspect']);
  names.length=0;
  assert.equal((await submit({wait:false})).operation_id,'op_x');
  assert.deepEqual(names,['zcode_task_submit']);
  await workflow(bridge,'zcode_task_inspect',{view:'wait',operation_id:'op_x'},{});
  assert.deepEqual(names,['zcode_task_submit','zcode_wait']);
});

test('direct background delivery collects evidence after returning the receipt',async()=>{
  const calls=[];
  let finish;
  const gate=new Promise(resolve=>{finish=resolve});
  const bridge={selectedTransport:()=> 'direct',async call(name,args){
    calls.push(args.view??name);
    if(name==='zcode_wait'){await gate;return {ok:true,status:'completed'}}
    if(args.view==='evidence')return {ok:true,task_id:'bg',review_id:'rev',status:'ready_for_review',evidence:{missing:[],refs:{},failed:{}}};
    return {ok:true,task_id:'bg',status:'running',operation_id:'op_x'};
  }};
  const receipt=await workflow(bridge,'zcode_task_submit',{wait:false},{ready:false});
  assert.equal(receipt.status,'running');
  assert.ok(!calls.includes('evidence'));
  finish();
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(calls,['zcode_task_submit','contract','zcode_wait','evidence']);
});

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
test('local increments separate existing edits and include source after large documentation',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'changes-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const write=(f,s)=>fs.writeFileSync(path.join(cwd,f),s);
  git('init','-q');
  git('config','user.email','fixture@example.org');
  git('config','user.name','Test');
  write('query.sql','a');write('existing','1');
  git('add','.');git('commit','-qm','start');
  const baseline={workspace:cwd,head:git('rev-parse','HEAD')};
  write('existing','mine');
  const bridge={async call(name){
    if(name==='zcode_wait')return {ok:true,status:'completed'};
    if(name==='zcode_list_devices')return localDevices();
    if(name==='zcode_task_inspect')return {ok:true,evidence:{}};
    write('a.md','a'.repeat(9000));write('query.sql',name.repeat(140));
    git('add','a.md','query.sql');git('commit','-qm',name);
    return {task_id:'t',session_id:'sess_local',device:'dev-local',ok:true,operation_id:name};
  }};
  const run=async(name,args)=>(await workflow(bridge,'zcode_task_'+name,{task_id:'t',...args},{ready:true})).evidence.increment;
  const first=await run('submit',{contract:{baseline}});
  assert.deepEqual(first.preexisting,['existing']);
  assert.equal(first.previews[0].file,'query.sql');
  const second=await run('review',{rework:true});
  assert.equal(second.from,first.to);
  assert.deepEqual(second.files,['query.sql']);
  assert.deepEqual(first.review.files,['a.md','query.sql']);
  assert.deepEqual(second.review.files,['query.sql']);
  assert.equal(second.previews[0].text.length,1200);
});

test('review waits on the correction and identifies repository unavailable to MCP',async()=>{
  const calls=[];
  const bridge={async call(name,args){
    if(name==='zcode_list_devices')return remoteDevices();
    calls.push(name);
    if(name==='zcode_task_review')return {task_id:'t',ok:true,operation_id:'retry'};
    if(name==='zcode_wait')return {status:'completed',ok:true};
    return {ok:true,task_id:'t',review_id:'rev2',status:'ready_for_review',evidence:{edited_paths:['src/x.js'],missing:[],refs:{},failed:{}}};
  }};
  const r=await workflow(bridge,'zcode_task_review',{task_id:'t',decision:'changes_requested',rework:true},{ready:true});
  assert.deepEqual(calls,['zcode_task_review','zcode_wait','zcode_task_inspect']);
  assert.equal(r.review_id,'rev2');
  assert.equal(r.evidence.increment.status,'inspect_repository');
  assert.deepEqual(r.evidence.edited_paths,['src/x.js']);
});

test('a redirected test is read from its log, a later source edit makes it stale, a failure stays a failure',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'logs-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org',...args],{cwd,encoding:'utf8'}).trim();
  const write=(f,s)=>fs.writeFileSync(path.join(cwd,f),s);
  const log=path.join(cwd,'full.log'), command='mvn -o test > '+log+' 2>&1';
  git('init','-q');
  write('service.js','old');
  git('add','.');git('commit','-qm','start');
  const baseline={workspace:cwd,head:git('rev-parse','HEAD')};
  const started=Date.now()-3600000;
  const pack=()=>({ok:true,task_id:'t',session_id:'sess_local',operation_id:'op',status:'evidence_incomplete',attempted_at:started,
    evidence:{missing:['test:'+command],refs:{},failed:{}}});
  const bridge={async call(name,args){
    if(name==='zcode_list_devices')return localDevices();
    if(name==='zcode_task_submit')return {ok:true,task_id:'t',session_id:'sess_local',device:'dev-local',operation_id:'op',status:'running'};
    if(name==='zcode_wait')return {ok:true,status:'completed'};
    // The test wrote its log, then the implementer changed the source.
    fs.writeFileSync(log,'[INFO] Tests run: 94, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS\n');
    write('service.js','new');
    git('add','service.js');git('commit','-qm','work');
    const laterEdit=new Date(Date.now()+5000);
    fs.utimesSync(path.join(cwd,'service.js'),laterEdit,laterEdit);
    return pack();
  }};
  const first=await workflow(bridge,'zcode_task_submit',{task_id:'t',contract:{baseline}},{ready:true});
  assert.deepEqual(first.evidence.increment.files,['service.js','full.log']);
  assert.equal(first.evidence.test_reports[0].stale,true);
  assert.deepEqual(first.evidence.missing,['test:'+command]);
  // A newer log describes the current source.
  const later=new Date(Date.now()+60000);
  fs.utimesSync(log,later,later);
  const fresh=await completeEvidence(bridge,pack(),{operation_id:'op'});
  assert.equal(fresh.status,'ready_for_review');
  assert.deepEqual(fresh.evidence.missing,[]);
  const ref=fresh.evidence.refs[command];
  assert.match(ref,/^log_/);
  assert.deepEqual(fresh.evidence.test_reports[0].summary.slice(-1),['[INFO] BUILD SUCCESS']);
  const sent=translateReview(bridge,{task_id:'t',checks:[{id:'A01',result:'pass',reason:'read the diff',evidence:[ref]}]});
  assert.deepEqual(sent.checks[0].evidence,['reviewer:0']);
  assert.equal(sent.reviewer_tests[0].command,command);
  assert.equal(sent.reviewer_tests[0].revision,first.evidence.increment.to);
  assert.match(sent.reviewer_tests[0].summary,/Failures: 0/);
  // The same test failing in a newer log is reported as failed.
  fs.writeFileSync(log,'[ERROR] Tests run: 94, Failures: 1, Errors: 0, Skipped: 0\n[INFO] BUILD FAILURE\n');
  const failedAt=new Date(later.getTime()+1000);
  fs.utimesSync(log,failedAt,failedAt);
  const broken=await completeEvidence(bridge,pack(),{operation_id:'op'});
  assert.equal(broken.evidence.failed[command].startsWith('log_'),true);
  assert.deepEqual(broken.evidence.missing,[]);
  assert.equal(logPathOf(command),log);
});

test('runsHere knows a device by the names its own host gave it',async()=>{
  const host=os.hostname();
  const hub=devices=>({selectedTransport:()=>'hub',async call(){return {ok:true,devices}}});
  const renamed={device_ref:'dev-mac',alias:'MacBook',display_name:'MacBook',name_source:'alias',saved_link_name:host,is_default:true};
  const remote={device_ref:'dev-win',display_name:'DESKTOP-WIN',connections:[{device_sid:'sid-win-2'}]};
  const relay={device_ref:'dev-relay',original_name:host.replace(/\.local$/,''),display_name:'DESKTOP-RELAY'};
  // An alias is chosen by the account owner, even when it spells this host.
  const forged={device_ref:'dev-copy',alias:host,display_name:host,name_source:'alias'};
  const three=hub([renamed,remote,relay,forged]);
  assert.equal(await runsHere(three,'dev-mac'),true);
  assert.equal(await runsHere(three,'dev-relay'),true);
  assert.equal(await runsHere(three,undefined),true);
  assert.equal(await runsHere(three,'dev-win'),false);
  assert.equal(await runsHere(three,'sid-win-2'),false);
  assert.equal(await runsHere(three,'dev-copy'),false);
  // A device that is not listed never falls back to the default one.
  assert.equal(await runsHere(three,'dev-other'),false);
  // Two default devices leave a call without a device without one target.
  assert.equal(await runsHere(hub([renamed,{...remote,is_default:true}]),undefined),false);
  assert.equal(await runsHere({selectedTransport:()=>'direct'},undefined),true);
  assert.equal(await runsHere({selectedTransport:()=>'direct',async call(){return {devices:[remote]}}},'dev-win'),false);
});

test('two sessions that reuse a task id keep their own increments, a remote device reads no local repository',async t=>{
  const repo=async name=>{
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'iso-'));
    const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org',...args],{cwd,encoding:'utf8'}).trim();
    git('init','-q');fs.writeFileSync(path.join(cwd,'start'),'1');git('add','.');git('commit','-qm','start');
    return {cwd,git,baseline:{workspace:cwd,head:git('rev-parse','HEAD')}};
  };
  const one=await repo(),two=await repo();
  t.after(()=>{for(const r of [one,two])fs.rmSync(r.cwd,{recursive:true,force:true})});
  // The hub keeps one task per session. Its evidence names the session.
  const make=devices=>{
    const reviews=new Map(),packs=new Map();let active;
    return {reviews,bridge:{async call(name,args){
      if(name==='zcode_list_devices')return devices();
      if(name==='zcode_task_submit'||name==='zcode_task_review'){
        const session=args.session_id??[...reviews].find(([,review])=>review===args.review_id)?.[0];
        const r=session==='sess_one'?one:session==='sess_two'?two:one;
        const attempt=[...packs.keys()].filter(op=>op.startsWith('op_'+session)).length+1;
        const file=session+'-'+attempt;
        fs.writeFileSync(path.join(r.cwd,file),'x');r.git('add','.');r.git('commit','-qm',file);
        const operation_id='op_'+file;active={session,operation_id};packs.set(operation_id,'rev_'+file);reviews.set(session,'rev_'+file);
        return {ok:true,task_id:'t',session_id:session,device:args.device,operation_id,status:'running'};
      }
      if(name==='zcode_wait')return {ok:true,status:'completed'};
      return {ok:true,task_id:'t',...active,command_id:'cmd',status:'ready_for_review',review_id:packs.get(active.operation_id),
        attempted_at:Date.now(),evidence:{missing:[],refs:{},failed:{}}};
    }}};
  };
  const {reviews,bridge}=make(localDevices);
  const submit=(args,device)=>workflow(bridge,'zcode_task_submit',{task_id:'t',device,...args},{ready:true});
  const first=await submit({session_id:'sess_one',contract:{baseline:one.baseline}},'dev-local');
  assert.deepEqual(first.evidence.increment.files,['sess_one-1']);
  assert.equal(first.evidence.increment.to,one.git('rev-parse','HEAD'));
  const second=await submit({session_id:'sess_two',contract:{baseline:two.baseline}},'dev-local');
  assert.deepEqual(second.evidence.increment.files,['sess_two-1']);
  assert.equal(second.evidence.increment.to,two.git('rev-parse','HEAD'));
  // A correction starts from the increment its own review looked at.
  const fix=await workflow(bridge,'zcode_task_review',{task_id:'t',device:'dev-local',review_id:reviews.get('sess_two'),
    decision:'changes_requested',rework:true,fix:{requirements:['again']}},{ready:true});
  assert.equal(fix.evidence.increment.from,second.evidence.increment.to);
  assert.deepEqual(fix.evidence.increment.files,['sess_two-2']);
  // The path exists here and the head matches, and the task still ran elsewhere.
  const remote=make(()=>({ok:true,devices:[{device_ref:'dev-remote',display_name:'DESKTOP-REMOTE',is_default:true}]}));
  const elsewhere=await workflow(remote.bridge,'zcode_task_submit',{task_id:'t',session_id:'sess_three',device:'dev-remote',
    contract:{baseline:one.baseline}},{ready:true});
  assert.deepEqual(elsewhere.evidence.increment,{source:'local-git',status:'inspect_repository'});
});

test('a wait that ran out of budget is resumed with the whole budget on a host configured for it',async()=>{
  const budgets=[];let done=false;
  const bridge={async call(name,args){
    if(name==='zcode_wait'){budgets.push(args.timeout_ms);return done?{ok:true,status:'completed'}:{ok:true,status:'working',wait_timed_out:true}}
    if(args.view==='contract')return {ok:true,task_id:'t',status:'running',operation_id:'op'};
    if(args.view==='evidence')return {ok:true,task_id:'t',review_id:'rev',status:'ready_for_review',evidence:{missing:[],refs:{},failed:{}}};
    throw Error('unexpected '+name);
  }};
  const ready={ready:true};
  const first=await workflow(bridge,'zcode_task_inspect',{view:'wait',task_id:'t',timeout_ms:3000},ready);
  assert.equal(first.status,'working');
  assert.ok(budgets[0]>2900&&budgets[0]<=3000);
  done=true;
  const second=await workflow(bridge,'zcode_task_inspect',{view:'wait',task_id:'t',timeout_ms:3000},ready);
  assert.equal(second.review_id,'rev');
  assert.deepEqual(budgets.slice(1),[waitMaxBudgetMs()]);
  const limited={async call(name,args){
    if(name==='zcode_wait'){budgets.push(args.timeout_ms);return {ok:true,status:'working',wait_timed_out:true}}
    throw Error('unexpected '+name);
  }};
  // A host that is not configured for it keeps the budget the caller names.
  await hold(limited,{operation_id:'x',timeout_ms:3000},{ready:false});
  await hold(limited,{operation_id:'x',timeout_ms:3000},{ready:false});
  assert.deepEqual(budgets.slice(-2),[3000,3000]);
  // zcode_wait alone: the first wait on a configured host uses the whole budget.
  await hold(limited,{operation_id:'y'},ready);
  assert.equal(budgets.at(-1),waitMaxBudgetMs());
});

test('a task the wait engine stopped following is rebuilt from the session, and its resume keeps waiting while the desktop is busy',async()=>{
  const calls=[];let busy=1;
  const bridge={async call(name,args){
    calls.push(args.view??name);
    if(name==='zcode_wait')return {ok:true,status:'completed',timeout:args.timeout_ms};
    if(args.view==='contract')return {ok:true,task_id:'lost',operation_id:'op_lost',status:'tracking_lost'};
    if(args.view==='evidence')return busy-->0
      ?{ok:false,error:'tracking-lost',reason:'active-or-pending',next_action:'resume_wait'}
      :{ok:true,task_id:'lost',operation_id:'op_lost',review_id:'rev9',status:'ready_for_review',evidence:{missing:[],refs:{},failed:{}}};
  }};
  timing.lostPollMs=20;
  try{
    const out=await workflow(bridge,'zcode_task_inspect',{view:'wait',task_id:'lost'},{ready:true});
    assert.deepEqual(calls,['contract','evidence','evidence']);
    assert.equal(out.status,'completed');
    assert.equal(out.review_id,'rev9');
    assert.equal(out.verdict_source,'task-history');
    busy=Infinity;
    const cut=await workflow(bridge,'zcode_task_inspect',{view:'wait',task_id:'lost',timeout_ms:400},{ready:true});
    assert.equal(cut.ok,false);
    assert.equal(cut.reason,'active-or-pending');
    assert.equal(cut.wait_timed_out,true);
    assert.equal(cut.next_action,'resume_wait');
    const again=await hold(bridge,{operation_id:'op_lost',timeout_ms:1000},{ready:true});
    assert.ok(again.timeout>1000,'the next wait on this operation uses the whole budget');
  }finally{timing.lostPollMs=10_000;}
});

test('a wait that lost its boundary returns the evidence rebuilt from the session, or the reason it could not be',async()=>{
  const run=async pack=>{
    const calls=[];
    const bridge={async call(name,args){
      calls.push(args.view??name);
      if(name==='zcode_task_submit')return {ok:true,task_id:'l2',operation_id:'op_l2'};
      if(name==='zcode_wait')return {ok:true,status:'unknown',unknown_reason:'boundary-scrolled-out',message:'lost'};
      return pack;
    }};
    const out=await workflow(bridge,'zcode_task_submit',{task_id:'l2',contract:{}},{ready:true});
    assert.deepEqual(calls,['zcode_list_devices','zcode_task_submit','zcode_wait','evidence']);
    return out;
  };
  const recovered=await run({ok:true,task_id:'l2',operation_id:'op_l2',review_id:'rev10',recovered_from:'boundary-scrolled-out',
    status:'evidence_incomplete',evidence:{missing:['test:npm test'],refs:{},failed:{}}});
  assert.equal(recovered.status,'completed');
  assert.equal(recovered.message,undefined);
  assert.equal(recovered.unknown_reason,undefined);
  assert.equal(recovered.recovered_from,'boundary-scrolled-out');
  assert.equal(recovered.review_id,'rev10');
  assert.equal(recovered.next_action,'collect_evidence');
  const unresolved=await run({ok:false,error:'tracking-lost',task_id:'l2',operation_id:'op_l2',status:'tracking_lost',
    reason:'later-input',next_action:'inspect_history'});
  assert.equal(unresolved.ok,false);
  assert.equal(unresolved.reason,'later-input');
  assert.equal(unresolved.unknown_reason,'boundary-scrolled-out');
  assert.equal(unresolved.next_action,'inspect_history');
});
