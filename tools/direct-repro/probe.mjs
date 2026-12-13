// probe.mjs <会话ID> [持续秒数=120] [读取间隔秒=20]
// 一条 direct 连接，按间隔做一次只读 target 请求，打印连接状态变化与每次读取结果。
// 复现脚本：路径相对仓库解析；凭据经 ZCODE_REMOTE_HOME 指定的目录读取（纯 direct 用只含 auth.json 与 config.json 的目录）。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const REPO = process.env.ZCODE_BRIDGE_REPO ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = (...parts) => import(pathToFileURL(path.join(REPO, ...parts)));
const { createRelay } = await load('vendor/codex-mobile-bridge/zcode-official/runtime.mjs');
const { loadAuth, loadLink } = await load('lib/auth.mjs');
const { nativeRequest } = await load('vendor/codex-mobile-bridge/renderer.mjs');

const [sessionId, durationSec = '120', intervalSec = '20'] = process.argv.slice(2);
const auth = loadAuth(); const link = loadLink();
const t0 = Date.now();
const out = (...parts) => console.log(((Date.now() - t0) / 1000).toFixed(2).padStart(7), new Date().toISOString(), ...parts);
out('connect-start');
const relay = await createRelay({ jwt: auth.jwt, link, timeoutMs: 60_000,
  onState(value) { out('STATE', JSON.stringify(value)); } });
out('connected', relay.connected);
const environment = { services: relay.services, contexts: [], state: relay.state, storage: relay.storage,
  acquireWorkspace: relay.acquireWorkspace, clientMode: 'web-remote-replayable' };
const endAt = Date.now() + Number(durationSec) * 1000;
let n = 0;
while (Date.now() < endAt) {
  const started = Date.now();
  try {
    await nativeRequest({ action: 'target', sessionId, expiresAt: Date.now() + 20_000 }, environment);
    out('READ', ++n, 'ok', (Date.now() - started) + 'ms');
  } catch (error) {
    out('READ', ++n, 'ERR', (Date.now() - started) + 'ms', String(error?.message || error), 'code=' + (error?.code ?? ''), 'connected=' + relay.connected);
  }
  await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(Number(intervalSec) * 1000, endAt - Date.now()))));
}
out('end connected=' + relay.connected);
relay.dispose();
process.exit(0);
