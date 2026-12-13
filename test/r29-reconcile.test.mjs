// R29-4：发送回执三态——「请求已转发、响应被掐」→ send-unconfirmed 且带 command_id；
// 对账（zcode_reconcile_send）确认已执行后绝不重复发送；未送达（send-not-landed）才可安全重发。
// CLI 与 MCP 同口径：同一 bridge.callTool → 同一 hub 路由，回执形状一致（本文件用真实 CLI 子进程验证）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startControlledStack } from './fixtures/controlled-stack.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin/zcode-remote.mjs');
const SESSION = 'sess_fixture-a';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const post = (baseUrl, path, token, body) => fetch(baseUrl + path, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(60_000),
}).then(res => res.json());

/** 真实 CLI 子进程（hub 传输指向受控 hub）：stdout JSON + 退出码。 */
const cliRun = async (args, env) => new Promise(resolve => {
  const child = spawn(process.execPath, [BIN, ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.on('close', code => resolve({ code, out }));
});

test('R29-4 回执被掐：send-unconfirmed 带 command_id；对账 desktop-ledger 确认已执行，不重复发送且幂等', async () => {
  const stack = await startControlledStack({});
  try {
    const text = 'QA_R294_回执被掐';
    // 受控注入：sendText 已受理并执行，但 ack 在传输层丢失（fixture 台账同步登记，行稍后落历史）
    stack.state.dropAckForTexts = new Set([text]);
    const send = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text, mode: 'send', wait_seconds: 0 });
    assert.equal(send.ok, false, `应返回回执不明：${JSON.stringify(send).slice(0, 300)}`);
    assert.equal(send.error, 'send-unconfirmed');
    assert.ok(UUID.test(send.command_id), `回执带 command_id（UUID）：${send.command_id}`);

    // 桌面其实已受理并执行：sendText 恰好一次
    const sendsAfter = () => stack.state.commands.filter(row => row?.type === 'sendText').length;
    await sleep(400); // replyDelayMs 120 + 余量
    assert.equal(sendsAfter(), 1, '桌面只执行了一次');

    // 对账：桌面命令台账命中 → desktop-ledger + 等待句柄
    let reconcile = null;
    for (let i = 0; i < 20 && reconcile?.ok !== true; i += 1) {
      await sleep(250);
      reconcile = await post(stack.baseUrl, `/v1/sessions/${SESSION}/reconcile`, stack.tokens.codex,
        { command_id: send.command_id });
    }
    assert.equal(reconcile.ok, true, `对账应命中：${JSON.stringify(reconcile).slice(0, 300)}`);
    assert.equal(reconcile.reconciled, 'desktop-ledger');
    assert.equal(reconcile.accepted, true);
    assert.match(reconcile.operation_id, /^op_[0-9a-f]{24}$/, '对账返回等待句柄');

    // 用句柄续等：回合完成（不重发）
    const receipt = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: reconcile.operation_id, timeout_ms: 45_000 });
    assert.equal(receipt.status, 'completed', `等待应完成：${JSON.stringify(receipt).slice(0, 400)}`);
    assert.equal(receipt.result?.text, '夹具回复：已收到并处理。');
    assert.equal(sendsAfter(), 1, '对账+续等全程未触发重发');

    // 幂等：重复对账同一 command_id 返回同一 operation_id
    const again = await post(stack.baseUrl, `/v1/sessions/${SESSION}/reconcile`, stack.tokens.codex,
      { command_id: send.command_id });
    assert.equal(again.ok, true);
    assert.equal(again.reconciled, 'desktop-ledger');
    assert.equal(again.operation_id, reconcile.operation_id);
    assert.equal(sendsAfter(), 1, '重复对账不重发');
  } finally { await stack.stop(); }
});

