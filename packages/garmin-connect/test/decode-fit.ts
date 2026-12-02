import { Decoder, Stream } from '@garmin/fitsdk';
import { expect } from 'vitest';

/** Decode with Garmin's SDK, asserting the file is valid FIT with a correct CRC. */
export function decode(bytes: Uint8Array) {
  const decoder = new Decoder(Stream.fromByteArray(Array.from(bytes)));
  expect(decoder.isFIT()).toBe(true);
  expect(decoder.checkIntegrity()).toBe(true);
  const { messages, errors } = decoder.read({ convertDateTimesToDates: true });
  expect(errors).toEqual([]);
  return messages;
}
