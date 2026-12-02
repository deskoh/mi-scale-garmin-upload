// Garmin Connect client for the browser: SSO login with manual MFA, DI OAuth2 tokens, FIT upload.
//
// The flow is a port of python-garminconnect's mobile (iOS) strategy (garminconnect/client/sso.py,
// session.py, constants.py). Garmin has no public API; these are the endpoints its own mobile app uses.
// All requests go through the pass-through proxy (proxy.ts), see protocol.ts for why.

import { CookieJar, type StoredCookie } from './cookies';
import { PROXY_HEADER, type ProxiedSetCookie } from './protocol';

export type GarminDomain = 'garmin.com' | 'garmin.cn';

// -- Identity constants (python-garminconnect constants.py) --
const IOS_SSO_CLIENT_ID = 'GCM_IOS_DARK';
const IOS_LOGIN_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const NATIVE_API_UA = 'GCM-Android-5.23';
const NATIVE_HEADERS: Record<string, string> = {
  'X-Garmin-User-Agent':
    'com.garmin.android.apps.connectmobile/5.23; ; Google/sdk_gphone64_arm64/google; Android/33; Dalvik/2.1.0',
  'X-Garmin-Paired-App-Version': '10861',
  'X-Garmin-Client-Platform': 'Android',
  'X-App-Ver': '10861',
  'X-Lang': 'en',
  'X-GCExperience': 'GC5',
  'Accept-Language': 'en-US,en;q=0.9',
};
const DI_GRANT_TYPE = 'https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket';
const DI_CLIENT_IDS = [
  'GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2',
  'GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4',
  'GARMIN_CONNECT_MOBILE_ANDROID_DI',
  'GARMIN_CONNECT_MOBILE_IOS_DI',
];
/** Refresh this long before the access token's `exp`. */
const REFRESH_MARGIN_MS = 15 * 60 * 1000;

// -- Public types --

/** Everything needed to call the API and refresh. Treat it like a password: the refresh token grants account access. */
export interface GarminTokens {
  domain: GarminDomain;
  accessToken: string;
  refreshToken?: string;
  /** DI OAuth client id the tokens belong to; refresh must use the same one. */
  clientId: string;
}

/**
 * A login waiting for the user's MFA code. JSON-serializable, so it can be kept across a page reload.
 * It holds the SSO session cookies: store it like a password and drop it once the login completes.
 */
export interface PendingMfa {
  domain: GarminDomain;
  /** Where Garmin sent the code, e.g. `email`. */
  mfaMethod: string;
  cookies: StoredCookie[];
  createdAt: number;
}

export type LoginResult = { status: 'success'; tokens: GarminTokens } | { status: 'mfa_required'; pending: PendingMfa };

export interface UploadResult {
  /** `duplicate`: Garmin already has this file (HTTP 409). */
  status: 'uploaded' | 'duplicate';
  httpStatus: number;
  response: unknown;
}

export interface GarminClientOptions {
  /** Base URL of the pass-through proxy. Default `/garmin-proxy` (served by the Vite dev server). */
  proxyBase?: string;
  domain?: GarminDomain;
  tokens?: GarminTokens;
  /** Called after every token change (login, MFA, refresh) so the app can persist them. */
  onTokens?: (tokens: GarminTokens | undefined) => void;
  /** Progress messages. Never contains passwords, codes, tickets or tokens. */
  onLog?: (message: string) => void;
  /** Pause between loading the sign-in page and posting credentials, as Garmin's own app does. Default 2–5 s. */
  loginDelayMs?: readonly [min: number, max: number];
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

// -- Errors --

export class GarminError extends Error {
  override name = 'GarminError';
}
/** Wrong email/password, or the session can't be refreshed: the user must log in again. */
export class GarminAuthError extends GarminError {
  override name = 'GarminAuthError';
}
/** The MFA code was rejected. The pending login is still usable: retry with the right code. */
export class GarminMfaError extends GarminError {
  override name = 'GarminMfaError';
}
/** HTTP 429/427, or a CAPTCHA/Cloudflare challenge. Garmin is throttling or blocking this client or network. */
export class GarminBlockedError extends GarminError {
  override name = 'GarminBlockedError';
  constructor(
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}
/** Any other unexpected HTTP response. */
export class GarminHttpError extends GarminError {
  override name = 'GarminHttpError';
  constructor(
    message: string,
    readonly httpStatus: number,
  ) {
    super(message);
  }
}

// -- Client --

interface RawRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit;
  jar?: CookieJar;
}

export class GarminClient {
  readonly domain: GarminDomain;
  #proxyBase: string;
  #tokens: GarminTokens | undefined;
  #onTokens: GarminClientOptions['onTokens'];
  #onLog: GarminClientOptions['onLog'];
  #loginDelay: readonly [number, number];
  #fetch: typeof fetch;
  #sleep: (ms: number) => Promise<void>;
  #refreshing: Promise<void> | undefined;