test('R29-4 未送达：send-not-landed 后用同一内容重发安全且完成', async () => {
  const stack = await startControlledStack({});
  try {
    const text = 'QA_R294_未送达重发';
    // 前提：该 command_id 从未送出（新 UUID）；对账三处都查不到 → 明确未送达
    const ghost = '3f1c2a4e-5b6d-4a8c-9e0f-1a2b3c4d5e6f';
    const probe = await post(stack.baseUrl, `/v1/sessions/${SESSION}/reconcile`, stack.tokens.codex,
      { command_id: ghost });
    assert.equal(probe.ok, false, `应判定未送达：${JSON.stringify(probe).slice(0, 300)}`);
    assert.equal(probe.error, 'send-not-landed');

    // 同一内容重发：正常受理并完成
    const resend = await post(stack.baseUrl, `/v1/sessions/${SESSION}/send`, stack.tokens.codex,
      { text, mode: 'send', wait_seconds: 0 });
    assert.equal(resend.ok, true, `重发应受理：${JSON.stringify(resend).slice(0, 300)}`);
    const receipt = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: resend.operation_id, timeout_ms: 45_000 });
    assert.equal(receipt.status, 'completed', `重发回合应完成：${JSON.stringify(receipt).slice(0, 400)}`);
    assert.equal(stack.state.commands.filter(row => row?.type === 'sendText').length, 1);
  } finally { await stack.stop(); }
});

test('R29-4 CLI 与 MCP 同口径：真实 CLI 子进程 send 被掐 → send-unconfirmed + command_id → reconcile 命中', { timeout: 120_000 }, async t => {
  const stack = await startControlledStack({});
  const home = await mkdtemp(path.join(os.tmpdir(), 'zcode-r294-cli-'));
  try {
    const env = { ...process.env, ZCODE_REMOTE_HOME: home, ZCODE_HUB_URL: stack.baseUrl,
      ZCODE_HUB_TOKEN: stack.tokens.codex, ZCODE_TRANSPORT: 'hub', ZCODE_HUB_DEVICE: '' };
    const text = 'QA_R294_CLI_同口径';
    stack.state.dropAckForTexts = new Set([text]);

    // CLI send：回执不明 → JSON 带同样的 error/command_id（exitCode 1）
    const sent = await cliRun(['send', '--session', SESSION, '--text', text, '--mode', 'send', '--wait', '0', '--json'], env);
    const sendReceipt = JSON.parse(sent.out);
    assert.equal(sendReceipt.ok, false);
    assert.equal(sendReceipt.error, 'send-unconfirmed');
    assert.ok(UUID.test(sendReceipt.command_id), `CLI 回执带 command_id：${sendReceipt.command_id}`);
    assert.equal(sent.code, 1);

    // CLI reconcile：与 REST/MCP 同一 hub 路由 → 同一回执形状（exitCode 0）
    const rec = await cliRun(['reconcile', '--session', SESSION, '--command-id', sendReceipt.command_id, '--json'], env);
    const recReceipt = JSON.parse(rec.out);
    assert.equal(recReceipt.ok, true, `CLI 对账应命中：${rec.out.slice(0, 300)}`);
    assert.equal(recReceipt.reconciled, 'desktop-ledger');
    assert.equal(recReceipt.accepted, true);
    assert.match(recReceipt.operation_id, /^op_[0-9a-f]{24}$/);
    assert.equal(rec.code, 0);

    // 句柄续等完成；全程桌面只执行一次（CLI reconcile 不重发）
    const receipt = await post(stack.baseUrl, '/v1/operations/wait', stack.tokens.codex,
      { operation_id: recReceipt.operation_id, timeout_ms: 45_000 });
    assert.equal(receipt.status, 'completed', `等待应完成：${JSON.stringify(receipt).slice(0, 400)}`);
    const sends = stack.state.commands.filter(row => row?.type === 'sendText');
    assert.equal(sends.length, 1, `CLI 链路全程只执行一次：${sends.length}`);
  } finally {
    await rm(home, { recursive: true, force: true });
    await stack.stop();
  }
});
