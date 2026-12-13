// Playwright 用例执行器（计划 6.1/8.1）：零重试、逐项 attempt 目录与 record.json、状态汇总。
// 用法：
//   node test/pw/run.mjs --list                         列出全部用例与各 mode 最新状态
//   node test/pw/run.mjs --group A --mode controlled    跑 A 组（受控）
//   node test/pw/run.mjs --case PW-A01,PW-C02           跑指定用例
//   node test/pw/run.mjs --mode controlled --todo       只跑尚无 PASS 结果的用例（受控）
//   node test/pw/run.mjs --live --case PW-I01           对真实候选窗口跑 live-desktop 模式（需先开维护窗口）
// live-desktop 档仅覆盖 I01～I03（官方基线对照）；没有维护窗口时相关用例记 BLOCKED 而不是伪造。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAttempt, currentRunId, readIndex, gitSha, buildInfo, Blocked, LOCAL, ROOT } from './harness.mjs';
import { cases, caseIds } from './cases/index.mjs';

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const valueOf = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };

const rows = Object.values(cases);
const printStatus = () => {
  const index = readIndex(currentRunId());
  console.log(`run ${currentRunId()}  git ${gitSha().slice(0, 12)}  buildId ${buildInfo().buildId}`);
  const tally = { PASS: 0, FAIL: 0, BLOCKED: 0, RUNNING: 0, TODO: 0 };
  for (const id of caseIds) {
    const entry = index.cases[id];
    const cell = modes => modes.map(mode => {
      const latest = entry?.modes?.[mode]?.latest;
      return `${mode.slice(0, 5)}:${latest?.status ?? 'TODO'}`;
    }).join(' ');
    console.log(`${id}  ${cell(rows.find(r => r.id === id).modes).padEnd(24)} ${rows.find(r => r.id === id).env ?? ''}`);
  }
};
if (flag('--list') || flag('--status')) { printStatus(); process.exit(0); }

const mode = flag('--live') ? 'live-desktop' : (valueOf('--mode', 'controlled'));
const groups = valueOf('--group', '')?.split(',').filter(Boolean);
const wanted = valueOf('--case', '')?.split(',').filter(Boolean);
const index0 = readIndex(currentRunId());
const selected = rows.filter(row => row.modes.includes(mode))
  .filter(row => !groups.length || groups.some(g => row.id.startsWith(`PW-${g}`)))
  .filter(row => !wanted.length || wanted.includes(row.id))
  .filter(row => !flag('--todo') || index0.cases[row.id]?.modes?.[mode]?.latest?.status !== 'PASS');
if (!selected.length) { console.log('没有匹配的用例'); process.exit(0); }

// live-desktop：读当前维护窗口的候选环境
let live = null;
if (mode === 'live-desktop') {
  const windowFile = path.join(LOCAL, 'current-run-id.txt');
  const windowId = fs.existsSync(windowFile) ? fs.readFileSync(windowFile, 'utf8').trim() : '';
  const envFile = windowId ? path.join(LOCAL, windowId, 'candidate-hub', 'env.json') : null;
  if (envFile && fs.existsSync(envFile)) {
    const env = JSON.parse(fs.readFileSync(envFile, 'utf8'));
    live = { url: 'http://127.0.0.1:18791', token: env.ZCODE_HUB_PHONE_TOKEN };
  }
}

const summary = [];
for (const row of selected) {
  const missing = [];
  if (mode === 'live-desktop' && !live) missing.push('无维护窗口：按 runbook 开窗（node tools/candidate-maintain.mjs start）后重跑');
  const record = await runAttempt({
    id: row.id, mode,
    meta: { env: row.env, summary: row.summary, setup: row.setup, expected: row.expected, devId: row.devId, featureId: row.featureId, liveSubscenario: row.liveSubscenario ?? null, modelSource: row.modelSource },
    stackOptions: row.stackOptions ?? {},
    noStack: mode === 'live-desktop',
    url: live?.url,
    token: live?.token,
    timeoutMs: row.timeoutMs ?? 120_000,
    setup: async t => { if (missing.length) throw new Blocked(missing.join('；'), '开窗后重跑本用例'); await row.prepare?.(t); },
    fn: t => (mode === 'live-desktop' && row.live ? row.live(t) : row.fn(t)),
  });
  summary.push({ id: row.id, status: record.status, error: record.error?.message ?? null, dir: record.evidenceDir });
  console.log(`${record.status.padEnd(8)} ${row.id}  ${record.durationMs}ms${record.error ? '  ← ' + String(record.error.message).slice(0, 160).replace(/\n/g, ' ') : ''}`);
}
const counts = summary.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
console.log(`\n${mode}: ${selected.length} 条 → ${JSON.stringify(counts)}`);
const exitCode = summary.some(r => r.status !== 'PASS') ? 1 : 0;
process.exitCode = exitCode;
// 看门狗兜底（unref：不拦正常退出）：汇总已打印=全部用例结束，此后不存在任何合法的长等待；
// 万一仍有夹具/hub/浏览器句柄泄漏拽住事件循环，10 分钟内强制结束整批并大声提示排查——
// 退出码不变，结果以已落盘的 index.json/record.json 为准。
setTimeout(() => {
  console.error('[runner-watchdog] 汇总后 10 分钟仍未退出（句柄泄漏），强制退出；排查残留：ps 查 hub/server.mjs 与 Chrome');
  process.exit(exitCode);
}, 600_000).unref();
