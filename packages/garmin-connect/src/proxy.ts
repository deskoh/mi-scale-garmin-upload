// Stateless pass-through proxy to Garmin, written against the web-standard Request/Response so it runs in the Vite
// dev server (see vite.config.ts) and could be deployed unchanged to Node, Deno, Bun or a Cloudflare Worker.
// It holds no state and stores nothing: credentials and tokens only pass through. See protocol.ts for the contract.

import { CookieJar } from './cookies.ts';
import {
  ALLOWED_HOSTS,
  FORWARDED_HEADER_PREFIX,
  FORWARDED_HEADERS,
  PROXY_HEADER,
  type ProxiedSetCookie,
} from './protocol.ts';

export interface GarminProxyOptions {
  /** Path prefix the proxy is mounted on. Default `/garmin-proxy`. */
  basePath?: string;
  /** Value for `Access-Control-Allow-Origin` when the app is served from another origin. Omit for same-origin. */
  allowOrigin?: string;
  fetch?: typeof fetch;
}

const MAX_REDIRECTS = 10;
const allowed = new Set<string>(ALLOWED_HOSTS);
const forwarded = new Set<string>(FORWARDED_HEADERS);

export async function handleGarminProxy(request: Request, options: GarminProxyOptions = {}): Promise<Response> {
  const basePath = (options.basePath ?? '/garmin-proxy').replace(/\/$/, '');
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const cors: Record<string, string> = options.allowOrigin
    ? {
        'access-control-allow-origin': options.allowOrigin,
        'access-control-expose-headers': `${PROXY_HEADER.setCookie}, ${PROXY_HEADER.url}`,
      }
    : {};
  const fail = (status: number, message: string) =>
    new Response(JSON.stringify({ proxyError: message }), {
      status,
      headers: { 'content-type': 'application/json', ...cors },
    });

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...cors,
        'access-control-allow-methods': 'GET, POST',
        'access-control-allow-headers': request.headers.get('access-control-request-headers') ?? '*',
        'access-control-max-age': '600',
      },
    });
  }

  const incoming = new URL(request.url);
  if (!incoming.pathname.startsWith(`${basePath}/`)) return fail(404, 'Not a proxy path');
  const rest = incoming.pathname.slice(basePath.length + 1);
  const slash = rest.indexOf('/');
  const host = slash < 0 ? rest : rest.slice(0, slash);
  if (!allowed.has(host)) return fail(403, `Host not allowed: ${host}`);
  let url = `https://${host}${slash < 0 ? '/' : rest.slice(slash)}${incoming.search}`;

  const headers = new Headers();
  for (const [name, value] of request.headers) {
    if (forwarded.has(name) || name.startsWith(FORWARDED_HEADER_PREFIX)) headers.set(name, value);
  }
  const ua = request.headers.get(PROXY_HEADER.userAgent);
  const origin = request.headers.get(PROXY_HEADER.origin);
  const referer = request.headers.get(PROXY_HEADER.referer);
  if (ua) headers.set('user-agent', ua);
  if (origin) headers.set('origin', origin);
  if (referer) headers.set('referer', referer);

  // Cookies from the client apply to the first host; cookies set along a redirect chain are carried by a local jar.
  const clientCookie = request.headers.get(PROXY_HEADER.cookie);
  const firstHost = host;
  const hopJar = new CookieJar();
  const setCookies: ProxiedSetCookie[] = [];

  let method = request.method;
  let body: ArrayBuffer | undefined = method === 'GET' || method === 'HEAD' ? undefined : await request.arrayBuffer();

  for (let hop = 0; ; hop++) {
    const hopHost = new URL(url).hostname;
    const cookie = [hopHost === firstHost ? clientCookie : undefined, hopJar.headerFor(url)].filter(Boolean).join('; ');
    if (cookie) headers.set('cookie', cookie);
    else headers.delete('cookie');

    let upstream: Response;
    try {
      upstream = await doFetch(url, { method, headers, body, redirect: 'manual' });
    } catch (e) {
      return fail(502, `Upstream request failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    const hopCookies = upstream.headers.getSetCookie();
    hopJar.setFromHeaders(url, hopCookies);
    for (const value of hopCookies) setCookies.push({ url, value });

    const location = upstream.headers.get('location');
    if (upstream.status >= 300 && upstream.status < 400 && location) {
      if (hop >= MAX_REDIRECTS) return fail(508, 'Too many redirects');
      const next = new URL(location, url);
      if (next.protocol !== 'https:' || !/(^|\.)garmin\.(com|cn)$/.test(next.hostname)) {
        return fail(502, `Redirect to non-Garmin URL refused: ${next.origin}`);
      }
      url = next.toString();
      if (upstream.status !== 307 && upstream.status !== 308) {
        method = 'GET';
        body = undefined;
        headers.delete('content-type');
      }
      continue;
    }

    const out = new Headers(cors);
    const contentType = upstream.headers.get('content-type');
    if (contentType) out.set('content-type', contentType);
    out.set(PROXY_HEADER.url, url);
    if (setCookies.length) out.set(PROXY_HEADER.setCookie, JSON.stringify(setCookies));
    const nullBody = upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
    return new Response(nullBody ? null : await upstream.arrayBuffer(), { status: upstream.status, headers: out });
  }
}
