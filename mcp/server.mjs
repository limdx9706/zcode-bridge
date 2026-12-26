#!/usr/bin/env node
// 标准 stdio MCP 外壳。业务经统一桥接入口；帮助/导入不启动 stdin 监听。
// 0.7.0：SEP-2663 原生 Tasks（io.modelcontextprotocol/tasks）协商与 tasks/* 方法（见 mcp/tasks-2663.mjs）——
// 仅 modern era 协议日期 + 客户端声明扩展时启用；未协商客户端零变化（tools/call 照常内联返回）。
import {reviewSession} from './review-session.mjs';
import {workflow, completeEvidence, hold} from './workflow.mjs';
import {readiness} from '../lib/integration/readiness.mjs';
import { createReceipts,nextAction } from '../lib/presentation/receipts.mjs';
import { historyPage } from '../lib/presentation/history.mjs';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { createBridge, validateTool } from '../lib/bridge.mjs';
import {profileTools,instructions} from './profiles.mjs';
import { inspection, submission } from '../lib/collaboration/tools.mjs';
import { missing } from '../lib/collaboration/contract.mjs';
import { negotiateTasks, serverCapability, missingCapabilityError, createTasksAdapter,
  TASKS_EXTENSION_ID } from './tasks-2663.mjs';

// modern era 协议日期（SEP-2663 tasks 扩展所在；参照固定源码 fastmcp 789e5b88
// fastmcp_tasks/extension.py:79 _TASK_METHOD_VERSIONS = MODERN_PROTOCOL_VERSIONS）。
// 旧日期继续支持且不宣告扩展——tools/call 一律普通返回，tasks/* 一律 method-not-found。
// 2025-11-25 起 serverInfo 可带离线图标；更早的协议日期握手内容不变。按协商结果的日期判断。
const SUPPORTED = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const ICON_SIZES = ['64x64'];
const ICON_PROTOCOLS = ['2026-07-28', '2025-11-25'];
let iconSource = null;
/** 随包 64x64 PNG 的 data URI（assets/zcode-bridge-logo.png 经 sips 等比缩小），首次用到才读盘。 */
export function serverIcons() {
  iconSource ??= `data:image/png;base64,${fs.readFileSync(new URL('./zcode-bridge-icon-64.png', import.meta.url)).toString('base64')}`;
  return [{ src: iconSource, mimeType: 'image/png', sizes: ICON_SIZES }];
}
const rpcError = (id, code, message, data = undefined) => ({
  jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) },
});

