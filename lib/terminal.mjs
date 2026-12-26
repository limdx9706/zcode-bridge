// 终端：复用 codex-mobile-bridge 打包的官方协议，经智谱 relay 接到桌面 ZCode。
// 本文件只做三件事——建连接、把动作翻成 nativeRequest 的请求、断开。协议细节全在 vendored 模块里。
import { randomUUID } from 'node:crypto';
import { nativeRequest } from '../vendor/codex-mobile-bridge/renderer.mjs';

/** 连接 → 执行 → 必定断开。终端名额同一时刻只有一个，用完就还回去。waitForDevice：设备暂时离线时等它回来，上限 timeoutMs。
 *  deps：官方协议依赖注入（fetcher/createSocket）——测试把对 zcode.z.ai 的请求改指受控夹具。
 *  onState：连接状态观察回调，断线事件带 reason；environment.connectionLoss() 与 onConnectionLoss() 供等待侧即时察觉。 */
export async function withRelay({ jwt, link, timeoutMs = 60_000, waitForDevice = false, signal, deps, onState }, run) {
  let loss = null;
  const lossListeners = new Set();
  const observe = value => {
    if (value?.connected === false && !loss) {
      loss = { reason: value.reason ?? 'disconnected', at: Date.now() };
      for (const listener of [...lossListeners]) {
        try { listener(loss); } catch { /* 观察者的失败不影响传输 */ }
      }
    }
    onState?.(value);
  };
  const { createRelay } = await import('../vendor/codex-mobile-bridge/zcode-official/runtime.mjs');
  const relay = await createRelay({ jwt, link, timeoutMs, waitForDevice, signal, onState: observe }, deps);
  const environment = {
    services: relay.services,
    contexts: [],
    state: relay.state,
    storage: relay.storage,
    acquireWorkspace: relay.acquireWorkspace,
    clientMode: 'web-remote-replayable',
    relay,
    connectionLoss: () => loss,
    onConnectionLoss: listener => {
      if (loss) listener(loss);
      else lossListeners.add(listener);
      return () => lossListeners.delete(listener);
    },
  };
  try {
    return await run({ relay, environment });
  } finally {
    relay.dispose();
  }
}

const call = (environment, action, fields, ttlMs = 20_000) =>
  nativeRequest({ action, expiresAt: Date.now() + ttlMs, ...fields }, environment);

/** 给人看的连接信息，不含任何凭据。 */
export function describeRelay(relay) {
  return {
    device: relay.device?.name || null,
    desktopAppVersion: relay.bootstrap?.desktopAppVersion ?? null,
    bridgedWorkspace: relay.bridge?.workspaceKey ?? null,
    workspaces: (relay.bootstrap?.workspaces ?? []).map(row => ({
      path: row.workspacePath,
      kind: row.kind,
      remote: Boolean(row.workspaceIdentity),
    })),
  };
}

/**
 * 4.1.x 起会话有显式生命周期：闲置会话处于休眠，任何读写都不会隐式唤醒它，
 * 会直接报 -32004 "Session runtime is not ready"。先调 ensureSessionReady（与手机端打开任务一致）。
 */
export async function wake(environment, { workspace, sessionId }) {
  await environment.services.zcodeAgentService.ensureSessionReady({ workspacePath: workspace, sessionId });
}

/** 只读：读某个会话最近的可见消息（不需要 attach）。 */
export function history(environment, { workspace, sessionId }) {
  return call(environment, 'history', { workspace, sessionId }, 30_000);
}

/** 列任务。需要一个该工作区里的会话当锚点来确认运行时身份。 */
export function listTasks(environment, { workspace, sessionId }) {
  return call(environment, 'list', { workspace, sessionId });
}

/** 发消息：attach → sendText → detach。mode：send（空闲时立即发）/ queue（排队）/ guide（回合中插话）。 */
export async function sendText(environment, { workspace, sessionId, text, mode = 'send' }) {
  await call(environment, 'attach', { workspace, sessionId }, 60_000);
  try {
    return await call(environment, 'send', { workspace, sessionId, body: { id: randomUUID(), text, mode: mode === 'guide' ? 'steer' : mode } });
  } finally {
    await call(environment, 'detach', { workspace, sessionId }, 5000).catch(() => {});
  }
}

