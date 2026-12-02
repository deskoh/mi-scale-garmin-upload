import {
  ageFromBirthDate,
  calculateBodyComposition,
  fromHex,
  isCompleteMeasurement,
  MiScale,
  parseBodyComposition,
  parseBindKey,
  parseHistoryPacket,
  parseMac,
  parseMiBeaconHeader,
  parseS400,
  parseWeight,
  stripMiBeaconPrefix,
  toHex,
  type ScaleMeasurement,
  type Sex,
  type SourcedMeasurement,
  type UserProfile,
} from '@mi-scale/ble';
import { initGarmin, type WeighIn } from './garmin-ui';
import './style.css';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const button = (id: string) => $<HTMLButtonElement>(id);

let scale: MiScale | undefined;
let liveOn = false;

// ---------- logging ----------
const logEl = $('log');
function log(msg: string) {
  logEl.textContent += `${new Date().toLocaleTimeString()}  ${msg}\n`;
  logEl.scrollTop = logEl.scrollHeight;
  console.log('[mi-scale]', msg);
}
const errMsg = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

async function run(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    log(`✖ ${label} failed: ${errMsg(e)}`);
  }
}

// ---------- S400 keys (persisted locally) ----------
const STORAGE = { mac: 'miScale.mac', bindKey: 'miScale.bindKey' };
input('mac').value = localStorage.getItem(STORAGE.mac) ?? '';
input('bindKey').value = localStorage.getItem(STORAGE.bindKey) ?? '';
input('mac').addEventListener('change', () => localStorage.setItem(STORAGE.mac, input('mac').value.trim()));
input('bindKey').addEventListener('change', () => localStorage.setItem(STORAGE.bindKey, input('bindKey').value.trim()));
input('showKey').addEventListener('change', () => (input('bindKey').type = input('showKey').checked ? 'text' : 'password'));

/** Validated keys from the form; empty fields are omitted. */
function s400Keys(): { mac?: string; bindKey?: string } {
  const mac = input('mac').value.trim();
  const bindKey = input('bindKey').value.trim();
  if (mac) parseMac(mac);
  if (bindKey) parseBindKey(bindKey);
  return { ...(mac && { mac }), ...(bindKey && { bindKey }) };
}

// ---------- user profile (persisted locally) ----------
const PROFILE_KEY = 'miScale.profile';
const profileFields = ['height', 'birthDate', 'sex'] as const;
{
  const saved = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? '{}') as Record<string, string>;
  for (const id of profileFields) if (saved[id]) $<HTMLInputElement>(id).value = saved[id];
  for (const id of profileFields) {
    $(id).addEventListener('change', () => {
      localStorage.setItem(PROFILE_KEY, JSON.stringify(Object.fromEntries(profileFields.map((f) => [f, $<HTMLInputElement>(f).value]))));
      if (shown) renderComposition(shown);
    });
  }
}

function userProfile(): UserProfile | undefined {
  const heightCm = Number(input('height').value);
  const birth = input('birthDate').value;
  if (!(heightCm > 0) || !birth) return undefined;
  return { heightCm, age: ageFromBirthDate(new Date(`${birth}T00:00`)), sex: $<HTMLSelectElement>('sex').value as Sex };
}

// ---------- body composition panel ----------
let shown: SourcedMeasurement | undefined;
const receivedAtOf = new WeakMap<SourcedMeasurement, Date>();

/** The measurement shown in the composition panel, as a weigh-in for Garmin. Throws with a user-facing reason. */
function selectedWeighIn(): WeighIn {
  const m = shown;
  if (!m) throw new Error('Select a measurement first (click a row in Measurements)');
  const user = userProfile();
  if (!user) throw new Error('Fill in "Your profile" first');
  // Prefer the scale's clock; live and advertised readings without one were measured when they arrived.
  const timestamp =
    m.timestamp && !m.dateInvalid ? m.timestamp : m.source === 'manual' ? undefined : receivedAtOf.get(m);
  if (!timestamp) throw new Error('This packet has no timestamp: re-add it with "Measured at" set');
  return { timestamp, composition: calculateBodyComposition(m.weightKg, m.impedance, user) };
}

