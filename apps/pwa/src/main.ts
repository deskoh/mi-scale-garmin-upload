import { isCompleteMeasurement, MiScale, parseBindKey, parseMac, type SourcedMeasurement } from '@mi-scale/ble';
import { GarminAuthError, GarminBlockedError, GarminMfaError, type GarminDomain } from '@mi-scale/garmin';
import { GarminAccount } from './garmin-account';
import { ScaleDisconnectedError, ScaleSession } from './scale-session';
import { isUploaded, profileProblem, Store, type Profile, type ScaleModel, type UploadState, type WeighInRecord } from './store';
import { compositionOf, fitFileOf } from './weigh-in';
import './style.css';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Tiny element builder. */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {},
  ...children: (Node | string | false | undefined)[]
): HTMLElementTagNameMap[K] {
  const { dataset, ...rest } = props;
  const el = Object.assign(document.createElement(tag), rest);
  if (dataset) Object.assign(el.dataset, dataset);
  for (const c of children) if (c !== false && c !== undefined) el.append(c);
  return el;
}

// ---------- log & toast ----------
const logEl = $('log');
function log(msg: string) {
  const lines = `${logEl.textContent}${new Date().toLocaleTimeString()}  ${msg}\n`.split('\n');
  logEl.textContent = lines.slice(-400).join('\n');
  console.log('[app]', msg);
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(msg: string, kind: 'ok' | 'error' | 'info' = 'info') {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), kind === 'error' ? 6000 : 3500);
}

// ---------- state ----------
const store = new Store();
const session = new ScaleSession();
const account = new GarminAccount(() => renderAll(), log);
const uploading = new Set<string>();
const openRecords = new Set<string>();
let resultId: string | undefined;
let abort: AbortController | undefined;

// ---------- tabs ----------
const TABS = ['weigh', 'history', 'settings'] as const;
type Tab = (typeof TABS)[number];
const tabFromHash = (): Tab => TABS.find((t) => location.hash === `#${t}`) ?? 'weigh';
function renderTab() {
  const tab = tabFromHash();
  for (const t of TABS) $(`view-${t}`).hidden = t !== tab;
  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
}
/** Switch tabs synchronously (callers may focus a field next). A hash entry lets the back button return. */
function showTab(tab: Tab) {
  if (tabFromHash() !== tab) location.hash = tab;
  renderTab();
  window.scrollTo({ top: 0 });
}
window.addEventListener('hashchange', () => {
  renderTab();
  window.scrollTo({ top: 0 });
});
document.querySelectorAll<HTMLButtonElement>('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab as Tab)));
$('garminBadge').addEventListener('click', () => showTab('settings'));

// ---------- formatting ----------
const fmtKg = (kg: number) => kg.toFixed(2);
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
function fmtDate(iso: string) {
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
  });
}

const STATUS_LABEL: Record<UploadState['status'], string> = {
  pending: 'Not uploaded',
  uploaded: 'Uploaded',
  duplicate: 'In Garmin',
  failed: 'Upload failed',
};

function statusChip(r: WeighInRecord) {
  const busy = uploading.has(r.id);
  const label = busy ? 'Uploading…' : STATUS_LABEL[r.upload.status];
  const chip = h('span', { className: `chip ${busy ? 'busy' : r.upload.status}` }, label);
  const error = 'error' in r.upload ? r.upload.error : undefined;
  if (error && !busy) chip.title = error;
  return chip;
}

function metricsOf(r: WeighInRecord, profile: Profile): [string, string][] {
  const bc = compositionOf(r, profile);
  const rows: [string, number | string | undefined, string][] = [
    ['BMI', bc.bmi, ''],
    ['Body fat', bc.fatPercentage, '%'],
    ['Muscle', bc.muscleMassKg, 'kg'],
    ['Water', bc.waterPercentage, '%'],
    ['Bone', bc.boneMassKg, 'kg'],
    ['Protein', bc.proteinPercentage, '%'],
    ['Visceral fat', bc.visceralFat, ''],
    ['BMR', bc.bmr, 'kcal'],
    ['Metabolic age', bc.metabolicAge, 'y'],
    ['Body type', bc.bodyTypeName && capitalize(bc.bodyTypeName.replaceAll('-', ' ')), ''],
    ['Heart rate', r.heartRate, 'bpm'],
  ];
  return rows.filter(([, v]) => v !== undefined).map(([l, v, u]) => [l, `${v}${u ? ` ${u}` : ''}`]);
}

