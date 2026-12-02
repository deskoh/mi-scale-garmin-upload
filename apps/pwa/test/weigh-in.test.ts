import { calculateBodyComposition } from '@mi-scale/ble';
import { Decoder, Stream } from '@garmin/fitsdk';
import { describe, expect, it } from 'vitest';
import type { Profile, WeighInRecord } from '../src/store';
import { compositionOf, fitFileOf, userProfileAt, weightScaleEntry } from '../src/weigh-in';

const profile: Profile = { heightCm: 170, birthDate: '1990-12-15', sex: 'male' };
const record: WeighInRecord = {
  id: 'r1',
  measuredAt: new Date(Date.UTC(2026, 11, 1, 8, 30, 15)).toISOString(),
  weightKg: 62.9,
  impedance: 461.5,
  source: 'scale',
  upload: { status: 'pending' },
};

function decode(bytes: Uint8Array) {
  const decoder = new Decoder(Stream.fromByteArray(Array.from(bytes)));
  expect(decoder.isFIT()).toBe(true);
  expect(decoder.checkIntegrity()).toBe(true);
  const { messages, errors } = decoder.read({ convertDateTimesToDates: true });
  expect(errors).toEqual([]);
  return messages;
}

describe('weigh-in', () => {
  it('uses the age at the time of measurement', () => {
    expect(userProfileAt(profile, new Date('2026-12-14T12:00')).age).toBe(35);
    expect(userProfileAt(profile, new Date('2026-12-15T12:00')).age).toBe(36);
    expect(compositionOf(record, profile)).toEqual(calculateBodyComposition(62.9, 461.5, { heightCm: 170, age: 35, sex: 'male' }));
  });

  it('maps body composition to FIT fields', () => {
    const bc = compositionOf(record, profile);
    const entry = weightScaleEntry(new Date(record.measuredAt), bc);
    expect(entry).toMatchObject({
      weightKg: 62.9,
      percentFat: bc.fatPercentage,
      percentHydration: bc.waterPercentage,
      boneMassKg: bc.boneMassKg,
      muscleMassKg: bc.muscleMassKg,
      basalMetKcal: bc.bmr,
      physiqueRating: bc.bodyType,
      metabolicAge: bc.metabolicAge,
      visceralFatRating: Math.round(bc.visceralFat!),
      bmi: bc.bmi,
    });
  });

  it('writes a FIT weight file Garmin SDK can read back', () => {
    const { bytes, name } = fitFileOf(record, profile);
    expect(name).toBe('weight-20261201-083015.fit');
    const messages = decode(bytes);
    expect(messages.fileIdMesgs?.[0]?.type).toBe('weight');
    const w = messages.weightScaleMesgs?.[0];
    expect(w?.weight).toBeCloseTo(62.9, 1);
    expect(w?.timestamp).toEqual(new Date(record.measuredAt));
    expect(w?.percentFat).toBeCloseTo(compositionOf(record, profile).fatPercentage!, 1);
  });

  it('writes weight-only files when there is no impedance', () => {
    const { bytes } = fitFileOf({ ...record, impedance: undefined }, profile);
    const w = decode(bytes).weightScaleMesgs?.[0];
    expect(w?.weight).toBeCloseTo(62.9, 1);
    expect(w?.percentFat).toBeUndefined();
    expect(w?.bmi).toBeDefined();
  });
});
