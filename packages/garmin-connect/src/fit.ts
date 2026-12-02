// FIT weight file: the file Garmin Connect imports as a weigh-in with body composition.
//
// Encoded with Garmin's official FIT SDK (@garmin/fitsdk). The message layout follows python-garminconnect's
// `add_body_composition` (garminconnect/fit.py), which Garmin has accepted for years: file_id (type weight),
// device_info, then one weight_scale message. Fields are given in real units; the SDK applies the profile's scales
// and rounding.

import { Encoder, Profile, type DeviceInfoMesg, type Encodable, type FileIdMesg, type WeightScaleMesg } from '@garmin/fitsdk';

/** One weigh-in. Optional fields left undefined are not written (and not shown in Garmin Connect). */
export interface WeightScaleEntry {
  timestamp: Date;
  weightKg: number;
  percentFat?: number;
  percentHydration?: number;
  visceralFatMassKg?: number;
  boneMassKg?: number;
  muscleMassKg?: number;
  /** Basal metabolic rate, kcal/day. */
  basalMetKcal?: number;
  activeMetKcal?: number;
  /** Garmin's 1–9 physique rating. */
  physiqueRating?: number;
  metabolicAge?: number;
  /** Whole number (the FIT field is uint8). */
  visceralFatRating?: number;
  bmi?: number;
}

// Profile.MesgNum is typed as Record<string, number>, so the lookups need a fallback for the type checker.
const MESG = {
  fileId: Profile.MesgNum.FILE_ID ?? 0,
  deviceInfo: Profile.MesgNum.DEVICE_INFO ?? 23,
  weightScale: Profile.MesgNum.WEIGHT_SCALE ?? 30,
};

export interface EncodeOptions {
  /** file_id.time_created. Default: now. */
  timeCreated?: Date;
}

/** Encode a single weigh-in as a FIT weight file, ready for `GarminClient.uploadFit()`. */
export function encodeWeightFit(entry: WeightScaleEntry, options: EncodeOptions = {}): Uint8Array {
  if (!(entry.weightKg > 0)) throw new RangeError(`Invalid weight: ${entry.weightKg}`);
  if (Number.isNaN(entry.timestamp.getTime())) throw new RangeError('Invalid timestamp');

  const encoder = new Encoder();
  const fileId: Encodable<FileIdMesg> = {
    mesgNum: MESG.fileId,
    type: 'weight',
    timeCreated: options.timeCreated ?? new Date(),
  };
  const deviceInfo: Encodable<DeviceInfoMesg> = { mesgNum: MESG.deviceInfo, timestamp: entry.timestamp };
  encoder.writeMesg(fileId);
  encoder.writeMesg(deviceInfo);
  encoder.writeMesg(
    defined({
      mesgNum: MESG.weightScale,
      timestamp: entry.timestamp,
      weight: entry.weightKg,
      percentFat: entry.percentFat,
      percentHydration: entry.percentHydration,
      visceralFatMass: entry.visceralFatMassKg,
      boneMass: entry.boneMassKg,
      muscleMass: entry.muscleMassKg,
      basalMet: entry.basalMetKcal,
      activeMet: entry.activeMetKcal,
      physiqueRating: entry.physiqueRating,
      metabolicAge: entry.metabolicAge,
      visceralFatRating: entry.visceralFatRating,
      bmi: entry.bmi,
    } satisfies Encodable<WeightScaleMesg>),
  );
  return encoder.close();
}

/** Suggested upload file name for a weigh-in, e.g. `weight-20261201-083015.fit` (UTC). */
export function weightFitFileName(timestamp: Date): string {
  return `weight-${timestamp.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.fit`;
}

/** Drop undefined and non-finite values: the encoder writes every key it is given. */
function defined<T extends Record<string, unknown>>(mesg: T): T {
  return Object.fromEntries(
    Object.entries(mesg).filter(([, v]) => v !== undefined && !(typeof v === 'number' && !Number.isFinite(v))),
  ) as T;
}
