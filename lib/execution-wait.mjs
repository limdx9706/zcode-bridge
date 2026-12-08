// 统一执行等待引擎（0.6.0，W01/W03/W04/W05）：direct 与 hub 共用的「本次执行」状态机。
//
// 职责（对应 docs/MCP-WAIT-INTEROP-PLAN-20261208.md 第一阶段）：
//   W01  稳定的本次执行身份：send 受理后注册 {session, workspace, inputId, afterMessageId, mode}，
//        同 session+inputId 幂等（重复注册返回同一句柄——投递一次语义）；wait=0 也可稍后等待；
//        confirmed=false（发送回执未确认，如进程中断）的句柄标 unknown，绝不自动重发。
//   W03  单一完成判据：本轮内轻量摘要读取（full:false、有界 limit）+ inputId 边界 + 静默判据，
//        静默后一次权威分类（readState：无 yolo 副作用）区分 completed / input_required / 仍运行；
//        轮询节奏自适应退避（0.8s 起，×1.7，上限 4s），不占调度独占位（hub 侧读者走后台优先级+合并）。
//        inputId 行迟到时按「边界静默」降级接受（多一轮确认），两套判据只此一份。
//   W04  完成语义：阶段性 completed 文本不算结束——静默样本还要求末条助手消息的工具全部收尾；
//        会话接了新任务时边界切片止于下一条用户行，旧句柄拿旧结果；pending 不被成功覆盖；
//        终态缓存可重复读取，重复等待不重新执行。scope=turn：只对本次输入的执行负责，
//        不冒充原生 Goal 完成。
//   W05  预算分层：调用预算（wait 入参）≤ 结果 TTL < 操作 TTL；过期句柄明确报 operation-expired；
//        结果文本截断到 summaryMaxChars 并声明 truncated；注册表落盘（persist/load 钩子）支持
//        hub 重启后按原句柄续等（重启前未 confirmed 的操作载入为 unknown）。
//
// 等待语义对齐参考实现：单次等待有界、超时后底层执行继续（DesktopCommanderMCP d8a8b119
// src/config.ts:15 / terminal-manager.ts:78 getProcessWaitLimit）；驱动到终态用一个总 deadline
// （fastmcp 789e5b88 fastmcp_tasks/client.py:249 _drive_to_terminal / :444 wait）。
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const OPERATION_ID = /^op_[0-9a-f]{24}$/;
const DEFAULTS = {
  pollStartMs: 800,       // 首次轮询间隔：短任务一次就中
  pollMaxMs: 4000,        // 退避上限：长任务稳定在轻量节奏
  pollBackoff: 1.7,
  confirmPolls: 2,        // 静默确认需要的连续相同样本数（含首次命中）
  fallbackConfirmPolls: 3, // inputId 行未落盘时，边界静默需要更多确认（防旧回复串账）
  summaryMaxChars: 4000,  // 结果文本截断
  operationTtlMs: 24 * 60 * 60_000,   // 句柄与结果保留
  resultTtlMs: 60 * 60_000,           // 终态结果可重复读取的窗口
  defaultBudgetMs: 45_000,            // 单次等待预算（兼容层默认，DC 同思路：为客户端超时留余量）
  maxBudgetMs: 120_000,
};

export const isOperationId = value => typeof value === 'string' && OPERATION_ID.test(value);

/** 摘要行的本次输入标记：summarizeMessage 把用户行的 inputIntent 提炼为 sourceCommandId（原始行在 info.metadata）。 */
const inputMarkOf = message =>
  message?.sourceCommandId ?? message?.info?.metadata?.inputIntent?.sourceCommandId
    ?? message?.info?.metadata?.conversationInputIntent?.sourceCommandId ?? null;
const idOf = message => message?.id ?? message?.info?.messageId ?? message?.info?.id ?? null;
const roleOf = message => message?.role ?? message?.info?.role ?? null;

