/**
 * Body composition estimates from weight + bio-impedance + user profile.
 *
 * The scales only transmit weight and impedance; everything else is calculated.
 * This is a faithful port of lswiderski/MiScaleBodyComposition (MiScale.cs / S400Scale.cs,
 * identical formulas), which mi-scale-exporter uses, including its clamping and
 * .NET banker's rounding so results match the Android app exactly.
 */

export type Sex = 'male' | 'female';

export interface UserProfile {
  heightCm: number;
  /** Age in whole years. See `ageFromBirthDate`. */
  age: number;
  sex: Sex;
}

export const BODY_TYPE_NAMES = [
  'obese',
  'overweight',
  'thick-set',
  'lack-exercise',
  'balanced',
  'balanced-muscular',
  'skinny',
  'balanced-skinny',
  'skinny-muscular',
] as const;
export type BodyTypeName = (typeof BODY_TYPE_NAMES)[number];

export interface BodyComposition {
  weightKg: number;
  bmi: number;
  idealWeightKg: number;
  /** Basal metabolic rate, kcal/day. */
  bmr: number;
  // The fields below need impedance.
  /** Body fat, %. */
  fatPercentage?: number;
  /** Body water, %. */
  waterPercentage?: number;
  boneMassKg?: number;
  muscleMassKg?: number;
  proteinPercentage?: number;
  /** Visceral fat rating. */
  visceralFat?: number;
  metabolicAge?: number;
  /** 1..9 */
  bodyType?: number;
  bodyTypeName?: BodyTypeName;
}

const MUSCLE_MASS_SCALES = [
  { min: { male: 170, female: 160 }, female: [36.5, 42.6], male: [49.4, 59.5] },
  { min: { male: 160, female: 150 }, female: [32.9, 37.6], male: [44.0, 52.5] },
  { min: { male: 0, female: 0 }, female: [29.1, 34.8], male: [38.5, 46.6] },
] as const;

const FAT_PERCENTAGE_SCALES = [
  { min: 0, max: 12, female: [12, 21, 30, 34], male: [7, 16, 25, 30] },
  { min: 12, max: 14, female: [15, 24, 33, 37], male: [7, 16, 25, 30] },
  { min: 14, max: 16, female: [18, 27, 36, 40], male: [7, 16, 25, 30] },
  { min: 16, max: 18, female: [20, 28, 37, 41], male: [7, 16, 25, 30] },
  { min: 18, max: 40, female: [21, 28, 35, 40], male: [11, 17, 22, 27] },
  { min: 40, max: 60, female: [22, 29, 36, 41], male: [12, 18, 23, 28] },
  { min: 60, max: 100, female: [23, 30, 37, 42], male: [14, 20, 25, 30] },
] as const;

const clamp = (v: number, min: number, max: number) => (v < min ? min : v > max ? max : v);

/** .NET Math.Round(value, digits): scale, round half to even, unscale. */
export function roundHalfEven(value: number, digits = 0): number {
  const f = 10 ** digits;
  const v = value * f;
  const fl = Math.floor(v);
  const diff = v - fl;
  const r = diff > 0.5 ? fl + 1 : diff < 0.5 ? fl : fl % 2 === 0 ? fl : fl + 1;
  return r / f;
}

export function ageFromBirthDate(birthDate: Date, at: Date = new Date()): number {
  let age = at.getFullYear() - birthDate.getFullYear();
  const m = at.getMonth() - birthDate.getMonth();
  if (m < 0 || (m === 0 && at.getDate() < birthDate.getDate())) age--;
  return age;
}

class Calculator {
  constructor(
    private readonly w: number,
    private readonly imp: number,
    private readonly h: number,
    private readonly age: number,
    private readonly sex: Sex,
  ) {}

  bmi() {
    return clamp(this.w / ((this.h / 100) * (this.h / 100)), 10, 90);
  }

  idealWeight() {
    return this.sex === 'male' ? (this.h - 80) * 0.7 : (this.h - 70) * 0.6;
  }

  bmr() {
    let bmr: number;
    if (this.sex === 'male') {
      bmr = 877.8 + this.w * 14.916 - this.h * 0.726 - this.age * 8.976;
      if (bmr > 2322) bmr = 5000;
    } else {
      bmr = 864.6 + this.w * 10.2036 - this.h * 0.39336 - this.age * 6.204;
      if (bmr > 2996) bmr = 5000;
    }
    return clamp(bmr, 500, 10000);
  }

  lbmCoefficient() {
    let lbm = ((this.h * 9.058) / 100) * (this.h / 100);
    lbm += this.w * 0.32 + 12.226;
    lbm -= this.imp * 0.0068;
    lbm -= this.age * 0.0542;
    return lbm;
  }

  fatPercentage() {
    const { w, h, age, sex } = this;
    let value = 0.8;
    if (sex === 'female') value = age <= 49 ? 9.25 : 7.25;
    let coefficient = 1.0;
    if (sex === 'male' && w < 61) coefficient = 0.98;
    else if (sex === 'female' && w > 60) coefficient = h > 160 ? coefficient * 1.03 : 0.96;
    else if (sex === 'female' && w < 50) coefficient = h > 160 ? coefficient * 1.03 : 1.02;
    let fat = (1.0 - ((this.lbmCoefficient() - value) * coefficient) / w) * 100;
    if (fat > 63) fat = 75;
    return clamp(fat, 5, 75);
  }

