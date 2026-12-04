// 受控栈冒烟（手动）：假桌面 relay + 真实 hub 子进程 + Codex 令牌走 HTTP 面。
// 正式回归见 test/controlled-send.test.mjs；此处只做快速人工核对。
import { startControlledStack } from './controlled-stack.mjs';
const stack = await startControlledStack({});
const H = { authorization: `Bearer ${stack.tokens.codex}`, 'content-type': 'application/json' };
const json = (res) => res.json();
const sessions = await fetch(stack.baseUrl + '/v1/sessions?limit=5', { headers: H }).then(json);
console.log('sessions ok:', sessions.ok, '| total:', sessions.total);
const send = await fetch(stack.baseUrl + '/v1/sessions/sess_fixture-a/send', {
  method: 'POST', headers: H,
  body: JSON.stringify({ text: 'QA_smoke_受控发送', mode: 'send', wait_seconds: 5 }),
}).then(json);
console.log('send:', JSON.stringify(send).slice(0, 420));
const history = await fetch(stack.baseUrl + '/v1/sessions/sess_fixture-a/history', {
  method: 'POST', headers: H, body: JSON.stringify({ limit: 10 }),
}).then(json);
console.log('history 条数:', history.totalMessages, '| 末条:', history.messages?.at(-1)?.role, history.messages?.at(-1)?.text);
console.log('commands:', JSON.stringify(stack.state.commands.map(c => c?.type)));
await stack.stop();
console.log('STOPPED OK');
