import { Emitter } from './emitter';
import {
  isCompleteMeasurement,
  parseBodyComposition,
  parseHistoryPacket,
  parseWeight,
  BODY_COMPOSITION_PACKET_SIZE,
  WEIGHT_PACKET_SIZE,
  type ScaleKind,
  type ScaleMeasurement,
} from './parse';
import { parseMiBeaconHeader, parseS400, type S400Keys } from './s400';
import {
  BODY_COMPOSITION_MEASUREMENT,
  BODY_COMPOSITION_SERVICE,
  CURRENT_TIME,
  CURRENT_TIME_SERVICE,
  MIBEACON_SERVICE,
  NAME_PREFIXES,
  OPTIONAL_SERVICES,
  WEIGHT_MEASUREMENT,
  WEIGHT_SCALE_SERVICE,
  XIAOMI_CONFIG,
  XIAOMI_CONFIG_SERVICE,
  XIAOMI_HISTORY,
} from './uuids';

/** 'manual' is for packets entered by the user (never emitted by MiScale). */
export type MeasurementSource = 'live' | 'history' | 'advertisement' | 'manual';

export interface SourcedMeasurement extends ScaleMeasurement {
  source: MeasurementSource;
}

export interface PacketEvent {
  characteristic: string;
  data: Uint8Array;
  receivedAt: Date;
}

export type MiScaleEvents = {
  measurement: SourcedMeasurement;
  /** Every raw notification received (useful for debugging / reverse engineering). */
  packet: PacketEvent;
  log: string;
  /** S400 announced its MAC address in an unencrypted MiBeacon frame. */
  macDetected: string;
  connected: { kind: ScaleKind; name?: string };
  disconnected: undefined;
};

export interface FetchHistoryOptions {
  /** 16-bit id the scale uses to remember what it already sent to this client. */
  userId?: number;
  /** Acknowledge records so the scale won't resend them next time. Default false. */
  markAsRead?: boolean;
  /** Give up if no packet arrives for this long. Default 10 s. */
  idleTimeoutMs?: number;
}

export interface WaitOptions {
  /** Overall timeout. Default 60 s. */
  timeoutMs?: number;
  /** After a stabilized reading without impedance, wait this long for impedance. Default 5 s. */
  impedanceGraceMs?: number;
  signal?: AbortSignal;
}

export interface CharacteristicInfo {
  uuid: string;
  properties: string[];
}
export interface ServiceInfo {
  uuid: string;
  characteristics: CharacteristicInfo[];
}

export interface RequestOptions {
  /** Show every nearby BLE device in the picker. */
  acceptAllDevices?: boolean;
  /** Also match devices broadcasting Xiaomi MiBeacon (0xFE95) service data, e.g. the S400. Default true. */
  includeS400?: boolean;
}

export class WebBluetoothUnsupportedError extends Error {
  constructor() {
    super('Web Bluetooth is not available. Use Chrome/Edge on Android, Windows, macOS, Linux or ChromeOS over HTTPS.');
    this.name = 'WebBluetoothUnsupportedError';
  }
}

/**
 * GATT client for Xiaomi Mi Smart Scale (weight) and Mi Body Composition Scale.
 *
 * ```ts
 * const scale = await MiScale.request();          // from a click handler
 * scale.on('measurement', (m) => console.log(m.weightKg, m.impedance));
 * await scale.connect();
 * await scale.startLive();
 * const history = await scale.fetchHistory();
 * ```
 */
export class MiScale extends Emitter<MiScaleEvents> {
  readonly device: BluetoothDevice;
  #server?: BluetoothRemoteGATTServer;
  #service?: BluetoothRemoteGATTService;
  #kind?: ScaleKind;
  #liveChar?: BluetoothRemoteGATTCharacteristic;
  #queue: Promise<unknown> = Promise.resolve();
  #advAbort?: AbortController;
  #s400Keys: Partial<S400Keys> = {};
  #lastAdv = new Map<string, string>();

  constructor(device: BluetoothDevice) {
    super();
    this.device = device;
    device.addEventListener('gattserverdisconnected', () => {
      this.#server = undefined;
      this.#service = undefined;
      this.#liveChar = undefined;
      this.log('Disconnected');
      this.emit('disconnected', undefined);
    });
  }