// ---------- record card ----------
function recordCard(r: WeighInRecord, expanded: boolean): HTMLElement {
  const profile = store.settings().profile;
  const card = h('article', { className: `record${expanded ? ' open' : ''}` });
  const head = h(
    'header',
    { className: 'record-head' },
    h(
      'div',
      {},
      h('div', { className: 'record-weight' }, fmtKg(r.weightKg), h('small', {}, ' kg')),
      h('div', { className: 'record-date' }, fmtDate(r.measuredAt), r.source === 'manual' ? ' · manual' : ''),
    ),
    statusChip(r),
  );
  card.append(head);

  const body = h('div', { className: 'record-body' });
  if (profile && !profileProblem(profile)) {
    const grid = h('dl', { className: 'metrics' });
    for (const [label, value] of metricsOf(r, profile)) grid.append(h('div', {}, h('dt', {}, label), h('dd', {}, value)));
    body.append(grid);
    if (r.impedance === undefined) {
      body.append(
        h(
          'p',
          { className: 'hint' },
          r.source === 'manual'
            ? 'Without impedance only BMI and BMR can be calculated.'
            : 'No impedance in this reading, so no body composition. Stand barefoot and still until the scale finishes.',
        ),
      );
    }
  } else {
    body.append(h('p', { className: 'hint' }, 'Fill in your profile in Settings to see body composition and upload.'));
  }
  if ('error' in r.upload && r.upload.error) body.append(h('p', { className: 'error-text' }, r.upload.error));

  const loggedIn = account.state === 'logged-in';
  const uploadBtn = h(
    'button',
    { type: 'button', className: `btn ${isUploaded(r) ? '' : 'primary'}`, disabled: uploading.has(r.id) },
    !loggedIn ? 'Log in to Garmin to upload' : isUploaded(r) ? 'Upload again' : 'Upload to Garmin',
  );
  uploadBtn.addEventListener('click', () => (loggedIn ? void upload(r.id) : showTab('settings')));
  const shareBtn = h('button', { type: 'button', className: 'btn' }, 'Save .fit');
  shareBtn.addEventListener('click', () => void shareFit(r));
  const deleteBtn = h('button', { type: 'button', className: 'btn ghost danger' }, 'Delete');
  deleteBtn.addEventListener('click', () => {
    if (!confirm(`Delete the ${fmtKg(r.weightKg)} kg weigh-in from ${fmtDate(r.measuredAt)}? This doesn't remove it from Garmin.`)) return;
    store.remove(r.id);
    openRecords.delete(r.id);
    if (resultId === r.id) resultId = undefined;
    renderAll();
  });
  body.append(h('div', { className: 'actions' }, uploadBtn, shareBtn, deleteBtn));
  card.append(body);
  return card;
}

// ---------- rendering ----------
function renderAll() {
  renderResult();
  renderHistory();
  renderGarmin();
  renderBanner();
}

function renderResult() {
  const el = $('result');
  const r = resultId ? store.get(resultId) : undefined;
  el.replaceChildren(...(r ? [recordCard(r, true)] : []));
}

function renderHistory() {
  const records = store.records();
  const list = $('historyList');
  list.replaceChildren(
    ...records.map((r) => {
      const open = openRecords.has(r.id);
      const card = recordCard(r, open);
      card.querySelector('.record-head')!.addEventListener('click', () => {
        if (openRecords.has(r.id)) openRecords.delete(r.id);
        else openRecords.add(r.id);
        renderHistory();
      });
      return h('li', {}, card);
    }),
  );
  $('historyEmpty').hidden = records.length > 0;
  const pending = records.filter((r) => !isUploaded(r)).length;
  const btn = $<HTMLButtonElement>('uploadPending');
  btn.hidden = !pending || account.state !== 'logged-in';
  btn.textContent = `Upload ${pending} pending`;
  btn.disabled = uploading.size > 0;
}