export function createRpcHandler(bridge, { emitNotification = () => {}, profile='collaboration',policy='strict', detailDefault = ['collaboration','minimal'].includes(profile)?'compact':'standard', receipts = createReceipts() } = {}) {
  const reviews = reviewSession();
  const tools=profileTools(profile);
  if(!['strict','guided','off'].includes(policy))throw Error('invalid policy');
  let host={};
  const probes=new Map();
  const check=()=>readiness(host,'0.18.8',bridge.selectedTransport?.());
  let tasksNegotiated = false;
  let tasksAdapter = null;
  const ensureAdapter = () => (tasksAdapter ??= createTasksAdapter({
    // direct=本地引擎（bridge.waitEngine）；hub=经 operationStatus 读句柄快照（句柄登记在 hub 侧）
    engine: bridge.waitEngine,
    getEntry: bridge.operationStatus?.bind(bridge),
    call: (name, args) => bridge.call(name, args),
    // P3：hub 传输的推进由 hub 侧后台 sweeper 承担（ZCODE_WAIT_SWEEP_MS，终态落盘），本进程只推通知；
    // direct 没有 hub sweeper，仍由这里对 working 任务做 2.5s 等待分片（fire-and-forget；取消等待
    // 不影响底层执行）。无 selectedTransport 的桩（测试）按 direct 处理。
    driveChunk: (bridge.selectedTransport?.() ?? 'direct') === 'direct'
      ? taskId => bridge.call('zcode_wait', { operation_id: taskId, timeout_ms: 2500 })
      : null,
    emitNotification,
  }));
  return async message => {
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' ||
        typeof message.method !== 'string' || message.id !== undefined && message.id !== null &&
        !['string', 'number'].includes(typeof message.id)) return rpcError(null, -32600, 'Invalid Request');
    if(message.method==='notifications/cancelled')probes.get(message.params?.requestId)?.abort();
    if (message.id === undefined) return null;
    const { id, method, params } = message;
    let result;
    if (method === 'initialize') {
      host=params?.clientInfo??{};
      result = { protocolVersion: SUPPORTED.includes(params?.protocolVersion) ? params.protocolVersion : SUPPORTED[0],
        capabilities: { tools: {} }, serverInfo: { name: 'zcode-bridge', version: '0.18.8' },
        // 跨工具工作流（send→wait→不轮询）。Codex 会注入到每个工具的 description；其他客户端按协议读取。
        instructions: instructions(profile) };
      if (ICON_PROTOCOLS.includes(result.protocolVersion)) result.serverInfo.icons = serverIcons();
      // W07 协商（extension.py:282-296 同语义）：仅 modern era + 客户端在 capabilities.extensions
      // 声明扩展才启用；pre-2026 握手忽略扩展。服务端以 optional 模式宣告——
      // 未逐请求 _meta opt-in 的 tools/call 照常内联返回（老客户端零变化）。
      tasksNegotiated = tools.some(t=>t.name==='zcode_task_submit') && negotiateTasks({ protocolVersion: params?.protocolVersion, clientCapabilities: params?.capabilities });
      if (tasksNegotiated) result.capabilities = { tools: {}, ...serverCapability() };
    }
    else if (method === 'ping') result = {};
    else if (method === 'tools/list') result = { tools };
    else if (method === 'resources/list') result = { resources: [] };
    else if (method === 'resources/templates/list') result = { resourceTemplates: [] };
    else if (method === 'prompts/list') result = { prompts: [] };
    else if (method === 'tasks/get' || method === 'tasks/cancel' || method === 'tasks/update') {
      // 逐请求 _meta 必须声明扩展（extension.py:180-197 的 MUST），否则 -32021 + requiredCapabilities
      if (!tasksNegotiated || params?._meta?.[TASKS_EXTENSION_ID] === undefined) {
        const missing = missingCapabilityError();
        return rpcError(id, missing.code, missing.message, missing.data);
      }
      const adapter = ensureAdapter();
      if (method === 'tasks/get') {
        const outcome = await adapter.handleGet(params);
        return outcome.error ? rpcError(id, outcome.error.code, outcome.error.message) : { jsonrpc: '2.0', id, result: outcome };
      }
      if (method === 'tasks/cancel') {
        const outcome = adapter.handleCancel(params);
        return outcome.error ? rpcError(id, outcome.error.code, outcome.error.message) : { jsonrpc: '2.0', id, result: outcome };
      }
      // tasks/update：本服务无服务端输入循环——作答走 zcode_resolve_interaction 后重新 tasks/get
      const outcome = adapter.handleUpdate(params);
      return rpcError(id, outcome.error.code, outcome.error.message);
    }
    else if (method === 'tools/call') {
      if(params?.arguments===null||Array.isArray(params?.arguments)||typeof (params?.arguments??{})!=='object') return rpcError(id,-32602,'invalid arguments');
      const tool = tools.find(item => item.name === params?.name);
      if (!tool) return rpcError(id, -32602, 'Tool unavailable in this profile');
      let { detail = detailDefault, ...args } = params.arguments ?? {};
      let name = params.name;
      const schema = tool.inputSchema;
      if (name === 'zcode_task_submit' || name === 'zcode_task_review') {
        const unknown = Object.keys(args).filter(key => !Object.hasOwn(schema.properties, key));
        if (unknown.length) return rpcError(id, -32602, 'Unexpected ' + unknown.join(', ') + '. Fields: ' + Object.keys(schema.properties).join(', '));
      }
      if (name === 'zcode_task_submit') {
        args = submission(args, policy);
        const gaps = missing(args.contract);
        if (gaps.length) return rpcError(id, -32602, 'Check ' + gaps.map(field => field.replace(/^baseline\./, '')).join(', '));
      }
      if (name === 'zcode_task_inspect') {
        if (!schema.properties.view.enum.includes(args.view))
          return rpcError(id, -32602, 'Available views: ' + schema.properties.view.enum.join(', '));
        try { ({ name, args } = inspection(args)); }
        catch (error) { return rpcError(id, -32602, error.message); }
        if (args.view === 'list' && detail === 'compact') args.limit ??= 5;
      }
      if(name==='zcode_task_inspect'&&args.view==='probe'){
        const controller=new AbortController();
        probes.set(id,controller);
        try{
          const data=await check().probe(args,controller.signal);
          return {jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data,isError:!data.ok}};
        }catch(e){return rpcError(id,-32603,e.message)}finally{probes.delete(id)}
      }
      const selectors={};
      if(name==='zcode_read_session'){
        for(const k of ['message_id','cursor','fields','tool_call_id']) if(k in args){ selectors[k]=args[k];delete args[k]; }
      }
      try {
        if(!['compact','standard','full'].includes(detail)||selectors.fields!==undefined&&(!Array.isArray(selectors.fields)||selectors.fields.some(k=>typeof k!=='string'))) throw Error('invalid projection');
        validateTool(name,args);
      }
      catch (error) { return rpcError(id, -32602, error.message); }
      // W07 optional 任务形态：协商完成 + 逐请求 _meta opt-in + 可任务工具（zcode_task_submit）→
      // 创建任务并返回扁平 CreateTaskResult（resultType:'task'）；否则普通内联返回。
      if (tasksNegotiated && params?.name === 'zcode_task_submit' && params?._meta?.[TASKS_EXTENSION_ID] !== undefined) {
        try {
          const adapter = ensureAdapter();
          const created = await adapter.create({ args, meta: params?._meta });
          if (created.tasked) return { jsonrpc: '2.0', id, result: created.createResult };
          // 投递失败（受理未确认）：按普通工具错误返回（isError），不创建任务、不自动重发
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(created.receipt, null, 1) }], isError: true } };
        } catch (error) {
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(error?.message || error) }], isError: true } };
        }
      }
      try {
        if(name==='zcode_read_session'&&detail==='full')args.full=true;
        if(name==='zcode_task_review'){
          const prepared=reviews.prepare(args);
          if(prepared.error)return {jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:JSON.stringify({ok:false,...prepared})}]}};
          args=prepared.args;
        }
        const paged = Object.keys(selectors).length>0;
        let raw=name==='zcode_task_inspect'&&args.view==='recall'?receipts.recall(args.ref,args.offset,args.limit):
          name==='zcode_task_inspect'&&args.view==='metrics'?{ok:true,metrics:receipts.metrics()}:
          name==='zcode_task_submit'||(name==='zcode_task_review'&&args.decision==='rework')||(name==='zcode_task_inspect'&&args.view==='wait')?
          await workflow(bridge,name,args,check().report()):
          name==='zcode_wait'?await hold(bridge,args,check().report()):
          await bridge.call(name,paged?{...args,limit:200,full:!!(args.full||selectors.tool_call_id||detail==='full')}:args);
        if(name==='zcode_task_inspect'&&args.view==='evidence'&&raw?.ok&&raw.task_id)
          raw=await completeEvidence(bridge,raw,args);
        if(name==='zcode_status')raw={...raw,readiness:check().report(),version:'0.18.8',profile,policy,transport:bridge.selectedTransport?.()??raw.transport,tasksNegotiated};
        if(paged)raw=historyPage(raw,{...selectors,limit:args.limit});
        raw=reviews.observe(raw,args,detail);
        const action=nextAction(raw);
        const outcome=receipts.project(name,action?{...raw,next_action:action}:raw,detail);
        // 等待类回执带 structuredContent（2025-06-18 起协议字段；旧版本客户端忽略未知字段不受影响），
        // content 保留完整 JSON 文本保证旧客户端可读
        const { structured, ...rest } = outcome ?? {};
        result = { content: [{ type: 'text', text: JSON.stringify(rest) }],
          ...(outcome.ok === false ? { isError: true } : {}),
          ...(structured === true ? { structuredContent: rest } : {}) };
      } catch (error) { result = { content: [{ type: 'text', text: String(error?.message || error) }], isError: true }; }
    } else return rpcError(id, -32601, `Method not found: ${method}`);
    return { jsonrpc: '2.0', id, result };
  };
}

