// 同一套桌面业务供 direct 与 hub 使用；只经官方远控服务找会话，不读取本机数据库。
import { randomUUID } from 'node:crypto';
import { nativeRequest } from '../vendor/codex-mobile-bridge/renderer.mjs';
import { summarizeMessage, waitForReply } from './terminal.mjs';

/** pendingInteraction → 调用方可读形状（shared/zcode-protocol-v4/snapshot.ts 的 permission/userInput payload）。 */
const summarizeInteraction = row => {
  const payload = row?.payload && typeof row.payload === 'object' ? row.payload : {};
  const kind = row?.kind ?? payload.kind ?? null;
  const base = {
    interactionId: row?.interactionId ?? null, kind,
    createdAt: row?.createdAt ?? null, anchorRowId: row?.anchorRowId ?? null,
    answerable: kind === 'permission' || kind === 'userInput',
    ...(row?.autoResolution ? { autoResolution: row.autoResolution } : {}),
  };
  const options = Array.isArray(payload.options) ? payload.options : [];
  if (kind === 'permission') return { ...base, toolName: payload.toolName ?? null, toolCallId: payload.toolCallId ?? null,
    summary: payload.summary ?? '', freeText: payload.freeText === true,
    options: options.map(option => ({ optionId: option?.optionId ?? null, label: option?.label ?? '', kind: option?.kind ?? null })) };
  if (kind === 'userInput') return { ...base, prompt: payload.prompt ?? '', freeText: payload.freeText === true,
    toolName: payload.toolName ?? null,
    options: options.map(option => ({ optionId: option?.optionId ?? null, label: option?.label ?? '' })),
    ...(Array.isArray(payload.questions) && payload.questions.length ? { questions: payload.questions.map(question => ({
      question: question?.question ?? '', header: question?.header ?? null,
      multiSelect: question?.multiSelect === true,
      options: (Array.isArray(question?.options) ? question.options : []).map(option => ({
        value: option?.value ?? null, label: option?.label ?? '',
        ...(option?.description ? { description: option.description } : {}),
      })),
    })) } : {}) };
  return base;
};

/**
 * 交互答案构造（对齐官方 UI）：
 * - permission / 普通 userInput：{optionId} / {freeText} / {action}
 * - 表单类 userInput（payload.questions，如 AskUserQuestion）：option_id 命中某题选项的 value/label 时，
 *   按 ui/src/ElicitationDialog.tsx buildElicitationResponseContent 组成 {action:'accept', content:{answers, answer_N, answer}}
 */
const answerOf = (args, payload = null) => {
  if (args.action !== undefined) return { action: args.action };
  if (args.text !== undefined) return { freeText: args.text };
  const questions = Array.isArray(payload?.questions) ? payload.questions : [];
  const index = questions.findIndex(question =>
    (Array.isArray(question?.options) ? question.options : [])
      .some(option => option?.value === args.option_id || option?.label === args.option_id));
  if (index >= 0) {
    const question = questions[index];
    const picked = question.options.find(option => option?.value === args.option_id || option?.label === args.option_id)?.value ?? args.option_id;
    const content = { answers: { [question.question ?? String(index)]: picked }, [`answer_${index}`]: picked };
    if (questions.length === 1) content.answer = picked;
    return { action: 'accept', content };
  }
  return { optionId: args.option_id };
};