function renderGarmin() {
  const state = account.state;
  const badge = $('garminBadge');
  badge.textContent = state === 'logged-in' ? 'Garmin ✓' : 'Garmin: log in';
  badge.classList.toggle('ok', state === 'logged-in');
  $('garminState').textContent =
    state === 'logged-in'
      ? `Logged in${account.displayName ? ` as ${account.displayName}` : ''} (${account.domain}).`
      : state === 'mfa'
        ? 'Waiting for the verification code.'
        : 'Log in to upload weigh-ins to Garmin Connect.';
  $('garminLoginForm').hidden = state !== 'logged-out';
  $('garminMfaForm').hidden = state !== 'mfa';
  $('garminLoggedIn').hidden = state !== 'logged-in';
  $('garminMfaHint').textContent = state === 'mfa' ? `Garmin sent a code by ${account.mfaMethod ?? 'email'}. Enter it here.` : '';
}

let bluetoothAvailable = true;
function renderBanner() {
  const s = store.settings();
  const messages: { text: string; action?: [string, () => void] }[] = [];
  if (!window.isSecureContext) messages.push({ text: 'Open this app over HTTPS: Bluetooth only works on secure pages.' });
  if (!MiScale.isSupported()) {
    messages.push({
      text: "This browser can't use Bluetooth (iPhone, iPad and Firefox don't support Web Bluetooth). Use Chrome on Android, or add weigh-ins without the scale below.",
    });
  } else if (!bluetoothAvailable) {
    messages.push({ text: 'Bluetooth is off or unavailable. Turn it on and reload.' });
  } else if (s.scaleModel === 's400' && !MiScale.supportsAdvertisements()) {
    messages.push({ text: 'The S400 needs chrome://flags/#enable-experimental-web-platform-features enabled in Chrome (then restart Chrome).' });
  }
  const problem = profileProblem(s.profile);
  if (problem) messages.push({ text: 'Add your height, birth date and sex to get body composition.', action: ['Open settings', () => showTab('settings')] });
  else if (s.scaleModel === 's400' && !s.s400BindKey) messages.push({ text: 'Enter your S400 bind key.', action: ['Open settings', () => showTab('settings')] });

  const el = $('banner');
  el.hidden = !messages.length;
  el.replaceChildren(
    ...messages.map((m) => {
      const p = h('p', {}, m.text);
      if (m.action) {
        const b = h('button', { type: 'button', className: 'link' }, m.action[0]);
        b.addEventListener('click', m.action[1]);
        p.append(' ', b);
      }
      return p;
    }),
  );
  $<HTMLButtonElement>('weighBtn').disabled = !MiScale.isSupported() || !!abort;
  if (!MiScale.isSupported()) $<HTMLDetailsElement>('moreWays').open = true;
}

// ---------- weighing ----------
function setDial(m?: SourcedMeasurement) {
  const dial = $('dial');
  dial.classList.toggle('stable', !!m && isCompleteMeasurement(m));
  dial.classList.toggle('settling', !!m && !isCompleteMeasurement(m));
  $('weight').textContent = m ? fmtKg(m.weightKg) : '0.00';
  $('weight').classList.toggle('empty', !m);
  $('readingMeta').textContent = !m
    ? ''
    : m.impedance !== undefined
      ? 'body composition ✓'
      : isCompleteMeasurement(m) && m.kind !== 'weight'
        ? 'measuring body composition…'
        : m.weightRemoved
          ? 'stepped off'
          : 'measuring…';
}

const setStatus = (msg: string) => ($('weighStatus').textContent = msg);

function setWeighing(on: boolean) {
  $('cancelBtn').hidden = !on;
  $('weighBtn').hidden = on;
  $('dial').classList.toggle('active', on);
  renderBanner();
}

$('weighBtn').addEventListener('click', () => {
  const s = store.settings();
  const problem = profileProblem(s.profile);
  if (problem) {
    toast(problem, 'error');
    showTab('settings');
    input('height').focus();
    return;
  }
  if (s.scaleModel === 's400' && !s.s400BindKey) {
    toast('Enter the S400 bind key first', 'error');
    showTab('settings');
    return;
  }
  abort = new AbortController();
  resultId = undefined;
  renderResult();
  setDial();
  setStatus('Choose your scale…');
  setWeighing(true);
  // Called synchronously from the click: the first weigh-in opens the Bluetooth picker, which needs the gesture.
  session
    .weigh({
      model: s.scaleModel,
      s400: { mac: s.s400Mac || undefined, bindKey: s.s400BindKey || undefined },
      signal: abort.signal,
      onReading: (m) => setDial(m),
      onStatus: setStatus,
      onLog: log,
      onMac: (mac) => {
        if (store.settings().s400Mac.toUpperCase() !== mac) {
          store.saveSettings({ s400Mac: mac });
          input('s400Mac').value = mac;
          log(`S400 MAC address detected: ${mac}`);
        }
      },
    })
    .then(onWeighed, onWeighError)
    .finally(() => {
      abort = undefined;
      setWeighing(false);
    });
});

