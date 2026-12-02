/**
 * Byte parsers for Xiaomi scale packets.
 *
 * Layouts match lswiderski/MiScaleBodyComposition (used by mi-scale-exporter)
 * and openScale's Mi scale drivers.
 */

/** 'body-composition' / 'weight' use GATT or plain advertisements; 's400' uses encrypted advertisements. */
export type ScaleKind = 'body-composition' | 'weight' | 's400';
export type WeightUnit = 'kg' | 'lbs';

export interface ScaleMeasurement {
  kind: ScaleKind;
  /** Weight converted to kilograms. */
  weightKg: number;
  /** Weight in the unit the scale reported. */
  weight: number;
  unit: WeightUnit;
  /** Bio-impedance in ohms (body composition scale only, when measured). */
  impedance?: number;
  /** Heart rate in bpm (S400 only). */
  heartRate?: number;
  stabilized: boolean;
  weightRemoved: boolean;
  /** Scale reported an invalid / unset clock. */
  dateInvalid: boolean;
  /** Timestamp from the scale's clock (local time). */
  timestamp?: Date;
  /** Original packet bytes. */
  raw: Uint8Array;
}

export const BODY_COMPOSITION_PACKET_SIZE = 13;
export const WEIGHT_PACKET_SIZE = 10;

const LBS_TO_KG = 0.45359237;

type Bytes = Uint8Array | DataView | ArrayBuffer;

const bit = (b: number, n: number) => (b & (1 << n)) !== 0;
const u16le = (d: Uint8Array, i: number) => d[i]! | (d[i + 1]! << 8);

function toBytes(data: Bytes): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof DataView) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}

function makeDate(y: number, mo: number, d: number, h: number, mi: number, s: number): Date | undefined {
  if (y < 2000 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return undefined;
  return new Date(y, mo - 1, d, h, mi, s);
}

function round(n: number, digits = 3) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/**
 * Parse a 13-byte Mi Body Composition Scale packet.
 *
 * ```
 * [0]      ctrl0  bit0 = lbs
 * [1]      ctrl1  bit1 = has impedance, bit5 = stabilized, bit6 = date invalid, bit7 = weight removed
 * [2..3]   year (LE)
 * [4] month  [5] day  [6] hour  [7] minute  [8] second
 * [9..10]  impedance (LE, ohm)
 * [11..12] weight (LE) * 0.005 kg  (or * 0.01 lbs)
 * ```
 * Longer buffers (e.g. advertisement service data with a UUID prefix) use the last 13 bytes.
 */
export function parseBodyComposition(input: Bytes): ScaleMeasurement {
  let d = toBytes(input);
  if (d.length < BODY_COMPOSITION_PACKET_SIZE) {
    throw new RangeError(`Body composition packet must be ${BODY_COMPOSITION_PACKET_SIZE} bytes, got ${d.length}`);
  }
  d = d.subarray(d.length - BODY_COMPOSITION_PACKET_SIZE);
  const ctrl0 = d[0]!;
  const ctrl1 = d[1]!;
  const unit: WeightUnit = bit(ctrl0, 0) ? 'lbs' : 'kg';
  const raw = u16le(d, 11);
  const weight = unit === 'lbs' ? raw / 100 : raw / 200;
  const impedance = u16le(d, 9);
  const dateInvalid = bit(ctrl1, 6);
  return {
    kind: 'body-composition',
    weight: round(weight),
    weightKg: round(unit === 'lbs' ? weight * LBS_TO_KG : weight),
    unit,
    impedance: bit(ctrl1, 1) && impedance > 0 ? impedance : undefined,
    stabilized: bit(ctrl1, 5),
    weightRemoved: bit(ctrl1, 7),
    dateInvalid,
    timestamp: dateInvalid ? undefined : makeDate(u16le(d, 2), d[4]!, d[5]!, d[6]!, d[7]!, d[8]!),
    raw: d.slice(),
  };
}

/**
 * Parse a 10-byte legacy Mi Smart Scale packet.
 *
 * ```
 * [0]     ctrl  bit0 = lbs, bit5 = stabilized, bit7 = weight removed
 * [1..2]  weight (LE) * 0.005 kg  (or * 0.01 lbs)
 * [3..4]  year (LE)
 * [5] month  [6] day  [7] hour  [8] minute  [9] second
 * ```
 */
export function parseWeight(input: Bytes): ScaleMeasurement {
  let d = toBytes(input);
  if (d.length < WEIGHT_PACKET_SIZE) {
    throw new RangeError(`Weight packet must be ${WEIGHT_PACKET_SIZE} bytes, got ${d.length}`);
  }
  d = d.subarray(0, WEIGHT_PACKET_SIZE);
  const ctrl = d[0]!;
  const unit: WeightUnit = bit(ctrl, 0) ? 'lbs' : 'kg';
  const raw = u16le(d, 1);
  const weight = unit === 'lbs' ? raw / 100 : raw / 200;
  const timestamp = makeDate(u16le(d, 3), d[5]!, d[6]!, d[7]!, d[8]!, d[9]!);
  return {
    kind: 'weight',
    weight: round(weight),
    weightKg: round(unit === 'lbs' ? weight * LBS_TO_KG : weight),
    unit,
    stabilized: bit(ctrl, 5),
    weightRemoved: bit(ctrl, 7),
    dateInvalid: timestamp === undefined,
    timestamp,
    raw: d.slice(),
  };
}

/**
 * Split a history notification into records. The scale packs one or two
 * records per notification (13/26 bytes for body composition, 10/20 for weight).
 */
export function parseHistoryPacket(kind: Exclude<ScaleKind, 's400'>, input: Bytes): ScaleMeasurement[] {
  const d = toBytes(input);
  const size = kind === 'body-composition' ? BODY_COMPOSITION_PACKET_SIZE : WEIGHT_PACKET_SIZE;
  const parse = kind === 'body-composition' ? parseBodyComposition : parseWeight;
  const out: ScaleMeasurement[] = [];
  for (let i = 0; i + size <= d.length; i += size) out.push(parse(d.subarray(i, i + size)));
  return out;
}

/** True if a measurement is a final, usable reading. */
export function isCompleteMeasurement(m: ScaleMeasurement): boolean {
  return m.stabilized && !m.weightRemoved && m.weightKg > 0;
}

export function toHex(data: Bytes): string {
  return Array.from(toBytes(data), (b) => b.toString(16).padStart(2, '0')).join(' ');
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-f]/gi, '');
  if (clean.length % 2) throw new Error('Hex string must have an even number of digits');
  return Uint8Array.from(clean.match(/../g) ?? [], (h) => parseInt(h, 16));
}
