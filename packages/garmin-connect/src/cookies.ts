// Minimal cookie jar for the SSO session. Only what Garmin's login needs: host/domain matching, expiry and
// deletion. Paths are ignored (every SSO cookie Garmin sets is scoped to `/` or a parent of the login paths).

export interface StoredCookie {
  name: string;
  value: string;
  /** Host the cookie applies to, without a leading dot. */
  domain: string;
  /** true when the cookie had a `Domain` attribute and so also applies to subdomains. */
  includeSubdomains: boolean;
  /** Epoch ms, or undefined for a session cookie. */
  expires?: number;
}

export class CookieJar {
  #cookies: StoredCookie[];

  constructor(cookies: StoredCookie[] = []) {
    this.#cookies = cookies.map((c) => ({ ...c }));
  }

  /** Store the `Set-Cookie` values of a response from `url`. */
  setFromHeaders(url: string, setCookies: readonly string[], now = Date.now()): void {
    const host = new URL(url).hostname;
    for (const header of setCookies) {
      const cookie = parseSetCookie(header, host, now);
      if (!cookie) continue;
      this.#cookies = this.#cookies.filter((c) => !(c.name === cookie.name && c.domain === cookie.domain));
      if (cookie.expires === undefined || cookie.expires > now) this.#cookies.push(cookie);
    }
  }

  /** `Cookie` header value for a request to `url`, or undefined if no cookie applies. */
  headerFor(url: string, now = Date.now()): string | undefined {
    const host = new URL(url).hostname;
    const matching = this.#cookies.filter(
      (c) =>
        (c.expires === undefined || c.expires > now) &&
        (host === c.domain || (c.includeSubdomains && host.endsWith(`.${c.domain}`))),
    );
    return matching.length ? matching.map((c) => `${c.name}=${c.value}`).join('; ') : undefined;
  }

  get(name: string): string | undefined {
    return this.#cookies.find((c) => c.name === name)?.value;
  }

  toJSON(): StoredCookie[] {
    return this.#cookies.map((c) => ({ ...c }));
  }
}

export function parseSetCookie(header: string, requestHost: string, now = Date.now()): StoredCookie | undefined {
  const [pair = '', ...attrs] = header.split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return undefined;
  const cookie: StoredCookie = {
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    domain: requestHost,
    includeSubdomains: false,
  };
  let maxAge: number | undefined;
  for (const attr of attrs) {
    const i = attr.indexOf('=');
    const key = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? '' : attr.slice(i + 1).trim();
    if (key === 'domain' && val) {
      const domain = val.replace(/^\./, '').toLowerCase();
      // Ignore a Domain the response host isn't allowed to set.
      if (requestHost !== domain && !requestHost.endsWith(`.${domain}`)) return undefined;
      cookie.domain = domain;
      cookie.includeSubdomains = true;
    } else if (key === 'max-age' && /^-?\d+$/.test(val)) {
      maxAge = Number(val);
    } else if (key === 'expires') {
      const t = Date.parse(val);
      if (!Number.isNaN(t)) cookie.expires = t;
    }
  }
  if (maxAge !== undefined) cookie.expires = now + maxAge * 1000; // Max-Age wins over Expires
  return cookie;
}