  constructor(options: GarminClientOptions = {}) {
    this.domain = options.tokens?.domain ?? options.domain ?? 'garmin.com';
    this.#proxyBase = (options.proxyBase ?? '/garmin-proxy').replace(/\/$/, '');
    this.#tokens = options.tokens;
    this.#onTokens = options.onTokens;
    this.#onLog = options.onLog;
    this.#loginDelay = options.loginDelayMs ?? [2000, 5000];
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get tokens(): GarminTokens | undefined {
    return this.#tokens;
  }

  get isLoggedIn(): boolean {
    return this.#tokens !== undefined;
  }

  /** Forget the tokens locally. Does not revoke them at Garmin. */
  logout(): void {
    this.#setTokens(undefined);
  }

  // ---------- login ----------

  /**
   * Log in with email and password. Resolves to `mfa_required` when the account has MFA enabled: Garmin has sent
   * a code (usually by email); pass it to `completeMfa()`.
   */
  async login(email: string, password: string): Promise<LoginResult> {
    const jar = new CookieJar();
    const signIn = this.#signInUrl();

    this.#log('Loading Garmin sign-in page…');
    const page = await this.#raw(signIn, {
      jar,
      headers: {
        'User-Agent': IOS_LOGIN_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    throwIfBlocked(page, 'Sign-in page');
    // Without the cookies this page sets (SESSION, __cf_bm, …) and a human-like pause, the credential POST gets 429.
    const [min, max] = this.#loginDelay;
    await this.#sleep(min + Math.random() * (max - min));

    this.#log('Submitting credentials…');
    const res = await this.#raw(this.#ssoApiUrl('login'), {
      jar,
      method: 'POST',
      headers: this.#ssoJsonHeaders(signIn),
      body: JSON.stringify({ username: email, password, rememberMe: true, captchaToken: '' }),
    });
    const body = await readSsoJson(res, 'Login');
    const type = body.responseStatus?.type;

    if (type === 'MFA_REQUIRED') {
      const mfaMethod = body.customerMfaInfo?.mfaLastMethodUsed ?? 'email';
      this.#log(`MFA required; Garmin sent a code via ${mfaMethod}`);
      return {
        status: 'mfa_required',
        pending: { domain: this.domain, mfaMethod, cookies: jar.toJSON(), createdAt: Date.now() },
      };
    }
    if (type === 'SUCCESSFUL' && body.serviceTicketId) {
      return { status: 'success', tokens: await this.#exchangeTicket(body.serviceTicketId) };
    }
    if (type === 'INVALID_USERNAME_PASSWORD') throw new GarminAuthError('Invalid email or password');
    if (type === 'CAPTCHA_REQUIRED') throw new GarminBlockedError('Garmin asked for a CAPTCHA; try again later');
    throw new GarminHttpError(`Unexpected login response: HTTP ${res.status}, ${type ?? 'no responseStatus'}`, res.status);
  }

  /**
   * Finish a login with the MFA code the user received. On `GarminMfaError` the same `pending` can be retried.
   */
  async completeMfa(pending: PendingMfa, code: string): Promise<GarminTokens> {
    if (pending.domain !== this.domain) {
      throw new GarminError(`Pending login is for ${pending.domain}; this client uses ${this.domain}`);
    }
    const jar = new CookieJar(pending.cookies);
    this.#log('Verifying MFA code…');
    const res = await this.#raw(this.#ssoApiUrl('mfa/verifyCode'), {
      jar,
      method: 'POST',
      headers: this.#ssoJsonHeaders(this.#signInUrl()),
      body: JSON.stringify({
        mfaMethod: pending.mfaMethod,
        mfaVerificationCode: code.trim(),
        rememberMyBrowser: true,
        reconsentList: [],
        mfaSetup: false,
      }),
    });
    const body = await readSsoJson(res, 'MFA verification');
    const type = body.responseStatus?.type;
    if (type === 'SUCCESSFUL' && body.serviceTicketId) return this.#exchangeTicket(body.serviceTicketId);
    throw new GarminMfaError(`MFA code rejected (${type ?? `HTTP ${res.status}`})`);
  }

  // ---------- tokens ----------