/** 把一条消息压成摘要：角色、可见文字、工具调用名与状态、是否有思考过程。 */
export function summarizeMessage(message) {
  // 回合头行（R9）：携带本回合终结状态（running/completedSuccess/completedInterrupted/error…）。
  // 等待引擎用它判定本次回合的收尾（优先于会话级 phase）；摘要行保留 kind+state 两个小字段。
  const headerKind = message?.info?.kind ?? message?.kind;
  if (headerKind === 'turnHeader') {
    const info = message?.info ?? {};
    return { kind: 'turnHeader', id: info.messageId ?? message?.turnId ?? null,
      state: message?.state ?? info.state ?? null, completed: null, text: '', tools: [], reasoningChars: 0, sourceCommandId: null };
  }
  const info = message?.info ?? {};
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const text = parts.filter(part => part?.type === 'text').map(part => String(part.text ?? '')).join('\n');
  const tools = parts.filter(part => part?.type === 'tool').map(part => ({
    tool: part.tool ?? null,
    status: part.state?.status ?? null,
  }));
  const reasoningChars = parts.filter(part => part?.type === 'reasoning')
    .reduce((sum, part) => sum + String(part.text ?? '').length, 0);
  // R25-A：插话行标记（回合进行中的 guide 输入，官方路由 guide / 界面 user_steer）。
  // 五种落库形状任一命中即为 true——等待引擎据此让插话行不作回合边界（sliceFresh），
  // 不再依赖「分类时回合仍在跑」的时序推断（R24 的补登记在分类晚于回合结束时来不及）。
  const meta = info?.metadata ?? {};
  const steer = meta.turnSteerDelivery === 'guide'
    || meta.inputPresentation === 'user_steer'
    || meta.conversationInputIntent?.steer?.state === 'guided'
    || meta.conversationInputIntent?.delivery?.admitted === 'guide'
    || meta.inputIntent?.admittedDelivery === 'guide';
  return {
    id: info.messageId ?? info.id ?? null,
    role: info.role ?? null,
    created: info.time?.created ?? null,
    completed: info.time?.completed ?? null,
    // R26：父行 id——助手行指向发起这段输出的用户行（历史接口字段 parentMessageId，落库字段名 parentID）。
    // 后台唤醒的续接回合的父行是界面历史不返回的合成输入：父行不在窗口里即续接回合，等待引擎据此
    // 判断每条输出属于哪次输入发起的运行（lib/execution-wait.mjs attributeRun）。
    parentId: info.parentMessageId ?? info.parentID ?? null,
    // 本次输入标记（0.6.0 等待引擎的边界判据）：用户行携带 ack.inputId（4.1.2 实测形状），
    // 摘要行保留这一小字段即可驱动边界匹配，不需要为等待拉原始 full 历史
    sourceCommandId: info?.metadata?.inputIntent?.sourceCommandId
      ?? info?.metadata?.conversationInputIntent?.sourceCommandId ?? null,
    steer,
    text,
    tools,
    reasoningChars,
  };
}

/** 交给调用方的摘要行：去掉等待引擎内部使用的父行 id（R26）——它只在引擎读取历史时需要，不进工具回执。 */
export const publicSummary = history => (Array.isArray(history?.messages)
  && history.messages.some(row => row && typeof row === 'object' && 'parentId' in row)
  ? { ...history, messages: history.messages.map(({ parentId, ...row }) => row) }
  : history);

/** 发完后等 ZCode 的回复：以最后一条助手消息稳定下来为准。超时返回 { status: 'timeout' }。 */
export async function waitForReply(environment, { workspace, sessionId, afterMessageId, inputId }, waitSec, { pollMs = 3000, readHistory = history } = {}) {
  const deadline = Date.now() + waitSec * 1000;
  let lastStable = null;
  let sameCount = 0;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
    const value = await readHistory(environment, { workspace, sessionId });
    let raw = value.messages ?? [];
    if (inputId) {
      // 4.1.2 实测：用户消息 metadata.*InputIntent.sourceCommandId 对应 ack.result.inputId。
      // 排队消息尚未入历史时，前一回合的新回复也不能结算本次等待。
      const userIndex = raw.findIndex(message => message.info?.role === 'user' &&
        [message.info?.metadata?.inputIntent?.sourceCommandId,
          message.info?.metadata?.conversationInputIntent?.sourceCommandId].includes(inputId));
      if (userIndex < 0) continue;
      const userId = raw[userIndex].info.messageId ?? raw[userIndex].info.id;
      const nextUser = raw.findIndex((message, index) => index > userIndex && message.info?.role === 'user');
      raw = raw.slice(userIndex + 1, nextUser < 0 ? undefined : nextUser)
        .filter(message => message.info?.parentMessageId === undefined || message.info.parentMessageId === userId);
    }
    const messages = raw.map(summarizeMessage);
    const boundary = afterMessageId ? messages.findIndex(message => message.id === afterMessageId) : -1;
    const fresh = boundary >= 0 ? messages.slice(boundary + 1) : messages;
    const last = fresh.at(-1) ?? null;
    const stamp = last && last.role === 'assistant' && last.text.trim() && last.completed ? `${last.id}:${last.text.length}` : null;
    sameCount = stamp && stamp === lastStable ? sameCount + 1 : 0;
    lastStable = stamp;
    if (sameCount >= 1) return { status: 'replied', ...last };
  }
  return { status: 'timeout' };
}
