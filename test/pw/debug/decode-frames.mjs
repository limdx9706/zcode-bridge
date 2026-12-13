// 离线解码 hub→页面 的 RPC 帧（调试工具）：用 vendored ChannelClient 的解析器（onBuffer/onResponse）。
// 用法：PW_RAW_FRAMES=400 node test/pw/probe.mjs pX ；再 node test/pw/debug/decode-frames.mjs <ws.json> [截止序号]
import fs from 'node:fs';
import { Emitter, ChannelClient } from '../../../vendor/codex-mobile-bridge/zcode-official/vendor/zcode-official.mjs';

const [file, stopAt] = process.argv.slice(2);
const log = JSON.parse(fs.readFileSync(file, 'utf8'));
const emitter = new Emitter();
const client = new ChannelClient({ onMessage: emitter.event, send: () => {}, drain: async () => {} });
const out = [];
client.onResponse = n => out.push(n);
let first = true;
for (const [index, e] of log.entries()) {
  if (stopAt !== undefined && index >= Number(stopAt)) break;
  if (e.dir === 'close') { console.log('--- close ---'); break; }
  if (e.dir !== 'recv' || !e.b64) continue;
  out.length = 0;
  client.onBuffer(Buffer.from(e.b64, 'base64'));
  for (const n of out) {
    const data = JSON.stringify(n.data, (_k, v) => (typeof v === 'string' && v.length > 160 ? v.slice(0, 160) + '…' : v));
    console.log(`#${index} +${e.t - log[0].t}ms type=${n.type} id=${n.id} ${String(data).slice(0, 420)}`);
  }
  if (first && out.length) first = false;
}