  static isSupported(): boolean {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }

  /** False if the browser supports Web Bluetooth but there is no adapter / it is off. */
  static async isAvailable(): Promise<boolean> {
    return MiScale.isSupported() && (await navigator.bluetooth.getAvailability());
  }

  /**
   * Show the browser device picker. Must be called from a user gesture.
   * Note: Web Bluetooth never exposes MAC addresses and cannot connect to a device by address;
   * the user always picks the device here.
   */
  static async request(options: RequestOptions = {}): Promise<MiScale> {
    if (!MiScale.isSupported()) throw new WebBluetoothUnsupportedError();
    const { acceptAllDevices = false, includeS400 = true } = options;
    const all: RequestDeviceOptions = { acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES };
    if (acceptAllDevices) return new MiScale(await navigator.bluetooth.requestDevice(all));

    const filters: BluetoothLEScanFilter[] = [
      { services: [BODY_COMPOSITION_SERVICE] },
      { services: [WEIGHT_SCALE_SERVICE] },
      ...NAME_PREFIXES.map((namePrefix) => ({ namePrefix })),
    ];
    if (includeS400) filters.push({ serviceData: [{ service: MIBEACON_SERVICE }] } as BluetoothLEScanFilter);
    try {
      return new MiScale(await navigator.bluetooth.requestDevice({ filters, optionalServices: OPTIONAL_SERVICES }));
    } catch (err) {
      // Older browsers don't know serviceData filters -> the filter is empty -> TypeError. Fall back to all devices.
      if (includeS400 && err instanceof TypeError) return new MiScale(await navigator.bluetooth.requestDevice(all));
      throw err;
    }
  }

  /** True if this browser can receive advertisements (needed for S400 / connection-less mode). */
  static supportsAdvertisements(): boolean {
    const ctor = (globalThis as { BluetoothDevice?: { prototype: object } }).BluetoothDevice;
    return MiScale.isSupported() && !!ctor && 'watchAdvertisements' in ctor.prototype;
  }

  /** Devices the user previously granted (needs getDevices() support; may be behind a flag). */
  static async getPermittedScales(): Promise<MiScale[]> {
    if (!MiScale.isSupported() || !navigator.bluetooth.getDevices) return [];
    const devices = await navigator.bluetooth.getDevices();
    return devices.map((d) => new MiScale(d));
  }

  /** A previously granted device by its `device.id`, without wrapping the others (needs getDevices() support). */
  static async getPermittedScale(id: string): Promise<MiScale | undefined> {
    if (!MiScale.isSupported() || !navigator.bluetooth.getDevices) return undefined;
    const device = (await navigator.bluetooth.getDevices()).find((d) => d.id === id);
    return device ? new MiScale(device) : undefined;
  }

  get name(): string | undefined {
    return this.device.name;
  }
  get kind(): ScaleKind | undefined {
    return this.#kind;
  }
  get connected(): boolean {
    return !!this.#server?.connected;
  }

