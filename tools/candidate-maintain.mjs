#!/usr/bin/env node
// 独占真实目标的维护控制器（NEXT-PLAN §3，RVT-08）：
//   独占窗口内"先停旧上游 → 起候选 → 测试 → 停候选 → 恢复旧容器原状态"。
//   - 维护锁：lock 文件记录 run-id、操作者、目标、原容器状态、候选 PID、恢复命令；
//   - stop 前核验 PID 确属本 run 的候选进程，绝不凭 PID 文件盲杀；
//   - EXIT/INT/TERM 统一 cleanup：先停自己的候选，再按"原状态"恢复生产容器
//     （原本就停的不误启动）；恢复失败保留错误与最小人工命令；
//   - 独立看门狗：与执行进程分离的 detached 子进程，lease 失效/超时后兜底恢复，
//     防断网/强杀导致 trap 不执行；恢复前先确认候选已失联资格（先杀候选再动生产）。
//
// 用法：
//   node tools/candidate-maintain.mjs start [--run-id <id>] [--keep-window <seconds>]
//   node tools/candidate-maintain.mjs stop
//   node tools/candidate-maintain.mjs recover     # 人工/看门狗兜底：按 lock 恢复
//   node tools/candidate-maintain.mjs status
//
// 凭据与远端：ssh tencent（见 ~/.ssh/config）；候选启动用既有 start.sh（runbook §2）。
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN_FILE = path.join(ROOT, '.local/mobile-native/current-run-id.txt');
const CANDIDATE_PORT = 18791;
const PRODUCTION_CONTAINER = 'zcode-bridge-hub';
const lockPath = () => path.join(ROOT, '.local/mobile-native', `maintain-lock-${readRunId()}.json`);

