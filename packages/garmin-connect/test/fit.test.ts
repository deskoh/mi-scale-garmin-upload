import { describe, expect, it } from 'vitest';
import { encodeWeightFit, weightFitFileName } from '../src/fit';
import { decode } from './decode-fit';


const at = new Date(Date.UTC(2026, 11, 1, 8, 30, 15));

describe('encodeWeightFit', () => {
  it('writes a weight file with one weigh-in that round-trips through the SDK decoder', () => {
    const bytes = encodeWeightFit(
      {
        timestamp: at,
        weightKg: 62.9,
        percentFat: 18.5,
        percentHydration: 55.3,
        boneMassKg: 1.15,
        muscleMassKg: 48.52,
        basalMetKcal: 1500,
        physiqueRating: 5,
        metabolicAge: 30,
        visceralFatRating: 7,
        bmi: 21.5,
      },
      { timeCreated: at },
    );
    const m = decode(bytes);
    expect(m.fileIdMesgs).toEqual([{ type: 'weight', timeCreated: at }]);
    expect(m.deviceInfoMesgs).toEqual([{ timestamp: at }]);
    expect(m.weightScaleMesgs).toHaveLength(1);
    const w = m.weightScaleMesgs![0]!;
    expect(w.timestamp).toEqual(at);
    expect(w.weight).toBeCloseTo(62.9, 5);
    expect(w.percentFat).toBeCloseTo(18.5, 5);
    expect(w.percentHydration).toBeCloseTo(55.3, 5);
    expect(w.boneMass).toBeCloseTo(1.15, 5); // rounded, not truncated to 1.14
    expect(w.muscleMass).toBeCloseTo(48.52, 5);
    expect(w.basalMet).toBe(1500);
    expect(w).toMatchObject({ physiqueRating: 5, metabolicAge: 30, visceralFatRating: 7 });
    expect(w.bmi).toBeCloseTo(21.5, 5);
  });

  it('omits fields that are undefined (weight-only scale)', () => {
    const w = decode(encodeWeightFit({ timestamp: at, weightKg: 80.25 })).weightScaleMesgs![0]!;
    expect(Object.keys(w).sort()).toEqual(['timestamp', 'weight']);
  });

  it('rejects a missing weight or bad timestamp', () => {
    expect(() => encodeWeightFit({ timestamp: at, weightKg: 0 })).toThrow(RangeError);
    expect(() => encodeWeightFit({ timestamp: new Date('x'), weightKg: 70 })).toThrow(RangeError);
  });
});

it('weightFitFileName', () => {
  expect(weightFitFileName(at)).toBe('weight-20261201-083015.fit');
});
