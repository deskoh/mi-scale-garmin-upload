import { describe, expect, it } from 'vitest';
import { CookieJar, parseSetCookie } from '../src/cookies';
import {
  GarminAuthError,
  GarminBlockedError,
  GarminClient,
  GarminMfaError,
  type GarminTokens,
  type PendingMfa,
} from '../src/client';
import { handleGarminProxy } from '../src/proxy';

const b64url = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const jwt = (payload: object) => `${b64url({ alg: 'RS256' })}.${b64url(payload)}.sig`;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body?: string;
}

/** Fake Garmin: SSO pages, DI token endpoint, connectapi. Records every upstream request the proxy makes. */
function fakeGarmin(opts: { signInStatus?: number; now?: number } = {}) {
  const seen: Seen[] = [];
  const now = opts.now ?? Date.now();
  let tokenCount = 0;
  const issue = (clientId: string) => {
    tokenCount++;
    return {
      access_token: jwt({ client_id: clientId, exp: Math.floor(now / 1000) + 3600, n: tokenCount }),
      refresh_token: `refresh-${tokenCount}`,
    };
  };

  const upstream = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const body = init.body instanceof ArrayBuffer ? new TextDecoder().decode(init.body) : undefined;
    seen.push({ url: url.toString(), method: init.method ?? 'GET', headers, body });
    const cookie = headers.get('cookie') ?? '';
    const path = `${url.hostname}${url.pathname}`;

    if (path === 'sso.garmin.com/mobile/sso/en_US/sign-in') {
      if (opts.signInStatus) return new Response('blocked', { status: opts.signInStatus });
      // Redirect once to prove cookies are collected across hops.
      if (!url.searchParams.has('hop')) {
        url.searchParams.set('hop', '1');
        return new Response(null, {
          status: 302,
          headers: [
            ['location', url.toString()],
            ['set-cookie', '__cf_bm=cf; Domain=.garmin.com; Path=/'],
          ],
        });
      }
      if (!cookie.includes('__cf_bm=cf')) return new Response('no cf cookie', { status: 400 });
      return new Response('<html>', { headers: { 'set-cookie': 'SESSION=s1; Path=/; Secure; HttpOnly' } });
    }
    if (path === 'sso.garmin.com/mobile/api/login') {
      if (!cookie.includes('SESSION=s1')) return new Response('', { status: 429 });
      const { password } = JSON.parse(body ?? '{}') as { password: string };
      if (password === 'mfa') return json({ responseStatus: { type: 'MFA_REQUIRED' }, customerMfaInfo: { mfaLastMethodUsed: 'email' } });
      if (password === 'good') return json({ responseStatus: { type: 'SUCCESSFUL' }, serviceTicketId: 'ST-1' });
      return json({ responseStatus: { type: 'INVALID_USERNAME_PASSWORD' } });
    }
    if (path === 'sso.garmin.com/mobile/api/mfa/verifyCode') {
      if (!cookie.includes('SESSION=s1')) return new Response('', { status: 429 });
      const { mfaVerificationCode } = JSON.parse(body ?? '{}') as { mfaVerificationCode: string };
      if (mfaVerificationCode === '123456') return json({ responseStatus: { type: 'SUCCESSFUL' }, serviceTicketId: 'ST-2' });
      return json({ responseStatus: { type: 'INVALID_MFA_CODE' } });
    }
    if (path === 'diauth.garmin.com/di-oauth2-service/oauth/token') {
      const form = new URLSearchParams(body);
      const clientId = form.get('client_id') ?? '';
      if (headers.get('authorization') !== `Basic ${btoa(`${clientId}:`)}`) return new Response('', { status: 401 });
      if (form.get('grant_type') === 'refresh_token') {
        return form.get('refresh_token') === 'revoked' ? new Response('', { status: 400 }) : json(issue(clientId));
      }
      // The newest client id is "retired" to exercise the fallback.
      if (clientId === 'GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2') return new Response('', { status: 400 });
      if (!form.get('service_ticket')?.startsWith('ST-')) return new Response('', { status: 400 });
      return json(issue(clientId));
    }
    if (url.hostname === 'connectapi.garmin.com') {
      const auth = headers.get('authorization') ?? '';
      if (!auth.startsWith('Bearer ') || auth.includes('stale')) return new Response('', { status: 401 });
      if (url.pathname === '/userprofile-service/socialProfile') return json({ displayName: 'runner' });
      if (url.pathname === '/upload-service/upload') {
        const contentType = headers.get('content-type') ?? '';
        if (!contentType.startsWith('multipart/form-data; boundary=')) return new Response('', { status: 415 });
        if (body?.includes('DUPLICATE')) return json({ detailedImportResult: { failures: [{}] } }, 409);
        return json({ detailedImportResult: { uploadId: 1 } }, 202);
      }
    }
    return new Response('not found', { status: 404 });
  };

  return { seen, upstream };
}

