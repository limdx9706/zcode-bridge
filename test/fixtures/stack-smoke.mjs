import { startControlledStack } from './controlled-stack.mjs';
const stack = await startControlledStack({});
const sessions = await fetch(stack.baseUrl + '/v1/sessions?limit=5', { headers: { authorization: 'Bearer ' + stack.tokens.codex } }).then(r => r.json());
console.log('sessions ok:', sessions.ok, '| total:', sessions.total);
if (sessions.ok) for (const s of sessions.sessions.slice(0, 3)) console.log(' -', s.sessionId, s.title, '@', s.workspacePath);
const h = await fetch(stack.baseUrl + '/v1/sessions/sess_fixture-a/history', {
  method: 'POST',
  headers: { authorization: `Bearer ${stack.tokens.codex}`, 'content-type': 'application/json' },
  body: JSON.stringify({ limit: 10 }),
}).then(r => r.json());
console.log('history:', JSON.stringify(h).slice(0, 300));
const send = await fetch(stack.baseUrl + '/v1/sessions/sess_fixture-a/send', {
  method: 'POST',
  headers: { authorization: `Bearer ${stack.tokens.codex}`, 'content-type': 'application/json' },
  body: JSON.stringify({ text: 'QA_smoke_受控发送', mode: 'send' }),
}).then(r => r.json());
console.log('send:', JSON.stringify(send).slice(0, 300));
console.log('calls:', JSON.stringify(stack.state.received));
console.log('commands:', JSON.stringify(stack.state.commands.map(c => c?.type)));
await stack.stop();
console.log('STOPPED OK');