  /** Exchange the SSO service ticket for DI OAuth2 tokens, trying each known client id. */
  async #exchangeTicket(ticket: string): Promise<GarminTokens> {
    this.#log('Exchanging service ticket for API tokens…');
    for (const clientId of DI_CLIENT_IDS) {
      const res = await this.#diTokenPost(clientId, {
        client_id: clientId,
        service_ticket: ticket,
        grant_type: DI_GRANT_TYPE,
        service_url: this.#iosServiceUrl(),
      });
      if (res.status === 429) throw new GarminBlockedError('Token exchange rate limited', 429);
      if (!res.ok) {
        this.#log(`Token exchange with ${clientId}: HTTP ${res.status}`);
        continue;
      }
      const data = (await res.json()) as { access_token?: string; refresh_token?: string };
      if (!data.access_token) continue;
      const tokens: GarminTokens = {
        domain: this.domain,
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        clientId: jwtClientId(data.access_token) ?? clientId,
      };
      this.#setTokens(tokens);
      this.#log('Logged in to Garmin Connect');
      return tokens;
    }
    throw new GarminAuthError('Token exchange failed for every known client id');
  }

  /** Refresh the access token now. Throws `GarminAuthError` (and logs out) when the refresh token is no longer valid. */
  async refresh(): Promise<void> {
    this.#refreshing ??= this.#doRefresh().finally(() => (this.#refreshing = undefined));
    return this.#refreshing;
  }

  async #doRefresh(): Promise<void> {
    const t = this.#tokens;
    if (!t?.refreshToken) throw new GarminAuthError('Not logged in');
    this.#log('Refreshing Garmin token…');
    const res = await this.#diTokenPost(t.clientId, {
      grant_type: 'refresh_token',
      client_id: t.clientId,
      refresh_token: t.refreshToken,
    });
    if (res.status === 429) throw new GarminBlockedError('Token refresh rate limited', 429);
    if (res.status === 400 || res.status === 401) {
      this.#setTokens(undefined);
      throw new GarminAuthError(`Session expired (HTTP ${res.status}); log in again`);
    }
    if (!res.ok) throw new GarminHttpError(`Token refresh failed: HTTP ${res.status}`, res.status);
    const data = (await res.json()) as { access_token: string; refresh_token?: string };
    this.#setTokens({
      ...t,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? t.refreshToken,
      clientId: jwtClientId(data.access_token) ?? t.clientId,
    });
  }

  #diTokenPost(clientId: string, form: Record<string, string>): Promise<Response> {
    return this.#raw(`https://diauth.${this.domain}/di-oauth2-service/oauth/token`, {
      method: 'POST',
      headers: {
        ...NATIVE_HEADERS,
        'User-Agent': NATIVE_API_UA,
        Authorization: `Basic ${btoa(`${clientId}:`)}`,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cache-Control': 'no-cache',
      },
      body: new URLSearchParams(form).toString(),
    });
  }

  #setTokens(tokens: GarminTokens | undefined) {
    this.#tokens = tokens;
    this.#onTokens?.(tokens);
  }

  // ---------- API ----------

  /**
   * Authenticated request to `connectapi.<domain>`. Refreshes the token when it's about to expire, and once more
   * on a 401. Returns the raw response; non-2xx statuses are not thrown.
   */
  async api(path: string, init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}): Promise<Response> {
    if (!this.#tokens) throw new GarminAuthError('Not logged in');
    if (expiresSoon(this.#tokens.accessToken)) await this.refresh();
    let res = await this.#apiOnce(path, init);
    if (res.status === 401 && this.#tokens?.refreshToken) {
      await this.refresh();
      res = await this.#apiOnce(path, init);
    }
    return res;
  }

  #apiOnce(path: string, init: { method?: string; headers?: Record<string, string>; body?: BodyInit }) {
    return this.#raw(`https://connectapi.${this.domain}${path}`, {
      ...init,
      headers: {
        ...NATIVE_HEADERS,
        'User-Agent': NATIVE_API_UA,
        Authorization: `Bearer ${this.#tokens?.accessToken ?? ''}`,
        Accept: 'application/json',
        ...init.headers,
      },
    });
  }

  /** The logged-in user's social profile (display name, full name). Also a cheap check that the token works. */
  async getProfile(): Promise<{ displayName?: string; fullName?: string; [key: string]: unknown }> {
    const res = await this.api('/userprofile-service/socialProfile');
    if (res.status === 401 || res.status === 403) {
      throw new GarminAuthError(`Garmin rejected the token (HTTP ${res.status})`);
    }
    if (!res.ok) throw new GarminHttpError(`Profile request failed: HTTP ${res.status}`, res.status);
    return (await res.json()) as { displayName?: string; fullName?: string };
  }

  /** Upload a FIT file (e.g. a weight/body composition file) to Garmin Connect. */
  async uploadFit(file: Blob | Uint8Array, filename = 'weight.fit'): Promise<UploadResult> {
    const blob = file instanceof Blob ? file : new Blob([file as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' });
    const form = new FormData();
    form.append('file', blob, filename);
    this.#log(`Uploading ${filename} (${blob.size} bytes)…`);
    const res = await this.api('/upload-service/upload', { method: 'POST', body: form });
    const text = await res.text();
    let response: unknown = text;
    try {
      response = JSON.parse(text);
    } catch {
      // keep the text
    }
    if (res.status === 409) return { status: 'duplicate', httpStatus: 409, response };
    if (res.status === 429) throw new GarminBlockedError('Upload rate limited', 429);
    if (!res.ok) throw new GarminHttpError(`Upload failed: HTTP ${res.status}`, res.status);
    return { status: 'uploaded', httpStatus: res.status, response };
  }

  // ---------- transport ----------

  #iosServiceUrl() {
    return 'https://mobile.integration.garmin.com/gcm/ios';
  }

  #signInUrl() {
    const q = new URLSearchParams({ clientId: IOS_SSO_CLIENT_ID, service: this.#iosServiceUrl() });
    return `https://sso.${this.domain}/mobile/sso/en_US/sign-in?${q}`;
  }

  #ssoApiUrl(endpoint: string) {
    const q = new URLSearchParams({ clientId: IOS_SSO_CLIENT_ID, locale: 'en-US', service: this.#iosServiceUrl() });
    return `https://sso.${this.domain}/mobile/api/${endpoint}?${q}`;
  }

  #ssoJsonHeaders(referer: string): Record<string, string> {
    return {
      'User-Agent': IOS_LOGIN_UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/json',
      Origin: `https://sso.${this.domain}`,
      Referer: referer,
    };
  }

  /** Send `url` through the proxy, mapping the headers browsers can't set and syncing `jar`. */
  async #raw(url: string, req: RawRequest = {}): Promise<Response> {
    const target = new URL(url);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      const lower = name.toLowerCase();
      if (lower === 'user-agent') headers.set(PROXY_HEADER.userAgent, value);
      else if (lower === 'origin') headers.set(PROXY_HEADER.origin, value);
      else if (lower === 'referer') headers.set(PROXY_HEADER.referer, value);
      else headers.set(name, value);
    }
    const cookie = req.jar?.headerFor(url);
    if (cookie) headers.set(PROXY_HEADER.cookie, cookie);

    const res = await this.#fetch(`${this.#proxyBase}/${target.host}${target.pathname}${target.search}`, {
      method: req.method ?? 'GET',
      headers,
      body: req.body,
      credentials: 'omit',
    });
    const setCookies = res.headers.get(PROXY_HEADER.setCookie);
    if (req.jar && setCookies) {
      for (const c of JSON.parse(setCookies) as ProxiedSetCookie[]) req.jar.setFromHeaders(c.url, [c.value]);
    }
    return res;
  }

  #log(message: string) {
    this.#onLog?.(message);
  }
}

