// kicker.mjs [持续秒数=40] [每条连接保持毫秒=1500] [间隔毫秒=300]
// 顶号器：不断新建 direct 终端连接再断开。中继每台设备只保留一个终端，新连接会顶掉旧连接。
// 复现脚本：路径相对仓库解析；凭据经 ZCODE_REMOTE_HOME 指定的目录读取（纯 direct 用只含 auth.json 与 config.json 的目录）。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const REPO = process.env.ZCODE_BRIDGE_REPO ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = (...parts) => import(pathToFileURL(path.join(REPO, ...parts)));
const { createRelay } = await load('vendor/codex-mobile-bridge/zcode-official/runtime.mjs');
const { loadAuth, loadLink } = await load('lib/auth.mjs');

const [durationSec = '40', holdMs = '1500', gapMs = '300'] = process.argv.slice(2);
const auth = loadAuth(); const link = loadLink();
const t0 = Date.now();
const out = (...parts) => console.log(((Date.now() - t0) / 1000).toFixed(2).padStart(7), new Date().toISOString(), ...parts);
const endAt = Date.now() + Number(durationSec) * 1000;
let n = 0;
while (Date.now() < endAt) {
  n += 1;
  try {
    const relay = await createRelay({ jwt: auth.jwt, link, timeoutMs: 20_000,
      onState(value) { if (value.connected === false) out('KICK-CONN-LOST', JSON.stringify(value)); } });
    out('KICK-CONNECTED', n, 'connected=' + relay.connected);
    await new Promise(resolve => setTimeout(resolve, Number(holdMs)));
    relay.dispose();
  } catch (error) { out('KICK-ERROR', n, String(error?.message || error)); }
  await new Promise(resolve => setTimeout(resolve, Number(gapMs)));
}
out('kicker-end', n);
process.exit(0);
