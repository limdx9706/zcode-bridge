// MCP 握手图标：2025-11-25 / 2026-07-28 协商带离线 PNG data URI，旧协议日期握手不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRpcHandler, serverIcons } from '../mcp/server.mjs';
import { decodePng } from './helpers/png.mjs';

const request = (method, params) => ({ jsonrpc: '2.0', id: 1, method, params });
const pkgVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const ICON_FILE = fs.readFileSync(new URL('../mcp/zcode-bridge-icon-64.png', import.meta.url));

test('MCP 图标：data URI 是随包 64x64 彩色 PNG，内容与源 logo 一致', () => {
  const [icon] = serverIcons();
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(icon.src);
  assert.ok(match, '离线 PNG data URI');
  assert.equal(icon.mimeType, 'image/png');
  const png = Buffer.from(match[1], 'base64');
  assert.ok(png.equals(ICON_FILE), '与随包文件字节一致');
  assert.ok(icon.src.length < 16 * 1024, `握手不超长（${icon.src.length} 字符）`);
  const small = decodePng(png);
  assert.deepEqual(icon.sizes, [`${small.width}x${small.height}`], 'sizes 与真实像素一致');
  assert.equal(icon.sizes[0], '64x64');
  const source = decodePng(fs.readFileSync(new URL('../assets/zcode-bridge-logo.png', import.meta.url)));
  assert.equal(source.width / small.width, source.height / small.height, '等比缩放');
  const scale = source.width / small.width;
  assert.equal(scale, 8);
  // 任何重采样器在远离边缘的平坦区域都给出同一颜色，容差 6。
  // 块统计：alpha 范围、颜色范围与均值。颜色只在「所在块 + 相邻一圈块都均匀且同色」的内部区域比对，
  // 边缘像素取决于缩放滤镜（sips 的足印超过 8 像素），不做比对。
  const blocks = new Map();
  const block = (x, y) => {
    const key = `${x},${y}`;
    if (blocks.has(key)) return blocks.get(key);
    let min = [255, 255, 255, 255], max = [0, 0, 0, 0];
    const sum = [0, 0, 0];
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const px = source.pixel(x * scale + dx, y * scale + dy);
      for (let c = 0; c < 4; c++) { min[c] = Math.min(min[c], px[c]); max[c] = Math.max(max[c], px[c]); }
      for (let c = 0; c < 3; c++) sum[c] += px[c];
    }
    const mean = sum.map(v => v / (scale * scale));
    const flatAlpha = max[3] - min[3] <= 8;
    const entry = { min, max, mean, uniform: flatAlpha && max.slice(0, 3).every((v, c) => v - min[c] <= 8) };
    blocks.set(key, entry);
    return entry;
  };
  let flat = 0, interior = 0;
  for (let y = 0; y < small.height; y++) for (let x = 0; x < small.width; x++) {
    const centre = block(x, y);
    const opaque = centre.min[3] === 255;
    const transparent = centre.max[3] === 0;
    if (!centre.uniform || !(opaque || transparent)) continue;
    // 相邻一圈块必须都在图内（图外按透明处理）、同样均匀且同为全透明/全不透明
    let same = true;
    for (let ny = y - 1; ny <= y + 1 && same; ny++) for (let nx = x - 1; nx <= x + 1; nx++) {
      if (nx === x && ny === y) continue;
      if (nx < 0 || ny < 0 || nx >= small.width || ny >= small.height) { same = false; break; }
      const other = block(nx, ny);
      if (!other.uniform || (opaque ? other.min[3] !== 255 : other.max[3] !== 0) ||
          other.mean.some((v, c) => Math.abs(v - centre.mean[c]) > 2)) { same = false; break; }
    }
    if (!same) continue;
    const actual = small.pixel(x, y);
    assert.equal(actual[3], opaque ? 255 : 0, `(${x},${y}) 内部 alpha`);
    if (transparent) continue;
    flat++; interior++;
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(actual[c] - centre.mean[c]) <= 6, `(${x},${y}) 通道 ${c}：${actual[c]} vs ${centre.mean[c].toFixed(1)}`);
    }
  }
  assert.ok(flat >= 100, `可比对的内部像素 ${flat}`);
});

test('MCP 图标：2025-11-25 与 2026-07-28 握手带 icons，2025-06-18 及更早保持原握手', async () => {
  const handle = createRpcHandler({ call: async () => ({ ok: true }) });
  for (const protocolVersion of ['2025-11-25', '2026-07-28']) {
    const { result } = await handle(request('initialize', { protocolVersion }));
    assert.equal(result.protocolVersion, protocolVersion, '按客户端日期协商');
    assert.deepEqual(Object.keys(result.serverInfo).sort(), ['icons', 'name', 'version']);
    assert.equal(result.serverInfo.version, pkgVersion);
    assert.deepEqual(result.serverInfo.icons, serverIcons());
    assert.match(result.serverInfo.icons[0].src, /^data:image\/png;base64,/);
    assert.deepEqual(result.capabilities, { tools: {} }, '不带扩展声明时不协商 Tasks');
    const { tools } = (await handle(request('tools/list'))).result;
    assert.equal(tools.length, 5);
    assert.ok(tools.every(tool => typeof tool.name === 'string' && tool.inputSchema));
  }
  const baseline = await createRpcHandler({ call: async () => ({ ok: true }) })(request('initialize', { protocolVersion: '2025-06-18' }));
  for (const protocolVersion of ['2025-06-18', '2025-03-26', '2024-11-05']) {
    const { result } = await handle(request('initialize', { protocolVersion }));
    assert.equal(result.protocolVersion, protocolVersion);
    assert.deepEqual(result, { ...baseline.result, protocolVersion }, `${protocolVersion} 握手不带 icons`);
    assert.equal('icons' in result.serverInfo, false, `${protocolVersion} serverInfo 无 icons`);
  }
  const fallback = await handle(request('initialize', { protocolVersion: '2024-01-01' }));
  assert.equal(fallback.result.protocolVersion, '2026-07-28');
  assert.ok(fallback.result.serverInfo.icons, '未知日期回落到最新协议时带 icons');
});
