import { describe, expect, it, vi } from 'vitest';
import { fromHex, MiScale, type SourcedMeasurement } from '../src';
import { BODY_COMPOSITION_MEASUREMENT, BODY_COMPOSITION_SERVICE, XIAOMI_HISTORY } from '../src/uuids';

const BC_KG = '02 26 ea 07 0c 01 14 36 03 f4 01 14 37';
const BC_NO_IMP = '02 24 ea 07 0c 01 14 36 03 00 00 14 37';
const BC_UNSTABLE = '02 04 ea 07 0c 01 14 36 03 00 00 10 27';

/** Minimal in-memory fake of the Web Bluetooth GATT objects the library touches. */
class FakeChar extends EventTarget {
  value?: DataView;
  writes: number[][] = [];
  onWrite?: (bytes: number[]) => void;
  constructor(
    public uuid: string,
    public properties: Partial<BluetoothCharacteristicProperties> = { notify: true, write: true },
  ) {
    super();
  }
  async startNotifications() {
    return this;
  }
  async stopNotifications() {
    return this;
  }
  async writeValueWithResponse(buf: Uint8Array) {
    const bytes = [...buf];
    this.writes.push(bytes);
    queueMicrotask(() => this.onWrite?.(bytes));
  }
  async writeValueWithoutResponse(buf: Uint8Array) {
    return this.writeValueWithResponse(buf);
  }
  notify(hex: string) {
    const b = fromHex(hex);
    this.value = new DataView(b.buffer);
    this.dispatchEvent(new Event('characteristicvaluechanged'));
  }
}

function makeFakeScale() {
  const live = new FakeChar('00002a9c-0000-1000-8000-00805f9b34fb', { indicate: true });
  const history = new FakeChar(XIAOMI_HISTORY);
  const service = {
    uuid: '0000181b-0000-1000-8000-00805f9b34fb',
    async getCharacteristic(uuid: unknown) {
      if (uuid === BODY_COMPOSITION_MEASUREMENT) return live;
      if (uuid === XIAOMI_HISTORY) return history;
      throw new Error('NotFoundError');
    },
  };
  const server = {
    connected: false,
    async connect() {
      server.connected = true;
      return server;
    },
    async getPrimaryService(uuid: unknown) {
      if (uuid === BODY_COMPOSITION_SERVICE) return service;
      throw new Error('NotFoundError');
    },
    disconnect() {
      server.connected = false;
      device.dispatchEvent(new Event('gattserverdisconnected'));
    },
  };
  const device = Object.assign(new EventTarget(), { id: 'fake', name: 'MIBFS', gatt: server });
  const scale = new MiScale(device as unknown as BluetoothDevice);
  return { scale, live, history, server };
}

