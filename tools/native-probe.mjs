#!/usr/bin/env node
// 原生服务探针（FIX-03，关闭 REV-06）：
//   默认 --via-hub：所有调用经候选 hub 的 /v1/admin/probe（hub 进程内同一受管上游执行），
//   不建立第二个桌面连接——direct 连接会顶替 hub 的桥槽位，绝不能用于观察正在运行的候选。
//   --direct-force：救援通道，仅当候选 hub 未运行（且独立于正式验收窗口）时允许。
//
// renderer 语义（vendor/codex-mobile-bridge/renderer.mjs）：
//   detail/respond 需要 live lease——必须先 attach 再取 snapshot / resolve，退出前 detach；
//   snooze 是 sendConversationCommandV4 的命令类型 snoozeInteractionAutoResolution
//   （zcode-protocol-v4/command.ts:342），不是 agent 服务方法。
//
// 用法：
//   node tools/native-probe.mjs snapshot --workspace <路径> --session <sess_id> [--via-hub URL --admin-token T]
//   node tools/native-probe.mjs snooze   --workspace <路径> --session <sess_id> --interaction <id> [--ms 600000]
//   node tools/native-probe.mjs resolve  --workspace <路径> --session <sess_id> --interaction <id> [--answer '{"text":"..."}'|--option <id>]
//   node tools/native-probe.mjs raw      --action <nativeRequest action> --json '{"workspace":...}'
import fs from 'node:fs';
import net from 'node:net';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const hasFlag = name => process.argv.includes(name);
const command = process.argv[2] || '';
const workspace = argValue('--workspace');
const sessionId = argValue('--session');
const interaction = argValue('--interaction');
const ttl = Number(argValue('--ttl') || 30000);
const viaHub = argValue('--via-hub') || process.env.ZCODE_PROBE_HUB_URL || 'http://127.0.0.1:18791';
const directForce = hasFlag('--direct-force');

const readToken = () => {
  const explicit = argValue('--admin-token');
  if (explicit) return explicit;
  // 从候选 hub env.json 读管理令牌（0600，不回显）
  const envPath = '.local/mobile-native/current-run-id.txt';
  try {
    const runId = fs.readFileSync(envPath, 'utf8').trim();
    const env = JSON.parse(fs.readFileSync(`.local/mobile-native/${runId}/candidate-hub/env.json`, 'utf8'));
    return env.ZCODE_HUB_ADMIN_TOKEN || null;
  } catch {
    return null;
  }
};

const portOf = url => Number(new URL(url).port) || (new URL(url).protocol === 'https:' ? 443 : 80);
const hostOf = url => new URL(url).hostname;

const portListening = (host, port, timeoutMs = 800) => new Promise(resolve => {
  const socket = net.connect({ host, port });
  const done = value => { socket.destroy(); resolve(value); };
  socket.setTimeout(timeoutMs);
  socket.once('connect', () => done(true));
  socket.once('timeout', () => done(false));
  socket.once('error', () => done(false));
});

async function hubCall(action, fields) {
  const token = readToken();
  if (!token) {
    console.error('--via-hub 需要管理令牌（--admin-token 或候选 env.json）');
    process.exit(2);
  }
  const response = await fetch(new URL('/v1/admin/probe', viaHub), {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action, fields, ttl_ms: ttl }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`hub probe ${action} 失败：${payload?.error || response.status} ${payload?.message || ''}`);
  return payload.result;
}

const lease = {
  attached: false,
  async ensure() {
    if (this.attached) return;
    const result = await hubCall('attach', { workspace, sessionId, body: null });
    // renderer attach 无 ticket 时返回 {binding, subscriptionId}； detached/异常会直接抛
    this.attached = true;
    return result;
  },
  async release() {
    if (!this.attached) return;
    await hubCall('detach', { workspace, sessionId }).catch(() => {});
    this.attached = false;
  },
};

let out;
if (!['snapshot', 'raw', 'snooze', 'resolve'].includes(command)) {
  console.error(`未知命令：${command}（支持 snapshot/raw/snooze/resolve）`);
  process.exit(2);
}
if (command !== 'raw' && (!workspace || !sessionId)) {
  console.error(`${command} 需要 --workspace 与 --session`);
  process.exit(2);
}

