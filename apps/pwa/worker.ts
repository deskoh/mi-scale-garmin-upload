// Cloudflare Worker: serves the built app (dist/, via the ASSETS binding) and the Garmin pass-through proxy on one
// origin, like server.ts does on Node. Deployed with `pnpm --filter pwa deploy` (see wrangler.jsonc).

import { handleGarminProxy } from '@mi-scale/garmin/proxy';

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** Optional: set when the app is served from another origin. */
  ALLOW_ORIGIN?: string;
}

const PROXY_PATH = '/garmin-proxy';

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname.startsWith(`${PROXY_PATH}/`)) {
      try {
        const response = await handleGarminProxy(request, { basePath: PROXY_PATH, allowOrigin: env.ALLOW_ORIGIN });
        const headers = new Headers(response.headers);
        headers.set('cache-control', 'no-store');
        return new Response(response.body, { status: response.status, headers });
      } catch (e) {
        return Response.json({ proxyError: e instanceof Error ? e.message : String(e) }, { status: 500 });
      }
    }

    const asset = await env.ASSETS.fetch(request);
    const headers = new Headers(asset.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
    // Hashed build assets never change; everything else (index.html, sw.js, manifest) must be revalidated.
    headers.set('cache-control', pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
    return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
  },
};
