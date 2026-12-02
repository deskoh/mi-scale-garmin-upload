/**
 * Xiaomi Body Composition Scale S400 support.
 *
 * The S400 has no usable GATT protocol. It broadcasts measurements as encrypted
 * MiBeacon v5 advertisements (service data UUID 0xFE95), AES-CCM with:
 *   key   = 16-byte bind key (from Xiaomi cloud, e.g. via Xiaomi-cloud-tokens-extractor)
 *   nonce = reversed MAC(6) || productId+counter(3) || extCounter(3)
 *   aad   = 0x11, tag = 4 bytes
 * Layout follows lswiderski/MiScaleBodyComposition S400Scale.
 */
import { aesCcmDecrypt } from './ccm';
import { fromHex, type ScaleMeasurement } from './parse';

export interface S400Keys {
  /** Scale MAC address, e.g. "84:46:93:64:A5:E6". */
  mac: string;
  /** 32-hex-character bind key. */
  bindKey: string;
}

export interface MiBeaconHeader {
  frameControl: number;
  version: number;
  encrypted: boolean;
  productId: number;
  frameCounter: number;
  /** MAC carried in the frame (unencrypted frames with the MAC flag set). */
  mac?: string;
}

const MIBEACON_UUID_PREFIX = [0x95, 0xfe];

/** Strip the optional "95 FE" service UUID prefix some sources include. */
export function stripMiBeaconPrefix(data: Uint8Array): Uint8Array {
  return data.length > 5 && data[0] === MIBEACON_UUID_PREFIX[0] && data[1] === MIBEACON_UUID_PREFIX[1]
    ? data.subarray(2)
    : data;
}

export function parseMac(mac: string): Uint8Array {
  const bytes = fromHex(mac);
  if (bytes.length !== 6) throw new Error('MAC address must be 6 bytes, e.g. 84:46:93:64:A5:E6');
  return bytes;
}

export function formatMac(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
}

export function parseBindKey(key: string): Uint8Array {
  const bytes = fromHex(key);
  if (bytes.length !== 16) throw new Error('Bind key must be 32 hex characters');
  return bytes;
}

export function parseMiBeaconHeader(input: Uint8Array): MiBeaconHeader {
  const d = stripMiBeaconPrefix(input);
  if (d.length < 5) throw new RangeError('MiBeacon frame too short');
  const frameControl = d[0]! | (d[1]! << 8);
  const encrypted = (frameControl & 0x08) !== 0;
  const hasMac = (frameControl & 0x10) !== 0;
  const header: MiBeaconHeader = {
    frameControl,
    version: frameControl >> 12,
    encrypted,
    productId: d[2]! | (d[3]! << 8),
    frameCounter: d[4]!,
  };
  if (hasMac && d.length >= 11) header.mac = formatMac(d.slice(5, 11).reverse());
  return header;
}

/** Decrypt an encrypted MiBeacon v5 frame (without MAC/capability fields, as sent by the S400). */
export async function decryptMiBeacon(input: Uint8Array, keys: S400Keys): Promise<Uint8Array> {
  const d = stripMiBeaconPrefix(input);
  const header = parseMiBeaconHeader(d);
  if (!header.encrypted) throw new Error('MiBeacon frame is not encrypted');
  if (d.length < 5 + 7 + 1) throw new RangeError('Encrypted MiBeacon frame too short');
  const mac = parseMac(keys.mac);
  const key = parseBindKey(keys.bindKey);
  const extCounter = d.subarray(d.length - 7, d.length - 4);
  const nonce = new Uint8Array([...mac.slice().reverse(), ...d.subarray(2, 5), ...extCounter]);
  const tag = d.subarray(d.length - 4);
  const ciphertext = d.subarray(5, d.length - 7);
  return aesCcmDecrypt(key, nonce, ciphertext, tag, Uint8Array.of(0x11));
}

export interface S400Reading {
  /** kg, undefined if the packet carries no weight. */
  weightKg?: number;
  /** ohm (one decimal). */
  impedance?: number;
  /** Low-frequency impedance (packets without weight). */
  impedanceLow?: number;
  heartRate?: number;
}

/** Decode the decrypted S400 object payload. */
export function parseS400Payload(plain: Uint8Array): S400Reading {
  if (plain.length < 8) throw new RangeError('S400 payload too short');
  const value = (plain[4]! | (plain[5]! << 8) | (plain[6]! << 16) | (plain[7]! << 24)) >>> 0;
  const mass = value & 0x7ff;
  const hr = (value >>> 11) & 0x7f;
  const imp = value >>> 18;
  const out: S400Reading = {};
  if (mass) out.weightKg = mass / 10;
  if (hr > 0 && hr < 127) out.heartRate = hr + 50;
  if (imp) {
    if (mass) out.impedance = imp / 10;
    else out.impedanceLow = Math.floor(imp / 10);
  }
  return out;
}

/**
 * Decrypt and parse an S400 advertisement. Returns undefined for frames without weight
 * (e.g. MAC-announcement frames or impedance-only frames).
 */
export async function parseS400(input: Uint8Array, keys: S400Keys): Promise<(ScaleMeasurement & S400Reading) | undefined> {
  const d = stripMiBeaconPrefix(input);
  if (!parseMiBeaconHeader(d).encrypted) return undefined;
  const reading = parseS400Payload(await decryptMiBeacon(d, keys));
  if (reading.weightKg === undefined) return undefined;
  return {
    ...reading,
    kind: 's400',
    weightKg: reading.weightKg,
    weight: reading.weightKg,
    unit: 'kg',
    stabilized: true,
    weightRemoved: false,
    dateInvalid: false,
    raw: d.slice(),
  };
}