function renderComposition(m: SourcedMeasurement) {
  shown = m;
  const el = $('composition');
  el.innerHTML = '';
  const user = userProfile();
  if (!user) {
    el.textContent = 'Enter height and birth date in "Your profile" to calculate body composition.';
    return;
  }
  const bc = calculateBodyComposition(m.weightKg, m.impedance, user);
  const metrics: [string, number | string | undefined, string][] = [
    ['Weight', bc.weightKg, 'kg'],
    ['BMI', bc.bmi, ''],
    ['Body fat', bc.fatPercentage, '%'],
    ['Muscle mass', bc.muscleMassKg, 'kg'],
    ['Body water', bc.waterPercentage, '%'],
    ['Bone mass', bc.boneMassKg, 'kg'],
    ['Protein', bc.proteinPercentage, '%'],
    ['Visceral fat', bc.visceralFat, ''],
    ['BMR', bc.bmr, 'kcal'],
    ['Metabolic age', bc.metabolicAge, 'y'],
    ['Ideal weight', bc.idealWeightKg, 'kg'],
    ['Body type', bc.bodyType !== undefined ? `${bc.bodyType} · ${bc.bodyTypeName}` : undefined, ''],
    ['Heart rate', m.heartRate, 'bpm'],
  ];
  for (const [label, value, unit] of metrics) {
    if (value === undefined) continue;
    const div = document.createElement('div');
    div.className = 'metric';
    const l = document.createElement('div');
    l.className = 'label';
    l.textContent = label;
    const v = document.createElement('div');
    v.className = 'value';
    v.textContent = `${value}${unit ? ` ${unit}` : ''}`;
    div.append(l, v);
    el.appendChild(div);
  }
  if (m.impedance === undefined) {
    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = 'No impedance in this reading, so only BMI, BMR and ideal weight are available. Stand barefoot until the scale finishes.';
    el.appendChild(note);
  }
}

// ---------- support check ----------
async function checkSupport() {
  const el = $('support');
  const problems: string[] = [];
  const notes: string[] = [];
  if (!window.isSecureContext) problems.push('Page is not a secure context (needs HTTPS or localhost).');
  if (!MiScale.isSupported()) problems.push('Web Bluetooth is not supported in this browser (use Chrome/Edge; not iOS Safari/Firefox).');
  else if (!(await MiScale.isAvailable())) problems.push('No Bluetooth adapter available, or Bluetooth is turned off.');
  if (MiScale.isSupported() && !MiScale.supportsAdvertisements()) {
    notes.push('Advertisement mode (needed for S400) unavailable: enable chrome://flags/#enable-experimental-web-platform-features and restart Chrome.');
  }
  el.className = `banner ${problems.length ? 'bad' : 'ok'}`;
  el.textContent = problems.length ? problems.join(' ') : ['✔ Web Bluetooth available.', ...notes].join(' ');
  button('select').disabled = !MiScale.isSupported();
}

// ---------- UI state ----------
function refreshButtons() {
  const hasDevice = !!scale;
  const connected = !!scale?.connected;
  document.querySelectorAll<HTMLButtonElement>('[data-needs-device]').forEach((b) => (b.disabled = !hasDevice));
  document.querySelectorAll<HTMLButtonElement>('[data-needs-conn]').forEach((b) => (b.disabled = !connected));
  button('connect').disabled = !hasDevice || connected;
  button('disconnect').disabled = !connected;
  $('devState').textContent = connected ? 'connected' : 'disconnected';
  if (!connected) setLive(false);
  const watching = !!scale?.watchingAdvertisements;
  $('advState').textContent = watching ? 'watching' : 'off';
  button('adv').textContent = watching ? 'Stop watching' : 'Watch advertisements';
}

function setLive(on: boolean) {
  liveOn = on;
  button('live').textContent = on ? 'Stop live' : 'Start live';
}

