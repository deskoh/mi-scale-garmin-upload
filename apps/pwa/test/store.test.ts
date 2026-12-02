import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, DUPLICATE_WINDOW_MS, isUploaded, MAX_RECORDS, profileProblem, Store } from '../src/store';

class MemoryStorage implements Storage {
  #m = new Map<string, string>();
  get length() {
    return this.#m.size;
  }
  clear() {
    this.#m.clear();
  }
  getItem(k: string) {
    return this.#m.get(k) ?? null;
  }
  key(i: number) {
    return [...this.#m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.#m.delete(k);
  }
  setItem(k: string, v: string) {
    this.#m.set(k, v);
  }
}

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 8, 0) + min * 60_000).toISOString();

describe('Store settings', () => {
  it('starts from defaults and merges patches', () => {
    const store = new Store(new MemoryStorage());
    expect(store.settings()).toEqual(DEFAULT_SETTINGS);
    store.saveSettings({ autoUpload: true });
    store.saveSettings({ profile: { heightCm: 170, birthDate: '1990-01-01', sex: 'male' } });
    expect(store.settings()).toMatchObject({ autoUpload: true, scaleModel: 'gatt', profile: { heightCm: 170 } });
  });

  it('survives corrupt storage', () => {
    const storage = new MemoryStorage();
    storage.setItem('pwa.settings', '{oops');
    storage.setItem('pwa.history', 'nope');
    const store = new Store(storage);
    expect(store.settings()).toEqual(DEFAULT_SETTINGS);
    expect(store.records()).toEqual([]);
  });
});

describe('Store history', () => {
  it('adds records newest first, pending upload, without undefined fields', () => {
    const store = new Store(new MemoryStorage());
    store.add({ measuredAt: at(0), weightKg: 70, source: 'scale' });
    const { record } = store.add({ measuredAt: at(60), weightKg: 71, impedance: 500, heartRate: undefined, source: 'scale' });
    store.add({ measuredAt: at(30), weightKg: 72, source: 'manual' });
    expect(store.records().map((r) => r.weightKg)).toEqual([71, 72, 70]);
    expect(record.upload).toEqual({ status: 'pending' });
    expect('heartRate' in store.records()[0]!).toBe(false);
  });

  it('treats the same weight and impedance within a few minutes as the same weigh-in', () => {
    const store = new Store(new MemoryStorage());
    const first = store.add({ measuredAt: at(0), weightKg: 70.1, impedance: 480, source: 'scale' });
    const again = store.add({ measuredAt: at(2), weightKg: 70.1, impedance: 480, source: 'scale' });
    expect(again).toEqual({ record: first.record, duplicate: true });
    expect(store.add({ measuredAt: at(2), weightKg: 70.1, impedance: 481, source: 'scale' }).duplicate).toBe(false);
    expect(store.add({ measuredAt: at(DUPLICATE_WINDOW_MS / 60_000 + 1), weightKg: 70.1, impedance: 480, source: 'scale' }).duplicate).toBe(false);
    expect(store.records()).toHaveLength(3);
  });

  it('keeps at most MAX_RECORDS, dropping the oldest', () => {
    const store = new Store(new MemoryStorage());
    for (let i = 0; i < MAX_RECORDS + 3; i++) store.add({ measuredAt: at(i * 10), weightKg: 60 + i / 100, source: 'scale' });
    const records = store.records();
    expect(records).toHaveLength(MAX_RECORDS);
    expect(records.at(-1)!.measuredAt).toBe(at(30));
  });

  it('updates upload state, removes and clears', () => {
    const store = new Store(new MemoryStorage());
    const { record } = store.add({ measuredAt: at(0), weightKg: 70, source: 'scale' });
    expect(isUploaded(record)).toBe(false);
    const updated = store.setUpload(record.id, { status: 'duplicate', at: at(1) });
    expect(updated && isUploaded(updated)).toBe(true);
    expect(isUploaded(store.get(record.id)!)).toBe(true);
    expect(store.setUpload('missing', { status: 'pending' })).toBeUndefined();
    store.remove(record.id);
    expect(store.records()).toEqual([]);
    store.add({ measuredAt: at(0), weightKg: 70, source: 'scale' });
    store.clear();
    expect(store.records()).toEqual([]);
  });
});

describe('profileProblem', () => {
  it('accepts a complete profile and explains what is missing', () => {
    expect(profileProblem({ heightCm: 170, birthDate: '1990-05-01', sex: 'female' })).toBeUndefined();
    expect(profileProblem(undefined)).toMatch(/height/);
    expect(profileProblem({ heightCm: 20, birthDate: '1990-05-01', sex: 'male' })).toMatch(/height/);
    expect(profileProblem({ heightCm: 170, birthDate: '', sex: 'male' })).toMatch(/birth/);
  });
});