export function createSessionService({ request = nativeRequest, wait = waitForReply } = {}) {
  const call = (environment, action, fields, ttlMs = 30_000) =>
    request({ action, expiresAt: Date.now() + ttlMs, ...fields }, environment);
  const target = async (environment, sessionId) => {
    const { workspace } = await call(environment, 'target', { sessionId });
    if (!workspace) throw Object.assign(new Error('找不到会话所属工作区'), { code: 'session-not-found' });
    return workspace;
  };
  const wake = (environment, workspace, sessionId) =>
    environment.services.zcodeAgentService.ensureSessionReady({ workspacePath: workspace, sessionId });
  return {
    async models(environment) {
      const value = await call(environment, 'account', {});
      return { ok: true, models: value.models ?? [], currentModel: value.currentModel ?? null, currentEffort: value.currentEffort ?? null };
    },
    async create(environment, args) {
      const catalog = await this.models(environment);
      const model = catalog.models.find(row => row.id === args.model);
      if (!model) throw Object.assign(new Error('模型不在桌面可用目录中，请先调用 zcode_list_models'), { code: 'model-not-found' });
      const effort = args.effort ?? model.defaultEffort;
      if (model.efforts?.length && !model.efforts.includes(effort)) throw Object.assign(new Error('该模型不支持指定思考等级'), { code: 'invalid-effort' });
      const id = args.request_id;
      const ack = await call(environment, 'create', { workspace: args.workspace, body: {
        id, model: args.model, effort, firstMessage: args.text, projectKey: args.workspace,
      } }, 60_000);
      const sessionId = `sess_${id}`;
      return { ok: ack?.status === 'accepted' && ack?.result?.id === sessionId,
        ...(ack?.status === 'accepted' && ack?.result?.id === sessionId ? {} : { error: 'create-not-confirmed' }),
        session: { sessionId, workspace: args.workspace }, model: args.model, effort, ack };
    },
    async list(environment, args) {
      const tree = await environment.services.projectService.readTree({});
      const rows = tree.tasks.filter(row => !row.deleted && (!row.hostId || row.hostId === 'local') &&
        (!args.workspace || row.workspacePath === args.workspace) &&
        (!args.q || String(row.title || '').toLowerCase().includes(args.q.toLowerCase())))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return { ok: true, total: rows.length, sessions: rows.slice(0, args.limit ?? 50).map(row => ({
        sessionId: row.taskId, title: row.title || '', workspacePath: row.workspacePath,
        archived: Boolean(row.archived), updatedAt: row.updatedAt || null,
      })) };
    },
    async history(environment, args) {
      const workspace = await target(environment, args.session_id);
      await wake(environment, workspace, args.session_id);
      const value = await call(environment, 'history', { workspace, sessionId: args.session_id });
      const messages = Array.isArray(value.messages) ? value.messages : [];
      const picked = messages.slice(-(args.limit ?? 20));
      return { ok: true, session: { sessionId: args.session_id, workspace,
        title: value.session?.title ?? null, status: value.session?.status ?? null },
      totalMessages: messages.length, messages: args.full ? picked : picked.map(summarizeMessage) };
    },
    async send(environment, args) {
      // direct/hub 通用：提交与等待拆开（FIX-09）。hub 模式下提交是队列里的短任务；
      // 等待由 server 在队列外执行（每次轮询独立入队，模型回复不占执行位）。
      const submitted = await this.submitSend(environment, args);
      if (!submitted.ok) return submitted;
      const reply = args.wait_seconds > 0
        ? await wait(environment, {
            workspace: submitted.session.workspace, sessionId: submitted.session.sessionId,
            afterMessageId: submitted.afterMessageId, inputId: submitted.inputId,
          }, args.wait_seconds)
        : null;
      return { ok: true, session: submitted.session, mode: submitted.mode, ack: submitted.ack, reply };
    },

    /** 会话权威状态：attach→detail→detach。返回待回答交互与可停止信息（官方 detail 快照）。 */
    async state(environment, args) {
      const sessionId = args.session_id;
      const workspace = await target(environment, sessionId);
      await wake(environment, workspace, sessionId);
      await call(environment, 'attach', { workspace, sessionId }, 60_000);
      try {
        const detail = await call(environment, 'detail', { workspace, sessionId });
        const snapshot = detail?.snapshot;
        if (!snapshot) throw Object.assign(new Error('原生会话状态不可用（订阅未就绪），请重试'), { code: 'state-unavailable' });
        const activeWorks = (Array.isArray(snapshot.control?.activeWorks) ? snapshot.control.activeWorks : [])
          .map(work => ({ kind: work?.kind ?? null, foregroundExecutionId: work?.foregroundExecutionId ?? null, startedAt: work?.startedAt ?? null }));
        return {
          ok: true,
          session: { sessionId, workspace, title: snapshot.meta?.title ?? null, phase: snapshot.control?.phase ?? null },
          pending: (Array.isArray(snapshot.pendingInteractions) ? snapshot.pendingInteractions : []).map(summarizeInteraction),
          canStop: snapshot.control?.canStop === true,
          activeWorks,
        };
      } finally {
        await call(environment, 'detach', { workspace, sessionId }, 5000).catch(() => {});
      }
    },

    /** 停止当前前台执行（官方 Stop 按钮同门控：control.canStop + activeWorks.foregroundExecutionId）。 */
    async stop(environment, args) {
      const sessionId = args.session_id;
      const workspace = await target(environment, sessionId);
      await wake(environment, workspace, sessionId);
      await call(environment, 'attach', { workspace, sessionId }, 60_000);
      try {
        const detail = await call(environment, 'detail', { workspace, sessionId });
        const control = detail?.snapshot?.control;
        const executionId = (Array.isArray(control?.activeWorks) ? control.activeWorks : [])
          .map(work => work?.foregroundExecutionId).find(id => typeof id === 'string' && id) ?? null;
        if (control?.canStop !== true || !executionId) {
          return { ok: false, error: 'not-running', session: { sessionId, workspace }, canStop: false,
            message: '会话当前没有可停止的前台执行（与官方 Stop 按钮同门控）' };
        }
        let ack;
        try {
          ack = await call(environment, 'stop', { workspace, sessionId, body: { id: randomUUID(), executionId } });
        } catch (error) {
          // detail 与 stop 之间执行已收尾：按"当前没有可停执行"返回，不做重试
          if (/execution has ended or changed/i.test(String(error?.message || ''))) {
            return { ok: false, error: 'not-running', session: { sessionId, workspace }, canStop: false,
              message: '前台执行已结束或已变化；重新读取状态确认' };
          }
          throw error;
        }
        if (ack?.status === 'accepted') return { ok: true, session: { sessionId, workspace }, executionId, ack };
        return { ok: false, error: 'stop-not-accepted', session: { sessionId, workspace }, executionId, ack };
      } finally {
        await call(environment, 'detach', { workspace, sessionId }, 5000).catch(() => {});
      }
    },

    /** 回答待处理交互（官方 resolveInteraction 命令）；三种答案恰好其一。 */
    async respond(environment, args) {
      const sessionId = args.session_id;
      const interactionId = args.interaction_id;
      const workspace = await target(environment, sessionId);
      await wake(environment, workspace, sessionId);
      await call(environment, 'attach', { workspace, sessionId }, 60_000);
      // 先读权威 pending，按交互形状组装答案（表单类需要 questions 上下文）
      const detail = await call(environment, 'detail', { workspace, sessionId }).catch(() => null);
      const interaction = (Array.isArray(detail?.snapshot?.pendingInteractions) ? detail.snapshot.pendingInteractions : [])
        .find(row => row?.interactionId === interactionId) ?? null;
      const answer = answerOf(args, interaction?.payload ?? null);
      let ack;
      try {
        ack = await call(environment, 'respond', { workspace, sessionId, body: { id: randomUUID(), interactionId, answer } });
      } catch (error) {
        // renderer 在 pending 列表里找不到该交互：已被页面/其他客户端解决，或已过期
        if (/interaction has ended or changed|interaction-not-found/i.test(String(error?.message || ''))) {
          return { ok: false, error: 'interaction-already-resolved', session: { sessionId, workspace }, interactionId,
            message: '该交互已结束或已被解决；重新读取会话状态可确认最新 pending' };
        }
        throw error;
      } finally {
        await call(environment, 'detach', { workspace, sessionId }, 5000).catch(() => {});
      }
      if (ack?.status === 'accepted') return { ok: true, session: { sessionId, workspace }, interactionId, answer, ack };
      if (ack?.status === 'noop') return { ok: false, error: 'interaction-already-resolved', session: { sessionId, workspace }, interactionId, answer, ack };
      return { ok: false, error: 'interaction-not-resolved', session: { sessionId, workspace }, interactionId, answer, ack };
    },

    /** 发送提交：target→wake→边界 history→attach→send→detach。返回边界信息供队列外等待。
     *  不包含模型回复等待——那是长等待，不允许占用调度执行位（INV-04）。 */
    async submitSend(environment, args) {
      const sessionId = args.session_id;
      const workspace = await target(environment, sessionId);
      await wake(environment, workspace, sessionId);
      // 等待必须以投递前的消息为边界，排队时不能把旧助手回复当成本次结果。
      const before = args.wait_seconds > 0 ? await call(environment, 'history', { workspace, sessionId }) : null;
      const last = before?.messages?.at(-1)?.info;
      const afterMessageId = last?.messageId ?? last?.id;
      await call(environment, 'attach', { workspace, sessionId }, 60_000);
      let ack;
      const commandId = randomUUID();
      try {
        try {
          ack = await call(environment, 'send', { workspace, sessionId,
            body: { id: commandId, text: args.text, mode: args.mode === 'guide' ? 'steer' : args.mode ?? 'send' } });
        } catch (error) {
          // 撞上待回答交互：把 pending 列表带给调用方（保留"忙"的原错误路径）
          if (!/awaiting input/i.test(String(error?.message || ''))) throw error;
          const detail = await call(environment, 'detail', { workspace, sessionId }).catch(() => null);
          const pending = (Array.isArray(detail?.snapshot?.pendingInteractions) ? detail.snapshot.pendingInteractions : []).map(summarizeInteraction);
          if (!pending.length) throw error;
          return { ok: false, error: 'awaiting-input', session: { sessionId, workspace }, pending,
            message: '会话正在等待交互回答；先调用 zcode_resolve_interaction（可用 zcode_read_session include_state 查看）' };
        }
      } finally {
        await call(environment, 'detach', { workspace, sessionId }, 5000).catch(() => {});
      }
      if (ack?.status !== 'accepted') return { ok: false, error: 'send-not-accepted', session: { sessionId, workspace }, ack };
      return {
        ok: true, session: { sessionId, workspace }, mode: args.mode ?? 'send', ack,
        afterMessageId: afterMessageId ?? null,
        inputId: ack.result?.inputId ?? commandId,
      };
    },
  };
}
