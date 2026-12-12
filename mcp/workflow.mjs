import {waitMaxBudgetMs} from '../lib/execution-wait.mjs';

export async function workflow(bridge,name,args,report) {
  const submit=name==='zcode_task_submit';
  const resume=name==='zcode_task_inspect'&&args.view==='wait';
  const {device}=args;
  const call=(tool,data)=>bridge.call(tool,{...data,...(device?{device}:{})});
  const wait=args.wait??process.env.ZCODE_WAIT_DEFAULT!=='false';
  if(submit&&wait&&!report.ready)
    return {ok:false,error:'setup-required',readiness:report,next_action:'configure_host'};
  const budget=args.timeout_ms??waitMaxBudgetMs();
  if(!Number.isSafeInteger(budget)||budget<250||budget>waitMaxBudgetMs()||
     typeof wait!=='boolean'||(args.auto_compact!=null&&typeof args.auto_compact!=='boolean'))
    return {ok:false,error:'invalid-arguments'};
  const deadline=Date.now()+budget;
  let task=args;
  if(submit){
    task=await call(name,{...args,auto_compact:args.auto_compact??(wait&&process.env.ZCODE_AUTO_COMPACT!=='false')});
    if(!task.ok)return task;
    if(!wait){
      // Direct has no remote sweeper. Track only for the life of this bridge.
      if(bridge.selectedTransport?.()==='direct'&&!task.replayed&&(task.operation_id||task.status==='queued')){
        const resumeArgs={view:'wait',task_id:task.task_id,device:task.device??device};
        void workflow(bridge,'zcode_task_inspect',resumeArgs,report).catch(()=>{});
      }
      return task;
    }
  }else if(resume&&args.task_id){
    task=await call(name,{view:'contract',task_id:args.task_id});
    if(!task.ok)return task;
    if(args.operation_id&&args.operation_id!==task.operation_id)return {ok:false,error:'operation-mismatch'};
  }
  while(task.status==='queued'||(task.status==='prepared'&&task.queued_at)){
    if(Date.now()+2000>=deadline)return {...task,wait_timed_out:true,next_action:'resume_wait'};
    await new Promise(resolve=>setTimeout(resolve,2000));
    task=await call('zcode_task_inspect',{view:'contract',task_id:task.task_id});
    if(!task.ok)return task;
  }
  if(!task.operation_id)return {...task,ok:false,error:task.last_error??'operation-unavailable'};
  const {task_id,operation_id}=task;
  const identity={task_id,operation_id};
  const left=deadline-Date.now();
  if(left<250)return {ok:true,...identity,status:'working',wait_timed_out:true};
  let result=['ready_for_review','evidence_incomplete'].includes(task.status)
    ?{ok:true,status:'completed'}:await call('zcode_wait',{operation_id,timeout_ms:left});
  while(result.status==='working'&&result.checkpoint==='background-running'&&deadline-Date.now()>1250){
    await new Promise(resolve=>setTimeout(resolve,1000));
    result=await call('zcode_wait',{operation_id,timeout_ms:Math.max(250,deadline-Date.now())});
  }
  const final={...identity,...result,structured:true};
  if(result.status!=='completed'||!final.task_id)return final;
  try{
    const pack=await bridge.call('zcode_task_inspect',{view:'evidence',task_id:final.task_id,device:task.device??device});
    if(!pack.ok)return {...final,evidence_error:pack.error,next_action:'inspect_evidence'};
    const {result:claim,...rest}=final;
    return {...rest,review_status:pack.status,review_id:pack.review_id,checks:pack.checks,
      compaction:pack.compaction,version:pack.version,evidence:pack.evidence,executor_claim:pack.executor_claim??claim,
      next_action:pack.next_action};
  }catch(e){return {...final,evidence_error:e.message,next_action:'inspect_evidence'}}
}
