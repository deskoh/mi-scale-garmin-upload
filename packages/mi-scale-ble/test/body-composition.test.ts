import { describe, expect, it } from 'vitest';
import { ageFromBirthDate, calculateBodyComposition, fromHex, parseBodyComposition, roundHalfEven, type Sex } from '../src';
import golden from './body-composition.golden.json';

// Golden values produced by running the reference C# (MiScaleBodyComposition/src/MiScale.cs)
// on the same inputs. See the README for how they were generated.
describe('calculateBodyComposition matches the reference implementation', () => {
  it.each(golden)('$input.sex $input.height cm, $input.age y, $input.weight kg, $input.impedance Ω', ({ input, expected, expectedWithoutImpedance }) => {
    const user = { heightCm: input.height, age: input.age, sex: input.sex as Sex };
    const bc = calculateBodyComposition(input.weight, input.impedance, user);
    expect(bc).toEqual({
      weightKg: input.weight,
      bmi: expected.bmi,
      idealWeightKg: expected.idealWeight,
      bmr: expected.bmr,
      fatPercentage: expected.fat,
      waterPercentage: expected.water,
      boneMassKg: expected.boneMass,
      muscleMassKg: expected.muscleMass,
      proteinPercentage: expected.proteinPercentage,
      visceralFat: expected.visceralFat,
      metabolicAge: expected.metabolicAge,
      bodyType: expected.bodyType,
      // reference spells it "lack-exerscise"
      bodyTypeName: expected.bodyTypeName.replace('exerscise', 'exercise'),
    });

    expect(calculateBodyComposition(input.weight, undefined, user)).toEqual({
      weightKg: input.weight,
      bmi: expectedWithoutImpedance.bmi,
      idealWeightKg: expectedWithoutImpedance.idealWeight,
      bmr: expectedWithoutImpedance.bmr,
    });
  });
});

describe('reference advertisement packet (MiScaleBodyCompositionTest.cs)', () => {
  it('parses weight 70.7 kg and impedance 442 from real service data', () => {
    const m = parseBodyComposition(Uint8Array.from([27, 24, 2, 166, 230, 7, 2, 11, 17, 34, 7, 186, 1, 60, 55]));
    expect(m).toMatchObject({ weightKg: 70.7, impedance: 442, stabilized: true });
    expect(m.timestamp).toEqual(new Date(2022, 1, 11, 17, 34, 7));
  });

  it('parses the date packet', () => {
    const m = parseBodyComposition(Uint8Array.from([27, 24, 2, 38, 230, 7, 9, 13, 14, 26, 38, 158, 1, 128, 57]));
    expect(m.timestamp).toEqual(new Date(2022, 8, 13, 14, 26, 38));
  });

  it('flags stabilized without impedance', () => {
    const m = parseBodyComposition(fromHex('1b 18 02 a4 e6 07 08 15 10 01 19 fd ff 68 38'));
    expect(m.stabilized).toBe(true);
    expect(m.impedance).toBeUndefined();
  });
});

describe('helpers', () => {
  it('rounds half to even like .NET', () => {
    expect(roundHalfEven(2.5)).toBe(2);
    expect(roundHalfEven(3.5)).toBe(4);
    expect(roundHalfEven(1.25, 1)).toBe(1.2);
    expect(roundHalfEven(1.26, 1)).toBe(1.3);
  });

  it('computes age from birth date', () => {
    expect(ageFromBirthDate(new Date(1990, 11, 2), new Date(2026, 11, 1))).toBe(35);
    expect(ageFromBirthDate(new Date(1990, 11, 1), new Date(2026, 11, 1))).toBe(36);
  });

  it('validates input', () => {
    expect(() => calculateBodyComposition(0, 500, { heightCm: 170, age: 30, sex: 'male' })).toThrow(RangeError);
  });
});
