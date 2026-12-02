// One weigh-in with a real scale: pick it (first time only), listen, wait for a stable reading, let go.

import { MiScale, type SourcedMeasurement } from '@mi-scale/ble';
import type { ScaleModel } from './store';

export interface WeighOptions {
  model: ScaleModel;
  s400?: { mac?: string; bindKey?: string };
  /** Every reading while the weight settles. */
  onReading?: (m: SourcedMeasurement) => void;
  onStatus?: (message: string) => void;
  /** The S400 announced its MAC address. */
  onMac?: (mac: string) => void;
  onLog?: (message: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class ScaleDisconnectedError extends Error {
  override name = 'ScaleDisconnectedError';
  constructor() {
    super('The scale disconnected before the reading finished');
  }
}

const MODELS: ScaleModel[] = ['gatt', 's400'];
const deviceKey = (model: ScaleModel) => `mi-scale:device:${model}`;

/** A device the user already allowed, if the browser can return it without the picker. */
async function findPermitted(id: string): Promise<MiScale | undefined> {
  try {
    return await MiScale.getPermittedScale(id);
  } catch {
    return undefined;
  }
}

export class ScaleSession {
  #scale: MiScale | undefined;
  #model: ScaleModel | undefined;

  get scaleName(): string | undefined {
    return this.#scale?.name;
  }

  /**
   * Forget the chosen scale, so the next weigh-in opens the picker again.
   * `keepRemembered` only drops it for this page session (e.g. on a model switch) and keeps the stored device ids.
   */
  forget({ keepRemembered = false }: { keepRemembered?: boolean } = {}): void {
    this.#release();
    this.#scale = undefined;
    this.#model = undefined;
    if (!keepRemembered) for (const m of MODELS) localStorage.removeItem(deviceKey(m));
  }

  /**
   * Call straight from a click handler: the first call opens the browser's device picker, which needs the user
   * gesture. Later calls reuse the scale: in the same page session, or across sessions when the browser supports
   * `getDevices()` (Chrome with chrome://flags/#enable-experimental-web-platform-features).
   */
  async weigh(options: WeighOptions): Promise<SourcedMeasurement> {
    const { model, signal, onStatus } = options;
    if (!this.#scale || this.#model !== model) {
      this.forget({ keepRemembered: true });
      // getDevices() resolves quickly, well inside the user activation window the picker needs.
      const rememberedId = localStorage.getItem(deviceKey(model));
      const remembered = rememberedId ? await findPermitted(rememberedId) : undefined;
      this.#scale = remembered ?? (await MiScale.request({ includeS400: model === 's400' }));
      this.#model = model;
      localStorage.setItem(deviceKey(model), this.#scale.device.id);
      if (remembered) options.onLog?.(`Reusing previously chosen scale ${remembered.name ?? remembered.device.id}`);
    }
    const scale = this.#scale;
    signal?.throwIfAborted();

    // The older scales drop the connection when their display turns off: stop waiting instead of timing out.
    const dropped = new AbortController();
    const waitSignal = signal ? AbortSignal.any([signal, dropped.signal]) : dropped.signal;
    const offs = [
      scale.on('measurement', (m) => {
        if (m.source !== 'history') options.onReading?.(m);
      }),
      scale.on('log', (msg) => options.onLog?.(msg)),
      scale.on('macDetected', (mac) => options.onMac?.(mac)),
      scale.on('disconnected', () => dropped.abort(new ScaleDisconnectedError())),
    ];
    try {
      if (model === 's400') {
        await scale.startAdvertisements(options.s400);
        onStatus?.('Listening… step on the scale barefoot');
      } else {
        onStatus?.(`Connecting to ${scale.name ?? 'the scale'}…`);
        await scale.connect();
        signal?.throwIfAborted();
        await scale.startLive();
        onStatus?.('Connected. Step on the scale barefoot');
      }
      return await scale.waitForMeasurement({ timeoutMs: options.timeoutMs ?? 90_000, signal: waitSignal });
    } finally {
      for (const off of offs) off();
      this.#release();
    }
  }

  #release() {
    const scale = this.#scale;
    if (!scale) return;
    if (scale.watchingAdvertisements) scale.stopAdvertisements();
    if (scale.connected) scale.disconnect();
  }
}
