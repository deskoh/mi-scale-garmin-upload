// Prototype UI for the Garmin module: login with manual MFA, session check, FIT generation and upload.
import type { BodyComposition } from '@mi-scale/ble';
import {
  encodeWeightFit,
  GarminClient,
  tokenExpiry,
  weightFitFileName,
  type GarminDomain,
  type GarminTokens,
  type PendingMfa,
} from '@mi-scale/garmin';
import { weightScaleEntry } from './weigh-in';

export interface WeighIn {
  timestamp: Date;
  composition: BodyComposition;
}

const TOKENS_KEY = 'garmin.tokens';
// sessionStorage: a pending MFA login holds SSO cookies, so it shouldn't outlive the tab.
const PENDING_KEY = 'garmin.pendingMfa';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function initGarmin(
  log: (msg: string) => void,
  run: (label: string, fn: () => Promise<unknown>) => Promise<void>,
  selectedWeighIn: () => WeighIn,
) {
  const glog = (msg: string) => log(`[garmin] ${msg}`);
  const domainSelect = $<HTMLSelectElement>('garminDomain');
  const mfaForm = $<HTMLFormElement>('garminMfaForm');

  const saved = JSON.parse(localStorage.getItem(TOKENS_KEY) ?? 'null') as GarminTokens | null;
  let pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? 'null') as PendingMfa | null;
  let client = makeClient(saved?.domain ?? 'garmin.com', saved ?? undefined);
  domainSelect.value = client.domain;

  function makeClient(domain: GarminDomain, tokens?: GarminTokens) {
    return new GarminClient({
      domain,
      tokens,
      onLog: glog,
      onTokens: (t) => {
        if (t) localStorage.setItem(TOKENS_KEY, JSON.stringify(t));
        else localStorage.removeItem(TOKENS_KEY);
        render();
      },
    });
  }

  function setPending(p: PendingMfa | null) {
    pending = p;
    if (p) sessionStorage.setItem(PENDING_KEY, JSON.stringify(p));
    else sessionStorage.removeItem(PENDING_KEY);
    render();
  }

  function render(profileName?: string) {
    const tokens = client.tokens;
    const exp = tokens && tokenExpiry(tokens.accessToken);
    $('garminState').textContent = tokens
      ? `logged in${profileName ? ` as ${profileName}` : ''} (${client.domain}${exp ? `, access token until ${new Date(exp).toLocaleString()}` : ''})`
      : pending
        ? 'waiting for MFA code'
        : 'logged out';
    mfaForm.hidden = !pending;
    $('garminMfaHint').textContent = pending ? `Garmin sent a code via ${pending.mfaMethod}.` : '';
    document.querySelectorAll<HTMLButtonElement>('[data-needs-garmin]').forEach((b) => (b.disabled = !tokens));
  }

  $<HTMLFormElement>('garminLoginForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const email = $<HTMLInputElement>('garminEmail').value.trim();
    const passwordInput = $<HTMLInputElement>('garminPassword');
    if (!email || !passwordInput.value) return glog('Enter email and password');
    const button = $<HTMLButtonElement>('garminLogin');
    button.disabled = true;
    void run('Garmin login', async () => {
      try {
        client = makeClient(domainSelect.value as GarminDomain);
        setPending(null);
        const result = await client.login(email, passwordInput.value);
        passwordInput.value = '';
        if (result.status === 'mfa_required') {
          setPending(result.pending);
          $<HTMLInputElement>('garminMfaCode').focus();
        } else {
          render((await client.getProfile()).displayName);
        }
      } finally {
        button.disabled = false;
      }
    });
  });

  mfaForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const codeInput = $<HTMLInputElement>('garminMfaCode');
    if (!pending || !codeInput.value.trim()) return;
    const p = pending;
    void run('Garmin MFA', async () => {
      if (p.domain !== client.domain) client = makeClient(p.domain);
      await client.completeMfa(p, codeInput.value); // GarminMfaError keeps `pending` so the user can retry
      codeInput.value = '';
      setPending(null);
      render((await client.getProfile()).displayName);
    });
  });

  $('garminMfaCancel').addEventListener('click', () => setPending(null));

  $('garminCheck').addEventListener('click', () =>
    void run('Garmin session check', async () => {
      const profile = await client.getProfile();
      glog(`Session OK: ${profile.displayName ?? '(no display name)'}`);
      render(profile.displayName);
    }),
  );

  $('garminLogout').addEventListener('click', () => {
    client.logout();
    glog('Logged out (tokens removed from this browser)');
  });

  $('garminUpload').addEventListener('click', () =>
    void run('Garmin upload', async () => {
      const file = $<HTMLInputElement>('garminFit').files?.[0];
      if (!file) return glog('Choose a .fit file first');
      const result = await client.uploadFit(file, file.name);
      glog(
        result.status === 'duplicate'
          ? `Garmin already has this file (HTTP 409)`
          : `Uploaded (HTTP ${result.httpStatus}): ${JSON.stringify(result.response)}`,
      );
    }),
  );

  /** Build the FIT file for the selected measurement and show what it contains. */
  function selectedFit() {
    const { timestamp, composition } = selectedWeighIn();
    const entry = weightScaleEntry(timestamp, composition);
    const bytes = encodeWeightFit(entry);
    const shown = Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined));
    $('garminFitPreview').textContent = JSON.stringify({ ...shown, timestamp: timestamp.toLocaleString() }, null, 2);
    return { bytes, name: weightFitFileName(timestamp) };
  }

  $('garminUploadSelected').addEventListener('click', () =>
    void run('Garmin upload', async () => {
      const { bytes, name } = selectedFit();
      const result = await client.uploadFit(bytes, name);
      glog(
        result.status === 'duplicate'
          ? `Garmin already has this weigh-in (HTTP 409)`
          : `Uploaded ${name} (HTTP ${result.httpStatus}): ${JSON.stringify(result.response)}`,
      );
    }),
  );

  $('garminDownloadSelected').addEventListener('click', () =>
    void run('FIT download', async () => {
      const { bytes, name } = selectedFit();
      const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      glog(`Saved ${name} (${bytes.length} bytes)`);
    }),
  );

  render();
}