const readRunId = () => fs.readFileSync(RUN_FILE, 'utf8').trim();
const candidateDir = () => path.join(ROOT, '.local/mobile-native', readRunId(), 'candidate-hub');
const sh = (cmd, args, { capture = true } = {}) => {
  // capture=false（stdio ignore）时 execFileSync 返回 null——绝不能对返回值取方法（RVT-08 夹具发现的崩溃）。
  const out = execFileSync(cmd, args, { encoding: 'utf8', cwd: ROOT, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore' });
  return capture ? String(out ?? '').trim() : '';
};
const ssh = args => sh('ssh', ['tencent', ...args]);
const now = () => new Date().toISOString();
const log = (...parts) => process.stderr.write(`[maintain] ${parts.join(' ')}\n`);

const portListening = (host, port, timeoutMs = 800) => new Promise(resolve => {
  const socket = net.connect({ host, port });
  const done = value => { socket.destroy(); resolve(value); };
  socket.setTimeout(timeoutMs);
  socket.once('connect', () => done(true));
  socket.once('timeout', () => done(false));
  socket.once('error', () => done(false));
});

const pidAlive = pid => {
  try {
    sh('kill', ['-0', String(pid)]);
    return true;
  } catch { return false; }
};

/** PID 必须仍是候选 hub 的 node 进程（命令行含 hub/server.mjs），才允许 stop。 */
const pidIsCandidate = pid => {
  if (!pid || !pidAlive(pid)) return false;
  try {
    const out = sh('ps', ['-p', String(pid), '-o', 'command=']);
    return /node .*hub\/server\.mjs/.test(out);
  } catch { return false; }
};

const readLock = () => {
  try { return JSON.parse(fs.readFileSync(lockPath(), 'utf8')); } catch { return null; }
};
const writeLock = lock => {
  fs.mkdirSync(path.dirname(lockPath()), { recursive: true });
  fs.writeFileSync(lockPath(), JSON.stringify(lock, null, 2), { mode: 0o600 });
};

const containerState = () => {
  try {
    const out = ssh(['docker', 'inspect', '-f', '{{.State.Status}}', PRODUCTION_CONTAINER]);
    return out.trim(); // running | exited | paused | ...
  } catch {
    return 'missing'; // 容器不存在或 ssh 失败
  }
};

async function doStart({ keepWindowSeconds = 3600 } = {}) {
  const runId = readRunId();
  const existing = readLock();
  if (existing && !existing.closedAt) {
    // 陈旧锁自愈：持有者进程不在且候选未监听 → 视为遗留，标注后接管
    const holderAlive = existing.holderPid ? pidAlive(existing.holderPid) : false;
    const candidateUp = await portListening('127.0.0.1', CANDIDATE_PORT);
    if (!holderAlive && !candidateUp) {
      log(`发现陈旧锁（持有者 ${existing.holderPid ?? '?'} 已不在且候选未监听），接管`);
      existing.closedAt = now();
      existing.staleClaimedBy = process.pid;
    } else {
      log(`维护锁仍有效（holder=${existing.holderPid} alive=${holderAlive} candidate=${candidateUp}），拒绝双 owner`);
      process.exit(4);
    }
  }
  const before = containerState();
  // 窗口持有者 = 独立 keeper 守护进程（DEF-002）：CLI start 开窗即退出，
  // 看门狗若盯 CLI pid 会在 ~15s 后误判失联并拆窗。keeper 由看门狗监护、stop 时先杀。
  const keeper = spawnKeeper({ keepWindowSeconds });
  const lock = {
    runId, operator: `pid-${process.pid}`, createdAt: now(), closedAt: null,
    holderPid: process.pid,
    keeperPid: keeper.pid,
    target: `${PRODUCTION_CONTAINER}@tencent`,
    productionBefore: before,
    candidatePort: CANDIDATE_PORT,
    candidatePidFile: path.join(candidateDir(), 'hub.pid'),
    candidatePid: null,
    recovery: [
      `node tools/candidate-maintain.mjs stop`,
      `# 人工兜底：ssh tencent 'docker start ${PRODUCTION_CONTAINER}'`,
    ],
    watchdogDeadline: new Date(Date.now() + keepWindowSeconds * 1000).toISOString(),
  };
  writeLock(lock);

  // 独立看门狗（detached）：lease 失效或超窗后兜底恢复。恢复前先杀候选（夺取资格），再恢复生产。
  const watchdog = spawnWatchdog();

  const steps = [];
  try {
    // 1. 先停旧上游（预声明维护间隔开始）
    if (before === 'running') {
      ssh(['docker', 'stop', PRODUCTION_CONTAINER]);
      steps.push(`production stopped (was ${before})`);
    } else {
      steps.push(`production not running before window (${before}); will NOT start it on recovery`);
    }
    // 2. 起候选（既有 start.sh；固定 cwd 与 RUN_ID）
    sh('bash', [path.join(candidateDir(), 'start.sh'), 'start'], { capture: false });
    const pid = Number(fs.readFileSync(lock.candidatePidFile, 'utf8').trim());
    if (!pidIsCandidate(pid)) throw new Error(`候选 PID ${pid} 不是 hub/server.mjs 进程`);
    lock.candidatePid = pid;
    writeLock(lock);
    steps.push(`candidate started pid=${pid}`);
    // 3. 健康检查 + 目标身份确认（healthz 不能替代目标身份）
    const health = await fetch(`http://127.0.0.1:${CANDIDATE_PORT}/healthz`).then(r => r.json()).catch(() => null);
    if (!health?.ok) throw new Error('候选 healthz 未就绪');
    steps.push('candidate healthz ok');
    fs.writeFileSync(path.join(candidateDir(), 'maintain-window.json'), JSON.stringify({ lock, steps, watchdogPid: watchdog.pid }, null, 2), { mode: 0o600 });
    log('独占窗口就绪：', steps.join('; '));
    log(`看门狗 pid=${watchdog.pid}，窗口上限 ${keepWindowSeconds}s（lease 失效即恢复）`);
    log('下一步：按 runbook §3 步骤 5 推送凭据，真实请求全部指向候选；结束后执行 stop。');
  } catch (error) {
    log(`start 失败：${error.message}；执行恢复`);
    if (!import.meta || !import.meta.env?.PROD) log(`stack: ${error.stack ?? '(无)'}`);
    await doRecover({ reason: `start-failed: ${error.message}` });
    process.exit(5);
  }
}

function spawnKeeper({ keepWindowSeconds }) {
  // 长命窗口持有者：心跳落盘（5s），读到 closedAt 或超过窗口上限即自行退出。
  const script = `
    const fs = require('node:fs');
    const lockPath = ${JSON.stringify(lockPath())};
    const heartbeatPath = ${JSON.stringify(path.join(candidateDir(), 'keeper-heartbeat'))};
    const deadline = Date.now() + ${keepWindowSeconds * 1000};
    fs.writeFileSync(heartbeatPath, String(Date.now()));
    const beat = setInterval(() => {
      try { fs.writeFileSync(heartbeatPath, String(Date.now())); } catch {}
      let lock = null;
      try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch {}
      if (lock?.closedAt || Date.now() > deadline) { clearInterval(beat); process.exit(0); }
    }, 5000);
    process.on('SIGTERM', () => { clearInterval(beat); process.exit(0); });
  `;
  const scriptPath = path.join(candidateDir(), `keeper-${process.pid}.cjs`);
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, script, { mode: 0o700 });
  const child = spawn(process.execPath, [scriptPath], { detached: true, stdio: 'ignore', cwd: ROOT });
  child.unref();
  fs.writeFileSync(path.join(candidateDir(), `keeper-${child.pid}.pid`), String(child.pid));
  return child;
}

const keeperHeartbeatFresh = () => {
  try {
    const at = Number(fs.readFileSync(path.join(candidateDir(), 'keeper-heartbeat'), 'utf8').trim());
    return Number.isFinite(at) && Date.now() - at < 60_000;
  } catch { return false; }
};

function spawnWatchdog() {
  // detached + 独立进程：主进程死了它还在；轮询 lock.holderPid 与 watchdogDeadline。
  const script = `
    const fs = require('node:fs');
    const path = ${JSON.stringify(path.join(ROOT, 'tools/candidate-maintain.mjs'))};
    const lockPath = ${JSON.stringify(lockPath())};
    const deadline = ${JSON.stringify(new Date(Date.now() + 5000).toISOString())};
    (async () => {
      for (;;) {
        await new Promise(r => setTimeout(r, 15000));
        let lock;
        try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { continue; }
        if (lock.closedAt) process.exit(0);
        const keeperAlive = lock.keeperPid ? (() => { try { process.kill(lock.keeperPid, 0); return true; } catch { return false; } })() : false;
        let beatFresh = false;
        try { const at = Number(fs.readFileSync(${JSON.stringify(path.join(candidateDir(), 'keeper-heartbeat'))}, 'utf8').trim()); beatFresh = Number.isFinite(at) && Date.now() - at < 60000; } catch {}
        const alive = keeperAlive && beatFresh;
        const expired = Date.now() > Date.parse(lock.watchdogDeadline || deadline);
        if (!alive || expired) {
          // 主进程失联或窗口到期：兜底恢复（先杀候选失去资格，再恢复生产）
          const { execFileSync } = require('node:child_process');
          try { execFileSync('node', [path, 'recover', '--watchdog'], { stdio: 'inherit' }); process.exit(0); }
          catch (e) { console.error('[watchdog] recover failed:', e.message); process.exit(1); }
        }
      }
    })();
  `;
  // 写临时脚本避免 shell -c 引号地狱
  const scriptPath = path.join(candidateDir(), `watchdog-${process.pid}.cjs`);
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, script, { mode: 0o700 });
  const child = spawn(process.execPath, [scriptPath], { detached: true, stdio: 'ignore', cwd: ROOT });
  child.unref();
  fs.writeFileSync(path.join(candidateDir(), `watchdog-${child.pid}.pid`), String(child.pid));
  return child;
}

