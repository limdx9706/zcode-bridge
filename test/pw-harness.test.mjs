// killHub 有界收尾的回归测试。H06 教训（2026-12-09）：restartHub 换代后的 hub 卡死在
// 同步段不响应 SIGTERM，旧 stop() 固定 sleep(150) 就返回——孤儿 hub 拽着 runner 的
// stdio 管道把整批 PW runner 挂死 90 分钟。收尾必须：等退出确认、超时升级 SIGKILL、
// 杀不死就抛错（由 runAttempt 的 teardown 段记 fault 并降级）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { killHub } from './fixtures/controlled-stack.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = child => child.exitCode === null && child.signalCode === null;

test('killHub：正常子进程随 SIGTERM 退出（快速路径，不等满 grace）', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await sleep(200);
  const t0 = Date.now();
  await killHub(child, { graceMs: 3000 });
  assert.ok(!alive(child), '子进程应已退出');
  assert.ok(Date.now() - t0 < 3000, `快速路径应在 3s 内完成（实际 ${Date.now() - t0}ms）`);
});

test('killHub：忽略 SIGTERM 的子进程升级 SIGKILL，仍有界', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
  await sleep(300);
  const t0 = Date.now();
  await killHub(child, { graceMs: 500 });
  assert.ok(!alive(child), '子进程应已被 SIGKILL');
  assert.ok(Date.now() - t0 < 4000, `升级路径应有界（实际 ${Date.now() - t0}ms）`);
});

test('killHub：已退出的子进程直接返回，不重复杀', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await sleep(300);
  await killHub(child, { graceMs: 500 }); // 不应抛错、不应有任何等待
});
