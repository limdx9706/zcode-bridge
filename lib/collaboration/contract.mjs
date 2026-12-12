const text=v=>typeof v==='string'&&v.trim().length>0;
const nonempty=v=>text(v)||(Array.isArray(v)&&v.length>0&&v.every(text));
export const taskNames=['submit','inspect','review','list'].map(k=>'zcode_task_'+k);
export const idOk=id=>typeof id==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(id);
export function missing(c){
  if(!c||typeof c!=='object')return ['contract'];
  const gaps=['goal','facts','scope','requirements','tests'].filter(k=>!nonempty(c[k]));
  if(c.risk!==undefined&&!['low','normal','high'].includes(c.risk))gaps.push('risk');
  if(c.risk==='high')for(const k of ['edge_cases','compatibility','blockers'])if(!nonempty(c[k]))gaps.push(k);
  for(const k of ['workspace','branch','head'])if(!text(c.baseline?.[k]))gaps.push('baseline.'+k);
  if(!/^[0-9a-f]{7,64}$/i.test(c.baseline?.head??''))gaps.push('baseline.head');
  if(typeof c.baseline?.dirty!=='boolean'&&!text(c.baseline?.dirty))gaps.push('baseline.dirty');
  if(!Array.isArray(c.checks)||!c.checks.length||c.checks.some(v=>!idOk(v?.id)||!text(v.title))||
    new Set(c.checks.map(v=>v.id)).size!==c.checks.length)gaps.push('checks');
  return [...new Set(gaps)];
}
export function dispatchText(task){
  return [
    'Bridge Spec v1 · '+task.task_id+' / attempt '+task.attempt,
    '请独立完成本单。先核对工作区、分支、基线和已有改动。事实冲突影响范围或设计时停下，说明阻塞和所需信息。',
    JSON.stringify(task.contract,null,2),
    ...(task.feedback?['本轮针对以下缺口修正并逐项报告。',JSON.stringify(task.feedback)]:[]),
    '按范围实现、自测、修复、分阶段提交。检查每个验收场景、异常与兼容性，审查实际 diff，保留用户已有修改。',
    '提交后每个 tests 命令各跑一次前台验证，严格使用以下格式，把 TEST 换成原命令。git rev-parse HEAD && git diff --stat '+task.contract.baseline.head+' HEAD && TEST。每个命令单独执行，保留完整输出。保留原始结果与退出码。交付时给出每项编号、提交、命令、结果与日志位置，列出偏离、跳过和未验证事项。由主 Agent 独立决定是否验收。',
  ].join('\n');
}