function setup(opts: { signInStatus?: number; tokens?: GarminTokens } = {}) {
  const garmin = fakeGarmin(opts);
  const stored: (GarminTokens | undefined)[] = [];
  const client = new GarminClient({
    tokens: opts.tokens,
    sleep: () => Promise.resolve(),
    onTokens: (t) => stored.push(t),
    // Browser fetch → proxy handler → fake Garmin, exactly like the dev server wiring.
    fetch: async (input, init) =>
      handleGarminProxy(new Request(new URL(String(input), 'http://app.test'), init), { fetch: garmin.upstream }),
  });
  return { client, stored, ...garmin };
}

describe('cookies', () => {
  it('parses Domain, Max-Age and Expires', () => {
    expect(parseSetCookie('a=1; Domain=.garmin.com; Path=/', 'sso.garmin.com')).toMatchObject({
      domain: 'garmin.com',
      includeSubdomains: true,
    });
    expect(parseSetCookie('a=1; Max-Age=10', 'sso.garmin.com', 1000)?.expires).toBe(11_000);
    expect(parseSetCookie('a=1; Domain=evil.com', 'sso.garmin.com')).toBeUndefined();
  });

  it('matches hosts and deletes expired cookies', () => {
    const jar = new CookieJar();
    jar.setFromHeaders('https://sso.garmin.com/x', ['host=1', 'wide=2; Domain=garmin.com']);
    expect(jar.headerFor('https://sso.garmin.com/')).toBe('host=1; wide=2');
    expect(jar.headerFor('https://connectapi.garmin.com/')).toBe('wide=2');
    jar.setFromHeaders('https://sso.garmin.com/x', ['host=; Max-Age=0']);
    expect(jar.headerFor('https://sso.garmin.com/')).toBe('wide=2');
    expect(new CookieJar(JSON.parse(JSON.stringify(jar)) as never).headerFor('https://sso.garmin.com/')).toBe('wide=2');
  });
});