async function doStop() {
  await doRecover({ reason: 'normal-stop' });
}

async function doRecover({ reason = 'manual', watchdog = false } = {}) {
  const lock = readLock();
  if (!lock) { log('无维护锁，无事可做'); return; }
  if (lock.closingAt && !watchdog && !process.env.MAINTAIN_FORCE) {
    log('恢复已在进行（closingAt 标记），跳过重入');
    return;
  }
  // 先落"关闭中"标记：看门狗下轮看到 closedAt 即退出，不会与本次恢复竞态
  lock.closingAt = lock.closingAt ?? now();
  writeLock(lock);
  const errors = [];
  // 0. 先停 keeper（窗口持有资格），防兜底恢复期间 keeper 续命
  if (lock.keeperPid) {
    if (pidAlive(lock.keeperPid)) {
      try { sh('kill', [String(lock.keeperPid)]); } catch { /* 已死 */ }
      for (let i = 0; i < 10 && pidAlive(lock.keeperPid); i += 1) {
        await new Promise(r => setTimeout(r, 200));
      }
    }
    try { sh('bash', [path.join(candidateDir(), 'start.sh'), 'stop'], { capture: false }); } catch { /* keeper 脚本幂等 */ }
  }
  // 1. 停候选（失去桥槽资格），防兜底恢复制造双 owner
  if (lock.candidatePid) {
    if (pidIsCandidate(lock.candidatePid)) {
      try { sh('kill', [String(lock.candidatePid)]); } catch (error) { errors.push(`kill candidate: ${error.message}`); }
      // 等 PID 消失
      for (let i = 0; i < 20 && pidAlive(lock.candidatePid); i += 1) {
        await new Promise(r => setTimeout(r, 250));
      }
      if (pidAlive(lock.candidatePid)) {
        try { sh('kill', ['-9', String(lock.candidatePid)]); } catch { /* 已死 */ }
      }
    } else {
      log(`候选 PID ${lock.candidatePid} 已非候选进程（跳过 kill）`);
    }
    try { sh('bash', [path.join(candidateDir(), 'start.sh'), 'stop'], { capture: false }); } catch { /* 幂等 */ }
    if (await portListening('127.0.0.1', CANDIDATE_PORT)) {
      errors.push('候选端口 18791 仍在监听——需要人工检查（勿带资格恢复生产）');
    }
  }
  // 2. 按原状态恢复生产容器：原本 running 才 start；原本就停/缺失的不误启动
  if (lock.productionBefore === 'running') {
    try {
      ssh(['docker', 'start', PRODUCTION_CONTAINER]);
      log('生产容器已恢复 start');
    } catch (error) {
      errors.push(`docker start ${PRODUCTION_CONTAINER}: ${error.message}`);
    }
  } else {
    log(`生产容器原状态 ${lock.productionBefore}，保持不动`);
  }
  // 3. 关锁并留证据
  lock.closedAt = now();
  delete lock.closingAt;
  lock.closedReason = reason;
  lock.recoveryErrors = errors;
  writeLock(lock);
  const evidence = path.join(candidateDir(), 'maintain-window.json');
  try {
    const win = JSON.parse(fs.readFileSync(evidence, 'utf8'));
    win.closedAt = lock.closedAt;
    win.closedReason = reason;
    win.recoveryErrors = errors;
    win.watchdogUsed = watchdog === true || watchdog === 'true' ? true : undefined;
    fs.writeFileSync(evidence, JSON.stringify(win, null, 2));
  } catch { /* 证据文件不存在不阻塞 */ }
  if (errors.length) {
    log(`恢复完成但有错误（见 ${lockPath()}）：${errors.join('; ')}`);
    log(`最小人工命令：ssh tencent 'docker start ${PRODUCTION_CONTAINER}'`);
    process.exitCode = 6;
  } else {
    log(`恢复完成（${reason}）`);
  }
}

