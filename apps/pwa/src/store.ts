// Everything the app keeps lives in this device's localStorage: settings and the weigh-in history.

import type { Sex } from '@mi-scale/ble';
import type { GarminDomain } from '@mi-scale/garmin';

export interface Profile {
  heightCm: number;
  /** `YYYY-MM-DD` */
  birthDate: string;
  sex: Sex;
}

/** `gatt`: Mi Smart Scale / Mi Body Composition Scale (connects). `s400`: Xiaomi S400 (encrypted advertisements). */
export type ScaleModel = 'gatt' | 's400';

export interface Settings {
  profile?: Profile;
  scaleModel: ScaleModel;
  s400Mac: string;
  s400BindKey: string;
  /** Upload each new weigh-in right away (and retry pending ones when back online). */
  autoUpload: boolean;
  garminDomain: GarminDomain;
}

export const DEFAULT_SETTINGS: Settings = {
  scaleModel: 'gatt',
  s400Mac: '',
  s400BindKey: '',
  autoUpload: false,
  garminDomain: 'garmin.com',
};

export type UploadState =
  /** Not uploaded yet. `error` is set when the last attempt failed for a reason worth retrying (e.g. offline). */
  | { status: 'pending'; error?: string }
  | { status: 'uploaded' | 'duplicate'; at: string }
  | { status: 'failed'; at: string; error: string };

export interface WeighInRecord {
  id: string;
  /** ISO timestamp. */
  measuredAt: string;
  weightKg: number;
  impedance?: number;
  heartRate?: number;
  source: 'scale' | 'manual';
  upload: UploadState;
}

export type NewWeighIn = Omit<WeighInRecord, 'id' | 'upload'>;

export const MAX_RECORDS = 500;
/** A reading with the same weight and impedance this close to an existing one is the same weigh-in. */
export const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;

const KEYS = { settings: 'pwa.settings', history: 'pwa.history' };

export class Store {
  #storage: Storage;

  constructor(storage: Storage = localStorage) {
    this.#storage = storage;
  }

  settings(): Settings {
    return { ...DEFAULT_SETTINGS, ...this.#read<Partial<Settings>>(KEYS.settings, {}) };
  }

  saveSettings(patch: Partial<Settings>): Settings {
    const next = { ...this.settings(), ...patch };
    this.#storage.setItem(KEYS.settings, JSON.stringify(next));
    return next;
  }

  /** Newest first. */
  records(): WeighInRecord[] {
    return this.#read<WeighInRecord[]>(KEYS.history, []);
  }

  get(id: string): WeighInRecord | undefined {
    return this.records().find((r) => r.id === id);
  }

  /** Add a weigh-in, or return the existing one if it repeats a reading taken a few minutes apart. */
  add(input: NewWeighIn): { record: WeighInRecord; duplicate: boolean } {
    const list = this.records();
    const at = Date.parse(input.measuredAt);
    const existing = list.find(
      (r) =>
        r.weightKg === input.weightKg &&
        r.impedance === input.impedance &&
        Math.abs(Date.parse(r.measuredAt) - at) < DUPLICATE_WINDOW_MS,
    );
    if (existing) return { record: existing, duplicate: true };
    const record: WeighInRecord = { ...stripUndefined(input), id: newId(), upload: { status: 'pending' } };
    list.push(record);
    list.sort((a, b) => Date.parse(b.measuredAt) - Date.parse(a.measuredAt));
    this.#write(list.slice(0, MAX_RECORDS));
    return { record, duplicate: false };
  }

  setUpload(id: string, upload: UploadState): WeighInRecord | undefined {
    const list = this.records();
    const record = list.find((r) => r.id === id);
    if (!record) return undefined;
    record.upload = upload;
    this.#write(list);
    return record;
  }

  remove(id: string): void {
    this.#write(this.records().filter((r) => r.id !== id));
  }

  clear(): void {
    this.#storage.removeItem(KEYS.history);
  }

  #read<T>(key: string, fallback: T): T {
    try {
      return (JSON.parse(this.#storage.getItem(key) ?? 'null') as T | null) ?? fallback;
    } catch {
      return fallback;
    }
  }

  #write(list: WeighInRecord[]) {
    this.#storage.setItem(KEYS.history, JSON.stringify(list));
  }
}

export function isUploaded(r: WeighInRecord): boolean {
  return r.upload.status === 'uploaded' || r.upload.status === 'duplicate';
}

/** Validation message for a profile, or undefined when it can be used for body composition. */
export function profileProblem(p: Partial<Profile> | undefined): string | undefined {
  if (!p?.heightCm || !(p.heightCm >= 50 && p.heightCm <= 250)) return 'Enter your height (50–250 cm)';
  if (!p.birthDate || Number.isNaN(Date.parse(p.birthDate))) return 'Enter your birth date';
  if (p.sex !== 'male' && p.sex !== 'female') return 'Choose your sex';
  return undefined;
}

const newId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
