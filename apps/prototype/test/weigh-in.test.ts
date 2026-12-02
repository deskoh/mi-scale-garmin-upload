import { calculateBodyComposition } from '@mi-scale/ble';
import { describe, expect, it } from 'vitest';
import { encodeWeightFit } from '@mi-scale/garmin';
import { weightScaleEntry } from '../src/weigh-in';
import { decode } from './decode-fit';

const at = new Date(Date.UTC(2026, 11, 1, 8, 30, 15));

describe('weightScaleEntry', () => {
  it('maps body composition to FIT fields', () => {
    const bc = calculateBodyComposition(62.9, 461.5, { heightCm: 170, age: 35, sex: 'male' });
    const entry = weightScaleEntry(at, bc);
    expect(entry).toMatchObject({
      weightKg: 62.9,
      percentFat: bc.fatPercentage,
      percentHydration: bc.waterPercentage,
      boneMassKg: bc.boneMassKg,
      muscleMassKg: bc.muscleMassKg,
      basalMetKcal: bc.bmr,
      physiqueRating: bc.bodyType,
      metabolicAge: bc.metabolicAge,
      bmi: bc.bmi,
    });
    expect(Number.isInteger(entry.visceralFatRating)).toBe(true);
    expect(() => decode(encodeWeightFit(entry))).not.toThrow();
  });

  it('leaves impedance-only fields out when there was no impedance', () => {
    const bc = calculateBodyComposition(62.9, undefined, { heightCm: 170, age: 35, sex: 'male' });
    const w = decode(encodeWeightFit(weightScaleEntry(at, bc))).weightScaleMesgs![0]!;
    expect(Object.keys(w).sort()).toEqual(['basalMet', 'bmi', 'timestamp', 'weight']);
  });
});