/** 边界切片（W04）：按 inputId（用户行的本次输入标记）围出本次回合，止于下一条用户行——
 *  会话又接新任务时旧句柄只拿旧结果；父行过滤排除分叉分支。inputId 行未出现（迟到/缺标记）时
 *  退回 afterMessageId 边界，由调用方多等几轮静默再接受。messages 为摘要行或原始行均可。 */
export function sliceFresh(messages, { inputId, afterMessageId } = {}) {
  const rows = Array.isArray(messages) ? messages : [];
  if (inputId) {
    const userIndex = rows.findIndex(message => roleOf(message) === 'user' && inputMarkOf(message) === inputId);
    if (userIndex >= 0) {
      const userId = idOf(rows[userIndex]);
      const nextUser = rows.findIndex((message, index) => index > userIndex && roleOf(message) === 'user');
      return { fresh: rows.slice(userIndex + 1, nextUser < 0 ? undefined : nextUser), inputFound: true };
    }
  }
  const boundary = afterMessageId ? rows.findIndex(message => idOf(message) === afterMessageId) : -1;
  return { fresh: boundary >= 0 ? rows.slice(boundary + 1) : [], inputFound: false };
}

/** 静默判据（W04）：末条为已完成助手消息、正文非空、其工具全部收尾。
 *  阶段性文本即使标记 completed 也会因「工具仍在跑」或「后续还有新消息」而不产生稳定戳。 */
export function quiescenceStamp(freshSummaries) {
  const last = Array.isArray(freshSummaries) ? freshSummaries.at(-1) : null;
  if (!last || roleOf(last) !== 'assistant' || !String(last.text ?? '').trim() || !last.completed) return null;
  const tools = Array.isArray(last.tools) ? last.tools : [];
  if (tools.some(tool => tool?.status && !['completed', 'done', 'finished', 'error', 'cancelled', 'aborted'].includes(String(tool.status).toLowerCase()))) return null;
  return `${last.id}:${last.text.length}`;
}

/** 最终结果摘要（W05）：末条助手消息 + 完整性标记；截断声明到字符。 */
export function resultOf(freshSummaries, { summaryMaxChars } = {}) {
  const last = Array.isArray(freshSummaries) ? freshSummaries.at(-1) : null;
  if (!last || roleOf(last) !== 'assistant') return null;
  const text = String(last.text ?? '');
  const truncated = text.length > (summaryMaxChars ?? DEFAULTS.summaryMaxChars);
  return { id: last.id ?? null, role: 'assistant', completed: last.completed ?? null,
    text: truncated ? text.slice(0, summaryMaxChars ?? DEFAULTS.summaryMaxChars) : text,
    truncated, totalChars: text.length,
    toolCalls: (Array.isArray(last.tools) ? last.tools : []).length,
    fullTextHint: truncated ? 'text 已截断；完整正文用 zcode_read_session（full）按消息 ID 读取' : null };
}

