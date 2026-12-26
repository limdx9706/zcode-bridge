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
// P1：等待上限可配（ZCODE_WAIT_MAX_MS）——默认 3 小时。40 分钟级的任务一次 zcode_wait 挂满全程
//（与 exec_command 同构），不再按 120s 切 24 次。三处共用：引擎 clamp、hub 路由 clamp、validateTool。
export const WAIT_MAX_MS_DEFAULT = 3 * 60 * 60_000;
export const waitMaxBudgetMs = () => {
  const raw = Number(process.env.ZCODE_WAIT_MAX_MS);
  return Number.isInteger(raw) && raw >= 250 ? raw : WAIT_MAX_MS_DEFAULT;
};
// P3：后台推进器扫描间隔（ZCODE_WAIT_SWEEP_MS，默认 5000ms）。
export const waitSweepIntervalMs = (fallback = 5_000) => {
  const raw = Number(process.env.ZCODE_WAIT_SWEEP_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : fallback;
};
const DEFAULTS = {
  pollStartMs: 800,       // 首次轮询间隔：短任务一次就中
  pollMaxMs: 4000,        // 退避上限：长任务稳定在轻量节奏
  pollBackoff: 1.7,
  confirmPolls: 2,        // 静默确认需要的连续相同样本数（含首次命中）
  fallbackConfirmPolls: 3, // inputId 行未落盘时，边界静默需要更多确认（防旧回复串账）
  turnStartToleranceMs: 5_000, // R24：无 sourceCommandId 时，「运行中的回合由本次输入发起」的时间容差
  summaryMaxChars: 4000,  // 结果文本截断
  operationTtlMs: 24 * 60 * 60_000,   // 句柄与结果保留
  resultTtlMs: 60 * 60_000,           // 终态结果可重复读取的窗口
  defaultBudgetMs: 45_000,            // 单次等待预算（兼容层默认，DC 同思路：为客户端超时留余量）
  // maxBudgetMs 不在默认表里：createExecutionWait 每次以 waitMaxBudgetMs() 取值（env 可调），overrides 可覆盖
  unreachableAfterReads: 3,           // R3：连续失败多少次判定失联（unknown + upstream-unreachable）
  boundaryMissLimit: 4,               // R15：输入行与 afterId 连续多少次读都不可见 → 边界滚出，
                                      // 句柄转 unknown（boundary-scrolled-out），不再无限空转
  // 回合起跑后的几次读取，用来记下仍在桌面历史窗口里的输入行。跟订阅的回合只在可能结算时才读，
  // 而窗口约 80 条；回合长过窗口时输入行已被挤出，R18-4 的时间锚点就记不到了。
  inputPinStartMs: 400,
  inputPinStepMs: 600,
  inputPinTries: 4,
  // R13：classify 预算自适应——固定 1500ms 小于真实桌面 readState 时延（实测 2.5–4s），
  // 生产上每次分类都超时、权威判据被绕过全走弱判据兜底。改为从 classifyStartMs 起步、
  // 超时翻倍至 classifyMaxMs（单次仍受剩余预算约束），真实桌面第二轮即可拿到权威判据；
  // 完全无 detail 能力的环境在翻倍到顶后仍走 R12 静默兜底（verdict_source 可辨识）。
  classifyStartMs: 2000,
  classifyMaxMs: 15000,
  // R29-1：订阅驱动分支。feedChunkMs 是本地门控重估的最大间隔（env ZCODE_WAIT_FEED_CHUNK_MS）——
  // 健康订阅下静默活任务零 hub→桌面读取；本地计时器醒来只重跑门控（权威投影说仍在跑就继续等），
  // 5s 上限同时兜住「帧在挂等登记前到达」的丢唤醒竞态（中断判定的时延上界由此保证）。
  // feedRecoveryMaxMs 是订阅「建立过又失联」的恢复宽限窗（env ZCODE_WAIT_FEED_RECOVERY_MS）：
  // 恢复期回落既有轮询，窗耗尽仍拿不回订阅 → unknown + state-unconfirmed（绝不伪造终态）；
  // 从未建立成功的订阅（旧桌面/会话不可订阅）不启用此窗，沿用轮询路径。
  feedChunkMs: 5_000,
  feedRecoveryMaxMs: 30_000,
  // R32-3：订阅健康、投影说回合仍在跑、距上一帧超过该阈值时做一次保活读取与分类，
  // 确认连接与订阅确实还活着；hub 与 direct 的 feed 都提供 silentFor()，共用同一条规则。
  silentProbeMs: 60_000,
  // R31-2：运行时退出后的 history 读取上限（env ZCODE_WAIT_EXIT_READ_MS）。退出后的读取只为取
  // 中断前的最后输出——桌面在运行时刚退出时可能十几秒不响应，这次读取不等常规上限（20s），
  // 超时或失败就用已有信息结算（事件 + 退出前投影 + 最近一次读到的输出，回执带 result_partial）。
  exitReadMs: 3_000,
  // R18-2/R18-3：等待绑定到任务——回合结束后若本次任务还有在途工作（后台 shell / 子代理 /
  // 活跃 Goal），不结算 completed，跨 auto-wake 续接回合继续等。三个阈值可配（env，见下）：
  // 等后台期间读取节奏、checkpoint 上限、resultPending 未消费 stall 阈值；turnGapMs 是
  // turns 计数（信息性）的回合间隙判定。
  backgroundPollMs: 15_000,
  backgroundMaxMs: 45 * 60_000,
  backgroundConsumeMs: 5 * 60_000,
  turnGapMs: 5_000,
  // R25-B：延迟输入（排队中/待并入回合）的判定阈值，env 可调（见 createExecutionWait）——
  // 排队中的输入在会话空闲后仍未被消费 → queue-stuck；输入既不在队列也未进历史 → queued-input-dropped；
  // queueReportMs 是同一 stalled 原因两次回执的最小间隔（期间 wait 继续阻塞，调用方不会空转刷额度）。
  queueStuckMs: 60_000,
  queueDropMs: 30_000,
  queueReportMs: 120_000,
};

/** 排队输入未开始的回执提示。cause=session-goal：队首排队项在会话空闲满阈值时仍未发出，而队列未暂停、
 *  队首待发且未被编辑锁定——桌面自动发队列的条件里只剩「会话的 Goal 记录未结束」（lib/goal.mjs）。
 *  goal 是快照对会话 Goal 的说法，仅供参考。 */
const queueStallHint = stall => {
  if (stall.reason === 'queue-held') {
    return '该会话的输入队列已暂停，这条排队输入不会自动运行；在 ZCode 界面或手机页恢复队列，或移除排队项后待会话空闲用 mode: send 重发，然后用同一 operation_id 续等';
  }
  if (stall.cause === 'session-goal') {
    const shown = stall.goal ? '快照显示 ' + stall.goal + '，与桌面记录可能不一致' : '快照没有带出 Goal 状态';
    return '会话空闲后桌面仍没有发出这条排队输入：该会话的 Goal 记录未结束（' + shown + '）。在 ZCode 界面或手机页对这条排队项点「立即」，或清除该会话的 Goal（目标面板的「清空目标」）让队列恢复自动发出，然后用同一 operation_id 续等';
  }
  return '桌面端在会话空闲后没有自动消费队列；在 ZCode 界面或手机页对这条排队项点「立即」，或移除排队项后待会话空闲用 mode: send 重发，然后用同一 operation_id 续等';
};

export const isOperationId = value => typeof value === 'string' && OPERATION_ID.test(value);

/** 摘要行的本次输入标记：summarizeMessage 把用户行的 inputIntent 提炼为 sourceCommandId（原始行在 info.metadata）。 */
const inputMarkOf = message =>
  message?.sourceCommandId ?? message?.info?.metadata?.inputIntent?.sourceCommandId
    ?? message?.info?.metadata?.conversationInputIntent?.sourceCommandId ?? null;
/** R25-A：插话行标记（摘要行的 steer 字段，或原始行的任一种落库形状）。
 *  插话行不作回合边界——这与 R24 的运行时补登记互补：R24 靠「分类时回合仍在跑」推断，
 *  分类晚于回合结束时来不及；行元数据恒在，见行即知。 */
const steerMarkOf = message => message?.steer === true
  || message?.info?.metadata?.turnSteerDelivery === 'guide'
  || message?.info?.metadata?.inputPresentation === 'user_steer'
  || message?.info?.metadata?.conversationInputIntent?.steer?.state === 'guided'
  || message?.info?.metadata?.conversationInputIntent?.delivery?.admitted === 'guide'
  || message?.info?.metadata?.inputIntent?.admittedDelivery === 'guide';
const idOf = message => message?.id ?? message?.info?.messageId ?? message?.info?.id ?? null;
const roleOf = message => message?.role ?? message?.info?.role ?? null;

/** 边界切片（W04）：按 inputId（用户行的本次输入标记）围出本次回合，止于下一条用户行——
 *  会话又接新任务时旧句柄只拿旧结果；父行过滤排除分叉分支。inputId 行未出现（迟到/缺标记）时
 *  退回 afterMessageId 边界，由调用方多等几轮静默再接受。messages 为摘要行或原始行均可。 */
const kindOf = message => message?.kind ?? message?.info?.kind ?? null;
const stateOf = message => message?.state ?? message?.info?.state ?? null;

export function sliceFresh(messages, { inputId, afterMessageId, inputCreated = null, interjections = [] } = {}) {
  const rows = Array.isArray(messages) ? messages : [];
  // R24：已确认的插话行（回合进行中从界面直接发入的用户消息）不作为回合边界
  const isInterjection = message => interjections.includes(idOf(message));
  // R25-A：带插话元数据的用户行恒不作边界（五种落库形状见 steerMarkOf；摘要行看 steer 字段）
  const isSteer = message => roleOf(message) === 'user' && steerMarkOf(message);
  const isBoundary = message => roleOf(message) === 'user' && !isSteer(message) && !isInterjection(message);
  if (inputId) {
    const userIndex = rows.findIndex(message => roleOf(message) === 'user' && inputMarkOf(message) === inputId);
    if (userIndex >= 0) {
      const userId = idOf(rows[userIndex]);
      const nextUser = rows.findIndex((message, index) => index > userIndex && isBoundary(message));
      // 本回合头（R9）：紧邻输入行之前的 turnHeader 携带本回合终结状态
      // （running/completedSuccess/completedInterrupted/error）；最多回看 3 行。
      // R14 口径：当前生产 history 不含该行（只有 user/assistant）——头行映射仅在夹具/未来桌面
      // 提供时生效，生产权威判据依赖 inspect 的 phase/pending（R1/R11）。
      let turnHeader = null;
      for (let back = 1; back <= 3 && userIndex - back >= 0; back += 1) {
        const candidate = rows[userIndex - back];
        if (kindOf(candidate) === 'turnHeader') { turnHeader = stateOf(candidate); break; }
        if (roleOf(candidate) === 'user') break; // 撞到上一条输入：本回合无头行
      }
      // turnClosed（R2）：边界之后又出现了新的用户行——本次回合必然已收口，
      // 会话级 running（属于新任务）不能再阻塞本句柄的结算
      const created = Number(rows[userIndex]?.created ?? 0);
      return { fresh: rows.slice(userIndex + 1, nextUser < 0 ? undefined : nextUser), inputFound: true,
        turnClosed: nextUser >= 0, turnHeader, inputRowId: userId,
        nextUserRowId: nextUser >= 0 ? idOf(rows[nextUser]) : null,
        inputCreated: created > 0 ? created : null };
    }
  }
  // R18-4：输入行已滚出窗口，但曾见过并记录了 input_created → 时间锚点续追：
  // fresh = 窗口内 created > input_created 的行，止于下一条 created > input_created 的用户行；
  // 视同 inputFound。后台通知触发的 auto-wake 续接回合没有输入行（8.10 实测），
  // 其行也全部落入切片。桌面 history 窗口上限约 77–80 条是既定事实：引擎不依赖更大窗口，
  // 也不加分页 RPC。boundary-scrolled-out 只保留给「输入行从未出现过、基准行也不在窗口」的情形。
  const anchor = Number(inputCreated ?? 0);
  if (anchor > 0) {
    let end = rows.length;
    for (let index = 0; index < rows.length; index += 1) {
      const candidate = rows[index];
      if (isBoundary(candidate) && Number(candidate?.created ?? 0) > anchor) { end = index; break; }
    }
    const fresh = rows.slice(0, end).filter(row => Number(row?.created ?? 0) > anchor);
    return { fresh, inputFound: true, turnClosed: end < rows.length, turnHeader: null,
      inputRowId: null, inputCreated, nextUserRowId: end < rows.length ? idOf(rows[end]) : null };
  }
  const boundary = afterMessageId ? rows.findIndex(message => idOf(message) === afterMessageId) : -1;
  return { fresh: boundary >= 0 ? rows.slice(boundary + 1) : [], inputFound: false, turnClosed: false, turnHeader: null,
    inputRowId: null, inputCreated: null, nextUserRowId: null };
}

/** R24：运行中的前台工作是否由本次输入发起。优先比 sourceCommandId；没有该字段时看开始时间
 *  不晚于输入行 created + 容差（桌面先开回合、后落输入行，实测相差 0.5 秒以内）。 */
export function turnOwnedByThisInput(entry, verdict, { turnStartToleranceMs = DEFAULTS.turnStartToleranceMs } = {}) {
  // R25-A：在途工作可能有多条——前台回合之外还有插话自己的 turnSteer 工作（带插话的 sourceCommandId）。
  // 逐条比对：任意一条前台工作属于本次输入，运行中的回合就是本次输入发起的。
  const ids = [verdict?.turnSourceCommandId, ...(Array.isArray(verdict?.turnSourceCommandIds) ? verdict.turnSourceCommandIds : [])]
    .filter(id => typeof id === 'string' && id);
  if (ids.length) return ids.includes(entry.input_id);
  const startedAt = Number(verdict?.turnStartedAt);
  const inputCreated = Number(entry.input_created ?? 0);
  return Number.isFinite(startedAt) && startedAt > 0 && inputCreated > 0
    && startedAt <= inputCreated + turnStartToleranceMs;
}

// ---- R26：运行归属（父链 + 后台唤醒）----
/** 摘要行的父行 id（summarizeMessage：助手行的 info.parentMessageId；原始行落库字段名 parentID）。 */
const parentIdOf = message => message?.parentId ?? message?.info?.parentMessageId ?? message?.info?.parentID ?? null;
const createdOf = message => Number(message?.created ?? message?.info?.time?.created ?? 0);
/** 续接回合的首条助手行与其后台工作结束时刻的最大间隔。桌面在工作结束的同一事件里落下唤醒输入，助手行在其后百毫秒级出现。 */
const WAKE_MATCH_MS = 15_000;
/** 行时间与工作结束时刻的排序容差（同一桌面时钟，取自历史与快照两个通道）。 */
const WAKE_ORDER_EPS_MS = 1_000;

/** 给窗口里的每条行定「运行」归属。一次运行 = 一条真实用户输入发起的回合 + 回合内的插话 + 它留下的后台工作
 *  触发的续接回合。返回 runOf（行 id → 该运行输入行的 id；null = 无法判定）、runAt(桌面时钟)（该时刻正在
 *  进行的运行）与 hasKnown（窗口里是否有可判定的行）。依据官方落库形状（桌面 4.2.0 实测）：
 *   - 助手行的父行是窗口里的用户行 → 属于该用户行所在的运行；插话行归它插入的那次运行；
 *   - 助手行的父行不在窗口里（后台唤醒的合成输入，界面历史不返回）→ 续接回合：归到「结束时刻紧贴该行、
 *     且其间没有别的输出」的那个后台工作，再归到该工作开始时正在进行的运行；
 *   - 行不带父行 id（旧桌面 / 夹具）→ null，调用方沿用边界切片。 */
export function attributeRun(messages, { works = [], interjections = [] } = {}) {
  const rows = Array.isArray(messages) ? messages : [];
  const runOf = new Map();
  const userIds = new Set(rows.filter(row => roleOf(row) === 'user').map(idOf).filter(Boolean));
  const wakeRun = new Map();
  let active = null;
  let hasKnown = false;
  const runAt = time => {
    let latest = null;
    for (const row of rows) {
      const created = createdOf(row);
      if (created > 0 && created <= time) latest = row;
    }
    return latest ? (runOf.get(idOf(latest)) ?? null) : null;
  };
  const wakeWorkOf = row => {
    const created = createdOf(row);
    if (!(created > 0)) return null;
    let work = null;
    for (const item of works) {
      const endedAt = Number(item?.endedAt ?? 0);
      if (!(endedAt > 0) || endedAt > created + WAKE_ORDER_EPS_MS || created - endedAt > WAKE_MATCH_MS) continue;
      if (!work || endedAt > Number(work.endedAt)) work = item;
    }
    if (!work) return null;
    // 该工作结束后出现的第一条助手行必须就是这一行：中间若有别的回合的输出，唤醒已被那个回合消化
    const first = rows.find(candidate => roleOf(candidate) === 'assistant'
      && createdOf(candidate) >= Number(work.endedAt) - WAKE_ORDER_EPS_MS);
    return first && idOf(first) === idOf(row) ? work : null;
  };
  for (const row of rows) {
    const id = idOf(row);
    const role = roleOf(row);
    if (role === 'user') {
      if (!steerMarkOf(row) && !interjections.includes(id)) active = id;
      runOf.set(id, active);
      continue;
    }
    if (role !== 'assistant') { runOf.set(id, active); continue; }
    const parent = parentIdOf(row);
    let run = null;
    if (parent) {
      if (userIds.has(parent)) run = runOf.get(parent) ?? null;
      else if (wakeRun.has(parent)) run = wakeRun.get(parent);
      else {
        const work = wakeWorkOf(row);
        run = work ? runAt(Number(work.startedAt ?? 0)) : null;
        wakeRun.set(parent, run);
      }
    }
    if (run) hasKnown = true;
    runOf.set(id, run);
  }
  return { runOf, runAt, hasKnown };
}

/** 本次输入所属运行的输出行。fresh 是边界切片（止于下一条用户行）；窗口里的行带归属信息时：切片内属于别的
 *  运行的行剔除，切片之后属于本次运行的行（后台续接回合）补进来。切片里没有可判定的行（旧桌面 / 夹具）时
 *  原样返回 fresh。插话句柄的运行 = 它插入的那次运行。 */
export function rowsOfRun(rows, { inputRowId = null, fresh = [], lineage = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const slice = Array.isArray(fresh) ? fresh : [];
  const runOf = lineage?.runOf;
  const valueOf = row => (runOf?.has(idOf(row)) ? runOf.get(idOf(row)) : null);
  if (!runOf || !inputRowId || !slice.some(row => roleOf(row) === 'assistant' && valueOf(row))) return slice;
  const runId = valueOf({ id: inputRowId }) ?? inputRowId;
  const inputIndex = list.findIndex(row => idOf(row) === inputRowId);
  const sliceIds = new Set(slice.map(idOf));
  return (inputIndex >= 0 ? list.slice(inputIndex + 1) : slice).filter(row => (sliceIds.has(idOf(row))
    ? roleOf(row) !== 'assistant' || valueOf(row) === null || valueOf(row) === runId
    : roleOf(row) === 'assistant' && valueOf(row) === runId));
}

/** R26：输出行签名（行 id + 完成与否）——结算前比对「读取时的归属」与「最新后台列表下的归属」。 */
const rowsSignature = rows => (Array.isArray(rows) ? rows : [])
  .map(row => `${idOf(row) ?? ''}:${row?.completed ? 1 : 0}:${roleOf(row) ?? ''}`).join('|');

/** 静默判据（W04）：末条为已完成助手消息、其工具全部收尾。
 *  R22：正文可以为空。错误回合的收尾行正是「已完成、正文为空、无工具」——此前恒不产生稳定戳，
 *  权威分类永远不触发，句柄无限期 working。空正文本身不构成完成证据：是否结束只由权威分类判定
 *  （running → 继续等；phase=error/failed → failed）。
 *  阶段性文本即使标记 completed 也会因「工具仍在跑」或「后续还有新消息」而不产生稳定戳。 */
export function quiescenceStamp(freshSummaries) {
  const rows = (Array.isArray(freshSummaries) ? freshSummaries : []).filter(row => kindOf(row) !== 'turnHeader');
  const last = rows.at(-1) ?? null;
  if (!last || roleOf(last) !== 'assistant' || !last.completed) return null;
  const tools = Array.isArray(last.tools) ? last.tools : [];
  if (tools.some(tool => tool?.status && !['completed', 'done', 'finished', 'error', 'cancelled', 'aborted'].includes(String(tool.status).toLowerCase()))) return null;
  return `${last.id}:${String(last.text ?? '').length}`;
}

/** 最终结果摘要（W05）：末条助手消息 + 完整性标记；截断声明到字符。 */
export function resultOf(freshSummaries, { summaryMaxChars } = {}) {
  const last = (Array.isArray(freshSummaries) ? freshSummaries : []).filter(row => kindOf(row) !== 'turnHeader').at(-1) ?? null;
  if (!last || roleOf(last) !== 'assistant') return null;
  const text = String(last.text ?? '');
  const truncated = text.length > (summaryMaxChars ?? DEFAULTS.summaryMaxChars);
  return { id: last.id ?? null, role: 'assistant', completed: last.completed ?? null,
    text: truncated ? text.slice(0, summaryMaxChars ?? DEFAULTS.summaryMaxChars) : text,
    truncated, totalChars: text.length,
    toolCalls: (Array.isArray(last.tools) ? last.tools : []).length,
    fullTextHint: truncated ? 'text 已截断；完整正文用 zcode_task_inspect(view=history, session_id, message_id, detail=full) 读取' : null };
}

export function createExecutionWait(overrides = {}) {
  const envMs = (key, fallback) => {
    const raw = Number(process.env[key]);
    return Number.isInteger(raw) && raw > 0 ? raw : fallback;
  };
  const config = { ...DEFAULTS, maxBudgetMs: waitMaxBudgetMs(),
    backgroundPollMs: envMs('ZCODE_WAIT_BACKGROUND_POLL_MS', DEFAULTS.backgroundPollMs),
    backgroundMaxMs: envMs('ZCODE_WAIT_BACKGROUND_MAX_MS', DEFAULTS.backgroundMaxMs),
    backgroundConsumeMs: envMs('ZCODE_WAIT_BACKGROUND_CONSUME_MS', DEFAULTS.backgroundConsumeMs),
    queueStuckMs: envMs('ZCODE_WAIT_QUEUE_STUCK_MS', DEFAULTS.queueStuckMs),
    queueDropMs: envMs('ZCODE_WAIT_QUEUE_DROP_MS', DEFAULTS.queueDropMs),
    queueReportMs: envMs('ZCODE_WAIT_QUEUE_REPORT_MS', DEFAULTS.queueReportMs),
    feedChunkMs: envMs('ZCODE_WAIT_FEED_CHUNK_MS', DEFAULTS.feedChunkMs),
    feedRecoveryMaxMs: envMs('ZCODE_WAIT_FEED_RECOVERY_MS', DEFAULTS.feedRecoveryMaxMs),
    silentProbeMs: envMs('ZCODE_WAIT_SILENT_PROBE_MS', DEFAULTS.silentProbeMs),
    exitReadMs: envMs('ZCODE_WAIT_EXIT_READ_MS', DEFAULTS.exitReadMs),
    ...overrides };
  const operations = new Map(); // operation_id -> entry
  const inflight = new Map();   // operation_id -> { promise }（R6：同句柄 waiter 合并到单驱动）
  let registerSeq = 0;          // R15：注册序（同毫秒 created_at 的决胜键）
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
          // R15 防御：磁盘上的 unknown（boundary-scrolled-out / no-progress / R3 失联）载入后保持
          // unknown——绝不回 working、绝不自动重发、不参与 sweeper 推进
          if (raw.state === 'unknown') entry.state = 'unknown';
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
          // R15 防御：同上（file 路径）
          if (raw.state === 'unknown') entry.state = 'unknown';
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
    /** 单轮驱动（R6 合并单元）：持有 inflight 直到终态/预算/失联/取消。终态写入 entry（供挂起者共享）。 */
    const drive = async (readers, entry, { budget, signal, startedAt, driveState }) => {
      let pollDelay = config.pollStartMs;
      // 静默状态播种自 driveState（跨驱动者持续），结束时写回——同一 wait 的换代不丢静默积累
      let lastStamp = driveState.lastStamp;
      let stableCount = driveState.stableCount;
      let inputFound = driveState.inputFound;
      let turnClosed = driveState.turnClosed;
      let lastFresh = driveState.lastFresh;
      let failedReads = 0;
      // R29-1：订阅驱动的唤醒源（readers.feed 缺省 = 纯轮询路径，既有行为不变）。
      // feedEverLive 之后失联才启用恢复宽限窗；从未建立成功的订阅（旧桌面/不可订阅会话）沿用轮询。
      // R30-1：let 而非 const——每轮循环重新取句柄（readers.feed 每次重解析），句柄被释放/失效后
      // 不再拿旧句柄用到底（R30 缺陷：投影冻结、waitForChange 不再唤醒，也不回落权威读取）。
      let feed = typeof readers.feed === 'function' ? readers.feed(entry) : null;
      let feedEverLive = false;
      let feedRecoverySince = null;
      let settleCooldownUntil = 0; // R29-1：feed 门控放行后结算未落定的冷却线（防热循环连读）
      let silentForMs = 0;         // R32-3：本轮零帧时长，供分类的权威探测记账
      let exitHandledAt = 0;       // R31-2：已被循环顶接手的运行时退出事件（exitedAt）——看门只盯比它更新的事件
      let boundaryRowId = null;    // 最近一次读取的边界切片之后的第一条用户行（分类的插话归属用）
      let turnHeader = driveState.turnHeader; // R9：本回合头的终结状态（sliceFresh 从输入行之前最近的热头条取）
      let lastWindow = []; // R18-2：整个读取窗口（消费判定不限本次输入之后——后台结果可能被后来回合处理）
      let lineage = null;   // R26：窗口内各行的运行归属（每次读取后重算）
      let slicedFresh = []; // R26：本次读取的边界切片（结算前重算归属时的对照）
      let sliceClosed = false; // R26：本次读取的边界切片是否止于一条用户行
      // R31-4：ZCODE_WAIT_TRACE=1 时把每轮读取/分类/冷却/阻塞写 stderr（默认零开销、零输出）。
      const traceEnabled = /^(1|true|yes)$/i.test(String(process.env.ZCODE_WAIT_TRACE ?? ''));
      const trace = (event, fields = {}) => {
        if (!traceEnabled) return;
        const detail = Object.entries(fields).filter(([, value]) => value !== undefined && value !== null)
          .map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`).join(' ');
        process.stderr.write(`[wait-trace] op=${entry.operation_id} t=${now() - startedAt}ms ${event}${detail ? ` ${detail}` : ''}\n`);
      };
      // R32-3：静默探测记账。权威读取结果与投影矛盾时（投影运行中、权威已结束或读不到会话），
      // 让 feed 走既有重建路径；诊断字段随回执返回，供断帧类问题事后对账。
      const silentProbeInfo = silentMs => ({
        silentMs,
        feedState: typeof feed?.status === 'function' ? feed.status()?.subState ?? null : null,
        projectionRunning: entry._gateView?.running === true,
      });
      const noteSilentProbe = (info, authoritative) => {
        entry._silentProbeCount = (entry._silentProbeCount ?? 0) + 1;
        entry._lastSilentProbe = { at: now(), silent_ms: info.silentMs, authoritative,
          projection_running: info.projectionRunning, feed_state: info.feedState };
      };
      const invalidateFeed = reason => {
        if (typeof feed?.invalidate === 'function') feed.invalidate(reason);
      };
      /** R26：用于静默判定与结算的输出行。切片一直延伸到窗口末尾（后面没有别的用户输入）时，末尾那些尚未完成、
       *  归属又要靠权威快照里的后台工作才能判定的续接行先不计入——否则分类永不触发，工作列表无从取得。
       *  切片止于某条用户行时沿用既有口径：切片里的行都属于本次运行。 */
      const resultRows = () => {
        if (lastFresh === slicedFresh || sliceClosed) return lastFresh;
        const visibleUsers = new Set(lastWindow.filter(row => roleOf(row) === 'user').map(idOf));
        let end = lastFresh.length;
        while (end > 0) {
          const row = lastFresh[end - 1];
          const parent = parentIdOf(row);
          if (roleOf(row) !== 'assistant' || row?.completed || !parent || visibleUsers.has(parent)
            || lineage?.runOf.get(idOf(row)) != null) break;
          end -= 1;
        }
        return end === lastFresh.length ? lastFresh : lastFresh.slice(0, end);
      };
      // R21：驱动可中止。owner waiter 预算到点或调用方断开时，在途读取立即放弃并收口（迟到结果不采用），
      // 已返回的 waiter 不留下仍占 inflight 的驱动；被放弃的 RPC 由上游按单任务上限释放执行位。
      const driveAborted = signal ? new Promise(resolve => {
        if (signal.aborted) resolve({ aborted: true });
        else signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true });
      }) : new Promise(() => {});
      const writeBack = () => {
        driveState.lastStamp = lastStamp;
        driveState.stableCount = stableCount;
        driveState.inputFound = inputFound;
        driveState.turnClosed = turnClosed;
        driveState.lastFresh = lastFresh;
        driveState.turnHeader = turnHeader;
        entry._stableCount = stableCount; // R15：暴露给宿主做「无进展」指纹（sweeper 降级用）
        // R17：真实进展信号——本次输入后的消息数/末条 id/末条状态。它们变化才算「有真实进展」
        //（_lastProgressAt 刷新）；_stableCount 只是静默重复计数，变化不算进展。
        const lastFreshRow = lastFresh.at(-1) ?? null;
        const freshSig = `${lastFresh.length}:${idOf(lastFreshRow) ?? ''}:${lastFreshRow?.completed ?? ''}`;
        if (freshSig !== entry._freshSig) { entry._freshSig = freshSig; entry._lastProgressAt = now(); }
        entry._freshCount = lastFresh.length;
        entry._freshLastId = idOf(lastFreshRow) ?? null;
        entry._freshLastStatus = `${lastFreshRow?.completed ?? ''}`;
      };
      // R21：wait 的 deadline 可能先于 driver 的微任务收口命中；调用方在返回前显式冲刷同一份
      // 进展，保证扫描面看到的指纹不落后于最后一次读取。
      driveState.writeBack = writeBack;
      // ---- R18-2：在途工作感知（completed 的含义 = 回合结束 且 没有本次任务留下的在途工作）----
      /** fresh 窗口内相邻助手行间隙 ≥ turnGapMs 记为一个新回合（信息性，不参与完成判定）。 */
      const turnsOf = () => {
        const created = lastFresh.filter(r => roleOf(r) === 'assistant' && Number(r?.created ?? 0) > 0)
          .map(r => Number(r.created));
        return 1 + created.slice(1).filter((value, index) => value - created[index] >= config.turnGapMs).length;
      };
      /** 本操作期间出现过的后台工作（按 workId 合并，status/endedAt 取最新观察）。 */
      const mergeBackgroundHistory = view => {
        const rows = new Map((entry.backgroundHistory ?? []).map(row => [row.workId, row]));
        for (const item of view.background ?? []) {
          if (!item?.workId) continue;
          const found = rows.get(item.workId);
          if (found) { found.status = item.status ?? found.status; found.endedAt = item.endedAt ?? found.endedAt; }
          else rows.set(item.workId, { workId: item.workId, kind: item.kind ?? null, title: item.title ?? null,
            status: item.status ?? null, startedAt: item.startedAt ?? null, endedAt: item.endedAt ?? null });
        }
        entry.backgroundHistory = [...rows.values()];
        // R18-5：后台摘要签名变化 = 真实进展（sweeper 的 no-progress 判定依据）
        const bgSig = (view.background ?? []).map(w => `${w.workId ?? ''}:${w.status ?? ''}:${w.endedAt ?? ''}`).join('|');
        if (bgSig !== entry._bgSig) { entry._bgSig = bgSig; entry._lastProgressAt = now(); }
      };
      /** 登记前已在运行的后台工作（信息性，不阻塞完成）：startedAt 早于输入行（或发送前基准行）。 */
      const capturePreexisting = view => {
        const anchor = Number(entry.input_created ?? entry.after_created ?? 0);
        if (!(anchor > 0)) return;
        const ids = entry._preexistingIds ?? {};
        for (const item of view.background ?? []) {
          const startedAt = Number(item?.startedAt ?? 0);
          if (!(startedAt > 0) || startedAt >= anchor || !item.workId || ids[item.workId]) continue;
          ids[item.workId] = true;
          (entry.preexisting_background ??= []).push(
            { workId: item.workId, kind: item.kind ?? null, title: item.title ?? null,
              status: item.status ?? null, startedAt });
        }
        entry._preexistingIds = ids;
      };
      /** resultPending 是否已被某个助手行消费：该行跨过 endedAt（唤醒回合处理中）或始于 endedAt 之后。 */
      const consumedOf = item => {
        if (item?.endedAt == null) return false;
        const endedAt = Number(item.endedAt);
        return lastWindow.some(r => roleOf(r) === 'assistant' && (
          (Number(r?.created ?? 0) > 0 && Number(r?.completed ?? 0) > 0
            && Number(r.created) <= endedAt && endedAt <= Number(r.completed))
          || (Number(r?.created ?? 0) >= endedAt)));
      };
      /** R26：本次句柄已知的后台工作（快照的最近观察并入历史，按 workId 去重——已结束的工作留在历史里，
       *  续接回合的归属不随它从快照里消失而丢失）。 */
      const worksOf = () => {
        const merged = new Map();
        for (const item of [...(entry.backgroundHistory ?? []), ...(entry._bgView?.background ?? [])]) {
          if (item?.workId) merged.set(item.workId, item);
        }
        return [...merged.values()];
      };
      /** 窗口内各行的运行归属；inputRowId 是本次运行的输入行（插话句柄指向它插入的那次运行）。 */
      const attribute = inputRowId => ({ ...attributeRun(lastWindow,
        { works: worksOf(), interjections: entry._interjections ?? [] }), inputRowId });
      /** 工作是否由本次输入发起的运行留下：startedAt ≥ input_created，且它开始时正在进行的运行就是本次运行
       *  （归属不可得时沿用时间判据）。登记前已在运行的、后来发出的任务自己的工作都不计入；
       *  插话句柄连带它插入的那次运行的工作（插话到达时那次运行的前台回合可能已经结束）。 */
      const ownedWork = item => {
        const anchor = Number(entry.input_created ?? 0);
        const startedAt = Number(item?.startedAt ?? 0);
        if (!(anchor > 0) || !(startedAt > 0)) return true;
        if (lineage?.hasKnown && lineage.inputRowId) {
          const runId = lineage.runOf.get(lineage.inputRowId) ?? lineage.inputRowId;
          const run = lineage.runAt(startedAt);
          if (run) return run === runId;
        }
        return startedAt >= anchor;
      };
      /** 属于本操作的在途后台工作：由本次运行留下，且 status=running，或 resultPending 且尚未被消费。 */
      const inFlightItems = view => (view.background ?? []).filter(ownedWork)
        .filter(item => item?.status === 'running'
          || (item?.status === 'resultPending' && !consumedOf(item)));
      /** 完成门（R18-2）：有在途工作就不结算——记 waiting_on/background、锚定 turn_ended_at，
       *  返回 true 表示「继续等」。auto-wake 续接回合开始时（见循环内 wake 检测）解除，
       *  该回合结束时重新走本判定。 */
      const holdForBackground = view => {
        const items = inFlightItems(view);
        const held = items.length > 0 || (view.subagentsRunning ?? 0) > 0 || view.goalActive === true;
        if (!held) { entry._stall = null; return false; }
        entry.waiting_on = 'background';
        entry.background = items.map(item => ({ kind: item.kind ?? null, title: item.title ?? null,
          status: item.status ?? null, running_ms: Math.max(0, now()
            - (Number(item.startedAt ?? 0) > 0 ? Number(item.startedAt)
              : Number(entry.input_created ?? entry.created_at ?? now()))) }));
        entry.turn_ended_at ??= now(); // 连续等后台的锚（回合打断/续等送达时重置）
        entry._bgFreshCount = lastFresh.length;
        // R18-3：resultPending 未消费超过阈值（桌面没有被唤醒来处理结果）→ 标记 stall
        const stalled = items.find(item => item.status === 'resultPending' && Number(item.endedAt ?? 0) > 0
          && now() - Number(item.endedAt) >= config.backgroundConsumeMs);
        entry._stall = stalled ? { workId: stalled.workId ?? null, since: Number(stalled.endedAt) } : null;
        return true;
      };
      // ---- R31-1：运行时退出时刻的在途证据（在途与否只认退出前的观察）----
      /** 被中断的工作摘要（回执 last_error.works 的条目形状）。 */
      const workSummaries = items => items.map(item => ({ workId: item.workId ?? null, kind: item.kind ?? null,
        title: item.title ?? null, startedAt: item.startedAt ?? null }));
      /** 视图里本操作的在途工作与「是否被扣住」（在跑的子代理 / 活跃 Goal 同样算在途）。 */
      const heldOf = view => { const items = inFlightItems(view);
        return { items, held: items.length > 0 || (view.subagentsRunning ?? 0) > 0 || view.goalActive === true }; };
      /** 引擎自己看到的最近一份权威状态：门控每次评估看到的订阅投影（_gateView）或最近一次分类看到的
       *  视图（_bgView），取较新的一份。 */
      const observedExitView = () => [entry._gateView, entry._bgView].filter(Boolean)
        .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0] ?? null;
      /** 退出前视图的判据摘要：追踪里可直接核对相位、工作列表是否已清空。 */
      const exitViewInfo = view => {
        if (!view) return null;
        const { items, held } = heldOf(view);
        return { phase: view.phase ?? null, running: view.running === true, works: items.length,
          held, interrupted: view.phase === 'completedInterrupted' };
      };
      /** 排队中/尚未送达的句柄不做结论；其余已受理句柄的起跑由门控事实决定，与本轮是否读历史无关。 */
      const queuedUndelivered = () => entry.delivery === 'deferred'
        || entry.waiting_on === 'deferred' || entry.waiting_on === 'queue';
      const startedFact = () => entry.confirmed === true && !queuedUndelivered()
        && (entry._sawLivePhase === true || entry.waiting_on === 'background'
          || entry.turn_ended_at != null || (entry.backgroundHistory ?? []).length > 0);
      /** ended 只认正面证据：本次回合结束后读到过成功相位，或输出行静默确认。 */
      const positiveEnded = () => entry._sawCompletedPhase === true || Boolean(quiescenceStamp(resultRows()));
      /** 退出前最后一次观察 → 在途证据。优先退出前最后一份权威投影（订阅观察者在退出事件到达时留底，
       *  可判定两个方向）；没有留底时用引擎自己的观察。重启后的运行时已经丢掉工作列表，不能据此
       *  认为「没有在途工作」。见过运行中、随后工作列表清空而末条助手行未完成，属于被中断。 */
      const captureExitEvidence = exitedAt => {
        const base = { exitedAt, at: now(), works: [] };
        const started = startedFact();
        const projection = typeof feed?.preExitView === 'function' ? feed.preExitView() : null;
        const observed = observedExitView();
        let evidence;
        if (projection) {
          const { items, held } = heldOf(projection);
          if (held && started) evidence = { ...base, state: 'held', source: 'projection', works: workSummaries(items) };
          else if (!started) evidence = { ...base, state: 'unknown', source: 'projection' };
          else if (projection.phase === 'completedInterrupted' || projection.running === true
            || (projection.pending ?? []).length > 0) evidence = { ...base, state: 'interrupted', source: 'projection' };
          else evidence = { ...base, state: positiveEnded() ? 'ended' : 'interrupted', source: 'projection' };
        } else if (observed) {
          const { items, held } = heldOf(observed);
          if (started && (held || entry.waiting_on === 'background')) {
            evidence = { ...base, state: 'held', source: 'observation', works: workSummaries(items) };
          } else if (!started) evidence = { ...base, state: 'unknown', source: 'observation' };
          else if (observed.running === true || (observed.pending ?? []).length > 0
            || observed.phase === 'completedInterrupted') {
            evidence = { ...base, state: 'interrupted', source: 'observation' };
          } else evidence = { ...base, state: positiveEnded() ? 'ended' : 'interrupted', source: 'observation' };
        } else {
          evidence = { ...base, state: started ? 'interrupted' : 'unknown', source: 'exit-event' };
        }
        trace('exit-evidence', { state: evidence.state, source: evidence.source, started,
          works: evidence.works.length, projection: exitViewInfo(projection), observed: exitViewInfo(observed),
          ended_positive: positiveEnded() });
        return evidence;
      };
      /** 登记循环顶可见的运行时退出事件（exitedAt ≥ 本输入创建时刻才算本次执行的），并在第一次见到
       *  时留底在途证据——必须在任何读取 / 分类拿到重启后的快照之前。返回该事件；没有则为 null。 */
      const noteRuntimeExit = () => {
        const exit = typeof feed?.lastRuntimeExit === 'function' ? feed.lastRuntimeExit() : null;
        const recent = Boolean(exit && Number(exit.exitedAt) > 0
          && Number(exit.exitedAt) >= Number(entry.input_created ?? entry.created_at ?? 0));
        if (!recent) return null;
        const seenBefore = entry._runtimeExit?.exitedAt === exit.exitedAt;
        entry._runtimeExit = { exitCode: exit.exitCode ?? null, cause: exit.cause ?? null,
          exitedAt: exit.exitedAt ?? null, at: seenBefore ? entry._runtimeExit.at : now() };
        if (entry._exitEvidence?.exitedAt !== exit.exitedAt) entry._exitEvidence = captureExitEvidence(exit.exitedAt);
        return exit;
      };
      /** 运行时退出的结算：cancelled + runtime-interrupted（带退出码 / 原因 / 时刻与被中断的工作）。
       *  result 仍是中断前的最后一条助手输出；回执 background 里被中断的工作不再显示为运行中。
       *  settle：settlePath = 结算依据（history / projection / exit-event），partial = 输出不是取自
       *  退出后的成功读取（R31-2）。 */
      /** 退出前有权威投影留底时 settle_path=projection；只有引擎自己的观察或事件时=exit-event。 */
      const exitSettlePath = evidence => evidence?.source === 'projection' ? 'projection' : 'exit-event';
      const concludeInterrupted = (works, { settlePath = null, partial = false } = {}) => {
        const exit = entry._runtimeExit ?? {};
        const interrupted = (works ?? []).filter(item => item?.workId);
        entry.state = 'cancelled';
        entry.last_error = { code: 'runtime-interrupted', exitCode: exit.exitCode ?? null, cause: exit.cause ?? null,
          exitedAt: exit.exitedAt ?? null, at: exit.at ?? now(),
          ...(interrupted.length ? { works: interrupted } : {}) };
        entry.result = resultOf(lastFresh, { summaryMaxChars: config.summaryMaxChars });
        entry.result_at = now();
        if (settlePath) entry.settle_path = settlePath;
        if (partial) entry.result_partial = true;
        for (const item of interrupted) {
          const row = (entry.backgroundHistory ?? []).find(candidate => candidate.workId === item.workId);
          if (row) row.status = 'interrupted';
        }
        return 'settled';
      };
      // ---- R31-2：退出事件看门——读取 / 分类 / 轮询睡眠期间，新的运行时退出事件一到就返回 ----
      /** 已到达、尚未被循环顶接手的本次执行的退出事件（没有则 null）。 */
      const unhandledExit = () => {
        const current = typeof feed?.lastRuntimeExit === 'function' ? feed.lastRuntimeExit() : null;
        return current && Number(current.exitedAt) > exitHandledAt
          && Number(current.exitedAt) >= Number(entry.input_created ?? entry.created_at ?? 0) ? current : null;
      };
      const canWatchExit = () => Boolean(feed && typeof feed.lastRuntimeExit === 'function'
        && typeof feed.waitForChange === 'function');
      /** 起一个看门：done 决出 {exitArrived:true} 或（无事件可等时）null；调用方用完必须 stop()。 */
      const watchExit = () => {
        const controller = new AbortController();
        const done = (async () => {
          let idleSpins = 0;
          while (!controller.signal.aborted) {
            if (unhandledExit()) return { exitArrived: true };
            const handle = feed;
            if (!handle || typeof handle.waitForChange !== 'function') return null;
            const beganAt = now();
            await handle.waitForChange({ signal: controller.signal, timeoutMs: 30_000 });
            // 已失效的句柄会立即返回：退一拍再看，不空转
            if (!controller.signal.aborted && now() - beganAt < 5 && (idleSpins += 1) > 2) await sleep(5);
          }
          return null;
        })();
        return { done, stop: () => controller.abort() };
      };
      // ---- R25-B：延迟输入（排队中/待并入回合）----
      /** 输入行从未出现的延迟输入只能按队列与空闲事实判定；基准行之后别的回合的行不构成它的结果。 */
      const queueStalled = (reason, cause = null) => {
        const goal = entry._queueGoalStatus ?? null;
        if (entry._queueStall) { entry._queueStall.goal = goal; entry._queueStall.cause = cause; }
        const changed = entry._queueStall?.reason !== reason;
        if (changed) entry._queueStall = { reason, since: entry._queueObs?.since ?? now(), goal, cause };
        // 同一原因在 queueReportMs 内不重复回执：wait 继续阻塞到预算结束或状态变化
        if (!changed && now() - (entry._queueStallReportedAt ?? 0) < config.queueReportMs) return 'blocked';
        entry._queueStallReportedAt = now();
        persist();
        return 'queue-stalled';
      };
      const judgeDeferred = verdict => {
        const queue = verdict?.queue && typeof verdict.queue === 'object' ? verdict.queue : null;
        const items = queue && Array.isArray(queue.items) ? queue.items : [];
        const own = items.find(item => item?.sourceCommandId === entry.input_id) ?? null;
        const idle = verdict.running !== true && !(Array.isArray(verdict.pending) && verdict.pending.length);
        // 旧桌面不给用户行带 sourceCommandId（W03）：行已落盘却永远匹配不上——这不代表输入被丢弃，
        // 交给既有兜底口径（钟差留 60 秒余量）。返回 null = 本次不做队列判定。
        const landedUnmarked = lastWindow.some(message => roleOf(message) === 'user' && !inputMarkOf(message)
          && Number(message?.created ?? 0) >= Number(entry.created_at ?? 0) - 60_000);
        if (landedUnmarked) return null;
        entry.waiting_on = 'queue';
        entry._queueOwn = Boolean(own);
        entry._queueGoalStatus = verdict.goalStatus ?? null;
        // 队首待发、未被编辑锁定、队列未暂停、会话空闲——桌面自动发队列的条件里只剩「会话 Goal 记录」这一项
        const dispatchOf = item => typeof item?.dispatch === 'string' ? item.dispatch : item?.dispatch?.state ?? null;
        const editLockedOf = item => item?.editLocked === true || Boolean(item?.editLock);
        const headFree = Boolean(own) && items.indexOf(own) === 0 && dispatchOf(own) === 'queued'
          && !editLockedOf(own) && queue.autoDrain === true;
        entry.queue = queue ? { autoDrain: queue.autoDrain ?? null, pauseReason: queue.pauseReason ?? null,
          count: items.length, position: own ? items.indexOf(own) + 1 : null } : null;
        // 连续两次一致的观察才下结论（提升/入队的瞬态不当真）；计时自该观察首次出现起算
        const key = `${Boolean(own)}:${own ? String(queue.autoDrain) : '-'}:${idle}`;
        const consistent = entry._queueObs?.key === key;
        const since = consistent ? entry._queueObs.since : now();
        entry._queueObs = { key, since };
        if (own) {
          entry._queueDropSince = null;
          if (queue.autoDrain === false) return consistent ? queueStalled('queue-held') : 'blocked';
          if (!idle) { entry._queueStuckSince = null; entry._queueStall = null; return 'blocked'; }
          entry._queueStuckSince ??= since;
          return now() - entry._queueStuckSince >= config.queueStuckMs
            ? queueStalled('queue-stuck', headFree ? 'session-goal' : null) : 'blocked';
        }
        if (!queue) return 'blocked'; // 快照不带队列信息：无从判定，继续等
        entry._queueStuckSince = null;
        if (!idle) { entry._queueDropSince = null; return 'blocked'; }
        entry._queueDropSince ??= since;
        if (now() - entry._queueDropSince < config.queueDropMs) return 'blocked';
        entry.state = 'failed';
        entry.last_error = { code: 'queued-input-dropped', recoverable: true, at: now(), queued_at: entry.created_at ?? null,
          message: '桌面端已受理该输入，但它既不在队列也未进入历史（宿主重启或队列被清空时会发生）；任务未执行，需要重新发送' };
        persist();
        return 'settled';
      };
      const classify = async ({ budgetMs = null, boundaryRowId = null, authoritative = false, silentMs = 0 } = {}) => {
        entry._blockReason = null; // R31-4：每次分类重置阻塞原因（追踪用）
        // 权威分类（W04/R1/R2/R9/R11）：pending → input_required；回合头终结状态优先（本回合自己的
        // 收尾，不受会话级 running/phase 干扰）——R14 口径：生产 history 不含头行，此优先级仅在
        // 夹具/未来桌面提供头行时生效；生产主路径是会话级 phase 兜底（边界未收口时视为本次回合收尾）。
        // 权威快照未成功取得时继续等待，不能用文字静默排除后台工作。
        let verdict = { running: false, phase: null, lastError: null, pending: null,
          background: [], subagentsRunning: 0, goalActive: false };
        try {
          // 静默探测必须绕过订阅投影——投影可能冻结在「运行中」，只有权威读取能判回合已结束。
          const observed = await readers.readState(entry, { budgetMs, authoritative });
          // R31-2：读状态期间到达的退出事件——这次分类拿到的是重启后的快照，不采用（在途证据由循环顶
          // 在 _bgView 被覆盖之前留底）；回循环顶按退出事件结算
          if (unhandledExit()) return 'abandoned';
          if (!observed || observed.ok === false) {
            if (authoritative) {
              noteSilentProbe(silentProbeInfo(silentMs), { running: null, phase: null, ok: false });
              invalidateFeed('authoritative-unreadable');
            }
            entry._blockReason = 'state-read-failed'; return 'blocked';
          }
          verdict = observed;
          // R29-1：判据来源可辨识（subscription = 会话订阅投影；缺省 = attach→detail 权威读取）
          if (observed.verdict_source) entry.verdict_source = observed.verdict_source;
          if (authoritative) {
            const info = silentProbeInfo(silentMs);
            noteSilentProbe(info, { running: verdict.running === true, phase: verdict.phase ?? null, ok: true });
            // 投影说运行中、权威说已结束：投影已失效，标记 recovering 并按 R30-2 重建订阅。
            const backgroundCleared = entry.waiting_on === 'background'
              && !inFlightItems(verdict).length && !verdict.subagentsRunning && !verdict.goalActive;
            if ((info.projectionRunning && !verdict.running) || backgroundCleared) invalidateFeed('authoritative-contradiction');
          }
        } catch (error) {
          if (authoritative && error?.code !== 'wait-budget-exhausted') {
            noteSilentProbe(silentProbeInfo(silentMs), { running: null, phase: null, ok: false });
            invalidateFeed('authoritative-unreadable');
          }
          if (error?.code === 'wait-budget-exhausted') return 'timeout';
          return 'blocked'; // 未取得权威快照，无法排除后台工作。
        }
        entry._bgView = { background: verdict.background ?? [], subagentsRunning: verdict.subagentsRunning ?? 0,
          goalActive: verdict.goalActive === true, running: verdict.running === true,
          phase: verdict.phase ?? null, at: now() };
        mergeBackgroundHistory(entry._bgView);
        capturePreexisting(entry._bgView);
        // R18-2/R18-5：最新视图已无在途工作 → 等待态解除（回合又跑起来、或后台已清）；
        // 「连续等后台」锚点作废，该回合结束时由 settle 重新判定
        if (entry.waiting_on === 'background') {
          const flight = inFlightItems(entry._bgView);
          if (flight.length === 0 && !(entry._bgView.subagentsRunning > 0) && !entry._bgView.goalActive) {
            entry.waiting_on = null;
            entry.turn_ended_at = null;
            entry._stall = null;
          }
        }
        if (verdict.pending && verdict.pending.length) {
          // R29-2：Bridge 自送任务回合里的审批默认自动批准（send auto_approve=false 关闭）——
          // 只对本输入自己发起的回合生效（turnOwnedByThisInput），且只点「允许」类选项
          //（allowOnce 优先、allowAlways 次之；只给 deny/custom 时不动，交还调用方）。
          // 批准成功后回合继续跑：不结算，等下一轮对账；任一失败 → 带完整 pending 落
          // input_required（审批可见，调用方可 zcode_resolve_interaction 代答）。
          const permissions = verdict.pending.filter(row => row?.kind === 'permission');
          if (permissions.length === verdict.pending.length && entry.auto_approve !== false
              && typeof readers.resolve === 'function' && turnOwnedByThisInput(entry, verdict, config)) {
            let approvedAll = true;
            for (const row of permissions) {
              const options = Array.isArray(row?.options) ? row.options : [];
              const allow = options.find(option => option?.kind === 'allowOnce')
                ?? options.find(option => option?.kind === 'allowAlways');
              if (!allow?.optionId) { approvedAll = false; break; }
              let outcome = null;
              try { outcome = await readers.resolve(entry, { interactionId: row.interactionId, optionId: allow.optionId }); }
              catch { outcome = null; }
              if (unhandledExit()) return 'abandoned'; // 批准期间运行时退出：回执不可信，回循环顶按事件结算
              const settled = outcome?.ok === true || /already-resolved/.test(String(outcome?.error ?? ''));
              if (!settled) { approvedAll = false; break; }
              (entry.auto_approved ??= []).push({ interactionId: row.interactionId, optionId: allow.optionId,
                option_kind: allow.kind ?? null, at: now() });
            }
            if (approvedAll) return 'blocked';
          }
          entry.state = 'input_required';
          entry.pending = verdict.pending;
          return 'settled';
        }
        // R25-B：延迟输入（排队中/待并入回合）的输入行从未出现——基准行之后是别的回合的行，不能据此结算
        if (!inputFound && entry.input_created == null && entry.delivery === 'queue') {
          const judged = judgeDeferred(verdict);
          if (judged !== null) return judged;
        }
        // R25-D：由 hub 排队、尚未发出的输入没有可结算的东西
        if (entry.delivery === 'deferred') return 'blocked';
        const settle = state => {
          // R31-1：运行时退出前本操作还有在途工作 → 按中断结算。在途与否只认退出前的观察
          //（证据在本轮任何读取/分类之前留底）；重启后的权威快照工作列表已空，不能据此判完成。
          const exitEvidence = entry._exitEvidence?.exitedAt === entry._runtimeExit?.exitedAt ? entry._exitEvidence : null;
          if (state === 'completed' && exitEvidence?.state === 'held') {
            return concludeInterrupted(exitEvidence.works, { settlePath: exitSettlePath(exitEvidence) });
          }
          // R18-2：完成结算前先过在途工作门；failed / cancelled 是明确结论，不看在途
          //（当时观察到的 background 已由 mergeBackgroundHistory 记入回执数据）。
          if (state === 'completed' && holdForBackground(entry._bgView)) return 'await-background';
          if (state === 'failed') entry.last_error = verdict.lastError ?? null;
          // R29-1：运行时异常退出的中断归属——code=runtime-interrupted，带中断时点前的最后输出
          if (state === 'cancelled' && entry._runtimeExit) {
            return concludeInterrupted(exitEvidence?.state === 'held' ? exitEvidence.works : [],
              { settlePath: exitSettlePath(exitEvidence) });
          }
          if (state === 'completed') {
            // R26：续接回合刚出现时，它的后台工作要到本次权威快照才带 endedAt——结算前按最新工作列表重算归属；
            // 与读取时的输出行不一致就不在旧归属上结算，下一轮按新归属重新确认静默
            if (resultRows().length !== lastFresh.length) { entry._blockReason = 'r26-attribution'; return 'blocked'; } // 末尾还有未完成、归属未定的续接行
            const settled = rowsOfRun(lastWindow, { inputRowId: lineage?.inputRowId ?? null, fresh: slicedFresh,
              lineage: attribute(lineage?.inputRowId ?? null) });
            if (rowsSignature(settled) !== rowsSignature(lastFresh)) { entry._blockReason = 'r26-attribution'; return 'blocked'; }
          }
          entry.state = state;
          if (state === 'completed') {
            entry.result = resultOf(lastFresh, { summaryMaxChars: config.summaryMaxChars });
            entry.result_at = now();
            entry.turns = turnsOf(); // R18-6：信息性回合数（1 + 相邻助手行间隙 ≥5s 的个数）
          }
          return 'settled';
        };
        // 回合头信息（R9）：紧邻输入行之前的 turnHeader，描述本回合自己的终结状态
        if (inputFound && turnHeader) {
          if (turnHeader === 'completedSuccess') return settle('completed');
          if (turnHeader === 'completedInterrupted') return settle('cancelled');
          if (turnHeader === 'error' || turnHeader === 'failed') return settle('failed');
          // 头仍在 running/streaming：回合未收口——静默文本只是阶段性输出，继续等
          if (!turnClosed) return 'blocked';
          // 头陈旧未更新但已有新输入：回合必然已结束，按完成结算（R2 同款推理）
          return settle('completed');
        }
        if (!turnClosed && verdict.phase) {
          // 无头信息兜底（R1）：相位描述的是「最近回合」；边界未收口时即本次回合
          if (verdict.phase === 'completedInterrupted') return settle('cancelled');
          if (verdict.phase === 'error' || verdict.phase === 'failed') return settle('failed');
        }
        if (verdict.running && !turnClosed) return 'blocked'; // 本次回合还在跑：静默不算完成
        // R24：边界之后出现新用户行 ≠ 本回合已收口。运行中的前台工作若就是本次输入发起的，
        // 这条用户行是回合进行中的插话（界面直接发消息，官方路由为 guide）：本回合继续，
        // 记下插话行让后续切片跨过它，结果取回合真正的最后一条输出。
        if (verdict.running && turnClosed && turnOwnedByThisInput(entry, verdict, config)) {
          if (boundaryRowId && !(entry._interjections ?? []).includes(boundaryRowId)) {
            entry._interjections = [...(entry._interjections ?? []), boundaryRowId];
            persist();
          }
          return 'blocked';
        }
        // 桌面先 ack、行后落库（实测 ~120ms）：紧随发送的等待首轮对账可能拿不到本输入的任何行。
        // 输入行从未见过 + 切片为空 = 没有本任务的任何证据，不按「空闲相位+无新行」结算 completed——
        // 等行出现后按回合证据结算，绝不把发送竞态伪造成完成。
        if (!inputFound && entry.input_created == null && lastFresh.length === 0) return 'blocked';
        return settle('completed');
      };
      // ---- R31-2：读取 / 休眠 / 运行时退出后的结算 ----
      /** 读一次历史。kind='exit'（运行时退出之后的读取）用短上限、不挂退出看门，并让读取方换键——
       *  不并入被放弃的在途常规读取；常规读取期间来了新的运行时退出事件立即放弃（迟到结果不采用）。
       *  返回 {ok:true, messages} 或 {ok:false, reason: exit | aborted | budget | timeout | error}。 */
      const readHistory = async ({ timeoutMs, kind = 'normal' }) => {
        const readBeganAt = now();
        trace('read-start', { kind, timeoutMs });
        const watch = kind === 'normal' && canWatchExit() ? watchExit() : null;
        let timer;
        let outcome = null;
        const timeout = new Promise(resolve => {
          // 保持 ref'd：它是 readHistory 挂起时唯一的唤醒源（unref 后事件循环空转时可能永不触发）
          timer = setTimeout(() => resolve({ timedOut: true }), Math.max(0, timeoutMs));
        });
        try {
          const value = await Promise.race([
            Promise.resolve().then(() => (kind === 'exit'
              ? readers.readHistory(entry, { timeoutMs, kind })
              : readers.readHistory(entry))).then(v => ({ v }), error => ({ error })),
            timeout, driveAborted, ...(watch ? [watch.done] : []),
          ]);
          if (value?.exitArrived) outcome = { ok: false, reason: 'exit' };
          else if (value?.aborted) outcome = { ok: false, reason: 'aborted' };
          else if (value?.timedOut) outcome = { ok: false, reason: kind === 'exit' ? 'timeout' : 'budget' };
          else if (value?.error || value?.v?.ok === false || value == null) outcome = { ok: false, reason: 'error' };
          else outcome = { ok: true, messages: value.v.messages, value: value.v };
          return outcome;
        } finally {
          trace('read-end', { kind, ms: now() - readBeganAt,
            result: outcome?.ok === true ? 'ok' : outcome?.reason ?? 'aborted',
            rows: Array.isArray(outcome?.messages) ? outcome.messages.length : null });
          clearTimeout(timer); watch?.stop();
        }
      };
      /** 可中止的休眠；期间来了新的运行时退出事件立即醒。返回 timeout | aborted | exit。 */
      const pauseUnlessExit = async ms => {
        const watch = canWatchExit() ? watchExit() : null;
        let endSleep = null;
        try {
          return await new Promise(resolve => {
            const timer = setTimeout(() => resolve('timeout'), Math.max(0, ms));
            endSleep = () => { clearTimeout(timer); resolve('aborted'); };
            signal?.addEventListener('abort', endSleep, { once: true });
            watch?.done.then(() => { clearTimeout(timer); resolve('exit'); });
          });
        } finally {
          signal?.removeEventListener('abort', endSleep);
          watch?.stop();
        }
      };
      /** 订阅帧等待也接退出看门：运行时退出不必等 feedChunkMs（5s）到点才在循环顶被认领。 */
      const waitFeedChange = async ms => {
        const watch = canWatchExit() ? watchExit() : null;
        try {
          await Promise.race([
            feed.waitForChange({ signal, timeoutMs: Math.max(0, ms) }),
            ...(watch ? [watch.done] : []),
          ]);
        } finally { watch?.stop(); }
      };
      /** 把一次历史读取并入本轮判定（窗口、边界切片、归属、等后台态解除、边界滚出判定）。
       *  返回 true = 边界已滚出（句柄已转 unknown）。 */
      const absorb = messages => {
        lastWindow = Array.isArray(messages) ? messages : []; // R18-2：消费判定用整个读取窗口
        const sliced = sliceFresh(messages, { inputId: entry.input_id, afterMessageId: entry.after_message_id,
          inputCreated: entry.input_created ?? null, interjections: entry._interjections ?? [] });
        // R18-4：首次看到本次输入行 → 记录其桌面时钟 created 与行 id（时间锚点）。落盘：
        // 输入行日后滚出窗口时靠它续追（重启后 load 恢复的句柄同样带锚点）。
        if (sliced.inputFound && entry.input_created == null && sliced.inputCreated != null) {
          entry.input_created = sliced.inputCreated;
          entry.input_row_id = sliced.inputRowId ?? null;
          persist();
        }
        // R25-B：延迟输入的行落盘（排队项被消费）→ 回到正常的回合等待
        if (sliced.inputFound && entry.waiting_on === 'queue') {
          entry.waiting_on = null;
          entry._queueStall = null;
          entry._queueStuckSince = null;
          entry._queueDropSince = null;
        }
        inputFound = inputFound || sliced.inputFound;
        turnClosed = turnClosed || sliced.turnClosed === true;
        turnHeader = sliced.turnHeader ?? turnHeader;
        // R26：按运行归属取本次的输出行；行不带父行 id（归属不可得）时即边界切片本身
        slicedFresh = sliced.fresh;
        sliceClosed = sliced.turnClosed === true;
        boundaryRowId = sliced.nextUserRowId;
        lineage = attribute(entry.input_row_id ?? sliced.inputRowId ?? null);
        lastFresh = rowsOfRun(lastWindow, { inputRowId: lineage.inputRowId, fresh: sliced.fresh, lineage });
        // 窗口末行不属于本次运行（别的任务的输出、或它的续接回合排在后面）：本次回合同样已收口
        if (lastFresh !== sliced.fresh && idOf(lastFresh.at(-1) ?? null) !== idOf(lastWindow.at(-1) ?? null)) turnClosed = true;
        // R18-2：等后台期间窗口出现新行 = auto-wake 续接回合开始（唤醒回合没有输入行，行全部
        // 落入切片）→ 回到回合运行：解除等待态、作废「连续等后台」锚点；该回合结束时由 classify
        // 重新走在途工作判定。
        if (entry.waiting_on === 'background' && lastFresh.length > (entry._bgFreshCount ?? 0)) {
          entry.waiting_on = null;
          entry.turn_ended_at = null;
          entry._stall = null;
        }
        // R15 边界滚出判定：输入行从未出现过、afterId 基准行也不在当前窗口——原执行已无法追踪
        //（60 条窗口滚过 inputId 后的必然形态）。连续 boundaryMissLimit 次读均如此 → 转 unknown，
        // 停止无限空转；「输入行只是迟到」的情形 afterId 仍在窗口，走既有 fallback 边界不受影响。
        // R25-B：本输入仍在桌面队列 = 边界仍在（它还没开始，不是滚出窗口）
        const boundaryPresent = sliced.inputFound || entry._queueOwn === true || entry.delivery === 'deferred'
          || (entry.after_message_id ? (messages ?? []).some(m => idOf(m) === entry.after_message_id) : false);
        entry._boundaryMisses = boundaryPresent ? 0 : (entry._boundaryMisses ?? 0) + 1;
        if (entry._boundaryMisses < (config.boundaryMissLimit ?? 4)) return false;
        entry.state = 'unknown';
        entry.unknown_reason = 'boundary-scrolled-out';
        persist();
        return true;
      };
      /** 证据不足以直接结论、但退出后的读取成功时：按常规分类用重启后的权威状态结算（自适应上限）。 */
      const classifyAfterExit = async () => {
        const left = Math.min(budget - (now() - startedAt), entry._classifyCapMs ?? config.classifyStartMs);
        if (left <= 0) return { budget: true };
        let timer;
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), left); });
        let verdict;
        try {
          verdict = await Promise.race([
            classify({ budgetMs: left, boundaryRowId }).catch(() => 'blocked'), timeout, driveAborted]);
        } finally { clearTimeout(timer); }
        trace('classify', { path: 'after-exit', verdict: typeof verdict === 'string' ? verdict : verdict?.state ?? 'view',
          source: entry.verdict_source ?? null, r26: resultRows().length !== lastFresh.length,
          blocked_by: entry._blockReason ?? null });
        if (verdict?.aborted) return { aborted: true };
        if (verdict === 'settled') return { settled: true };
        if (verdict === 'queue-stalled') return { queueStalled: true };
        if (verdict === 'timeout') {
          // R13：本轮 cap 覆盖不了 readState 时延——下一轮翻倍（≤ classifyMaxMs），始终保持 waiting
          trace('classify-cap-timeout', { path: 'after-exit', cap: left });
          entry._classifyCapMs = Math.min((entry._classifyCapMs ?? config.classifyStartMs) * 2, config.classifyMaxMs);
          entry._classifyTimeouts = (entry._classifyTimeouts ?? 0) + 1;
        }
        return { failed: true };
      };
      /** R31-1/R31-2：运行时退出后的结算。在途与否只认退出前的观察（证据已在第一次见到事件时留底）；
       *  退出后的读取单独设短上限，只为取中断前的最后输出——超时或失败就用已有信息结算
       *  （result_partial）。有决定性证据时不再读状态：重启后的快照不能证明工作是否结束，读它只会
       *  把结算拖到桌面恢复响应之后。settle_path 记下结算依据：history = 退出后的读取成功；
       *  projection = 读取不成、相位取自退出前的订阅投影；exit-event = 连投影留底也没有。 */
      const settleAfterExit = async () => {
        const evidence = entry._exitEvidence;
        if (!evidence || evidence.exitedAt !== entry._runtimeExit?.exitedAt) return { failed: true, readFailed: true };
        // R31-2a：退出前证据已具决定性时，这次读取只为取中断前的最后输出——超时/失败即按证据结算，
        // 不重试；证据不足（排队中、尚未起跑）才沿既有 readFailed 退避重试。
        const decisive = evidence.state === 'held' || evidence.state === 'interrupted' || evidence.state === 'ended';
        trace('settle-exit', { evidence: evidence.state, source: evidence.source, decisive });
        const read = await readHistory({ timeoutMs: Math.min(config.exitReadMs, budget - (now() - startedAt)), kind: 'exit' });
        if (read.reason === 'aborted') return { aborted: true };
        if (read.ok && absorb(read.messages)) return { lost: true };
        const partial = !read.ok;
        const settlePath = read.ok ? 'history' : exitSettlePath(evidence);
        if (evidence.state === 'held' || evidence.state === 'interrupted') {
          concludeInterrupted(evidence.works, { settlePath, partial });
          return { settled: true };
        }
        if (evidence.state === 'ended') {
          // 读取成功时输出行要自洽：末尾没有未完成、归属未定的续接行——不自洽就交给常规分类
          const consistent = !read.ok || (resultRows().length === lastFresh.length && Boolean(quiescenceStamp(resultRows())));
          if (consistent) {
            entry.state = 'completed';
            entry.result = resultOf(lastFresh, { summaryMaxChars: config.summaryMaxChars });
            entry.result_at = now();
            entry.turns = turnsOf();
            entry.settle_path = settlePath;
            if (partial) entry.result_partial = true;
            return { settled: true };
          }
        }
        if (!read.ok) return { failed: true, readFailed: true };
        return classifyAfterExit();
      };
      for (;;) {
        // R28-A：外部取消等终态可能在挂等期间落盘；先认账，不再驱动已结束的句柄。
        if (['completed', 'failed', 'cancelled', 'input_required'].includes(entry.state)) { writeBack(); return { settled: true }; }
        const remaining = budget - (now() - startedAt);
        if (remaining <= 0) {
          // R11：预算耗尽即放弃（含未分类的静默样本）——按 working+wait_timed_out 收口；
          // 分类本身（attach→detail）可能吃掉 1–2s，deadline 必须覆盖状态读取全程。
          writeBack();
          return { settled: false };
        }
        // R15：终态性 unknown（边界滚出/无进展）不再驱动。R3 失联的 unknown 无 unknown_reason，
        // 仍继续轮询等恢复——二者靠 unknown_reason 区分。
        if (entry.state === 'unknown' && entry.unknown_reason) { writeBack(); return { settled: false }; }
        if (signal?.aborted) { writeBack(); return { settled: false, aborted: true }; }
        // R30-1：每轮循环重新取句柄。句柄失效时按「无订阅」处理（healthy() 为假 → 恢复窗/轮询回落），
        // readers.feed 的实现（hub 引擎）会重新解析缓存拿到当前有效句柄或重新获取。
        feed = typeof readers.feed === 'function' ? readers.feed(entry) : feed;
        // R29-1：订阅健康时走事件驱动分支。先跑门控再决定等不等——投影早已收口（快照订阅时
        // 就是终态）或投影未就绪时立刻对账，绝不为一个不会再来的帧烧预算；权威投影说仍在跑
        //（无 pending 交互、无运行时中断、回合未终态化）才挂等下一帧，整片期间零 hub→桌面读取。
        const feedLive = Boolean(feed?.healthy?.());
        let feedGateActive = false;
        if (feed) {
          if (feedLive) { feedEverLive = true; feedRecoverySince = null; }
          else if (feedEverLive && feedRecoverySince == null) feedRecoverySince = now();
        }
        // R30-2：运行时退出事件的记账独立于订阅健康——退出瞬间订阅被标记待重建（healthy() 为假），
        // 但事件数据仍在观察者上：在用的等待必须按事件结算（取消归属带 exitCode/cause）。
        // R31-1：第一次见到即在途证据留底。R31-2：接手后直接结算，不等轮询睡眠、不走常规读取
        //（等后台的轮询间隔 15 秒、常规读取上限 20 秒——退出后的结算正是被它们拖到 18–31 秒）。
        const exit = noteRuntimeExit();
        const exitRecent = exit != null;
        if (exitRecent) {
          exitHandledAt = exit.exitedAt;
          const outcome = await settleAfterExit();
          if (outcome.settled) return { settled: true };
          writeBack();
          if (outcome.queueStalled) return { queueStalled: true };
          if (outcome.aborted) return { settled: false, aborted: true };
          if (outcome.lost || outcome.budget) return { settled: false };
          // 没结算成：证据不足以结论，且有界读取或分类没拿到结果——按既有失联计数与轮询节奏重试
          if (outcome.readFailed) {
            failedReads += 1;
            // R3：连续读取失败（失联 ≠ 还在跑）——unknown + upstream-unreachable，句柄保留可续等
            if (failedReads >= (config.unreachableAfterReads ?? 3)) return { settled: false, unreachable: true };
          }
          await pauseUnlessExit(Math.min(pollDelay, budget - (now() - startedAt)));
          if (signal?.aborted) return { settled: false, aborted: true };
          pollDelay = Math.min(pollDelay * config.pollBackoff, config.pollMaxMs);
          continue;
        }
        // R32-1（仅 direct feed 暴露 loss）：连接断开后不再做读取或轮询间隔，按失联结算。
        // 运行时退出事件已在上方的记账块优先处理，中断结论不被失联覆盖。
        const feedLoss = typeof feed?.loss === 'function' ? feed.loss() : null;
        if (feedLoss) {
          entry.connection_lost = { reason: feedLoss.reason ?? 'disconnected', at: feedLoss.at ?? now() };
          entry._lastProgressAt = now();
          trace('feed-loss', { reason: entry.connection_lost.reason });
          persist(); writeBack();
          return { settled: false, unreachable: true };
        }
        let silentProbe = false; // R32-3：是否由 direct 零帧保活触发的这一轮读取
        if (feed && feedLive) {
          const view = typeof feed.view === 'function' ? feed.view() : null;
          // R31-1：门控此刻看到的权威投影留作「退出前观察」（退出后投影即失权，引擎自己的观察是在途
          // 证据的来源之一）。
          if (view) entry._gateView = { ...view, at: now() };
          // 本回合确曾起跑（activeWorks 非空）：① 中断归属拍（beat）按 episode 重置——上一轮
          // 中断的陈旧相位不消耗本轮的等待拍；② 相位归属只对「见过活相位」的输入生效，首轮
          // 就看到 completedInterrupted 多半是上episode残留（本回合还没起跑），交 classify 对账。
          // R31-2a：起跑与成功收口取门控事实，不依赖本轮是否读过历史；首次见到即落盘，跨片续等仍在。
          if (view?.running === true && !entry._sawLivePhase) {
            entry._sawLivePhase = true; entry._interruptBeatAt = 0; persist();
          }
          if (view?.phase === 'completedSuccess' && entry.confirmed === true && !queuedUndelivered()
            && !entry._sawCompletedPhase) {
            entry._sawCompletedPhase = true; entry._completedPhaseAt = now(); persist();
          }
          const settledPossible = view === null
            || (Array.isArray(view.pending) && view.pending.length > 0)
            || view.running !== true
            || (view.phase != null && ['completedSuccess', 'completedInterrupted', 'error', 'failed'].includes(view.phase))
            || exitRecent;
          // R32-3：hub 与 direct feed 都提供 silentFor()。零帧超过阈值、且距上次保活读取也超过阈值时，
          // 这一轮不再挂等帧，落到下面的读取与分类路径做一次权威核对；有帧时计时重置、读取仍为 0。
          silentForMs = typeof feed?.silentFor === 'function' ? feed.silentFor() : 0;
          entry._silentMs = silentForMs; // 回执诊断：最近一次观察到的零帧时长
          silentProbe = (!settledPossible || entry.waiting_on === 'background') && silentForMs > config.silentProbeMs
            && (entry._silentProbeAt == null || now() - entry._silentProbeAt >= config.silentProbeMs);
          if (!settledPossible && !silentProbe) {
            // 订阅存活且仍在推帧才算进展；静默期间不刷新，后台推进器的无进展判定才能生效。
            if (silentForMs <= config.silentProbeMs) entry._lastProgressAt = now();
            // 记下输入行：跟订阅的运行中回合没有常规读取，而桌面历史窗口只有约 80 条。回合长过窗口时，
            // 等到结算才读就已经找不到输入行（R15 的边界滚出）。起跑后的前几秒补几次有界读取，把
            // 输入行的时间与行 id 记下来，之后的读取按 R18-4 续追。
            const pinAt = entry._pinAt ?? startedAt + (config.inputPinStartMs ?? DEFAULTS.inputPinStartMs);
            const pinPending = !inputFound && entry.input_created == null && view?.running === true
              && entry.delivery !== 'deferred' && entry.waiting_on !== 'queue' && entry._queueOwn !== true
              && (entry._pinTries ?? 0) < (config.inputPinTries ?? DEFAULTS.inputPinTries);
            if (pinPending && now() >= pinAt) {
              entry._pinTries = (entry._pinTries ?? 0) + 1;
              entry._pinAt = now() + (config.inputPinStepMs ?? DEFAULTS.inputPinStepMs) * 2 ** (entry._pinTries - 1);
              trace('pin-read', { try: entry._pinTries });
              const pin = await readHistory({ timeoutMs: remaining });
              if (pin.reason === 'exit') continue;
              if (pin.reason === 'aborted') { writeBack(); return { settled: false, aborted: true }; }
              if (pin.reason === 'budget') { writeBack(); return { settled: false }; }
              if (pin.ok) {
                failedReads = 0;
                if (absorb(pin.messages)) { writeBack(); return { settled: false }; }
              }
              if (signal?.aborted) { writeBack(); return { settled: false, aborted: true }; }
              continue; // 回循环顶重估预算与订阅；输入行记下后回到纯等帧
            }
            await waitFeedChange(pinPending ? Math.min(remaining, config.feedChunkMs, Math.max(1, pinAt - now()))
              : Math.min(remaining, config.feedChunkMs));
            if (signal?.aborted) { writeBack(); return { settled: false, aborted: true }; }
            continue; // 醒来回循环顶：重估预算/外部终态/feed 健康与门控
          }
          if (silentProbe) trace('silent-probe', { silent_ms: silentForMs });
          // R31-3：冷却只约束「零帧」的读取节奏；期间有帧到达立即放行——等后台/排队的新帧
          //（续接回合开始、工作结束）不能再等满 backgroundPollMs。
          const cooldownFrames = typeof feed?.status === 'function' ? feed.status()?.frames ?? null : null;
          const frameSinceCooldown = cooldownFrames != null && entry._cooldownFrames != null
            && cooldownFrames > entry._cooldownFrames;
          if (!silentProbe && now() < settleCooldownUntil && !frameSinceCooldown) {
            // 上轮对账未落定（投影反复待复核/分类判仍在跑）：冷却到点或有新帧再结算，不热循环连读
            const cooldownBeganAt = now();
            const waitMs = Math.min(Math.max(settleCooldownUntil - now(), 1), remaining);
            await waitFeedChange(waitMs);
            trace('cooldown', { ms: now() - cooldownBeganAt, planned: waitMs, frames: cooldownFrames });
            if (signal?.aborted) { writeBack(); return { settled: false, aborted: true }; }
            continue;
          }
          // 中断归属竞态：相位增量（completedInterrupted）与运行时退出事件分帧到达，相位几乎恒先到
          //（同一 WS 上先入队）。事件迟到 ≤几百 ms——结算前让一个短拍等它补全 exitCode/cause；
          // 事件真不来（真实桌面未推送该事件）每 5s 只等一拍，按相位归属（cause=session-interrupted）结算。
          if (!exitRecent && view?.phase === 'completedInterrupted'
            && (now() - (entry._interruptBeatAt ?? 0) > 5_000) && typeof feed.waitForChange === 'function') {
            entry._interruptBeatAt = now();
            entry._lastProgressAt = now();
            await feed.waitForChange({ signal, timeoutMs: Math.min(300, Math.max(remaining, 1)) });
            if (signal?.aborted) { writeBack(); return { settled: false, aborted: true }; }
            continue; // 回循环顶重估：事件已到则本轮带完整归属结算；没到走下面的相位归属
          }
          if (!exitRecent && view?.phase === 'completedInterrupted' && entry._sawLivePhase) {
            // 相位归属：中断终态已到引擎而退出事件缺席（生产桌面可能不推送）——同样按
            // runtime-interrupted 记账（exitCode/cause 缺省），取消结算不再依赖事件是否可达。
            // 见过活相位才归属：排除上一episode 的陈旧相位把未起跑的新输入误判成中断。
            entry._runtimeExit ??= { exitCode: null, signal: null, cause: 'session-interrupted',
              exitedAt: now(), at: now() };
          }
          feedGateActive = true; // 跳过静默戳确认：权威状态已到引擎（不依赖末条助手行 completed）
        } else {
          if (feed && feedEverLive && feedRecoverySince != null && now() - feedRecoverySince > config.feedRecoveryMaxMs
            && entry.state === 'working') {
            // R29-1：恢复窗耗尽仍拿不回订阅 → 明确「状态未确认」，不伪造成任何终态；句柄保留可续等。
            entry.state = 'unknown';
            entry.unknown_reason = 'state-unconfirmed';
            entry.state_unconfirmed_detail = { since: feedRecoverySince, at: now(),
              subState: feed.status?.()?.subState ?? null };
            persist();
            writeBack();
            return { settled: false };
          }
          // R31-2：轮询睡眠期间来了运行时退出事件立即醒（等后台 / 排队的轮询间隔是 15 秒）。
          // abort 监听器的挂摘在 pauseUnlessExit 里（R23：结束时摘掉，不在同一个 signal 上累积）。
          await pauseUnlessExit(Math.min(pollDelay, remaining));
          if (signal?.aborted) { writeBack(); return { settled: false, aborted: true }; }
          pollDelay = Math.min(pollDelay * config.pollBackoff, config.pollMaxMs);
          // R18-3：等后台期间（回合已结束、没有续接回合在跑）读取节奏降到 backgroundPollMs——
          // 不沿用回合内的快速轮询加每轮 classify（attach→detail≈5s）；回到回合运行后恢复原节奏
          if (entry.waiting_on === 'background') pollDelay = config.backgroundPollMs;
          if (entry.waiting_on === 'queue') pollDelay = config.backgroundPollMs; // R25-B：排队等待同样放慢节奏
          if (entry.waiting_on === 'deferred') pollDelay = Math.min(pollDelay, 5000); // R25-D：hub 排队中轻量轮询，发出后尽快接上
        }
        // R11：deadline 覆盖状态读取全程——readHistory（会话历史 RPC）同样受剩余预算约束，
        // 超预算即放弃本轮（working+wait_timed_out），不把预算撑爆。
        // R31-2：读取期间来了运行时退出事件立即放弃这次读取（迟到结果不采用），回循环顶按事件结算。
        const read = await readHistory({ timeoutMs: remaining });
        if (read.reason === 'exit') continue;
        if (read.reason === 'aborted') { writeBack(); return { settled: false, aborted: true }; }
        if (read.reason === 'budget') { writeBack(); return { settled: false }; }
        if (!read.ok) {
          failedReads += 1;
          // R3：连续读取失败（失联 ≠ 还在跑）——unknown + upstream-unreachable，句柄保留可续等
          if (failedReads >= (config.unreachableAfterReads ?? 3)) { writeBack(); return { settled: false, unreachable: true }; }
          continue;
        }
        failedReads = 0;
        if (silentProbe) {
          // 保活读取成功：下一轮计时从这次核对重新开始，零帧时不会连续读取。
          entry._silentProbeAt = now();
          trace('silent-probe-done', { ms: now() - startedAt });
          persist();
        }
        if (absorb(read.messages)) { writeBack(); return { settled: false }; }
        const stamp = quiescenceStamp(resultRows());
        const required = inputFound ? config.confirmPolls : config.fallbackConfirmPolls;
        stableCount = stamp && stamp === lastStamp ? stableCount + 1 : (stamp ? 1 : 0);
        lastStamp = stamp ?? lastStamp;
        // R29-1：feed 门控放行的这一轮不等静默戳确认——权威状态（phase/activeWorks/pending/运行时
        // 中断）已到引擎，读取只为取输出行与归属；末条助手行 completed 长期为 null 的中断形态由此不再卡死。
        // R31-3：订阅存活分支沿用 backgroundPollMs——等后台/排队的零帧冷却 15s；回到回合内恢复原节奏。
        if (entry.waiting_on === 'background' || entry.waiting_on === 'queue') pollDelay = config.backgroundPollMs;
        else if (entry.waiting_on === 'deferred') pollDelay = Math.min(pollDelay, 5000);
        settleCooldownUntil = now() + pollDelay; // 本轮未落定就冷却一个轮询间隔（结算成功会直接 return）
        entry._cooldownFrames = typeof feed?.status === 'function' ? feed.status()?.frames ?? null : null;
        if ((stamp && stableCount >= required) || feedGateActive) {
          // R11/R13：分类（含 readState 的 attach→detail）受预算约束——单次分类不超过剩余预算与
          // 自适应 cap（起点 classifyStartMs，超时翻倍至 classifyMaxMs，挂在 entry 上跨 wait 累积），
          // 既不把预算撑爆，也保证真实桌面秒级 readState 能拿到权威判据。
          writeBack();
          // R26：末尾续接行的归属未定时，分类只为取得后台工作列表——刚取过（5 秒内）就等下一轮，不连续占用权威读取
          if (resultRows().length !== lastFresh.length && entry._bgView && now() - entry._bgView.at < 5000) continue;
          const left = Math.min(budget - (now() - startedAt), entry._classifyCapMs ?? config.classifyStartMs);
          if (left <= 0) return { settled: false };
          let classifyTimer;
          const classifyTimeout = new Promise(resolve => {
            // 同 readTimeout：ref'd 保证必触发（分类挂起时它是唯一唤醒源）；race 结束即 clear
            classifyTimer = setTimeout(() => resolve('timeout'), left);
          });
          const heldBefore = entry.waiting_on;
          // R31-2：分类（读状态 RPC）期间来了运行时退出事件立即放弃这次分类——回循环顶按事件结算。
          // 被放弃的分类在拿到重启后的快照时自行作废（unhandledExit → 'abandoned'），不会改写句柄。
          const exitWatch = canWatchExit() ? watchExit() : null;
          const classifyBeganAt = now();
          let verdict;
          try {
            verdict = await Promise.race([
              classify({ budgetMs: left, boundaryRowId, authoritative: silentProbe, silentMs: silentForMs })
                .catch(() => 'blocked'),
              classifyTimeout,
              driveAborted,
              ...(exitWatch ? [exitWatch.done] : []),
            ]);
          } finally { clearTimeout(classifyTimer); exitWatch?.stop(); }
          trace('classify', { path: 'loop', ms: now() - classifyBeganAt, cap: left,
            verdict: typeof verdict === 'string' ? verdict : verdict?.state ?? 'view',
            source: entry.verdict_source ?? null, waiting_on: entry.waiting_on,
            blocked_by: verdict === 'blocked'
              ? (entry._blockReason ?? (entry.delivery === 'deferred' ? 'deferred'
                : inputFound === false ? 'no-input-row' : 'state')) : null });
          writeBack();
          if (verdict?.exitArrived) continue;
          if (verdict?.aborted) return { settled: false, aborted: true };
          if (verdict === 'timeout') {
            // R13：本轮 cap 覆盖不了 readState 时延——下一轮翻倍（≤ classifyMaxMs），直到拿到权威判据
            // 分类预算不足时逐次增加 cap；始终保持 waiting，不兜底成功。
            trace('classify-cap-timeout', { path: 'loop', cap: left });
            const previousCap = entry._classifyCapMs ?? config.classifyStartMs;
            entry._classifyCapMs = Math.min(previousCap * 2, config.classifyMaxMs);
            // 回合成功无法证明后台工作也已结束；快照超时不得兜底完成。
            // 历史明确失败/取消仍可直接结算。
            if (inputFound && ['completedInterrupted', 'error', 'failed'].includes(turnHeader)) {
              entry.state = turnHeader === 'completedInterrupted' ? 'cancelled' : 'failed';
              return { settled: true };
            }
            entry._classifyTimeouts = (entry._classifyTimeouts ?? 0) + 1;
            return { settled: false };
          }
          if (verdict === 'settled') return { settled: true };
          if (verdict === 'queue-stalled') return { queueStalled: true };
          // R26：等后台的等待态在本次分类里解除（后台已结束、归属要到这次快照才完整）→ 读取节奏立刻回到回合内
          if (heldBefore === 'background' && entry.waiting_on !== 'background') pollDelay = config.pollStartMs;
          // R18-2：有在途工作 → 不结算，驱动不退出（维持节奏继续轮询，续接回合结束后的下一轮
          // classify 重新判定）；权威判据已拿到，回退计数清零。
          entry._classifyTimeouts = 0;
          // R18-3：等后台的两类提前返回——stalled（结果无人消费）优先于 checkpoint（等太久）。
          // 句柄保持 working、可续等；checkpoint 送达后锚点在 wait 层重置为送达时刻。
          if (entry._stall) return { stalled: true };
          if (entry.waiting_on === 'background' && now() - (entry.turn_ended_at ?? startedAt) >= config.backgroundMaxMs) return { checkpoint: true };
        }
      }
    };



  /** R25-E：句柄上次回执的交互是否仍在 pending。false=已解决（可以恢复等待）；true=仍在；null=核对失败（按仍在处理）。 */
  const interactionStillPending = async (readers, entry, { budgetMs, signal } = {}) => {
    const ids = new Set((entry.pending ?? []).map(row => row?.interactionId).filter(Boolean));
    if (!ids.size) return false;
    let timer = null;
    let onAbort = null;
    try {
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(new Error('aborted'));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
      const verdict = await Promise.race([
        Promise.resolve().then(() => readers.readState(entry, { budgetMs: Math.min(budgetMs, config.classifyMaxMs) })),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('pending-check-timeout')), 5000); }),
        aborted,
      ]);
      const pending = Array.isArray(verdict?.pending) ? verdict.pending : [];
      return pending.some(row => ids.has(row?.interactionId));
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  };

  return {
    /** 受理回执后注册（幂等：同 target+session+inputId 同句柄——R20-E：不同设备的同名
     *  会话/输入是不同句柄；无 target 的旧 direct 句柄保持原键）。返回条目副本。 */
    register(fields = {}) {
      load();
      const { session_id, workspace, input_id, after_message_id = null, after_created = null,
        mode = 'send', delivery = null, deferred_text = null, deferred_command = null,
        deferred_payload = null, source_role = null, hub_operation_id = null, hub_proxy = false,
        confirmed = false, target = null, target_snapshot = null, auto_approve = true } = fields;
      if (!session_id || !input_id) throw Object.assign(new Error('注册等待句柄需要 session_id 与 input_id'), { code: 'invalid-arguments' });
      for (const entry of operations.values()) {
        if (entry.session_id === session_id && entry.input_id === input_id && (entry.target ?? null) === (target ?? null)) return { ...entry };
      }
      sweep();
      const entry = {
        operation_id: `op_${randomBytes(12).toString('hex')}`,
        session_id, workspace: workspace ?? null, input_id, after_message_id, mode,
        // R25-B：受理回执的投递方式（startNow / queue / guide）——queue 类输入要等自己的输入行落盘
        delivery,
        // R25-D：由 hub 排队时保存待发正文（随句柄落盘，hub 重启后继续派发；不进日志与回执）
        ...(deferred_text ? { deferred_text } : {}),
        // R28-A：手机 V4 排队的完整 wire 参数（含 attachments 等 payload）——不静默丢字段；
        // REST 排队保留原 body；来源角色用于手机队列面的最小展示（不是桌面队列投影）。
        ...(deferred_command ? { deferred_command } : {}),
        ...(deferred_payload ? { deferred_payload } : {}),
        ...(source_role ? { source_role } : {}),
        // R28-A：direct 代理句柄记录 hub 侧 operation_id，等待跨传输/跨进程都按它路由到 hub。
        ...(hub_operation_id ? { hub_operation_id, hub_proxy: hub_proxy === true } : {}),
        ...(delivery === 'deferred' ? { waiting_on: 'deferred' } : {}),
        // R18-4：注册时已知基准行的桌面时钟 created（发送前最后一条消息）——
        // 「登记前已在运行的后台工作」（preexisting_background）的判定锚；输入行自己的
        // created 由驱动在首次见到输入行时记录（input_created）。
        after_created: Number(after_created ?? 0) > 0 ? Number(after_created) : null,
        confirmed: confirmed === true,
        // R29-2：本任务回合里的工具审批是否自动批准（默认 true；send auto_approve=false 显式关闭）
        ...(auto_approve === false ? { auto_approve: false } : {}),
        state: confirmed === true ? 'working' : 'unknown',
        // R15：同毫秒注册的句柄 created_at 相同，created_seq 提供单调决胜键（sweeper 倒序调度用）
        created_at: now(), created_seq: ++registerSeq, result: null, result_at: null, pending: null,
        ...(target ? { target } : {}),
        // R20-E：受理时的完整目标快照（transport/account_id/device_ref/MID/SID；不含 JWT）——
        // 等待按句柄目标路由与核对，不受调用方默认设备/后续切换影响。
        ...(target_snapshot ? { target_snapshot } : {}),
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
    /** 单次等待（R5/R6）：预算内驱动到终态或预算耗尽；signal 可随时取消本次等待（不结算、不影响
     *  底层执行与其他 waiter）；同句柄并发等待在引擎内合并——首个 waiter 驱动读取，其余挂起等终态，
     *  驱动者结束后（预算/取消）挂起者按各自剩余预算接管。终态缓存后重复调用立即返回（不重新执行）。
     *  readers: { readHistory(op, {timeoutMs, kind}) -> {ok, messages:[摘要行]}（轻量、不占独占位；
     *               R31-2：kind='exit' 是运行时退出后的读取——读取方按 timeoutMs 设短上限并换键，
     *               不并入在途的常规读取；不支持该选项的读取方由引擎按 timeoutMs 放弃）,
     *             readState(op) -> {running, phase, lastError, pending}（权威分类，无协作模式副作用；
     *               可带 verdict_source 标识判据来源）,
     *             resolve(op, {interactionId, optionId}) -> respond 回执（R29-2 可选：句柄回合内的
     *               permission 审批默认自动批准，缺省 = 不自动批准、审批落 input_required 可见）,
     *             feed(op) -> null | { healthy(), view()（权威视图，inspect 同形状，零 RPC）,
     *               silentFor?()（距上帧毫秒数）, invalidate?(reason)（权威矛盾→重建）,
     *               lastRuntimeExit(), waitForChange({signal, timeoutMs}), status?() }
     *               （R29-1：订阅驱动分支的唤醒源与投影；缺省 = 既有轮询路径） } */
    async wait(readers, operationId, { budgetMs, requestedBudgetMs = null, signal = null, callerWait = false } = {}) {
      load();
      sweep();
      const rawEntry = operations.get(operationId);
      if (!rawEntry) throw Object.assign(new Error(`等待句柄不存在或不认识：${operationId}`), { code: 'operation-unknown' });
      const budget = Math.min(Math.max(Number(budgetMs) > 0 ? Number(budgetMs) : config.defaultBudgetMs, 250), config.maxBudgetMs);
      // 追踪上限锚点「最后一次有人等待」：只有真实调用方的等待刷新 last_waited_at（后台推进器的
      // 驱动传 callerWait=false 不刷新），字段随句柄落盘，hub 重启后同样适用。
      // R32-1：连接丢失原因只属于本次等待；续等是一次新连接上的新等待，不继承上次的断线事实。
      if (callerWait) { rawEntry.last_waited_at = now(); delete rawEntry.connection_lost; persist(); }
      // R4：TTL 过期判断统一走 get（wait 与 get 同口径，不返回过期结果体）
      const snapshotEntry = this.get(operationId);
      // unknown 快速回执：回执未确认（W01）或终态性 unknown（R15 边界滚出/无进展）——都不再驱动。
      // R3 失联的 unknown（confirmed 且无 reason）不在此列：继续驱动等恢复。
      if (snapshotEntry.state === 'unknown' && (snapshotEntry.unknown_reason || !snapshotEntry.confirmed)) {
        return this.render(rawEntry, { status: 'unknown', waitTimedOut: false, budget, requestedBudgetMs, elapsed: 0 });
      }
      // R25-E：input_required 可恢复——交互被作答（或用户在界面处理）后，同一句柄续等要回到等待。
      // 先做一次权威核对：该交互仍在 pending 才重复回执；已解决则复位为 working 继续驱动。
      if (snapshotEntry.state === 'input_required') {
        if ((await interactionStillPending(readers, rawEntry, { budgetMs: budget, signal })) !== false) {
          persist();
          return this.render(rawEntry, { status: 'input_required', waitTimedOut: false, budget, requestedBudgetMs, elapsed: 0 });
        }
        rawEntry.state = 'working';
        rawEntry.pending = null;
        persist();
      }
      // 排队中的输入「最后一次有人等待」起最长保留一个等待上限，超时转 unknown/stale（不是完成）；
      // 只要还有调用方续等就一直保留（锚点随等待刷新，落盘句柄重启后同样适用）
      if (rawEntry.state === 'working' && rawEntry.delivery === 'deferred'
        && now() - (rawEntry.last_waited_at ?? rawEntry.created_at ?? 0) >= config.maxBudgetMs) {
        this.markUntracked(operationId, 'stale');
        return this.render(rawEntry, { status: 'unknown', waitTimedOut: false, budget, requestedBudgetMs, elapsed: 0 });
      }
      if (['completed', 'failed', 'cancelled'].includes(snapshotEntry.state)) {
        persist(); // P3：终态落盘（重启恢复/后台推进器都依赖落盘的终态结论）
        return this.render(rawEntry, { status: snapshotEntry.state, waitTimedOut: false, budget, requestedBudgetMs, elapsed: 0,
          resultExpired: snapshotEntry.result_expired === true });
      }
      if (signal?.aborted) return this.render(rawEntry, { status: 'working', waitTimedOut: false, budget, requestedBudgetMs, elapsed: 0, aborted: true });
      const startedAt = now();
      const inflightKey = `${operationId}`;
      const driveState = { classifyTimeouts: 0, lastStamp: null, stableCount: 0, inputFound: false,
        turnClosed: false, turnHeader: null, lastFresh: [] }; // R11：静默状态跨 drive 传递（驱动者换代不重置）
      for (;;) {
        const remaining = budget - (now() - startedAt);
        if (remaining <= 0) return this.render(rawEntry, { status: 'working', waitTimedOut: true, budget, requestedBudgetMs, elapsed: now() - startedAt });
        if (signal?.aborted) return this.render(rawEntry, { status: 'working', waitTimedOut: false, budget, requestedBudgetMs, elapsed: now() - startedAt, aborted: true });
        let driver = inflight.get(inflightKey);
        let driveAbort = null;
        let onCallerAbort = null;
        if (!driver) {
          // R21：驱动者的中止器——调用方 signal 转发进来；本 waiter 预算到点时中止自己的驱动
          driveAbort = new AbortController();
          onCallerAbort = () => driveAbort.abort();
          if (signal?.aborted) driveAbort.abort();
          else signal?.addEventListener('abort', onCallerAbort, { once: true });
          // R23：驱动用「本 waiter 的完整预算 + 同一起点」算自己的剩余时间。此前传的是 remaining（已扣过
          // 已耗时间）又传 startedAt，驱动内部再扣一遍——接管发生在预算过半之后时，新驱动一算剩余 ≤ 0
          // 立即返回，外层循环无休眠地反复接管（每圈多挂一个监听器，增删是线性扫描 → 二次方 CPU），
          // 直到预算耗尽；期间事件循环被占死，上游心跳与 HTTP 应答一起停摆。
          driver = { promise: drive(readers, rawEntry, { budget, signal: driveAbort.signal, startedAt, driveState }) };
          driver.promise.finally(() => {
            signal?.removeEventListener('abort', onCallerAbort);
            if (inflight.get(inflightKey) === driver) inflight.delete(inflightKey);
            // driver 落终态可能晚于调用方 abort（wait 已返回）：只通知本句柄。这条路径没走 wait 的
            // 正常落盘分支，aborted 时补一次持久化；正常 wait 各分支的落盘保持原样。
            const state = rawEntry.state;
            if (!['completed', 'failed', 'cancelled'].includes(state)) return;
            if (signal?.aborted) persist();
            try { config.onSettled?.(operationId, { status: state }); } catch { /* 通知失败不影响落盘 */ }
          });
          inflight.set(inflightKey, driver);
        }
        // R8：挂起 waiter 用自己的 signal 独立监听——被 abort 时立即返回，不等驱动者预算，
        // 也不影响驱动者与其他 waiter（驱动者被 abort 时按既有交接逻辑由挂起者接管）
        let cleanupSelfAbort = null;
        const selfAborted = new Promise(resolve => {
          const onAbort = () => resolve(true);
          if (signal?.aborted) { resolve(true); return; }
          signal?.addEventListener('abort', onAbort, { once: true });
          cleanupSelfAbort = () => signal?.removeEventListener('abort', onAbort);
        });
        let outcome;
        let deadlineTimer = null;
        // R21：挂起 waiter 的预算独立于驱动者。驱动者按自己的预算读取（长等待可达小时级），
        // 短预算 waiter 不能跟着挂到驱动者收口；到自己的 deadline 即按预算耗尽回执（同句柄可续等）。
        const deadlineHit = new Promise(resolve => {
          deadlineTimer = setTimeout(() => resolve({ deadlineHit: true }), Math.max(0, remaining));
        });
        try {
          outcome = await Promise.race([driver.promise.catch(() => null), selfAborted.then(hit => (hit ? { selfAborted: true } : null)), deadlineHit]);
        } finally { cleanupSelfAbort?.(); clearTimeout(deadlineTimer); }
        if (signal?.aborted) return this.render(rawEntry, { status: 'working', waitTimedOut: false, budget, requestedBudgetMs, elapsed: now() - startedAt, aborted: true });
        if (outcome?.selfAborted) return this.render(rawEntry, { status: 'working', waitTimedOut: false, budget, requestedBudgetMs, elapsed: now() - startedAt, aborted: true });
        if (['completed', 'input_required', 'failed', 'cancelled'].includes(rawEntry.state)) {
          persist(); // P3：首次观察到终态即落盘（覆盖 classify/回合头/静默兜底全部结算路径）
          return this.render(rawEntry, { status: rawEntry.state, waitTimedOut: false, budget, requestedBudgetMs,
            elapsed: now() - startedAt, resultExpired: this.get(operationId).result_expired === true });
        }
        if (outcome?.deadlineHit) {
          // R21：驱动者到点——中止自己的驱动并把句柄立即交还扫描面（驱动在中止后的同一轮微任务里收口，
          // 已读到的进展先写回，随后才轮到调用方继续）；挂起 waiter 到点只影响自己，不动驱动者。
          if (driveAbort) {
            driveAbort.abort();
            if (onCallerAbort) signal?.removeEventListener('abort', onCallerAbort);
            if (inflight.get(inflightKey) === driver) inflight.delete(inflightKey);
          }
          driveState.writeBack?.();
          return this.render(rawEntry, { status: 'working', waitTimedOut: true, budget, requestedBudgetMs, elapsed: now() - startedAt });
        }
        // R15：终态性 unknown（边界滚出/无进展）立即回执，不再驱动
        if (rawEntry.state === 'unknown' && rawEntry.unknown_reason) {
          return this.render(rawEntry, { status: 'unknown', waitTimedOut: false, budget, requestedBudgetMs,
            elapsed: now() - startedAt });
        }
        // R25-B：排队输入被暂停/停滞——立即回执（句柄保持 working、可续等）
        if (outcome?.queueStalled) {
          persist();
          return this.render(rawEntry, { status: 'stalled', waitTimedOut: false, budget, requestedBudgetMs,
            elapsed: now() - startedAt, queueStall: rawEntry._queueStall ?? {} });
        }
        // R18-3：stalled——后台结果无人消费超过阈值：立即回执提醒调用方（句柄可续等：
        // 提醒消息开启新回合后继续跟踪，该回合结束时重新判定）
        if (outcome?.stalled) {
          persist();
          return this.render(rawEntry, { status: 'stalled', waitTimedOut: false, budget, requestedBudgetMs,
            elapsed: now() - startedAt, stall: rawEntry._stall ?? {} });
        }
        // R18-3：checkpoint——连续等后台超过上限：立即回执（句柄保持 working、可续等），
        // 计时锚点重置为送达时刻（续等可再挂满一个周期）
        if (outcome?.checkpoint) {
          rawEntry.turn_ended_at = now();
          persist();
          return this.render(rawEntry, { status: 'working', waitTimedOut: false, budget, requestedBudgetMs,
            elapsed: now() - startedAt, checkpoint: 'background-running' });
        }
        // 驱动者结束但未到终态（其预算耗尽/失联/取消）：若本 waiter 还有预算就接管驱动，否则按各自原因答复
        if (outcome?.unreachable) {
          if (signal?.aborted) return this.render(rawEntry, { status: 'working', waitTimedOut: false, budget, requestedBudgetMs, elapsed: now() - startedAt, aborted: true });
          return this.render(rawEntry, { status: 'unknown', waitTimedOut: false, budget, requestedBudgetMs,
            elapsed: now() - startedAt, unreachable: true, connectionLost: rawEntry.connection_lost ?? null });
        }
        const left = budget - (now() - startedAt);
        if (left <= 0) return this.render(rawEntry, { status: 'working', waitTimedOut: true, budget, requestedBudgetMs, elapsed: now() - startedAt });
      }
    },

    /** 对外回执（W02）：structuredContent 用；区分执行状态与等待超时（R4：过期在函数内计算）。
     *  R18-3：checkpoint / stalled 两类提前返回（句柄保持 working，均可同 operation_id 续等）。 */
    render(entry, { status, waitTimedOut, budget, requestedBudgetMs, elapsed, resultExpired = null,
      aborted = false, unreachable = false, connectionLost = null, checkpoint = null, stall = null, queueStall = null }) {
      const terminal = ['completed', 'input_required', 'failed', 'cancelled'].includes(entry.state);
      const expired = resultExpired === null
        ? (entry.state === 'completed' && entry.result_at !== null && now() - entry.result_at > config.resultTtlMs)
        : resultExpired;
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
        ...(entry.state === 'completed' ? { result: expired ? null : entry.result,
          ...(expired ? { result_expired: true, message: '结果已过保留窗口；用 zcode_task_inspect(view=history, session_id) 按会话读取' } : {}),
          ...(entry.turns != null ? { turns: entry.turns } : {}) } : {}),
        ...(entry.verdict_source ? { verdict_source: entry.verdict_source } : {}),
        // R32-3：断帧静默诊断——零帧毫秒数、权威探测次数、最近一次权威读取结果与 feed 状态
        ...(((entry._silentMs ?? 0) > 0 || (entry._silentProbeCount ?? 0) > 0) ? { silent_diagnostics: {
          silent_ms: entry._silentMs ?? 0,
          probe_count: entry._silentProbeCount ?? 0,
          last_authoritative: entry._lastSilentProbe?.authoritative ?? null,
          feed_state: entry._lastSilentProbe?.feed_state ?? null,
        } } : {}),
        // R31-1/R31-2：运行时退出后的结算依据（history / projection / exit-event）与输出是否完整
        //（result_partial：退出后的读取超时或失败，输出取自退出前最近一次读到的行）
        ...(entry.settle_path ? { settle_path: entry.settle_path } : {}),
        ...(entry.result_partial === true ? { result_partial: true } : {}),
        ...(entry.state === 'input_required' ? { pending: entry.pending ?? [] } : {}),
        // R29-2：等待期间自动批准过的审批（信息性——调用方可据此知道哪些工具调用被放行）
        ...(Array.isArray(entry.auto_approved) && entry.auto_approved.length ? { auto_approved: entry.auto_approved } : {}),
        ...(entry.state === 'failed' ? { ...(entry.last_error ? { last_error: entry.last_error } : {}) } : {}),
        // R29-1：运行时中断的取消带原因（reason=runtime-interrupted）与中断时点前的最后输出
        ...(entry.state === 'cancelled' ? {
          ...(entry.last_error ? { last_error: entry.last_error } : {}),
          ...(entry.result ? { result: entry.result } : {}),
        } : {}),
        // R18-6：本操作期间出现过的后台工作（终态回执照实带上——failed/cancelled 也带）与
        // 登记前已在运行的后台（信息性，不阻塞完成）
        ...(Array.isArray(entry.backgroundHistory) && entry.backgroundHistory.length
          ? { background: entry.backgroundHistory } : {}),
        ...(Array.isArray(entry.preexisting_background) && entry.preexisting_background.length
          ? { preexisting_background: { count: entry.preexisting_background.length,
            titles: entry.preexisting_background.map(item => item.title ?? item.workId) } } : {}),
        // 未完成 + 正在等后台：告知调用方任务未完成的原因
        ...(entry.state === 'working' && entry.waiting_on === 'background' && !checkpoint && !stall
          ? { waiting_on: 'background', background: entry.background ?? [] } : {}),
        ...(checkpoint ? { checkpoint, waiting_on: 'background', background: entry.background ?? [],
          message: '后台任务仍在运行，任务未完成；用同一 operation_id 继续等待' } : {}),
        ...(stall ? { stall_reason: 'background-result-unconsumed', waiting_on: 'background',
          background: entry.background ?? [], stalled_since: stall.since ?? null,
          hint: '后台任务已结束但 ZCode 未被唤醒来处理结果；发一条简短消息提醒它继续，然后用同一 operation_id 续等' } : {}),
        ...(entry.state === 'unknown' && !entry.confirmed ? { message: '该句柄的发送回执未被确认（如进程中断）；不确认执行是否已投递。请人工核对会话，不要重发同一任务' } : {}),
        ...(entry.state === 'unknown' && entry.unknown_reason ? {
          unknown_reason: entry.unknown_reason,
          message: entry.unknown_reason === 'boundary-scrolled-out'
            ? '本次执行的边界（输入行/基准消息）已滚出历史窗口，服务端无法再追踪其结果；用 zcode_task_inspect(view=history, session_id) 按会话人工核对，不要重新发送任务'
            : entry.unknown_reason === 'no-progress'
              ? '长时间无任何状态推进，服务端停止追踪该句柄；执行可能已完成或仍在进行，用 zcode_task_inspect(view=history, session_id) 按会话人工核对，不要重新发送任务'
              : `句柄不可追踪（${entry.unknown_reason}）；用 zcode_task_inspect(view=history, session_id) 按会话人工核对，不要重新发送任务`,
        } : {}),
        ...(status === 'unknown' && unreachable ? { error: 'upstream-unreachable',
          ...(connectionLost ? { connection_lost: connectionLost } : {}),
          message: connectionLost
            ? `桌面连接已断开（${connectionLost.reason}）；任务不受影响，句柄已保留，恢复后用同一 operation_id 续等，不要重新发送任务`
            : '桌面连接不可达（连续读取失败）；句柄已保留，恢复后可用同一 operation_id 续等，不要重新发送任务' } : {}),
        ...(aborted ? { aborted: true, message: '等待已取消（调用方断开）；执行不受影响，可同句柄续等' } : {}),
        // R25-B：延迟输入（输入行尚未落盘）的等待态与两类提前回执
        ...(entry.state === 'working' && entry.waiting_on === 'queue' && !queueStall
          ? { waiting_on: 'queue', queue: entry.queue ?? null,
            ...(entry._queueGoalStatus ? { goal: entry._queueGoalStatus } : {}) } : {}),
        ...(entry.state === 'working' && entry.waiting_on === 'deferred'
          ? { waiting_on: 'deferred', queue_position: entry.queue_position ?? null } : {}),
        ...(queueStall ? { stall_reason: queueStall.reason, waiting_on: 'queue', queue: entry.queue ?? null,
          stalled_since: queueStall.since ?? null,
          ...(queueStall.goal ? { goal: queueStall.goal } : {}),
          ...(queueStall.cause ? { cause: queueStall.cause } : {}),
          hint: queueStallHint(queueStall) } : {}),
        ...(!terminal && entry.state !== 'unknown' && !aborted && status !== 'unknown' && !checkpoint && !stall && !queueStall
          ? { message: entry.delivery === 'deferred'
            ? (waitTimedOut === true ? '等待预算耗尽，输入仍在 hub 队列中；用同一 operation_id 继续等待（不要重新发送任务）' : '输入已由 hub 排队，会话空闲后自动发送')
            : (waitTimedOut === true ? '等待预算耗尽，执行仍在进行；用同一 operation_id 继续等待（不要重新发送任务）' : '执行仍在进行') } : {}),
      };
    },
    /** R25-D：由 hub 排队、尚未发出的句柄（按登记先后）。 */
    deferredOperationIds() {
      load();
      sweep();
      return [...operations.values()]
        .filter(entry => entry.state === 'working' && entry.confirmed === true && entry.delivery === 'deferred')
        .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0) || (a.created_seq ?? 0) - (b.created_seq ?? 0))
        .map(entry => entry.operation_id);
    },
    /** R29-0：派发永久失败、可重新发送的句柄（浮层失败项；dismissed 的不再出现）。 */
    failedDeferredOperationIds() {
      load();
      sweep();
      return [...operations.values()]
        .filter(entry => entry.state === 'failed' && entry.delivery === 'deferred' && !entry.dismissed_at)
        .sort((a, b) => (a.failed_at ?? 0) - (b.failed_at ?? 0) || (a.created_seq ?? 0) - (b.created_seq ?? 0))
        .map(entry => entry.operation_id);
    },
    /** R25-D：排队位置（同会话内 1 起）；位置变化算真实进展。 */
    setDeferredPosition(operationId, position) {
      const entry = operations.get(operationId);
      if (!entry || entry.delivery !== 'deferred' || entry.queue_position === position) return;
      entry.queue_position = position;
      entry._lastProgressAt = now();
    },
    /** R25-D：记一次发送尝试（结果不明后的重试要先核对是否已送达）。
     *  R29-0：瞬时失败按指数退避重排（2s 起、30s 封顶）——句柄预算内持续重试，不丢不轰。 */
    noteDeferredAttempt(operationId) {
      const entry = operations.get(operationId);
      if (!entry) return;
      entry._deferAttempts = (entry._deferAttempts ?? 0) + 1;
      entry._deferNextAt = now() + Math.min(2000 * 2 ** (entry._deferAttempts - 1), 30_000);
    },
    /** R29-0：派发器跳过退避未到的句柄（时间由调用方注入，测试可控）。 */
    deferredRetryDue(operationId, at = now()) {
      const entry = operations.get(operationId);
      return !entry?._deferNextAt || entry._deferNextAt <= at;
    },
    /** R25-D：已发出的排队输入归位到原句柄（同一 input_id，调用方无感）。 */
    adoptDeferred(operationId, patch = {}) {
      load();
      sweep();
      const entry = operations.get(operationId);
      if (!entry || entry.delivery !== 'deferred' || entry.state !== 'working') return null;
      entry.delivery = patch.delivery ?? 'startNow';
      if (patch.input_id) entry.input_id = patch.input_id;
      if (patch.after_message_id !== undefined) entry.after_message_id = patch.after_message_id ?? null;
      if (patch.after_created !== undefined) entry.after_created = patch.after_created ?? null;
      delete entry.deferred_text;
      delete entry.deferred_command;
      delete entry.deferred_payload;
      entry.waiting_on = null;
      entry.queue_position = null;
      entry._lastProgressAt = now();
      persist();
      return { ...entry };
    },
    /** R25-D：排队输入无法发出（确定性失败）→ 终态 failed。
     *  R29-0：正文与完整命令保留（不再删）——失败项在 Hub 队列浮层可见（原因 + 重新发送），
     *  与排队中的句柄同一持久化口径；调用方不重新登记就能原样重发。 */
    failDeferred(operationId, lastError) {
      load();
      sweep();
      const entry = operations.get(operationId);
      if (!entry || entry.delivery !== 'deferred' || entry.state !== 'working') return null;
      entry.state = 'failed';
      entry.failed_at = now();
      entry.last_error = { recoverable: false, at: now(), ...(lastError ?? {}) };
      entry.waiting_on = null;
      entry.queue_position = null;
      persist();
      return { ...entry };
    },
    /** R29-0：失败项重新入队（浮层「重新发送」）——同一 commandId 原样重发，桌面按 sourceCommandId 幂等；
     *  已保留的 _deferAttempts 让重发前先对账历史/桌面队列，绝不重复执行。 */
    requeueDeferred(operationId) {
      load();
      sweep();
      const entry = operations.get(operationId);
      if (!entry || entry.state !== 'failed' || entry.delivery !== 'deferred') return null;
      if (!entry.deferred_text && !entry.deferred_command) return null;
      entry.state = 'working';
      delete entry.failed_at;
      delete entry.last_error;
      entry._deferNextAt = now();
      entry.waiting_on = 'deferred';
      persist();
      return { ...entry };
    },
    /** R28-A：取消尚未派发的 hub 队列输入 → 终态 cancelled（wait 链路原生识别）。
     *  仅 working+deferred 生效；与派发器竞争时同步落盘保证原子性。正文/完整命令不留盘。
     *  R29-0：failed 项的取消 = 浮层里移除失败项（dismissed_at，state 保持 failed 不改写事实）。 */
    cancelDeferred(operationId, { reason = null } = {}) {
      load();
      sweep();
      const entry = operations.get(operationId);
      if (!entry || entry.delivery !== 'deferred') return null;
      if (entry.state === 'failed') {
        if (entry.dismissed_at) return null;
        entry.dismissed_at = now();
        persist();
        return { ...entry };
      }
      if (entry.state !== 'working') return null;
      entry.state = 'cancelled';
      entry.cancelled_at = now();
      entry.cancel_reason = typeof reason === 'string' ? reason.slice(0, 200) : null;
      entry.waiting_on = null;
      entry.queue_position = null;
      delete entry.deferred_text;
      delete entry.deferred_command;
      delete entry.deferred_payload;
      persist();
      return { ...entry };
    },
    /** P3 后台推进器的扫描面：working 且已确认、且当前没有 waiter 在驱动（inflight）的句柄。
     *  有驱动者的条目由该 waiter 推进，不重复驱动；unknown（回执未确认）不自动结算。 */
    workingOperationIds() {
      load();
      sweep();
      const ids = [];
      for (const entry of operations.values()) {
        if (entry.state !== 'working' || entry.confirmed !== true) continue;
        if (entry.delivery === 'deferred') continue; // R25-D：尚未发出的排队输入由派发器负责，不参与推进
        if (inflight.has(entry.operation_id)) continue;
        ids.push(entry.operation_id);
      }
      return ids;
    },
    /** R17：当前正被 waiter 驱动（inflight）的句柄——sweeper 的 no-progress 计数必须跳过它们：
     *  客户端挂等中的条目由该 waiter 推进，sweeper 不得据指纹判「无进展」。 */
    inflightOperationIds() {
      return [...inflight.keys()];
    },
    /** R15：把 working 句柄标为终态性 unknown（宿主 sweeper 的无进展降级用）。
     *  终态性 unknown 不再被驱动/重发；错误只影响追踪，不影响底层执行。 */
    markUntracked(operationId, reason) {
      load();
      sweep();
      const entry = operations.get(operationId);
      if (!entry || entry.state !== 'working') return null;
      entry.state = 'unknown';
      entry.unknown_reason = String(reason ?? 'unknown');
      persist();
      return { ...entry };
    },
    /** 停止外部轮询用（测试注入时钟时手动驱动）；生产用不到。 */
    _operations: operations,
    _config: config,
  };
}
