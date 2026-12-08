// P2：部署脚本 nginx 站点断言——location / 的读超时必须大于 P1 默认等待预算（10800s）。
// deploy.sh 重写站点配置是幂等的（部署时直接覆盖），这里只锁关键值防回退。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../deploy/deploy.sh'), 'utf8');

test('P2 nginx：location / 读超时 11000s（大于 P1 默认等待预算 10800s），ws2 通道保持 3600s', () => {
  const locationAll = script.slice(script.indexOf('    location / {', script.indexOf('listen 443')));
  assert.match(locationAll, /proxy_read_timeout 11000s;/, 'location / 必须放宽到 11000s，否则 3 小时长等待被 nginx 掐断');
  assert.equal(locationAll.includes('proxy_read_timeout 420s;'), false, '旧的 420s 必须移除');
  const ws2 = script.slice(script.indexOf('location ^~ /ws2/'), script.indexOf('location / {', script.indexOf('listen 443')));
  assert.match(ws2, /proxy_read_timeout 3600s;/, 'ws2 页面通道维持原值');
});
