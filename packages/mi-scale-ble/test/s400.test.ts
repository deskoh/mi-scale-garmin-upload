import { describe, expect, it } from 'vitest';
import { CcmAuthError, fromHex, parseMiBeaconHeader, parseS400, parseS400Payload } from '../src';

// Test vectors from lswiderski/MiScaleBodyComposition tests/S400Test.cs
const keys = { mac: '84:46:93:64:A5:E6', bindKey: '58305740b64e4b425e518aa1f4e51339' };

describe('S400', () => {
  it('decrypts a 24-byte frame (74.2 kg)', async () => {
    const m = await parseS400(fromHex('4859d53b2d3314943c58b133638c7457a4000000c3e670dc'), keys);
    expect(m?.weightKg).toBe(74.2);
    expect(m?.kind).toBe('s400');
  });

  it('decrypts a 26-byte frame with the 95FE prefix (73.2 kg)', async () => {
    const m = await parseS400(fromHex('95FE4859D53B3BDE6BC8D05B51C0CDFD9021C9000000925C5039'), keys);
    expect(m?.weightKg).toBe(73.2);
  });

  it('decrypts another frame (73.3 kg)', async () => {
    const bytes = Uint8Array.from([149, 254, 72, 89, 213, 59, 77, 111, 53, 156, 229, 111, 31, 126, 126, 10, 221, 220, 38, 0, 0, 0, 12, 19, 211, 196]);
    const m = await parseS400(bytes, keys);
    expect(m?.weightKg).toBe(73.3);
  });

  it('decodes weight / heart rate / impedance bit fields', () => {
    const value = 733 | (20 << 11) | (4567 << 18);
    const plain = new Uint8Array(12);
    new DataView(plain.buffer).setUint32(4, value >>> 0, true);
    expect(parseS400Payload(plain)).toEqual({ weightKg: 73.3, heartRate: 70, impedance: 456.7 });
    const lowOnly = new Uint8Array(12);
    new DataView(lowOnly.buffer).setUint32(4, (4567 << 18) >>> 0, true);
    expect(parseS400Payload(lowOnly)).toEqual({ impedanceLow: 456 });
  });

  it('decodes weight-only frames without impedance', async () => {
    const bytes = Uint8Array.from([149, 254, 72, 89, 213, 59, 99, 187, 88, 121, 80, 225, 4, 44, 172, 28, 95, 24, 246, 0, 0, 0, 219, 233, 112, 52]);
    const m = await parseS400(bytes, keys);
    expect(m?.weightKg).toBeGreaterThan(0);
    expect(m?.impedance).toBeUndefined();
  });

  it('returns undefined for frames without weight', async () => {
    expect(await parseS400(fromHex('4859d53b2e724a8c783dc8a392c10db411000000a8a7bad5'), keys)).toBeUndefined();
  });

  it('extracts the MAC from the unencrypted announcement frame', async () => {
    const header = parseMiBeaconHeader(fromHex('10 59 d5 3b 06 e6 a5 64 93 46 84'));
    expect(header).toMatchObject({ encrypted: false, mac: '84:46:93:64:A5:E6', version: 5 });
    expect(await parseS400(fromHex('10 59 d5 3b 06 e6 a5 64 93 46 84'), keys)).toBeUndefined();
  });

  it('rejects a wrong bind key', async () => {
    await expect(
      parseS400(fromHex('4859d53b2d3314943c58b133638c7457a4000000c3e670dc'), { ...keys, bindKey: '00'.repeat(16) }),
    ).rejects.toBeInstanceOf(CcmAuthError);
  });

  it('rejects a wrong MAC', async () => {
    await expect(
      parseS400(fromHex('4859d53b2d3314943c58b133638c7457a4000000c3e670dc'), { ...keys, mac: '00:11:22:33:44:55' }),
    ).rejects.toBeInstanceOf(CcmAuthError);
  });
});