$('cancelBtn').addEventListener('click', () => abort?.abort(new DOMException('Cancelled', 'AbortError')));

function onWeighed(m: SourcedMeasurement) {
  setDial(m);
  log(`Reading: ${m.weightKg} kg${m.impedance !== undefined ? `, impedance ${m.impedance} Ω` : ''}`);
  const { record, duplicate } = store.add({
    // Live readings and advertisements arrive as they are measured; the scale's own clock is often off.
    measuredAt: new Date().toISOString(),
    weightKg: m.weightKg,
    impedance: m.impedance,
    heartRate: m.heartRate,
    source: 'scale',
  });
  resultId = record.id;
  navigator.vibrate?.(60);
  setStatus(duplicate ? 'Same reading as a moment ago: kept the earlier one.' : 'Done. You can step off the scale.');
  renderAll();
  if (store.settings().autoUpload && account.state === 'logged-in' && !isUploaded(record)) void upload(record.id);
}

function onWeighError(e: unknown) {
  const name = e instanceof Error || e instanceof DOMException ? e.name : '';
  log(`Weigh-in failed: ${name} ${errMsg(e)}`);
  setDial();
  if (name === 'NotFoundError') setStatus('No scale chosen. Wake the scale and try again.');
  else if (name === 'AbortError') setStatus('Cancelled.');
  else if (e instanceof ScaleDisconnectedError) setStatus('The scale went to sleep before the reading finished. Wake it and try again.');
  else if (name === 'NetworkError') setStatus("Couldn't connect: wake the scale (tap it with your foot) and try again.");
  else if (/timed out/i.test(errMsg(e))) setStatus('No stable reading. Step on the scale barefoot and stand still.');
  else if (name === 'CcmAuthError') setStatus("Couldn't decrypt the S400 reading: check the bind key and MAC address.");
  else setStatus(`Something went wrong: ${errMsg(e)}`);
}

// ---------- upload ----------
function uploadFailure(e: unknown): UploadState {
  const at = new Date().toISOString();
  if (!navigator.onLine || (e instanceof TypeError && /fetch|network/i.test(e.message))) {
    return { status: 'pending', error: "Couldn't reach Garmin (offline?). It will be retried." };
  }
  if (e instanceof GarminAuthError) return { status: 'failed', at, error: 'Garmin session expired: log in again in Settings.' };
  if (e instanceof GarminBlockedError) {
    return { status: 'pending', error: 'Garmin is rate-limiting this network right now. Try again later.' };
  }
  return { status: 'failed', at, error: errMsg(e) };
}

async function upload(id: string, quiet = false): Promise<boolean> {
  const profile = store.settings().profile;
  const record = store.get(id);
  if (!record || uploading.has(id)) return false;
  if (!profile || profileProblem(profile)) {
    if (!quiet) toast('Fill in your profile first', 'error');
    return false;
  }
  uploading.add(id);
  renderAll();
  let state: UploadState;
  try {
    const { bytes, name } = fitFileOf(record, profile);
    const result = await account.upload(bytes, name);
    state = { status: result.status, at: new Date().toISOString() };
    log(`Uploaded ${name}: HTTP ${result.httpStatus}`);
    if (!quiet) toast(result.status === 'duplicate' ? 'Garmin already has this weigh-in' : 'Uploaded to Garmin ✓', 'ok');
  } catch (e) {
    log(`Upload failed: ${e instanceof Error ? e.name : ''} ${errMsg(e)}`);
    state = uploadFailure(e);
    if (!quiet) toast('error' in state && state.error ? state.error : 'Upload failed', 'error');
  } finally {
    uploading.delete(id);
  }
  store.setUpload(id, state);
  renderAll();
  return isUploaded({ ...record, upload: state });
}

$('uploadPending').addEventListener('click', async () => {
  const pending = store.records().filter((r) => !isUploaded(r));
  let ok = 0;
  for (const r of pending.reverse()) if (await upload(r.id, true)) ok++;
  toast(`${ok} of ${pending.length} uploaded`, ok === pending.length ? 'ok' : 'error');
});

