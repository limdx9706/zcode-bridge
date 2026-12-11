// mcp-once.mjs <steps.json> [stderr 文件] [transport=direct]
// 起一个 stdio MCP 子进程，按步骤文件顺序调用工具并打印结果（每步：tool、args、可选 sleepBeforeMs、timeoutMs、retryUntilOk）。
// args 里的 "{{operation_id}}" 替换为最近一次返回的 operation_id。
// 复现脚本：路径相对仓库解析；凭据经 ZCODE_REMOTE_HOME 指定的目录读取（纯 direct 用只含 auth.json 与 config.json 的目录）。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const REPO = process.env.ZCODE_BRIDGE_REPO ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const load = (...parts) => import(pathToFileURL(path.join(REPO, ...parts)));
import { spawn } from 'node:child_process';
import { createWriteStream, readFileSync } from 'node:fs';

const [stepsFile, stderrPath = '', transport = 'direct'] = process.argv.slice(2);
const steps = JSON.parse(readFileSync(stepsFile, 'utf8'));
const err = stderrPath ? createWriteStream(stderrPath, { flags: 'a' }) : null;
const t0 = Date.now();
const out = (...parts) => console.log(((Date.now() - t0) / 1000).toFixed(2).padStart(7), new Date().toISOString(), ...parts);
const child = spawn(process.execPath, ['bin/zcode-remote.mjs', 'mcp', '--transport', transport], { cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, ZCODE_WAIT_TRACE: process.env.ZCODE_WAIT_TRACE ?? '' } });
child.stderr.on('data', chunk => { err?.write(chunk); });
let buf = ''; let seq = 0; const pending = new Map();
child.stdout.on('data', chunk => {
  buf += chunk; let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
    if (!line) continue; let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
const request = (method, params, timeoutMs) => new Promise((resolve, reject) => {
  const id = ++seq; pending.set(id, resolve);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('client-timeout ' + method)); } }, timeoutMs).unref?.();
});
const limit = Number(process.env.ZCODE_REPRO_MAXLEN ?? 1800);
let lastOp = null;
const fill = value => typeof value === 'string' ? value.replaceAll('{{operation_id}}', String(lastOp ?? ''))
  : Array.isArray(value) ? value.map(fill) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)])) : value;
try {
  await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'zcode-bridge-repro', version: '1' } }, 30_000);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  for (const step of steps) {
    if (step.sleepBeforeMs) await new Promise(resolve => setTimeout(resolve, step.sleepBeforeMs));
    const args = fill(step.args);
    const started = Date.now();
    let res = null;
    for (let attempt = 1; ; attempt += 1) {
      out('CALL', step.tool, JSON.stringify(args).slice(0, 260));
      try { res = await request('tools/call', { name: step.tool, arguments: args }, Number(step.timeoutMs ?? 240_000) + 30_000); }
      catch (error) { out('RESULT', step.tool, 'CLIENT-ERROR', String(error?.message || error)); break; }
      const text = res?.result?.content?.map(c => c.text ?? '').join('\n') ?? JSON.stringify(res?.error ?? res);
      let parsed = text; try { parsed = JSON.parse(text); } catch { parsed = null; }
      if (parsed && typeof parsed.operation_id === 'string') lastOp = parsed.operation_id;
      if (step.retryUntilOk && attempt <= Number(step.retryUntilOk) && !(parsed?.ok === true && typeof parsed.operation_id === 'string')) {
        out('RETRY', step.tool, 'attempt=' + attempt, text.slice(0, 160));
        await new Promise(resolve => setTimeout(resolve, 3000));
        continue;
      }
      const body = typeof parsed === 'string' || parsed == null ? text : JSON.stringify(parsed);
      out('RESULT', step.tool, 'isError=' + (res?.result?.isError ?? false), ((Date.now() - started) / 1000).toFixed(2) + 's', body.slice(0, limit));
      break;
    }
  }
} finally {
  child.kill();
  if (err) { err.end(); await new Promise(resolve => err.on('finish', resolve)); }
  process.exit(0);
}