  /** Connect and detect the scale type. The scale must be awake (display on). */
  async connect({ retries = 3 }: { retries?: number } = {}): Promise<ScaleKind> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= retries && !this.#server?.connected; attempt++) {
      try {
        this.log(`Connecting to ${this.name ?? this.device.id} (attempt ${attempt})...`);
        this.#server = await this.device.gatt!.connect();
      } catch (err) {
        lastErr = err;
        this.log(`Connect failed: ${errMsg(err)}`);
        await delay(500 * attempt);
      }
    }
    if (!this.#server?.connected) throw lastErr ?? new Error('Failed to connect');

    try {
      this.#service = await this.#op(() => this.#server!.getPrimaryService(BODY_COMPOSITION_SERVICE));
      this.#kind = 'body-composition';
    } catch {
      this.#service = await this.#op(() => this.#server!.getPrimaryService(WEIGHT_SCALE_SERVICE));
      this.#kind = 'weight';
    }
    this.log(`Connected, scale type: ${this.#kind}`);
    this.emit('connected', { kind: this.#kind, name: this.name });
    return this.#kind;
  }

  disconnect(): void {
    this.device.gatt?.disconnect();
  }

  /** Set / update the S400 MAC and bind key used to decrypt advertisements. */
  setS400Keys(keys: Partial<S400Keys>): void {
    this.#s400Keys = { ...this.#s400Keys, ...keys };
  }

  get watchingAdvertisements(): boolean {
    return !!this.#advAbort;
  }

  /**
   * Receive measurements from advertisements without connecting (like the Android app does).
   * Handles 0x181B (body composition), 0x181D (weight) and 0xFE95 (S400, needs MAC + bind key).
   *
   * Requires `BluetoothDevice.watchAdvertisements()`, which in Chrome is currently behind
   * chrome://flags/#enable-experimental-web-platform-features.
   */
  async startAdvertisements(keys?: Partial<S400Keys>): Promise<void> {
    if (keys) this.setS400Keys(keys);
    if (!MiScale.supportsAdvertisements()) {
      throw new Error('watchAdvertisements() is not available. In Chrome enable chrome://flags/#enable-experimental-web-platform-features');
    }
    if (this.#advAbort) return;
    this.#advAbort = new AbortController();
    this.#lastAdv.clear();
    this.device.addEventListener('advertisementreceived', this.#onAdvertisement);
    try {
      await this.device.watchAdvertisements({ signal: this.#advAbort.signal });
      this.log('Watching advertisements...');
    } catch (err) {
      this.stopAdvertisements();
      throw err;
    }
  }

  stopAdvertisements(): void {
    if (!this.#advAbort) return;
    this.#advAbort.abort();
    this.#advAbort = undefined;
    this.device.removeEventListener('advertisementreceived', this.#onAdvertisement);
    this.log('Stopped watching advertisements');
  }

  #onAdvertisement = (e: Event) => {
    const ev = e as BluetoothAdvertisingEvent;
    ev.serviceData.forEach((view, uuid) => {
      const data = new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
      const key = String(uuid).toLowerCase();
      const hex = Array.from(data, (b) => b.toString(16).padStart(2, '0')).join('');
      if (this.#lastAdv.get(key) === hex) return; // scales repeat each packet many times
      this.#lastAdv.set(key, hex);
      this.emit('packet', { characteristic: `adv:${key}`, data, receivedAt: new Date() });
      void this.#handleServiceData(key, data).catch((err) => this.log(`Advertisement decode failed: ${errMsg(err)}`));
    });
  };

  async #handleServiceData(uuid: string, data: Uint8Array): Promise<void> {
    const short = parseInt(uuid.slice(4, 8), 16);
    if (short === BODY_COMPOSITION_SERVICE && data.length >= BODY_COMPOSITION_PACKET_SIZE) {
      this.emit('measurement', { ...parseBodyComposition(data), source: 'advertisement' });
    } else if (short === WEIGHT_SCALE_SERVICE && data.length >= WEIGHT_PACKET_SIZE) {
      this.emit('measurement', { ...parseWeight(data), source: 'advertisement' });
    } else if (short === MIBEACON_SERVICE) {
      const header = parseMiBeaconHeader(data);
      if (header.mac) {
        if (this.#s400Keys.mac?.toUpperCase() !== header.mac) {
          this.log(`Scale announced MAC ${header.mac}`);
          this.#s400Keys.mac = header.mac;
          this.emit('macDetected', header.mac);
        }
        return;
      }
      if (!header.encrypted) return;
      const { mac, bindKey } = this.#s400Keys;
      if (!mac || !bindKey) {
        this.log('Encrypted S400 packet received, but MAC address and/or bind key are not set');
        return;
      }
      const m = await parseS400(data, { mac, bindKey });
      if (m) this.emit('measurement', { ...m, source: 'advertisement' });
    }
  }

  /** Subscribe to live measurement notifications (0x2A9C / 0x2A9D). */
  async startLive(): Promise<void> {
    const service = this.#requireService();
    const uuid = this.#kind === 'body-composition' ? BODY_COMPOSITION_MEASUREMENT : WEIGHT_MEASUREMENT;
    const char = await this.#op(() => service.getCharacteristic(uuid));
    if (!char.properties.notify && !char.properties.indicate) {
      throw new Error(`Characteristic ${char.uuid} does not support notify/indicate`);
    }
    char.addEventListener('characteristicvaluechanged', this.#onLive);
    await this.#op(() => char.startNotifications());
    this.#liveChar = char;
    this.log(`Live notifications started on ${char.uuid}`);
  }

  async stopLive(): Promise<void> {
    const char = this.#liveChar;
    if (!char) return;
    char.removeEventListener('characteristicvaluechanged', this.#onLive);
    this.#liveChar = undefined;
    if (this.connected) await this.#op(() => char.stopNotifications());
    this.log('Live notifications stopped');
  }

  /**
   * Download stored measurements via Xiaomi's proprietary history characteristic.
   *
   * Protocol (per openScale): subscribe, write [01 FF FF idHi idLo], write [02],
   * receive records until the scale sends [03], then write [03] and optionally
   * acknowledge with [04 FF FF idHi idLo] so the records aren't sent again.
   */
  async fetchHistory(options: FetchHistoryOptions = {}): Promise<SourcedMeasurement[]> {
    const { userId = 0x4d53, markAsRead = false, idleTimeoutMs = 10_000 } = options;
    const service = this.#requireService();
    const kind = this.#kind;
    if (!kind || kind === 's400') throw new Error('History is only available on GATT scales');
    const char = await this.#op(() => service.getCharacteristic(XIAOMI_HISTORY));
    const idHi = (userId >> 8) & 0xff;
    const idLo = userId & 0xff;
    const records: SourcedMeasurement[] = [];
    const recordSize = kind === 'body-composition' ? BODY_COMPOSITION_PACKET_SIZE : WEIGHT_PACKET_SIZE;

    let finish!: () => void;
    let fail!: (e: Error) => void;
    const done = new Promise<void>((res, rej) => ((finish = res), (fail = rej)));
    let idle: ReturnType<typeof setTimeout> | undefined;
    const armIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => fail(new Error(`No history data for ${idleTimeoutMs} ms`)), idleTimeoutMs);
    };

    const onValue = (e: Event) => {
      const data = this.#readEvent(e);
      armIdle();
      if (data[0] === 0x03 && data.length < recordSize) return finish();
      for (const m of parseHistoryPacket(kind, data)) {
        const sm: SourcedMeasurement = { ...m, source: 'history' };
        records.push(sm);
        this.emit('measurement', sm);
      }
    };

    char.addEventListener('characteristicvaluechanged', onValue);
    try {
      await this.#op(() => char.startNotifications());
      armIdle();
      await this.#write(char, [0x01, 0xff, 0xff, idHi, idLo]);
      await this.#write(char, [0x02]);
      this.log('History requested, waiting for data...');
      await done;
      this.log(`History complete: ${records.length} record(s)`);
      await this.#write(char, [0x03]);
      if (markAsRead) {
        await this.#write(char, [0x04, 0xff, 0xff, idHi, idLo]);
        this.log('History acknowledged (marked as read)');
      }
    } finally {
      clearTimeout(idle);
      char.removeEventListener('characteristicvaluechanged', onValue);
      if (this.connected) await this.#op(() => char.stopNotifications()).catch(() => {});
    }
    return records;
  }

  /** Set the scale clock (standard Current Time characteristic format). */
  async syncTime(date: Date = new Date()): Promise<void> {
    const y = date.getFullYear();
    const dow = date.getDay() === 0 ? 7 : date.getDay(); // 1 = Monday ... 7 = Sunday
    const bytes = [y & 0xff, y >> 8, date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds(), dow, 0, 0];
    let char: BluetoothRemoteGATTCharacteristic;
    try {
      char = await this.#op(() => this.#requireService().getCharacteristic(CURRENT_TIME));
    } catch {
      const cts = await this.#op(() => this.#requireServer().getPrimaryService(CURRENT_TIME_SERVICE));
      char = await this.#op(() => cts.getCharacteristic(CURRENT_TIME));
    }
    await this.#write(char, bytes);
    this.log(`Clock set to ${date.toLocaleString()}`);
  }

  /** Set the display unit on the scale. */
  async setUnit(unit: 'kg' | 'lbs' | 'jin'): Promise<void> {
    const svc = await this.#op(() => this.#requireServer().getPrimaryService(XIAOMI_CONFIG_SERVICE));
    const char = await this.#op(() => svc.getCharacteristic(XIAOMI_CONFIG));
    await this.#write(char, [0x06, 0x04, 0x00, { kg: 0, lbs: 1, jin: 2 }[unit]]);
    this.log(`Unit set to ${unit}`);
  }

  /** Enumerate accessible services and characteristics (debugging aid). */
  async describe(): Promise<ServiceInfo[]> {
    const server = this.#requireServer();
    const services = await this.#op(() => server.getPrimaryServices());
    const out: ServiceInfo[] = [];
    for (const s of services) {
      const chars = await this.#op(() => s.getCharacteristics()).catch(() => []);
      out.push({ uuid: s.uuid, characteristics: chars.map((c) => ({ uuid: c.uuid, properties: propNames(c.properties) })) });
    }
    return out;
  }

  /**
   * Resolve with the first complete live measurement. For body composition scales,
   * waits up to `impedanceGraceMs` after stabilization for a reading that includes
   * impedance. Call `startLive()` or `startAdvertisements()` first.
   */
  waitForMeasurement(options: WaitOptions = {}): Promise<SourcedMeasurement> {
    const { timeoutMs = 60_000, impedanceGraceMs = 5_000, signal } = options;
    return new Promise((resolve, reject) => {
      let best: SourcedMeasurement | undefined;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        off();
        clearTimeout(timer);
        clearTimeout(grace);
        signal?.removeEventListener('abort', onAbort);
      };
      const settle = (m: SourcedMeasurement) => {
        cleanup();
        resolve(m);
      };
      const onAbort = () => {
        cleanup();
        reject(signal!.reason ?? new Error('Aborted'));
      };
      const timer = setTimeout(() => {
        if (best) return settle(best);
        cleanup();
        reject(new Error('Timed out waiting for measurement'));
      }, timeoutMs);
      const off = this.on('measurement', (m) => {
        if (m.source === 'history' || !isCompleteMeasurement(m)) return;
        if (m.kind === 'weight' || m.impedance !== undefined) return settle(m);
        best = m;
        grace ??= setTimeout(() => settle(best!), impedanceGraceMs);
      });
      signal?.addEventListener('abort', onAbort);
    });
  }

  #onLive = (e: Event) => {
    const data = this.#readEvent(e);
    const size = this.#kind === 'body-composition' ? BODY_COMPOSITION_PACKET_SIZE : WEIGHT_PACKET_SIZE;
    if (data.length !== size) {
      this.log(`Live packet length ${data.length}, expected ${size}; not parsed (see raw packets)`);
      return;
    }
    const m = this.#kind === 'body-composition' ? parseBodyComposition(data) : parseWeight(data);
    this.emit('measurement', { ...m, source: 'live' });
  };

  #readEvent(e: Event): Uint8Array {
    const char = e.target as BluetoothRemoteGATTCharacteristic;
    const v = char.value!;
    const data = new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
    this.emit('packet', { characteristic: char.uuid, data, receivedAt: new Date() });
    return data;
  }

  async #write(char: BluetoothRemoteGATTCharacteristic, bytes: number[]): Promise<void> {
    const buf = new Uint8Array(bytes);
    const withResponse = char.properties.write || !char.properties.writeWithoutResponse;
    await this.#op(() => (withResponse ? char.writeValueWithResponse(buf) : char.writeValueWithoutResponse(buf)));
  }

  /** Serialize GATT operations: Chrome rejects concurrent ones ("GATT operation already in progress"). */
  #op<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  #requireServer(): BluetoothRemoteGATTServer {
    if (!this.#server?.connected) throw new Error('Not connected');
    return this.#server;
  }

  #requireService(): BluetoothRemoteGATTService {
    this.#requireServer();
    if (!this.#service) throw new Error('Not connected');
    return this.#service;
  }

  protected log(msg: string): void {
    this.emit('log', msg);
  }
}

const PROPERTY_NAMES = [
  'broadcast',
  'read',
  'writeWithoutResponse',
  'write',
  'notify',
  'indicate',
  'authenticatedSignedWrites',
  'reliableWrite',
  'writableAuxiliaries',
] as const;

function propNames(p: BluetoothCharacteristicProperties): string[] {
  return PROPERTY_NAMES.filter((n) => p[n]);
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