/** Retry uploads that failed for a transient reason (offline, rate-limited). */
async function retryPending() {
  if (!store.settings().autoUpload || account.state !== 'logged-in' || !navigator.onLine) return;
  const retry = store.records().filter((r) => r.upload.status === 'pending' && r.upload.error);
  for (const r of retry.reverse()) await upload(r.id, true);
}
window.addEventListener('online', () => void retryPending());

async function shareFit(r: WeighInRecord) {
  const profile = store.settings().profile;
  if (!profile || profileProblem(profile)) return toast('Fill in your profile first', 'error');
  const { bytes, name } = fitFileOf(r, profile);
  const file = new File([bytes as Uint8Array<ArrayBuffer>], name, { type: 'application/octet-stream' });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return;
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(file);
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---------- without the scale ----------
function localDateTimeValue(d = new Date()) {
  const off = d.getTimezoneOffset() * 60_000;
  return new Date(d.getTime() - off).toISOString().slice(0, 16);
}
input('manualDate').value = localDateTimeValue();
$<HTMLDetailsElement>('moreWays').addEventListener('toggle', () => (input('manualDate').value = localDateTimeValue()));

$<HTMLFormElement>('manualForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const weightKg = Number(input('manualWeight').value);
  const imp = input('manualImpedance').value;
  const at = new Date(input('manualDate').value);
  if (!(weightKg > 0) || Number.isNaN(at.getTime())) return toast('Enter a weight and time', 'error');
  const { record, duplicate } = store.add({
    measuredAt: at.toISOString(),
    weightKg: Math.round(weightKg * 100) / 100,
    impedance: imp ? Number(imp) : undefined,
    source: 'manual',
  });
  resultId = record.id;
  $<HTMLFormElement>('manualForm').reset(); // also clears the "user-invalid" state of the emptied fields
  input('manualDate').value = localDateTimeValue();
  toast(duplicate ? 'That weigh-in is already saved' : 'Weigh-in added', 'ok');
  renderAll();
  $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (!duplicate && store.settings().autoUpload && account.state === 'logged-in') void upload(record.id);
});

input('fitFile').addEventListener('change', async () => {
  const file = input('fitFile').files?.[0];
  input('fitFile').value = '';
  if (!file) return;
  if (account.state !== 'logged-in') {
    toast('Log in to Garmin first', 'error');
    return showTab('settings');
  }
  try {
    const result = await account.upload(file, file.name);
    toast(result.status === 'duplicate' ? `Garmin already has ${file.name}` : `Uploaded ${file.name} ✓`, 'ok');
  } catch (e) {
    const state = uploadFailure(e);
    toast('error' in state && state.error ? state.error : errMsg(e), 'error');
  }
});

// ---------- settings ----------
{
  const s = store.settings();
  if (s.profile) {
    input('height').value = s.profile.heightCm ? String(s.profile.heightCm) : '';
    input('birthDate').value = s.profile.birthDate ?? '';
    $<HTMLSelectElement>('sex').value = s.profile.sex ?? 'male';
  }
  $<HTMLSelectElement>('scaleModel').value = s.scaleModel;
  input('s400Mac').value = s.s400Mac;
  input('s400BindKey').value = s.s400BindKey;
  input('autoUpload').checked = s.autoUpload;
  $<HTMLSelectElement>('garminDomain').value = s.garminDomain;
  $('s400Fields').hidden = s.scaleModel !== 's400';
}

for (const id of ['height', 'birthDate', 'sex']) {
  $(id).addEventListener('change', () => {
    store.saveSettings({
      profile: {
        heightCm: Number(input('height').value),
        birthDate: input('birthDate').value,
        sex: $<HTMLSelectElement>('sex').value as Profile['sex'],
      },
    });
    renderAll();
  });
}
$<HTMLFormElement>('profileForm').addEventListener('submit', (ev) => ev.preventDefault());

$('scaleModel').addEventListener('change', () => {
  const scaleModel = $<HTMLSelectElement>('scaleModel').value as ScaleModel;
  store.saveSettings({ scaleModel });
  $('s400Fields').hidden = scaleModel !== 's400';
  session.forget({ keepRemembered: true });
  renderBanner();
});

