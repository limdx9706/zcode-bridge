// Fetch bounded older pages only for the task whose input rolled off.
export async function taskHistory(environment,task,history) {
  const agent=environment.services?.zcodeAgentService;
  if(!agent?.conversationRowsRangeV4)return history;
  const ids=[task.command_id,task.input_id].filter(Boolean);
  const rows=[];
  let beforeRowId,epoch;
  for(let page=0;page<50;page++){
    const data=await agent.conversationRowsRangeV4({workspacePath:task.workspace,
      sessionId:task.session_id,limit:200,...(beforeRowId==null?{}:{beforeRowId})});
    if(epoch!==undefined&&epoch!==data.atLogEpoch)return history;
    epoch=data.atLogEpoch;
    if(!data.rows?.length||data.rows[0].rowId>=beforeRowId)return history;
    beforeRowId=data.rows[0].rowId;
    rows.unshift(...data.rows);
    const start=rows.findIndex(r=>r.kind==='userInput'&&ids.includes(r.sourceCommandId));
    if(start<0){
      if(!data.hasMore)return history;
      continue;
    }
    const root=rows[start];
    const messages=[{info:{id:String(root.rowId),role:'user',
      metadata:{inputIntent:{sourceCommandId:root.sourceCommandId}}}}];
    for(const row of rows.slice(start+1)){
      if(row.kind==='userInput'&&!row.guided&&row.sourceCommandId){
        messages.push({info:{role:'user',id:String(row.rowId)}});
        break;
      }
      if(row.kind!=='toolCall'||row.turnId!==root.turnId)continue;
      let input=row.input;
      if(!input)try{input=JSON.parse(row.inputText)}catch{input={}}
      messages.push({info:{id:String(row.rowId),role:'assistant',parentID:String(root.rowId)},
        parts:[{type:'tool',tool:row.toolName,callID:row.toolCallId,state:{
          status:row.status==='success'?'completed':row.status,input,
          metadata:row.output?.metadata,
          exitCode:row.output?.exitCode??row.exitCode??row.output?.metadata?.exitCode,
          output:row.output?.text??'',truncated:!!row.output?.truncated}}]});
    }
    return {...history,messages,source:'v4-rows'};
  }
  return history;
}
