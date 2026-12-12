import test from 'node:test';
import assert from 'node:assert/strict';
import {workflow} from '../mcp/workflow.mjs';

test('one submit waits and delivers evidence, optional background, recovery never sends',async()=>{
  const names=[];
  const bridge={async call(name,args){
    names.push(name);
    if(name==='zcode_task_submit')return {ok:true,task_id:'a',operation_id:'op_x'};
    if(name==='zcode_wait')return {ok:true,status:'completed'};
    if(args.view==='evidence')return {ok:true,review_id:'rev',evidence:{counts:{bash:1}}};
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
    if(args.view==='evidence')return {ok:true,review_id:'rev'};
    return {ok:true,task_id:'bg',status:'running',operation_id:'op_x'};
  }};
  const receipt=await workflow(bridge,'zcode_task_submit',{wait:false},{ready:false});
  assert.equal(receipt.status,'running');
  assert.ok(!calls.includes('evidence'));
  finish();
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(calls,['zcode_task_submit','contract','zcode_wait','evidence']);
});
