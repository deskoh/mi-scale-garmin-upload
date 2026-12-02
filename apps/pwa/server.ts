// Production server: serves the built app (dist/) and the Garmin pass-through proxy on one origin.
//
//   pnpm build && pnpm start          # http://0.0.0.0:8080
//   PORT=3000 HOST=127.0.0.1 pnpm start
//
// Web Bluetooth and service workers need HTTPS (except on localhost): put this behind a TLS reverse proxy
// (Caddy, nginx, Cloudflare Tunnel, Tailscale Serve…). Runs directly on Node 24+ (built-in TypeScript type stripping).

import { garminProxyMiddleware } from '@mi-scale/garmin/node';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

const DIST = resolve(import.meta.dirname, 'dist');
const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '0.0.0.0';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

async function serveStatic(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end();
    return;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  let file = resolve(DIST, `.${pathname}`);
  if (file !== DIST && !file.startsWith(DIST + sep)) {
    res.writeHead(403).end();
    return;
  }
  let info = await stat(file).catch(() => undefined);
  if (info?.isDirectory()) {
    file = join(file, 'index.html');
    info = await stat(file).catch(() => undefined);
  }
  if (!info?.isFile()) {
    // Unknown paths without an extension get the app shell; missing files are a real 404.
    if (extname(pathname)) {
      res.writeHead(404, { 'content-type': 'text/plain', ...SECURITY_HEADERS }).end('Not found');
      return;
    }
    file = join(DIST, 'index.html');
    info = await stat(file);
  }
  const hashed = file.startsWith(join(DIST, 'assets') + sep);
  res.writeHead(200, {
    'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
    'content-length': info.size,
    // Hashed build assets never change; everything else (index.html, sw.js, manifest) must be revalidated.
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...SECURITY_HEADERS,
  });
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
}

const proxy = garminProxyMiddleware({ allowOrigin: process.env.ALLOW_ORIGIN });

createServer((req, res) => {
  void proxy(req, res, () => {
    serveStatic(req, res).catch((e: unknown) => {
      console.error(e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
}).listen(PORT, HOST, () => console.log(`MiScale Garmin on http://${HOST}:${PORT} (serving ${DIST})`));