describe('login', () => {
  it('logs in without MFA and exchanges the ticket for tokens', async () => {
    const { client, seen, stored } = setup();
    const result = await client.login('me@example.com', 'good');
    expect(result.status).toBe('success');
    expect(client.tokens?.clientId).toBe('GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4');
    expect(client.tokens?.refreshToken).toBe('refresh-1');
    expect(stored.at(-1)).toEqual(client.tokens);

    const login = seen.find((s) => s.url.includes('/mobile/api/login'))!;
    expect(login.headers.get('user-agent')).toContain('iPhone');
    expect(login.headers.get('origin')).toBe('https://sso.garmin.com');
    expect(login.headers.get('referer')).toContain('/mobile/sso/en_US/sign-in?clientId=GCM_IOS_DARK');
    const exchange = seen.filter((s) => s.url.includes('diauth')).at(-1)!;
    expect(new URLSearchParams(exchange.body).get('service_ticket')).toBe('ST-1');
    expect(new URLSearchParams(exchange.body).get('service_url')).toBe('https://mobile.integration.garmin.com/gcm/ios');
  });

  it('pauses for MFA, survives a JSON round trip, and allows retrying a wrong code', async () => {
    const { client } = setup();
    const result = await client.login('me@example.com', 'mfa');
    expect(result.status).toBe('mfa_required');
    if (result.status !== 'mfa_required') return;
    expect(result.pending.mfaMethod).toBe('email');
    expect(client.isLoggedIn).toBe(false);

    const pending = JSON.parse(JSON.stringify(result.pending)) as PendingMfa;
    const fresh = setup().client; // e.g. after a page reload
    await expect(fresh.completeMfa(pending, '000000')).rejects.toBeInstanceOf(GarminMfaError);
    const tokens = await fresh.completeMfa(pending, ' 123456 ');
    expect(tokens.accessToken).toBeTruthy();
    expect(fresh.isLoggedIn).toBe(true);
  });

  it('reports wrong credentials and blocking distinctly', async () => {
    await expect(setup().client.login('me@example.com', 'bad')).rejects.toBeInstanceOf(GarminAuthError);
    await expect(setup({ signInStatus: 429 }).client.login('me@example.com', 'good')).rejects.toBeInstanceOf(
      GarminBlockedError,
    );
    await expect(setup({ signInStatus: 403 }).client.login('me@example.com', 'good')).rejects.toBeInstanceOf(
      GarminBlockedError,
    );
  });

  it('never sends the browser’s own cookies or headers upstream', async () => {
    const garmin = fakeGarmin();
    await handleGarminProxy(
      new Request('http://app.test/garmin-proxy/connectapi.garmin.com/userprofile-service/socialProfile', {
        headers: { cookie: 'app=secret', authorization: 'Bearer x', 'x-other': '1', 'x-garmin-user-agent': 'gc' },
      }),
      { fetch: garmin.upstream },
    );
    const h = garmin.seen[0]!.headers;
    expect(h.get('cookie')).toBeNull();
    expect(h.get('x-other')).toBeNull();
    expect(h.get('authorization')).toBe('Bearer x');
    expect(h.get('x-garmin-user-agent')).toBe('gc');
  });

  it('refuses hosts outside the allowlist', async () => {
    const garmin = fakeGarmin();
    const res = await handleGarminProxy(new Request('http://app.test/garmin-proxy/example.com/'), { fetch: garmin.upstream });
    expect(res.status).toBe(403);
    expect(garmin.seen).toHaveLength(0);
  });
});

describe('API calls', () => {
  const validTokens = (accessToken: string, refreshToken = 'refresh-0'): GarminTokens => ({
    domain: 'garmin.com',
    accessToken,
    refreshToken,
    clientId: 'GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4',
  });

  it('gets the profile with stored tokens', async () => {
    const { client } = setup({ tokens: validTokens(jwt({ exp: Date.now() / 1000 + 3600 })) });
    expect((await client.getProfile()).displayName).toBe('runner');
  });

  it('refreshes a token that is about to expire before calling', async () => {
    const { client, seen } = setup({ tokens: validTokens(jwt({ exp: Date.now() / 1000 + 60 })) });
    await client.getProfile();
    expect(seen.map((s) => new URL(s.url).hostname)).toEqual(['diauth.garmin.com', 'connectapi.garmin.com']);
    expect(client.tokens?.refreshToken).toBe('refresh-1');
  });

  it('refreshes and retries once on 401', async () => {
    const { client } = setup({ tokens: validTokens(`stale.${b64url({ exp: Date.now() / 1000 + 3600 })}.x`) });
    expect((await client.getProfile()).displayName).toBe('runner');
  });

  it('logs out when the refresh token is revoked', async () => {
    const { client, stored } = setup({ tokens: validTokens(jwt({ exp: 1 }), 'revoked') });
    await expect(client.getProfile()).rejects.toBeInstanceOf(GarminAuthError);
    expect(client.isLoggedIn).toBe(false);
    expect(stored.at(-1)).toBeUndefined();
  });

  it('uploads a FIT file as multipart form data', async () => {
    const { client, seen } = setup({ tokens: validTokens(jwt({ exp: Date.now() / 1000 + 3600 })) });
    const result = await client.uploadFit(new TextEncoder().encode('.FIT-bytes'), 'weight.fit');
    expect(result).toMatchObject({ status: 'uploaded', httpStatus: 202 });
    const upload = seen.at(-1)!;
    expect(upload.body).toContain('filename="weight.fit"');
    expect(upload.body).toContain('.FIT-bytes');

    expect(await client.uploadFit(new TextEncoder().encode('DUPLICATE'))).toMatchObject({ status: 'duplicate' });
  });
});
