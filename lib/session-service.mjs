// 同一套桌面业务供 direct 与 hub 使用；只经官方远控服务找会话，不读取本机数据库。
import { randomUUID } from 'node:crypto';
import { nativeRequest } from '../vendor/codex-mobile-bridge/renderer.mjs';
import { summarizeMessage, waitForReply } from './terminal.mjs';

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
        ack = await call(environment, 'send', { workspace, sessionId,
          body: { id: commandId, text: args.text, mode: args.mode === 'guide' ? 'steer' : args.mode ?? 'send' } });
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
