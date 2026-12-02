// Turns a stored weigh-in into body composition and a FIT file. Body composition is computed on demand from the
// stored weight and impedance, with the age at the time of measurement, so fixing the profile fixes every record.

import { ageFromBirthDate, calculateBodyComposition, type BodyComposition, type UserProfile } from '@mi-scale/ble';
import { encodeWeightFit, weightFitFileName, type WeightScaleEntry } from '@mi-scale/garmin';
import type { Profile, WeighInRecord } from './store';

export function userProfileAt(profile: Profile, at: Date): UserProfile {
  return { heightCm: profile.heightCm, sex: profile.sex, age: ageFromBirthDate(new Date(`${profile.birthDate}T00:00`), at) };
}

export function compositionOf(record: WeighInRecord, profile: Profile): BodyComposition {
  return calculateBodyComposition(record.weightKg, record.impedance, userProfileAt(profile, new Date(record.measuredAt)));
}

/** Map a weigh-in and its body composition to a FIT entry (the fields mi-scale-exporter uploads, plus BMR). */
export function weightScaleEntry(timestamp: Date, bc: BodyComposition): WeightScaleEntry {
  return {
    timestamp,
    weightKg: bc.weightKg,
    percentFat: bc.fatPercentage,
    percentHydration: bc.waterPercentage,
    boneMassKg: bc.boneMassKg,
    muscleMassKg: bc.muscleMassKg,
    basalMetKcal: bc.bmr,
    physiqueRating: bc.bodyType,
    metabolicAge: bc.metabolicAge,
    // A uint8 rating in FIT; the formula gives e.g. 7.62.
    visceralFatRating: bc.visceralFat === undefined ? undefined : Math.round(bc.visceralFat),
    bmi: bc.bmi,
  };
}

export interface FitFile {
  bytes: Uint8Array;
  name: string;
}

export function fitFileOf(record: WeighInRecord, profile: Profile): FitFile {
  const timestamp = new Date(record.measuredAt);
  return {
    bytes: encodeWeightFit(weightScaleEntry(timestamp, compositionOf(record, profile))),
    name: weightFitFileName(timestamp),
  };
}
