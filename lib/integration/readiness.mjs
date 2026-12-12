import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {readMcpEntry} from '../mcp-config.mjs';
import {home} from '../auth.mjs';
import {waitMaxBudgetMs} from '../execution-wait.mjs';

// Only a subsequent request echoing a completed probe proves receipt by the host.
export function readiness(info={},version,transport,{root=home(),homeDir,env=process.env}={}) {
  const name=String(info.name??'').toLowerCase();
  const client=['codex','claude','gemini','opencode','cursor'].find(s=>name.includes(s));
  const key=({claude:'claude-code',gemini:'gemini-cli'})[client]??client;
  const entry=key?readMcpEntry({client:key,homeDir}).entry:null;
  const raw=env.ZCODE_CLIENT_TIMEOUT_MS??(key==='codex'?entry?.tool_timeout_sec*1000:
    key==='opencode'?entry?.timeout?.execution:entry?.timeout);
  const configured=Number.isSafeInteger(Number(raw))&&Number(raw)>0?Number(raw):0;
  const max=waitMaxBudgetMs();
  const digest=createHash('sha256').update(JSON.stringify([info,version,transport,entry,configured,max,env.ZCODE_CONFIG_REV])).digest('hex');
  const file=path.join(root,'probe-'+digest+'.json');
  function read(){
    try{return JSON.parse(fs.readFileSync(file,'utf8'))}catch{return {}}
  }
  function save(record){
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    const tmp=file+'.'+randomUUID();
    fs.writeFileSync(tmp,JSON.stringify(record),{mode:0o600});
    fs.renameSync(tmp,file);
  }
  function report(){
    const {verified_ms=0,verified_at}=read();
    const status=verified_ms>=max?'verified':configured>=max+60000?'configured':configured?'limited':'unknown';
    return {client:key??'custom',status,configured_ms:configured||null,verified_ms,verified_at,
      target_ms:max,ready:['verified','configured'].includes(status),
      guidance:'Identify the active host, version and config scope. Check local help, official docs, source and issues. Configure tool and idle deadlines >= target + 60000 ms, reload and probe. For custom hosts set ZCODE_CLIENT_TIMEOUT_MS to the actual limit and ZCODE_CONFIG_REV on changes. Investigate async wake before reporting limits. Explicit wait=false allows background dispatch.'};
  }
  async function probe({timeout_ms=0,ref},signal){
    if(ref){
      const state=read();
      if(state.pending?.ref!==ref)return {ok:false,error:'invalid-probe'};
      save({verified_ms:Math.max(state.verified_ms||0,state.pending.ms),verified_at:Date.now()});
    }
    if(!Number.isSafeInteger(timeout_ms)||timeout_ms<0||timeout_ms>max)return {ok:false,error:'invalid-duration'};
    if(!timeout_ms)return {ok:true,...report()};
    await delay(timeout_ms,null,{signal});
    const pending={ref:randomUUID(),ms:timeout_ms};
    save({...read(),pending});
    return {ok:true,...report(),...pending,next_action:'Confirm receipt with inspect(view=probe, ref)'};
  }
  return {report,probe};
}