  water() {
    let water = (100 - this.fatPercentage()) * 0.7;
    const coefficient = water <= 50 ? 1.02 : 0.98;
    if (water * coefficient >= 65) water = 75;
    return clamp(water * coefficient, 35, 75);
  }

  boneMass() {
    const base = this.sex === 'female' ? 0.245691014 : 0.18016894;
    let bone = (base - this.lbmCoefficient() * 0.05158) * -1;
    bone += bone > 2.2 ? 0.1 : -0.1;
    if ((this.sex === 'female' && bone > 5.1) || (this.sex === 'male' && bone > 5.2)) bone = 8;
    return clamp(bone, 0.5, 8);
  }

  muscleMass() {
    let muscle = this.w - this.fatPercentage() * 0.01 * this.w - this.boneMass();
    if ((this.sex === 'female' && muscle >= 84) || (this.sex === 'male' && muscle >= 93.5)) muscle = 120;
    return clamp(muscle, 10, 120);
  }

  proteinPercentage() {
    return clamp((this.muscleMass() / this.w) * 100 - this.water(), 5, 32);
  }

  visceralFat() {
    const { w, h, age } = this;
    let vfal: number;
    if (this.sex === 'female') {
      if (w > (13 - h * 0.5) * -1) {
        const subsub = h * 1.45 + h * 0.1158 * h - 120;
        vfal = (w * 500) / subsub - 6 + age * 0.07;
      } else {
        const sub = 0.691 + h * -0.0024 + h * -0.0024;
        vfal = (h * 0.027 - sub * w) * -1 + age * 0.07 - age;
      }
    } else if (h < w * 1.6) {
      const sub = (h * 0.4 - h * (h * 0.0826)) * -1;
      vfal = (w * 305) / (sub + 48) - 2.9 + age * 0.15;
    } else {
      const sub = 0.765 + h * -0.0015;
      vfal = (h * 0.143 - w * sub) * -1 + age * 0.15 - 5.0;
    }
    return clamp(vfal, 1, 50);
  }

  metabolicAge() {
    const { w, h, age, imp } = this;
    const v =
      this.sex === 'male'
        ? h * -0.7471 + w * 0.9161 + age * 0.4184 + imp * 0.0517 + 54.2267
        : h * -1.1165 + w * 1.5784 + age * 0.4615 + imp * 0.0415 + 83.2548;
    return clamp(v, 15, 80);
  }

  /** 0-based index into BODY_TYPE_NAMES. */
  bodyType() {
    const fat = this.fatPercentage();
    const fatScale = FAT_PERCENTAGE_SCALES.find((s) => this.age >= s.min && this.age < s.max) ?? FAT_PERCENTAGE_SCALES.at(-1)!;
    const fatRange = fatScale[this.sex];
    const factor = fat > fatRange[2] ? 0 : fat < fatRange[1] ? 2 : 1;
    const muscleRange = MUSCLE_MASS_SCALES.find((s) => this.h >= s.min[this.sex])![this.sex];
    const muscle = this.muscleMass();
    if (muscle > muscleRange[1]) return 2 + factor * 3;
    if (muscle < muscleRange[0]) return factor * 3;
    return 1 + factor * 3;
  }
}

/**
 * Estimate body composition. Without impedance (or with impedance <= 0) only
 * BMI, ideal weight and BMR are returned, as in the reference implementation.
 */
export function calculateBodyComposition(weightKg: number, impedance: number | undefined, user: UserProfile): BodyComposition {
  if (!(weightKg > 0)) throw new RangeError('weightKg must be > 0');
  if (!(user.heightCm > 0)) throw new RangeError('heightCm must be > 0');
  if (!(user.age >= 0)) throw new RangeError('age must be >= 0');
  const c = new Calculator(weightKg, impedance ?? 0, user.heightCm, user.age, user.sex);
  const base: BodyComposition = {
    weightKg,
    bmi: roundHalfEven(c.bmi(), 1),
    idealWeightKg: roundHalfEven(c.idealWeight(), 2),
    bmr: roundHalfEven(c.bmr(), 0),
  };
  if (!impedance || impedance <= 0) return base;
  const bodyType = c.bodyType();
  return {
    ...base,
    fatPercentage: roundHalfEven(c.fatPercentage(), 1),
    waterPercentage: roundHalfEven(c.water(), 1),
    boneMassKg: roundHalfEven(c.boneMass(), 2),
    muscleMassKg: roundHalfEven(c.muscleMass(), 2),
    proteinPercentage: roundHalfEven(c.proteinPercentage(), 1),
    visceralFat: roundHalfEven(c.visceralFat(), 2),
    metabolicAge: roundHalfEven(c.metabolicAge(), 0),
    bodyType: bodyType + 1,
    bodyTypeName: BODY_TYPE_NAMES[bodyType],
  };
}
