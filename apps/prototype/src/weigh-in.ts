// Adapter between the scale library and the Garmin module, which don't know about each other.
import type { BodyComposition } from '@mi-scale/ble';
import type { WeightScaleEntry } from '@mi-scale/garmin';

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
