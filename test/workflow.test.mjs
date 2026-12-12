import test from 'node:test';
import assert from 'node:assert/strict';
import {workflow, completeEvidence, translateReview} from '../mcp/workflow.mjs';
import {logPath as logPathOf} from '../mcp/test-reports.mjs';

test('one submit waits and delivers evidence, optional background, recovery never sends',async()=>{
  const names=[];
  const bridge={async call(name,args){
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
import os from 'node:os';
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
    if(name==='zcode_task_inspect')return {ok:true,evidence:{}};
    write('a.md','a'.repeat(9000));write('query.sql',name);
    git('add','a.md','query.sql');git('commit','-qm',name);
    return {task_id:'t',ok:true,operation_id:name};
  }};
  const run=async(name,args)=>(await workflow(bridge,'zcode_task_'+name,{task_id:'t',...args},{ready:true})).evidence.increment;
  const first=await run('submit',{contract:{baseline}});
  assert.deepEqual(first.preexisting,['existing']);
  assert.equal(first.previews[0].file,'query.sql');
  const second=await run('review',{rework:true});
  assert.equal(second.from,first.to);
  assert.deepEqual(second.files,['query.sql']);
});

test('review waits on the correction and identifies repository unavailable to MCP',async()=>{
  const calls=[];
  const bridge={async call(name,args){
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
  const pack=()=>({ok:true,task_id:'t',operation_id:'op',status:'evidence_incomplete',attempted_at:started,
    evidence:{missing:['test:'+command],refs:{},failed:{}}});
  const bridge={async call(name,args){
    if(name==='zcode_task_submit')return {ok:true,task_id:'t',operation_id:'op',status:'running'};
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
