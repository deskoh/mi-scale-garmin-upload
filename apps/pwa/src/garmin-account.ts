// The Garmin Connect account: tokens persisted in localStorage, a pending MFA login in sessionStorage.

import { GarminClient, type GarminDomain, type GarminTokens, type PendingMfa, type UploadResult } from '@mi-scale/garmin';

const TOKENS_KEY = 'pwa.garmin.tokens';
const NAME_KEY = 'pwa.garmin.name';
// A pending MFA login holds SSO cookies, so it shouldn't outlive the tab.
const PENDING_KEY = 'pwa.garmin.pendingMfa';

export type GarminState = 'logged-out' | 'mfa' | 'logged-in';

export class GarminAccount {
  #client: GarminClient;
  #pending: PendingMfa | null;
  #onChange: () => void;
  #onLog: (msg: string) => void;

  constructor(onChange: () => void, onLog: (msg: string) => void) {
    this.#onChange = onChange;
    this.#onLog = onLog;
    const tokens = readJson<GarminTokens>(localStorage, TOKENS_KEY);
    this.#pending = readJson<PendingMfa>(sessionStorage, PENDING_KEY);
    this.#client = this.#makeClient(tokens?.domain ?? 'garmin.com', tokens ?? undefined);
  }

  get state(): GarminState {
    return this.#client.isLoggedIn ? 'logged-in' : this.#pending ? 'mfa' : 'logged-out';
  }
  get domain(): GarminDomain {
    return this.#client.domain;
  }
  get displayName(): string | undefined {
    return localStorage.getItem(NAME_KEY) ?? undefined;
  }
  get mfaMethod(): string | undefined {
    return this.#pending?.mfaMethod;
  }

  async login(domain: GarminDomain, email: string, password: string): Promise<GarminState> {
    this.#client = this.#makeClient(domain);
    this.#setPending(null);
    const result = await this.#client.login(email, password);
    if (result.status === 'mfa_required') this.#setPending(result.pending);
    else await this.#loadName();
    return this.state;
  }

  /** Throws GarminMfaError on a wrong code; the pending login stays usable. */
  async completeMfa(code: string): Promise<void> {
    const pending = this.#pending;
    if (!pending) throw new Error('No login is waiting for a code');
    if (pending.domain !== this.#client.domain) this.#client = this.#makeClient(pending.domain);
    await this.#client.completeMfa(pending, code.trim());
    this.#setPending(null);
    await this.#loadName();
  }

  cancelMfa(): void {
    this.#setPending(null);
  }

  /** Forget the tokens on this device. */
  logout(): void {
    localStorage.removeItem(NAME_KEY);
    this.#client.logout();
  }

  /** Check the session (refreshing the token if needed) and return the display name. */
  check(): Promise<string | undefined> {
    return this.#loadName();
  }

  upload(file: Blob | Uint8Array, name: string): Promise<UploadResult> {
    return this.#client.uploadFit(file, name);
  }

  async #loadName(): Promise<string | undefined> {
    const profile = await this.#client.getProfile();
    const name = profile.displayName ?? profile.fullName;
    if (name) localStorage.setItem(NAME_KEY, name);
    this.#onChange();
    return name;
  }

  #setPending(p: PendingMfa | null) {
    this.#pending = p;
    if (p) sessionStorage.setItem(PENDING_KEY, JSON.stringify(p));
    else sessionStorage.removeItem(PENDING_KEY);
    this.#onChange();
  }

  #makeClient(domain: GarminDomain, tokens?: GarminTokens) {
    return new GarminClient({
      domain,
      tokens,
      // Relative to the page, so the app also works when served from a sub-path.
      proxyBase: new URL('garmin-proxy', document.baseURI).pathname,
      onLog: (msg) => this.#onLog(`[garmin] ${msg}`),
      onTokens: (t) => {
        if (t) localStorage.setItem(TOKENS_KEY, JSON.stringify(t));
        else localStorage.removeItem(TOKENS_KEY);
        this.#onChange();
      },
    });
  }
}

function readJson<T>(storage: Storage, key: string): T | null {
  try {
    return JSON.parse(storage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}