// ---------- helpers ----------

interface SsoResponse {
  responseStatus?: { type?: string };
  serviceTicketId?: string;
  customerMfaInfo?: { mfaLastMethodUsed?: string };
  error?: { 'status-code'?: string };
}

function throwIfBlocked(res: Response, what: string) {
  if (res.status === 429 || res.status === 427) {
    throw new GarminBlockedError(`${what}: HTTP ${res.status}, Garmin is rate limiting or blocking this client/network`, res.status);
  }
  if (res.status === 403) throw new GarminBlockedError(`${what}: HTTP 403 (Cloudflare challenge)`, 403);
}

async function readSsoJson(res: Response, what: string): Promise<SsoResponse> {
  throwIfBlocked(res, what);
  let body: SsoResponse;
  try {
    body = (await res.json()) as SsoResponse;
  } catch {
    throw new GarminHttpError(`${what}: HTTP ${res.status}, response is not JSON`, res.status);
  }
  if (body.error?.['status-code'] === '429') throw new GarminBlockedError(`${what}: rate limited`, 429);
  return body;
}

/** JWT payload without signature verification (the client has no key; it only reads `exp` and `client_id`). */
export function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const part = token.split('.')[1];
  if (!part) return undefined;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
    return JSON.parse(atob(b64)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function jwtClientId(token: string): string | undefined {
  const id = decodeJwtPayload(token)?.client_id;
  return typeof id === 'string' && id ? id : undefined;
}

/** Access token expiry (epoch ms), if the token carries one. */
export function tokenExpiry(token: string): number | undefined {
  const exp = decodeJwtPayload(token)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : undefined;
}

function expiresSoon(token: string, now = Date.now()): boolean {
  const exp = tokenExpiry(token);
  return exp !== undefined && now > exp - REFRESH_MARGIN_MS;
}