describe('MiScale (fake GATT)', () => {
  it('detects body composition scale on connect', async () => {
    const { scale } = makeFakeScale();
    await expect(scale.connect()).resolves.toBe('body-composition');
    expect(scale.connected).toBe(true);
  });

  it('emits live measurements and resolves waitForMeasurement once impedance arrives', async () => {
    const { scale, live } = makeFakeScale();
    await scale.connect();
    await scale.startLive();
    const seen: SourcedMeasurement[] = [];
    scale.on('measurement', (m) => seen.push(m));
    const result = scale.waitForMeasurement({ impedanceGraceMs: 1000 });
    live.notify(BC_UNSTABLE);
    live.notify(BC_NO_IMP);
    live.notify(BC_KG);
    await expect(result).resolves.toMatchObject({ source: 'live', weightKg: 70.5, impedance: 500 });
    expect(seen).toHaveLength(3);
  });

  it('falls back to stabilized reading without impedance after grace period', async () => {
    vi.useFakeTimers();
    try {
      const { scale, live } = makeFakeScale();
      await scale.connect();
      await scale.startLive();
      const result = scale.waitForMeasurement({ impedanceGraceMs: 5000 });
      live.notify(BC_NO_IMP);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(result).resolves.toMatchObject({ weightKg: 70.5, impedance: undefined });
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs the history protocol', async () => {
    const { scale, history } = makeFakeScale();
    await scale.connect();
    history.onWrite = (bytes) => {
      if (bytes[0] === 0x02) {
        history.notify(BC_KG + BC_NO_IMP); // two records in one packet
        history.notify(BC_KG);
        history.notify('03');
      }
    };
    const records = await scale.fetchHistory({ userId: 0x1234, markAsRead: true });
    expect(records).toHaveLength(3);
    expect(records.every((r) => r.source === 'history')).toBe(true);
    // allow the final writes to flush
    await new Promise((r) => setTimeout(r, 0));
    expect(history.writes).toEqual([[0x01, 0xff, 0xff, 0x12, 0x34], [0x02], [0x03], [0x04, 0xff, 0xff, 0x12, 0x34]]);
  });

  it('times out history when the scale stays silent', async () => {
    const { scale } = makeFakeScale();
    await scale.connect();
    await expect(scale.fetchHistory({ idleTimeoutMs: 50 })).rejects.toThrow(/No history data/);
  });

  it('emits disconnected', async () => {
    const { scale, server } = makeFakeScale();
    await scale.connect();
    const onDisc = vi.fn();
    scale.on('disconnected', onDisc);
    server.disconnect();
    expect(onDisc).toHaveBeenCalledOnce();
    expect(scale.connected).toBe(false);
  });
});

describe('MiScale advertisements (fake)', () => {
  function makeAdvDevice() {
    const device = Object.assign(new EventTarget(), {
      id: 'fake-adv',
      name: 'S400',
      watchAdvertisements: vi.fn(async () => {}),
    });
    const advertise = (uuid: string, hex: string) => {
      const ev = Object.assign(new Event('advertisementreceived'), {
        serviceData: new Map([[uuid, new DataView(fromHex(hex).buffer)]]),
      });
      device.dispatchEvent(ev);
    };
    return { device, advertise };
  }

  it('detects the S400 MAC, then decrypts measurements with the bind key', async () => {
    vi.stubGlobal('navigator', { bluetooth: {} });
    vi.stubGlobal('BluetoothDevice', class { watchAdvertisements() {} });
    try {
      const { device, advertise } = makeAdvDevice();
      const scale = new MiScale(device as unknown as BluetoothDevice);
      const macs: string[] = [];
      scale.on('macDetected', (m) => macs.push(m));
      await scale.startAdvertisements({ bindKey: '58305740b64e4b425e518aa1f4e51339' });
      const result = scale.waitForMeasurement({ impedanceGraceMs: 10 });

      const FE95 = '0000fe95-0000-1000-8000-00805f9b34fb';
      advertise(FE95, '10 59 d5 3b 06 e6 a5 64 93 46 84'); // MAC announcement
      advertise(FE95, '4859d53b2d3314943c58b133638c7457a4000000c3e670dc'); // 74.2 kg
      advertise(FE95, '4859d53b2d3314943c58b133638c7457a4000000c3e670dc'); // duplicate, ignored

      await expect(result).resolves.toMatchObject({ kind: 's400', source: 'advertisement', weightKg: 74.2 });
      expect(macs).toEqual(['84:46:93:64:A5:E6']);
      scale.stopAdvertisements();
      expect(scale.watchingAdvertisements).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('parses plain 0x181B advertisements (Mi Body Composition Scale 2)', async () => {
    vi.stubGlobal('navigator', { bluetooth: {} });
    vi.stubGlobal('BluetoothDevice', class { watchAdvertisements() {} });
    try {
      const { device, advertise } = makeAdvDevice();
      const scale = new MiScale(device as unknown as BluetoothDevice);
      await scale.startAdvertisements();
      const result = scale.waitForMeasurement();
      advertise('0000181b-0000-1000-8000-00805f9b34fb', BC_KG);
      await expect(result).resolves.toMatchObject({ kind: 'body-composition', source: 'advertisement', impedance: 500 });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
