// Contract between the browser client (client.ts) and the pass-through proxy (proxy.ts).
//
// Browsers can't call Garmin directly: no CORS headers, `Set-Cookie` is unreadable from fetch(), and
// `Cookie`, `User-Agent`, `Origin` and `Referer` can't be set. The client therefore keeps its own cookie jar and
// sends those values in `x-proxy-*` headers; the proxy turns them into the real headers and returns upstream
// `Set-Cookie` values in a readable header.

/** Request path: `<proxy base>/<upstream host>/<upstream path and query>`. */
export const PROXY_HEADER = {
  cookie: 'x-proxy-cookie',
  userAgent: 'x-proxy-user-agent',
  origin: 'x-proxy-origin',
  referer: 'x-proxy-referer',
  /** Response: JSON `ProxiedSetCookie[]`, every `Set-Cookie` including those on followed redirects. */
  setCookie: 'x-proxy-set-cookie',
  /** Response: the final upstream URL after redirects. */
  url: 'x-proxy-url',
} as const;

/** A `Set-Cookie` value and the URL of the response that carried it (needed for domain matching). */
export interface ProxiedSetCookie {
  url: string;
  value: string;
}

/** Upstream hosts the proxy will talk to. Anything else is refused, so the proxy can't be used as an open relay. */
export const ALLOWED_HOSTS = [
  'sso.garmin.com',
  'diauth.garmin.com',
  'connectapi.garmin.com',
  'sso.garmin.cn',
  'diauth.garmin.cn',
  'connectapi.garmin.cn',
] as const;

/** Request headers forwarded to Garmin as-is. Everything else the browser adds (its own cookies, sec-*, origin) is dropped. */
export const FORWARDED_HEADERS = [
  'accept',
  'accept-language',
  'authorization',
  'cache-control',
  'content-type',
  'nk',
  'di-backend',
  'x-app-ver',
  'x-lang',
  'x-gcexperience',
] as const;
/** Request header prefix forwarded as-is (Garmin's native app headers). */
export const FORWARDED_HEADER_PREFIX = 'x-garmin-';
