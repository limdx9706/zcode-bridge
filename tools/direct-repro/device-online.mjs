// device-online.mjs [持续秒数=25] [读取间隔毫秒=500] [设备MID=保存链接里的 mid]
// 按固定间隔读中继设备列表，只打印目标设备 online 的变化时刻（终端断开后该标记会短暂抖动）。
// 复现脚本：路径相对仓库解析；凭据经 ZCODE_REMOTE_HOME 指定的目录读取（纯 direct 用只含 auth.json 与 config.json 的目录）。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const REPO = process.env.ZCODE_BRIDGE_REPO ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = (...parts) => import(pathToFileURL(path.join(REPO, ...parts)));
const { probeRelayDevices } = await load('vendor/codex-mobile-bridge/zcode-official/protocol.mjs');
const { loadAuth, loadLink } = await load('lib/auth.mjs');

const [durationSec = '25', intervalMs = '500', midArg = ''] = process.argv.slice(2);
const auth = loadAuth();
const mid = midArg || new URL(loadLink()).searchParams.get('mid');
const t0 = Date.now();
const endAt = t0 + Number(durationSec) * 1000;
let last = null, reads = 0, errors = 0;
while (Date.now() < endAt) {
  const started = Date.now();
  let state;
  try {
    const rows = await probeRelayDevices({ jwt: auth.jwt }, { timeoutMs: 4000 });
    reads += 1;
    const row = (Array.isArray(rows) ? rows : []).find(item => item?.device_mid === mid);
    state = row ? String(row.online) : 'missing';
  } catch (error) { errors += 1; state = 'error:' + String(error?.code || error?.message || error); }
  if (state !== last) { console.log(((Date.now() - t0) / 1000).toFixed(2).padStart(6), new Date().toISOString(), 'online=' + state); last = state; }
  await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(Number(intervalMs) - (Date.now() - started), endAt - Date.now()))));
}
console.log('end reads=' + reads + ' errors=' + errors);
process.exit(0);