if (!directForce) {
  out = await (async () => {
    if (command === 'raw') {
      const action = argValue('--action');
      const fields = JSON.parse(argValue('--json') || '{}');
      return hubCall(action, fields);
    }
    // detail/respond 需要 live lease：先 attach（幂等），用完 detach。
    await lease.ensure();
    try {
      if (command === 'snapshot') {
        const value = await hubCall('detail', { workspace, sessionId });
        const snapshot = value.snapshot ?? null;
        if (!snapshot) return { noSnapshot: true, detached: value.detached === true, detail: value };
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
      if (command === 'snooze') {
        if (!interaction) throw new Error('snooze 需要 --interaction');
        // 原生命令：sendConversationCommandV4 type=snoozeInteractionAutoResolution
        return hubCall('snooze-command', { workspace, sessionId, interactionId: interaction,
          body: { id: `probe-snooze-${Date.now()}` } });
      }
      if (command === 'resolve') {
        if (!interaction) throw new Error('resolve 需要 --interaction');
        const answerText = argValue('--answer');
        const optionId = argValue('--option');
        const answer = optionId ? { optionId } : answerText ? JSON.parse(answerText) : undefined;
        return hubCall('respond', { workspace, sessionId,
          body: { id: `probe-${Date.now()}`, interactionId: interaction, answer } });
      }
    } finally {
      await lease.release();
    }
  })();
} else {
  // ---- direct 救援通道：仅限候选 hub 未运行时（否则会顶替候选的桥槽位） ----
  const listening = await portListening(hostOf(viaHub), portOf(viaHub));
  if (listening) {
    console.error(`拒绝 direct：候选 hub 正在 ${viaHub} 运行（direct 会顶替它的桥槽位）。` +
      '请改用 --via-hub（默认），或在完全隔离的维护窗口先停候选再用 --direct-force。');
    process.exit(3);
  }
  const { loadAuth, loadLink } = await import('../lib/auth.mjs');
  const { withRelay } = await import('../lib/terminal.mjs');
  const { nativeRequest } = await import('../vendor/codex-mobile-bridge/renderer.mjs');
  const auth = loadAuth();
  const link = loadLink();
  if (!auth?.jwt || !link) {
    console.error('缺少本地登录或远控链接（zcode-bridge login --link）');
    process.exit(2);
  }
  const call = (environment, action, fields) =>
    nativeRequest({ action, expiresAt: Date.now() + ttl, ...fields }, environment);
  out = await withRelay({ jwt: auth.jwt, link, timeoutMs: 60000 }, async ({ environment }) => {
    if (command === 'raw') {
      const action = argValue('--action');
      const fields = JSON.parse(argValue('--json') || '{}');
      return call(environment, action, fields);
    }
    await call(environment, 'attach', { workspace, sessionId }, 60_000);
    try {
      if (command === 'snapshot') {
        const value = await call(environment, 'detail', { workspace, sessionId });
        const snapshot = value.snapshot ?? null;
        if (!snapshot) return { noSnapshot: true, detail: value };
        return {
          sessionId: snapshot.sessionId, revision: snapshot.revision, logEpoch: snapshot.logEpoch,
          status: snapshot.projection?.status ?? null, inputRouting: snapshot.inputRouting ?? null,
          pendingInteractions: snapshot.pendingInteractions ?? [],
          activeWorks: snapshot.control?.activeWorks ?? [],
          queue: snapshot.queue?.items ?? [], config: snapshot.config ?? null,
          capabilities: value.capabilities ?? null,
        };
      }
      if (command === 'snooze') {
        if (!interaction) throw new Error('snooze 需要 --interaction');
        const agent = environment.services.zcodeAgentService;
        const hello = await agent.helloConversationV4();
        const { getV4ClientId } = await import('../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs');
        return agent.sendConversationCommandV4({
          workspacePath: workspace,
          envelope: { commandId: `probe-snooze-${Date.now()}`, clientId: getV4ClientId(),
            sessionId, type: 'snoozeInteractionAutoResolution',
            payload: { interactionId: interaction }, issuedAt: Date.now() },
        });
      }
      if (command === 'resolve') {
        if (!interaction) throw new Error('resolve 需要 --interaction');
        const answerText = argValue('--answer');
        const optionId = argValue('--option');
        const answer = optionId ? { optionId } : answerText ? JSON.parse(answerText) : undefined;
        return call(environment, 'respond', { workspace, sessionId,
          body: { id: `probe-${Date.now()}`, interactionId: interaction, answer } });
      }
    } finally {
      await call(environment, 'detach', { workspace, sessionId }, 5000).catch(() => {});
    }
  });
}
console.log(JSON.stringify(out, null, 1));
