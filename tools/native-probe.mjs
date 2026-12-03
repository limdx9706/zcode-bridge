#!/usr/bin/env node
// 原生服务探针：在独占测试窗口内经 direct relay 调用 desktop 原生服务。
// 用途（对应计划 2.3 / PW-E07 / DEV-03）：
//   - 观察 snapshot：pendingInteractions / inputRouting / revision
//   - 探测/调用 snoozeInteractionAutoResolution（暂停 QA 交互的自动结束）
//   - resolveInteraction 兜底清理（测试会话遗留 pending 时）
// 注意：direct 连接会顶替常驻 hub 的桥槽位——只能在独占窗口内运行，退出即释放。
//
// 用法：
//   node tools/native-probe.mjs snapshot --workspace <路径> --session <sess_id>
//   node tools/native-probe.mjs raw --action <nativeRequest action> --json '{"workspace":...}'
//   node tools/native-probe.mjs snooze --workspace <路径> --session <sess_id> --interaction <id> [--ms 600000]
//   node tools/native-probe.mjs resolve --workspace <路径> --session <sess_id> --interaction <id> [--answer '{"text":"..."}'|--option <optionId>]
import fs from 'node:fs';
import { loadAuth, loadLink } from '../lib/auth.mjs';
import { withRelay } from '../lib/terminal.mjs';
import { nativeRequest } from '../vendor/codex-mobile-bridge/zcode-official/runtime.mjs';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const command = process.argv[2] || '';
const workspace = argValue('--workspace');
const sessionId = argValue('--session');
const ttl = Number(argValue('--ttl') || 30000);

const auth = loadAuth();
const link = loadLink();
if (!auth?.jwt || !link) {
  console.error('缺少本地登录或远控链接（zcode-bridge login --link）');
  process.exit(2);
}
const call = (environment, action, fields) =>
  nativeRequest({ action, expiresAt: Date.now() + ttl, ...fields }, environment);

const out = await withRelay({ jwt: auth.jwt, link, timeoutMs: 60000 }, async ({ environment }) => {
  if (command === 'snapshot') {
    if (!workspace || !sessionId) throw new Error('snapshot 需要 --workspace 与 --session');
    const value = await call(environment, 'detail', { workspace, sessionId });
    const snapshot = value.snapshot ?? null;
    if (!snapshot) return { noSnapshot: true, detail: value };
    return {
      sessionId: snapshot.sessionId,
      revision: snapshot.revision,
      logEpoch: snapshot.logEpoch,
      status: snapshot.projection?.status ?? null,
      inputRouting: snapshot.inputRouting ?? null,
      pendingInteractions: snapshot.pendingInteractions ?? [],
      activeWorks: snapshot.control?.activeWorks ?? [],
      queue: snapshot.queue?.items ?? [],
      config: snapshot.config ?? null,
      capabilities: value.capabilities ?? null,
    };
  }
  if (command === 'raw') {
    const action = argValue('--action');
    const fields = JSON.parse(argValue('--json') || '{}');
    return call(environment, action, fields);
  }
  if (command === 'snooze') {
    if (!workspace || !sessionId || !argValue('--interaction')) throw new Error('snooze 需要 --workspace --session --interaction');
    const agent = environment.services.zcodeAgentService;
    if (typeof agent.snoozeInteractionAutoResolution !== 'function')
      return { supported: false, message: '当前桌面服务无 snoozeInteractionAutoResolution' };
    const result = await agent.snoozeInteractionAutoResolution({
      workspacePath: workspace, sessionId,
      interactionId: argValue('--interaction'),
      durationMs: Number(argValue('--ms') || 600000),
    });
    return { supported: true, result };
  }
  if (command === 'resolve') {
    if (!workspace || !sessionId || !argValue('--interaction')) throw new Error('resolve 需要 --workspace --session --interaction');
    const answerText = argValue('--answer');
    const optionId = argValue('--option');
    const answer = optionId ? { optionId } : answerText ? JSON.parse(answerText) : undefined;
    return call(environment, 'respond', { workspace, sessionId, body: { id: `probe-${Date.now()}`, interactionId: argValue('--interaction'), answer } });
  }
  throw new Error(`未知命令：${command}（支持 snapshot/raw/snooze/resolve）`);
});
console.log(JSON.stringify(out, null, 1));
