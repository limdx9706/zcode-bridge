import { open } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
  '.mjs': 'text/javascript; charset=utf-8',
};

// Vite assets have content hashes. HTML and the build manifest reflect the running release.
const acceptsBr = value => String(value ?? '').toLowerCase().split(',').some(part => {
  const [encoding, quality] = part.trim().split(/\s*;\s*q\s*=\s*/);
  return encoding === 'br' && (quality === undefined || Number(quality) > 0);
});

async function openFile(filename) {
  try {
    const file = await open(filename);
    try {
      const info = await file.stat();
      if (info.isFile()) return { file, size: info.size };
    } catch (error) {
      await file.close();
      throw error;
    }
    await file.close();
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

export async function serveWeb(directory, req, res, pathname) {
  const root = path.resolve(directory);
  let relative = pathname.replace(/^\/+/, '') || 'index.html';
  const filename = path.resolve(root, relative);
  if (!filename.startsWith(root + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  const asset = relative.startsWith('assets/');
  const compressed = asset && acceptsBr(req.headers['accept-encoding'])
    ? await openFile(path.join(root + '.br', relative)) : null;
  let content = compressed || await openFile(filename);
  if (!content && !asset && relative !== 'index.html') {
    relative = 'index.html';
    content = await openFile(path.join(root, relative));
  }
  if (!content) {
    res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: asset ? 'asset-not-found' : 'web-not-built' }));
    return;
  }
  const { file, size } = content;
  try {
    res.writeHead(200, {
      'content-type': MIME[path.extname(relative).toLowerCase()] || 'application/octet-stream',
      'content-length': size,
      'cache-control': asset ? 'public, max-age=31536000, immutable' : 'no-store',
      ...(asset ? { vary: 'Accept-Encoding' } : {}),
      ...(compressed ? { 'content-encoding': 'br' } : {}),
    });
    if (req.method === 'HEAD') res.end();
    else await pipeline(file.createReadStream(), res);
  } catch (error) {
    if (!res.destroyed) res.destroy(error);
  } finally {
    await file.close();
  }
}
