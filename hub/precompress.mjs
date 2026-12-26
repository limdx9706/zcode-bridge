// Docker image build. Keep the encoded representation outside the public directory.
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';

const root = path.resolve(process.argv[2] || path.join(import.meta.dirname, 'web-dist'));
const assets = path.join(root, 'assets');
for (const name of await readdir(assets, { recursive: true })) {
  if (!/\.(?:m?js|css|svg|wasm)$/i.test(name)) continue;
  const file = path.join(assets, name);
  if ((await stat(file)).size < 16384) continue;
  const input = await readFile(file);
  const encoded = brotliCompressSync(input, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } });
  if (encoded.length >= input.length) continue;
  const target = path.join(root + '.br', 'assets', name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, encoded);
}