function validatedSetting(id: 's400Mac' | 's400BindKey', parse: (v: string) => unknown, label: string) {
  input(id).addEventListener('change', () => {
    const value = input(id).value.trim();
    try {
      if (value) parse(value);
      input(id).setCustomValidity('');
      store.saveSettings({ [id]: id === 's400Mac' ? value.toUpperCase() : value });
      renderBanner();
    } catch (e) {
      input(id).setCustomValidity(errMsg(e));
      toast(`${label}: ${errMsg(e)}`, 'error');
    }
  });
}
validatedSetting('s400Mac', parseMac, 'MAC address');
validatedSetting('s400BindKey', parseBindKey, 'Bind key');

$('forgetScale').addEventListener('click', () => {
  session.forget();
  toast('The next weigh-in will ask you to pick the scale', 'info');
});

input('autoUpload').addEventListener('change', () => {
  store.saveSettings({ autoUpload: input('autoUpload').checked });
  void retryPending();
});

$('garminDomain').addEventListener('change', () =>
  store.saveSettings({ garminDomain: $<HTMLSelectElement>('garminDomain').value as GarminDomain }),
);

// ---------- Garmin login ----------
$<HTMLFormElement>('garminLoginForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const email = input('garminEmail').value.trim();
  const password = input('garminPassword');
  const btn = $<HTMLButtonElement>('garminLogin');
  btn.disabled = true;
  btn.textContent = 'Logging in…';
  try {
    const state = await account.login($<HTMLSelectElement>('garminDomain').value as GarminDomain, email, password.value);
    password.value = '';
    if (state === 'mfa') input('garminMfaCode').focus();
    else toast(`Connected to Garmin${account.displayName ? ` as ${account.displayName}` : ''}`, 'ok');
  } catch (e) {
    log(`Garmin login failed: ${e instanceof Error ? e.name : ''} ${errMsg(e)}`);
    toast(
      e instanceof GarminAuthError
        ? 'Wrong email or password'
        : e instanceof GarminBlockedError
          ? 'Garmin is blocking logins from this network right now. Try again later or on another network.'
          : `Login failed: ${errMsg(e)}`,
      'error',
    );
  } finally {
    btn.disabled = false;
    btn.textContent = 'Log in';
  }
});

$<HTMLFormElement>('garminMfaForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const code = input('garminMfaCode');
  try {
    await account.completeMfa(code.value);
    code.value = '';
    toast(`Connected to Garmin${account.displayName ? ` as ${account.displayName}` : ''}`, 'ok');
    void retryPending();
  } catch (e) {
    log(`Garmin MFA failed: ${errMsg(e)}`);
    toast(e instanceof GarminMfaError ? 'Wrong code, try again' : `Verification failed: ${errMsg(e)}`, 'error');
  }
});
$('garminMfaCancel').addEventListener('click', () => account.cancelMfa());

$('garminCheck').addEventListener('click', async () => {
  try {
    const name = await account.check();
    toast(`Session OK${name ? `: ${name}` : ''}`, 'ok');
  } catch (e) {
    toast(e instanceof GarminAuthError ? 'Session expired: log in again' : errMsg(e), 'error');
  }
});
$('garminLogout').addEventListener('click', () => {
  account.logout();
  toast('Logged out of Garmin on this device');
});

// ---------- data ----------
$('clearHistory').addEventListener('click', () => {
  if (!confirm('Delete all weigh-ins stored on this device? Nothing is removed from Garmin.')) return;
  store.clear();
  resultId = undefined;
  openRecords.clear();
  renderAll();
});
$('copyLog').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(logEl.textContent ?? '');
    toast('Log copied');
  } catch (e) {
    toast(errMsg(e), 'error');
  }
});

// ---------- install & offline ----------
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
}
let installPrompt: BeforeInstallPromptEvent | undefined;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e as BeforeInstallPromptEvent;
  $('installCard').hidden = false;
});
$('installBtn').addEventListener('click', async () => {
  await installPrompt?.prompt();
  installPrompt = undefined;
  $('installCard').hidden = true;
});
window.addEventListener('appinstalled', () => ($('installCard').hidden = true));

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((e) => log(`Service worker registration failed: ${errMsg(e)}`));
}

// ---------- start ----------
renderTab();
renderAll();
if (MiScale.isSupported()) {
  void MiScale.isAvailable().then((ok) => {
    bluetoothAvailable = ok;
    renderBanner();
  });
}
void retryPending();
