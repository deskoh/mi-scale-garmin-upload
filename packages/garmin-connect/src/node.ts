// Node adapter for the pass-through proxy: turns node:http's IncomingMessage/ServerResponse into a web Request and
// back. Used by the Vite dev/preview servers (vite.ts) and by standalone Node servers. Imports use `.ts` extensions so
// Node can run this file directly with type stripping.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleGarminProxy, type GarminProxyOptions } from './proxy.ts';

export const DEFAULT_PROXY_PATH = '/garmin-proxy';

/** Connect-style middleware: handles `<basePath>/…` and calls `next()` for anything else. */
export function garminProxyMiddleware(options: GarminProxyOptions = {}) {
  const basePath = (options.basePath ?? DEFAULT_PROXY_PATH).replace(/\/$/, '');
  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (!req.url?.startsWith(`${basePath}/`)) return next();
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
        else if (Array.isArray(value)) headers.set(name, value.join(', '));
      }
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const request = new Request(`http://localhost${req.url}`, {
        method: req.method,
        headers,
        body: hasBody ? Buffer.concat(chunks) : undefined,
      });
      const response = await handleGarminProxy(request, { ...options, basePath });
      res.statusCode = response.status;
      res.setHeader('cache-control', 'no-store');
      response.headers.forEach((value, name) => res.setHeader(name, value));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ proxyError: e instanceof Error ? e.message : String(e) }));
    }
  };
}