const command = process.argv[2] || 'status';
const keepWindow = Number(process.argv[process.argv.indexOf('--keep-window') + 1]) || 3600;
switch (command) {
  case 'start': await doStart({ keepWindowSeconds: keepWindow }); break;
  case 'stop': await doStop(); break;
  case 'recover': await doRecover({ reason: 'watchdog-or-manual', watchdog: process.argv.includes('--watchdog') }); break;
  case 'status': {
    const lock = readLock();
    const candidate = await portListening('127.0.0.1', CANDIDATE_PORT);
    console.log(JSON.stringify({
      runId: readRunId(),
      lock: lock ? { ...lock,
        holderAlive: lock.holderPid ? pidAlive(lock.holderPid) : false,
        keeperAlive: lock.keeperPid ? pidAlive(lock.keeperPid) : false,
        keeperHeartbeatFresh: keeperHeartbeatFresh(),
      } : null,
      candidateListening: candidate,
      production: containerState(),
    }, null, 2));
    break;
  }
  case 'keeper-alive': {
    // 看门狗内部调用：keeper 进程在且心跳新鲜才输出 fresh
    const lock = readLock();
    const alive = lock?.keeperPid && !lock.closedAt && pidAlive(lock.keeperPid) && keeperHeartbeatFresh();
    console.log(alive ? 'fresh' : 'stale');
    break;
  }
  default:
    console.error('用法：candidate-maintain.mjs start|stop|recover|status');
    process.exit(2);
}
