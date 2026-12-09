// Zero-dependency static server for local play and the Arena live preview.
// Usage: npm start   ->   http://0.0.0.0:8000
// Binds 0.0.0.0 (not localhost) so the preview proxy can reach it, and sends
// no-store so a reload always picks up edited modules.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Strip the trailing separator so the containment check below compares like with like.
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\/]+$/, '');
const PORT = Number(process.env.PORT) || 8000;
const HOST = process.env.HOST || '0.0.0.0';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

http.createServer(async (req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const rel = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^([/\\])+/, '');
  const file = join(ROOT, rel);
  // Refuse anything that escapes the repo root.
  if (!file.startsWith(ROOT + sep) && file !== ROOT) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('403 forbidden');
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': TYPES[extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('404 ' + rel);
  }
}).listen(PORT, HOST, () => {
  console.log(`APEX GT serving ${ROOT} on http://${HOST}:${PORT}`);
});