function showReading(m: SourcedMeasurement) {
  const w = $('weight');
  w.textContent = `${m.weight.toFixed(2)} ${m.unit}`;
  w.classList.toggle('stable', isCompleteMeasurement(m));
  $('readingMeta').textContent = [
    m.source,
    m.stabilized ? 'stabilized' : 'measuring…',
    m.impedance !== undefined ? `impedance ${m.impedance} Ω` : 'no impedance',
    m.heartRate !== undefined ? `♥ ${m.heartRate} bpm` : '',
    m.weightRemoved ? 'weight removed' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function addRow(m: SourcedMeasurement, receivedAt: Date = new Date()) {
  receivedAtOf.set(m, receivedAt);
  const flags = [m.stabilized && 'stable', m.weightRemoved && 'removed', m.dateInvalid && 'bad-date'].filter(Boolean).join(', ');
  const tr = document.createElement('tr');
  const cells = [
    m.source === 'manual' ? receivedAt.toLocaleString() : receivedAt.toLocaleTimeString(),
    m.source,
    `${m.weight.toFixed(2)} ${m.unit}${m.unit !== 'kg' ? ` (${m.weightKg.toFixed(2)} kg)` : ''}`,
    m.impedance !== undefined ? `${m.impedance} Ω` : '–',
    m.heartRate !== undefined ? `${m.heartRate}` : '–',
    flags || '–',
    m.timestamp?.toLocaleString() ?? '–',
    toHex(m.raw),
  ];
  cells.forEach((text, i) => {
    const td = document.createElement('td');
    td.textContent = text;
    if (i === cells.length - 1) td.className = 'raw';
    tr.appendChild(td);
  });
  tr.addEventListener('click', () => {
    document.querySelectorAll('#measurements tr.selected').forEach((r) => r.classList.remove('selected'));
    tr.classList.add('selected');
    renderComposition(m);
  });
  $('measurements').prepend(tr);
}

function shortUuid(uuid: string) {
  const m = /^(adv:)?0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/i.exec(uuid);
  return m ? `${m[1] ?? ''}0x${m[2]}` : uuid;
}

// ---------- wiring ----------
function attach(s: MiScale) {
  s.on('log', (msg) => {
    log(msg);
    refreshButtons();
  });
  s.on('packet', (p) => log(`◀ ${shortUuid(p.characteristic)}  ${toHex(p.data)}`));
  s.on('measurement', (m) => {
    addRow(m);
    if (m.source !== 'history') {
      showReading(m);
      // Keep the panel on the best reading: complete readings replace earlier ones; one with impedance isn't replaced by one without.
      if (isCompleteMeasurement(m) && !(shown?.impedance !== undefined && m.impedance === undefined && shown.weightKg === m.weightKg)) {
        renderComposition(m);
      }
    }
    if (m.kind === 's400') $('devKind').textContent = 's400';
  });
  s.on('macDetected', (mac) => {
    if (input('mac').value.trim().toUpperCase() !== mac) {
      input('mac').value = mac;
      localStorage.setItem(STORAGE.mac, mac);
      log(`MAC address field set to ${mac}`);
    }
  });
  s.on('connected', ({ kind }) => {
    $('devKind').textContent = kind;
    refreshButtons();
  });
  s.on('disconnected', refreshButtons);
}

button('select').addEventListener('click', () =>
  run('Select', async () => {
    const picked = await MiScale.request({ acceptAllDevices: input('acceptAll').checked });
    if (scale?.device.id !== picked.device.id) {
      scale?.stopAdvertisements();
      scale?.disconnect();
      scale = picked;
      attach(scale);
      $('devKind').textContent = '–';
    }
    $('devName').textContent = scale.name ?? scale.device.id;
    log(`Selected ${scale.name ?? '(unnamed)'} [${scale.device.id}]`);
  }).finally(refreshButtons),
);

button('connect').addEventListener('click', () =>
  run('Connect', async () => {
    $('devState').textContent = 'connecting…';
    await scale?.connect();
  }).finally(refreshButtons),
);

button('disconnect').addEventListener('click', () => scale?.disconnect());

button('live').addEventListener('click', () =>
  run('Live', async () => {
    if (!scale) return;
    if (liveOn) await scale.stopLive();
    else await scale.startLive();
    setLive(!liveOn);
  }),
);

async function waitFinal() {
  if (!scale) return;
  log('Waiting for a stabilized reading (step on the scale)…');
  const m = await scale.waitForMeasurement({ timeoutMs: 60_000 });
  log(`✔ Final reading: ${m.weightKg} kg${m.impedance !== undefined ? `, impedance ${m.impedance} Ω` : ''}`);
}

button('wait').addEventListener('click', () =>
  run('Wait for measurement', async () => {
    if (!scale) return;
    if (!liveOn) {
      await scale.startLive();
      setLive(true);
    }
    await waitFinal();
  }),
);

button('history').addEventListener('click', () =>
  run('History', async () => {
    if (!scale) return;
    const userId = parseInt(input('userId').value, 16);
    if (!Number.isFinite(userId) || userId < 0 || userId > 0xffff) throw new Error('User id must be 0000–ffff');
    const records = await scale.fetchHistory({ userId, markAsRead: input('markRead').checked });
    log(`✔ ${records.length} history record(s)`);
  }),
);

button('syncTime').addEventListener('click', () => run('Sync time', async () => scale?.syncTime()));

button('describe').addEventListener('click', () =>
  run('Describe', async () => {
    if (!scale) return;
    for (const s of await scale.describe()) {
      log(`Service ${shortUuid(s.uuid)}`);
      for (const c of s.characteristics) log(`   ${shortUuid(c.uuid)}  [${c.properties.join(', ')}]`);
    }
  }),
);

async function startAdv() {
  if (!scale) return;
  const keys = s400Keys();
  if (!keys.bindKey) log('Note: no bind key set — S400 packets cannot be decrypted (other models work without it).');
  await scale.startAdvertisements(keys);
}

button('adv').addEventListener('click', () =>
  run('Advertisements', async () => {
    if (!scale) return;
    if (scale.watchingAdvertisements) scale.stopAdvertisements();
    else await startAdv();
  }).finally(refreshButtons),
);

button('advWait').addEventListener('click', () =>
  run('Wait for measurement', async () => {
    if (!scale) return;
    if (!scale.watchingAdvertisements) await startAdv();
    refreshButtons();
    await waitFinal();
  }),
);

// Key changes apply immediately while watching.
for (const id of ['mac', 'bindKey']) {
  input(id).addEventListener('change', () =>
    run('Keys', async () => {
      if (scale) scale.setS400Keys(s400Keys());
    }),
  );
}

button('clearMeasurements').addEventListener('click', () => {
  if (loadManual().length && !confirm('Also delete the manually added packets saved in this browser?')) {
    $('measurements').innerHTML = '';
    return;
  }
  localStorage.removeItem(MANUAL_KEY);
  $('measurements').innerHTML = '';
});
button('clearLog').addEventListener('click', () => (logEl.textContent = ''));
button('copyLog').addEventListener('click', () =>
  run('Copy', async () => {
    await navigator.clipboard.writeText(logEl.textContent ?? '');
    log('Log copied to clipboard');
  }),
);

// ---------- raw packets: parse / add manually ----------
type PacketKind = 'body-composition' | 'weight' | 's400';

interface ManualPacket {
  hex: string;
  kind: PacketKind;
  /** ISO string, used when the packet has no timestamp of its own. */
  measuredAt?: string;
  addedAt: string;
}

const MANUAL_KEY = 'miScale.manualPackets';
const loadManual = (): ManualPacket[] => JSON.parse(localStorage.getItem(MANUAL_KEY) ?? '[]') as ManualPacket[];
const saveManual = (list: ManualPacket[]) => localStorage.setItem(MANUAL_KEY, JSON.stringify(list));

function detectKind(bytes: Uint8Array): PacketKind {
  if (stripMiBeaconPrefix(bytes) !== bytes) return 's400'; // starts with 95 fe
  if ([13, 15, 26].includes(bytes.length)) return 'body-composition'; // 15 = with "1b 18" UUID prefix, 26 = two history records
  if ([10, 20].includes(bytes.length)) return 'weight';
  if (bytes.length >= 5 && bytes[1]! >> 4 === 5) return 's400'; // MiBeacon v5 frame control
  throw new Error(`Can't detect packet type from ${bytes.length} bytes; pick the type manually`);
}

/** Decode one packet. `info` explains packets that carry no measurement. */
async function decodePacket(kind: PacketKind, bytes: Uint8Array): Promise<{ measurements: ScaleMeasurement[]; info?: unknown }> {
  if (kind === 's400') {
    const header = parseMiBeaconHeader(bytes);
    if (!header.encrypted) return { measurements: [], info: { note: 'unencrypted MiBeacon frame', ...header } };
    const { mac, bindKey } = s400Keys();
    if (!mac || !bindKey) throw new Error('Enter the MAC address and bind key in section 2b');
    const m = await parseS400(bytes, { mac, bindKey });
    return m ? { measurements: [m] } : { measurements: [], info: { note: 'decrypted OK, but frame has no weight' } };
  }
  const size = kind === 'body-composition' ? 13 : 10;
  const parse = kind === 'body-composition' ? parseBodyComposition : parseWeight;
  const prefixed = kind === 'body-composition' && bytes.length === 15; // advertisement service data with UUID prefix
  return {
    measurements: bytes.length > size && bytes.length % size === 0 && !prefixed ? parseHistoryPacket(kind, bytes) : [parse(bytes)],
  };
}

function packetLines(): string[] {
  return input('parseHex')
    .value.split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function selectedKind(bytes: Uint8Array): PacketKind {
  const v = $<HTMLSelectElement>('parseKind').value;
  return v === 'auto' ? detectKind(bytes) : (v as PacketKind);
}

function measuredAtInput(): Date | undefined {
  const v = input('parseDate').value;
  return v ? new Date(v) : undefined;
}

const toManual = (m: ScaleMeasurement, measuredAt?: Date): SourcedMeasurement => ({
  ...m,
  timestamp: m.timestamp ?? measuredAt,
  source: 'manual',
});

button('parseBtn').addEventListener('click', async () => {
  const out = $('parseOut');
  const user = userProfile();
  const results: unknown[] = [];
  for (const line of packetLines()) {
    try {
      const bytes = fromHex(line);
      const kind = selectedKind(bytes);
      const { measurements, info } = await decodePacket(kind, bytes);
      if (info) results.push({ packet: line, kind, ...(info as object) });
      for (const m of measurements) {
        results.push({
          packet: line,
          ...m,
          ...(user && { bodyComposition: calculateBodyComposition(m.weightKg, m.impedance, user) }),
        });
      }
    } catch (e) {
      results.push({ packet: line, error: errMsg(e) });
    }
  }
  out.textContent = results.length
    ? JSON.stringify(
        results,
        (key, v) => (key === 'raw' && v instanceof Uint8Array ? toHex(v) : key === 'timestamp' && v ? new Date(v).toLocaleString() : v),
        2,
      )
    : 'Paste at least one packet.';
});

button('addBtn').addEventListener('click', async () => {
  const out = $('parseOut');
  const measuredAt = measuredAtInput();
  const stored = loadManual();
  const lines: string[] = [];
  let last: SourcedMeasurement | undefined;
  for (const line of packetLines()) {
    try {
      const bytes = fromHex(line);
      const hex = toHex(bytes);
      if (stored.some((p) => p.hex === hex)) {
        lines.push(`• ${hex}: already added, skipped`);
        continue;
      }
      const kind = selectedKind(bytes);
      const { measurements } = await decodePacket(kind, bytes);
      if (!measurements.length) {
        lines.push(`• ${hex}: no weight in this packet, not added`);
        continue;
      }
      const addedAt = new Date();
      for (const m of measurements) addRow((last = toManual(m, measuredAt)), addedAt);
      stored.push({ hex, kind, measuredAt: measuredAt?.toISOString(), addedAt: addedAt.toISOString() });
      lines.push(`✔ ${hex}: added ${measurements.map((m) => `${m.weightKg} kg`).join(', ')}`);
    } catch (e) {
      lines.push(`✖ ${line}: ${errMsg(e)}`);
    }
  }
  saveManual(stored);
  if (last) {
    renderComposition(last);
    showReading(last);
  }
  out.textContent = lines.join('\n') || 'Paste at least one packet.';
});

/** Re-add saved manual packets after a reload (S400 needs the keys to be filled in). */
async function restoreManual() {
  const stored = loadManual();
  let restored = 0;
  for (const p of stored) {
    try {
      const { measurements } = await decodePacket(p.kind, fromHex(p.hex));
      const measuredAt = p.measuredAt ? new Date(p.measuredAt) : undefined;
      for (const m of measurements) addRow(toManual(m, measuredAt), new Date(p.addedAt));
      restored++;
    } catch (e) {
      log(`✖ Could not restore saved packet ${p.hex}: ${errMsg(e)}`);
    }
  }
  if (restored) log(`Restored ${restored} manually added packet(s)`);
}

void checkSupport();
refreshButtons();
void restoreManual();

initGarmin(log, run, selectedWeighIn);