export function startMcpServer({ profile,policy,bridge = createBridge(), input = process.stdin, output = process.stdout, maxLine = 1024 * 1024 } = {}) {
  const write = message => { if (message && !closed) output.write(`${JSON.stringify(message)}\n`); };
  // （W08）通知通道：tasks 终态的 notifications/progress 经同一 stdout 写出；
  // 客户端是否消费通知由各 harness 自行决定（见 README「原生 Tasks」的限制声明）。
  const handle = createRpcHandler(bridge, { profile,policy,emitNotification: write });
  let buffer = '';
  let oversized = false;
  let closed = false;
  const line = text => {
    if (!text.trim()) return;
    let message;
    try { message = JSON.parse(text); } catch { write(rpcError(null, -32700, 'Parse error')); return; }
    void handle(message).then(write, () => write(rpcError(message?.id ?? null, -32603, 'Internal error')));
  };
  input.setEncoding('utf8');
  input.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const text = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (oversized || text.length > maxLine) {
        if (!oversized) write(rpcError(null, -32600, 'Request too large'));
        oversized = false;
      } else line(text);
    }
    if (buffer.length > maxLine) {
      if (!oversized) write(rpcError(null, -32600, 'Request too large'));
      oversized = true;
      buffer = '';
    }
  });
  const close = () => { if (!closed) { closed = true; buffer = ''; bridge.close(); } };
  input.once('end', close);
  input.once('error', close);
  output.once('error', close);
  return { close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write('用法：node mcp/server.mjs [--transport auto|direct|hub]\n或 zcode-bridge mcp [--transport auto|direct|hub]\n');
  } else if (args.length && (args.length !== 2 || args[0] !== '--transport' || !['auto', 'direct', 'hub'].includes(args[1]))) {
    process.stderr.write(`${'无效参数；使用 --help 查看用法\n'}`); process.exitCode = 1;
  } else {
    const bridge = createBridge({ transport: args[1] });
    try { bridge.selectedTransport(); startMcpServer({ bridge }); }
    catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
  }
}
