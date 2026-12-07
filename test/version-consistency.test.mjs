// 版本防漂移：package.json / hub / CLI / stdio MCP 四处版本必须一致（0.4.0 起）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('版本一致：package.json / hub / bin / stdio serverInfo', () => {
  const pkg = JSON.parse(read('package.json')).version;
  const hub = read('hub/server.mjs').match(/const VERSION = '([^']+)'/)?.[1];
  const bin = read('bin/zcode-remote.mjs').match(/const VERSION = '([^']+)'/)?.[1];
  const mcp = read('mcp/server.mjs').match(/serverInfo: \{ name: 'zcode-bridge', version: '([^']+)' \}/)?.[1];
  assert.match(pkg, /^\d+\.\d+\.\d+$/);
  assert.equal(hub, pkg, 'hub VERSION 与 package.json 一致');
  assert.equal(bin, pkg, 'CLI VERSION 与 package.json 一致');
  assert.equal(mcp, pkg, 'stdio serverInfo.version 与 package.json 一致');
});
