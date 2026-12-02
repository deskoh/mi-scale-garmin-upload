import { describe, expect, it } from 'vitest';
import { fromHex, isCompleteMeasurement, parseBodyComposition, parseHistoryPacket, parseWeight, toHex } from '../src';

// 2026-12-01 20:54:03 => ea07 0c 01 14 36 03
const BC_KG = '02 26 ea 07 0c 01 14 36 03 f4 01 14 37'; // 70.5 kg, 500 ohm, stabilized
const BC_NO_IMP = '02 24 ea 07 0c 01 14 36 03 00 00 14 37';
const BC_UNSTABLE = '02 04 ea 07 0c 01 14 36 03 00 00 10 27'; // 50 kg, not stabilized
const BC_REMOVED = '02 a6 ea 07 0c 01 14 36 03 f4 01 14 37';
const BC_LBS = '03 26 ea 07 0c 01 14 36 03 f4 01 b7 3c'; // 155.43 lbs
const W_KG = '22 14 37 ea 07 0c 01 14 36 03'; // legacy, 70.5 kg stabilized

describe('parseBodyComposition', () => {
  it('parses a stabilized kg reading with impedance', () => {
    const m = parseBodyComposition(fromHex(BC_KG));
    expect(m).toMatchObject({
      kind: 'body-composition',
      weightKg: 70.5,
      weight: 70.5,
      unit: 'kg',
      impedance: 500,
      stabilized: true,
      weightRemoved: false,
      dateInvalid: false,
    });
    expect(m.timestamp).toEqual(new Date(2026, 11, 1, 20, 54, 3));
    expect(isCompleteMeasurement(m)).toBe(true);
  });

  it('omits impedance when the flag is not set', () => {
    const m = parseBodyComposition(fromHex(BC_NO_IMP));
    expect(m.impedance).toBeUndefined();
    expect(m.stabilized).toBe(true);
  });

  it('flags unstable and removed readings', () => {
    const unstable = parseBodyComposition(fromHex(BC_UNSTABLE));
    expect(unstable.weightKg).toBe(50);
    expect(unstable.stabilized).toBe(false);
    expect(isCompleteMeasurement(unstable)).toBe(false);

    const removed = parseBodyComposition(fromHex(BC_REMOVED));
    expect(removed.weightRemoved).toBe(true);
    expect(isCompleteMeasurement(removed)).toBe(false);
  });

  it('handles lbs', () => {
    const m = parseBodyComposition(fromHex(BC_LBS));
    expect(m.unit).toBe('lbs');
    expect(m.weight).toBe(155.43);
    expect(m.weightKg).toBeCloseTo(70.502, 3);
  });

  it('uses the last 13 bytes of longer buffers (e.g. advertisement service data)', () => {
    const m = parseBodyComposition(fromHex('1b 18 ' + BC_KG));
    expect(m.weightKg).toBe(70.5);
    expect(m.raw.length).toBe(13);
  });

  it('accepts DataView input', () => {
    const bytes = fromHex(BC_KG);
    expect(parseBodyComposition(new DataView(bytes.buffer)).weightKg).toBe(70.5);
  });

  it('rejects short packets', () => {
    expect(() => parseBodyComposition(fromHex('02 26 ea'))).toThrow(RangeError);
  });
});

describe('parseWeight (legacy Mi Smart Scale)', () => {
  it('parses a stabilized kg reading', () => {
    const m = parseWeight(fromHex(W_KG));
    expect(m).toMatchObject({ kind: 'weight', weightKg: 70.5, unit: 'kg', stabilized: true, weightRemoved: false });
    expect(m.timestamp).toEqual(new Date(2026, 11, 1, 20, 54, 3));
  });
});

describe('parseHistoryPacket', () => {
  it('splits two body-composition records in one notification', () => {
    const records = parseHistoryPacket('body-composition', fromHex(BC_KG + BC_UNSTABLE));
    expect(records.map((r) => r.weightKg)).toEqual([70.5, 50]);
  });

  it('splits two weight records in one notification', () => {
    expect(parseHistoryPacket('weight', fromHex(W_KG + W_KG))).toHaveLength(2);
  });
});

describe('hex helpers', () => {
  it('round-trips', () => {
    expect(toHex(fromHex('02:26-EA07'))).toBe('02 26 ea 07');
  });
});