export function createExecutionWait(overrides = {}) {
  const config = { ...DEFAULTS, ...overrides };
  const operations = new Map(); // operation_id -> entry
  let loaded = false;
  const now = () => (config.now ? config.now() : Date.now());
  // 句柄落盘（W01/W05）：file 给出即原子写读（tmp+rename）；显式 persist/load 钩子优先（测试注入）。
  // 写失败不阻塞等待（句柄仍在内存）；读失败按空表处理。
  const persist = () => {
    try {
      if (config.persist) { config.persist([...operations.values()]); return; }
      if (config.file) {
        fs.mkdirSync(path.dirname(config.file), { recursive: true });
        const tmp = `${config.file}.${randomBytes(4).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify([...operations.values()]));
        fs.renameSync(tmp, config.file);
      }
    } catch { /* 持久化失败不阻塞等待 */ }
  };

  const load = () => {
    if (loaded) return;
    loaded = true;
    if (config.load) {
      try {
        for (const raw of config.load() ?? []) {
          if (!raw?.operation_id || !raw?.session_id) continue;
          const entry = { ...raw, confirmed: raw.confirmed === true };
          // 超过操作 TTL 的历史句柄不再恢复；重启前未 confirmed 的载入为 unknown（不能当成功，更不能重发）
          if (now() - (entry.created_at ?? 0) > config.operationTtlMs) continue;
          if (!entry.confirmed) entry.state = 'unknown';
          operations.set(entry.operation_id, entry);
        }
      } catch { /* 载荷损坏按空表处理 */ }
      return;
    }
    if (config.file) {
      try {
        for (const raw of JSON.parse(fs.readFileSync(config.file, 'utf8')) ?? []) {
          if (!raw?.operation_id || !raw?.session_id) continue;
          const entry = { ...raw, confirmed: raw.confirmed === true };
          if (now() - (entry.created_at ?? 0) > config.operationTtlMs) continue;
          if (!entry.confirmed) entry.state = 'unknown';
          operations.set(entry.operation_id, entry);
        }
      } catch { /* 无文件或载荷损坏按空表处理 */ }
    }
  };
  const sweep = () => {
    const cutoff = now() - config.operationTtlMs;
    for (const [id, entry] of operations) {
      if ((entry.created_at ?? 0) < cutoff) operations.delete(id);
    }
  };

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  return {
    /** 受理回执后注册（幂等：同 session+inputId 同句柄）。返回条目副本。 */
    register(fields = {}) {
      load();
      const { session_id, workspace, input_id, after_message_id = null, mode = 'send', confirmed = false, target = null } = fields;
      if (!session_id || !input_id) throw Object.assign(new Error('注册等待句柄需要 session_id 与 input_id'), { code: 'invalid-arguments' });
      for (const entry of operations.values()) {
        if (entry.session_id === session_id && entry.input_id === input_id) return { ...entry };
      }
      sweep();
      const entry = {
        operation_id: `op_${randomBytes(12).toString('hex')}`,
        session_id, workspace: workspace ?? null, input_id, after_message_id, mode,
        confirmed: confirmed === true,
        state: confirmed === true ? 'working' : 'unknown',
        created_at: now(), result: null, result_at: null, pending: null,
        ...(target ? { target } : {}),
      };
      operations.set(entry.operation_id, entry);
      persist();
      return { ...entry };
    },
    get(operationId) {
      load();
      sweep();
      const entry = operations.get(operationId);
      if (!entry) return null;
      // 结果过 TTL 但句柄仍在操作 TTL 内：保留终态结论，结果体按过期处理（明确报错，不误配）
      if (entry.state === 'completed' && entry.result_at !== null && now() - entry.result_at > config.resultTtlMs) {
        return { ...entry, result: null, result_expired: true };
      }
      return { ...entry };
    },
    /** 单次等待：预算内驱动到终态或预算耗尽。终态缓存后重复调用立即返回（不重新执行）。
     *  readers: { readHistory(op) -> {ok, messages:[摘要行]}（轻量、不占独占位）,
     *             readState(op) -> {running, pending}（权威分类，无协作模式副作用） } */
    async wait(readers, operationId, { budgetMs, requestedBudgetMs = null } = {}) {
      load();
      sweep();
      const entry = operations.get(operationId);
      if (!entry) throw Object.assign(new Error(`等待句柄不存在或不认识：${operationId}`), { code: 'operation-unknown' });
      const budget = Math.min(Math.max(Number(budgetMs) > 0 ? Number(budgetMs) : config.defaultBudgetMs, 250), config.maxBudgetMs);
      if (entry.state === 'unknown') return this.render(entry, { status: 'unknown', waitTimedOut: false, budget, requestedBudgetMs, elapsed: 0 });
      if (['completed', 'input_required', 'failed', 'cancelled'].includes(entry.state)) {
        return this.render(entry, { status: entry.state, waitTimedOut: false, budget, requestedBudgetMs, elapsed: 0 });
      }
      const startedAt = now();
      let pollDelay = config.pollStartMs;
      let lastStamp = null;
      let stableCount = 0;
      let inputFound = false;
      let lastFresh = [];
      const classify = async () => {
        // 权威分类（W04）：pending → input_required；仍在跑 → 继续等；否则 completed。
        let verdict = { running: false, pending: null };
        try { verdict = await readers.readState(entry) ?? verdict; } catch { /* 分类读失败按保守处理 */ }
        if (verdict.pending && verdict.pending.length) {
          entry.state = 'input_required';
          entry.pending = verdict.pending;
          return true;
        }
        if (verdict.running) return false; // 阶段性文本：任务还在跑，静默不算完成
        entry.state = 'completed';
        entry.result = resultOf(lastFresh, { summaryMaxChars: config.summaryMaxChars });
        entry.result_at = now();
        return true;
      };
      const finish = (status, waitTimedOut) => {
        persist();
        return this.render(entry, { status, waitTimedOut, budget, requestedBudgetMs, elapsed: now() - startedAt });
      };
      for (;;) {
        const remaining = budget - (now() - startedAt);
        if (remaining <= 0) {
          // 预算耗尽：若已静默但未分类，先补一次分类再答复（避免把已完成的报成 working）
          if (lastStamp !== null) {
            if (await classify()) return finish(entry.state, false);
          }
          return finish('working', true);
        }
        await sleep(Math.min(pollDelay, remaining));
        pollDelay = Math.min(pollDelay * config.pollBackoff, config.pollMaxMs);
        let value;
        try { value = await readers.readHistory(entry); }
        catch { continue; } // 瞬态（断连/换代）：保留句柄继续等，预算兜底
        const { ok, messages } = value ?? {};
        if (ok === false) continue;
        const sliced = sliceFresh(messages, { inputId: entry.input_id, afterMessageId: entry.after_message_id });
        inputFound = inputFound || sliced.inputFound;
        lastFresh = sliced.fresh;
        const stamp = quiescenceStamp(lastFresh);
        const required = inputFound ? config.confirmPolls : config.fallbackConfirmPolls;
        stableCount = stamp && stamp === lastStamp ? stableCount + 1 : (stamp ? 1 : 0);
        lastStamp = stamp ?? lastStamp;
        if (stamp && stableCount >= required) {
          if (await classify()) return finish(entry.state, false);
          stableCount = 0; // 权威说还在跑：重新积累静默
        }
      }
    },
    /** 对外回执（W02）：structuredContent 用；区分执行状态与等待超时。 */
    render(entry, { status, waitTimedOut, budget, requestedBudgetMs, elapsed }) {
      const terminal = ['completed', 'input_required', 'failed', 'cancelled'].includes(entry.state);
      return {
        ok: true,
        structured: true,
        operation: { operation_id: entry.operation_id, session_id: entry.session_id, workspace: entry.workspace,
          input_id: entry.input_id, mode: entry.mode, created_at: entry.created_at },
        status: entry.state === 'unknown' ? 'unknown' : status,
        wait_timed_out: waitTimedOut === true,
        elapsed_ms: Math.max(0, Math.round(elapsed ?? 0)),
        wait_budget_ms: budget ?? null,
        requested_budget_ms: requestedBudgetMs ?? null,
        ...(terminal && entry.state !== status && status !== 'working' ? {} : {}),
        ...(entry.state === 'completed' ? { result: entry.result_expired ? null : entry.result,
          ...(entry.result_expired ? { result_expired: true, message: '结果已过保留窗口；用 zcode_read_session 按会话读取' } : {}) } : {}),
        ...(entry.state === 'input_required' ? { pending: entry.pending ?? [] } : {}),
        ...(entry.state === 'unknown' ? { message: '该句柄的发送回执未被确认（如进程中断）；不确认执行是否已投递。请人工核对会话，不要重发同一任务' } : {}),
        ...(!terminal && entry.state !== 'unknown' ? { message: waitTimedOut === true
          ? '等待预算耗尽，执行仍在进行；用同一 operation_id 继续等待（不要重新发送任务）'
          : '执行仍在进行' } : {}),
      };
    },
    /** 停止外部轮询用（测试注入时钟时手动驱动）；生产用不到。 */
    _operations: operations,
    _config: config,
  };
}
