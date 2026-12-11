// Run inside the existing Hub container: docker exec -it zcode-bridge-hub node hub/pair-code.mjs
// The admin token stays in the container environment and never enters argv.
const token = process.env.ZCODE_HUB_ADMIN_TOKEN;
const port = Number(process.env.ZCODE_HUB_PORT) || 18790;
if (!token) { process.stderr.write('缺少 Hub 管理令牌，请在 Hub 容器内执行。\n'); process.exit(1); }
try {
  const res = await fetch(`http://127.0.0.1:${port}/v1/admin/pair-code`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}',
    signal: AbortSignal.timeout(10_000),
  });
  const result = await res.json();
  if (!res.ok || !result.ok || !result.code) throw new Error(result.error || `HTTP ${res.status}`);
  process.stdout.write(`一次性授权码（${result.expires_in} 秒内有效，仅可使用一次）：\n${result.code}\n`);
} catch (error) {
  process.stderr.write(`生成授权码失败：${error.message}\n`); process.exitCode = 1;
}
