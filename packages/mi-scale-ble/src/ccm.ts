/**
 * AES-CCM decryption (RFC 3610) built on WebCrypto, which only offers AES-CTR / AES-CBC.
 * - Keystream (S0, S1, ...) comes from AES-CTR starting at counter block A0.
 * - The CBC-MAC comes from AES-CBC with a zero IV (last block before PKCS#7 padding).
 */

const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('WebCrypto (crypto.subtle) is not available; a secure context is required.');
  return s;
};

const BLOCK = 16;

function padToBlock(data: Uint8Array): Uint8Array {
  const len = Math.ceil(data.length / BLOCK) * BLOCK;
  const out = new Uint8Array(len);
  out.set(data);
  return out;
}

export class CcmAuthError extends Error {
  constructor() {
    super('AES-CCM authentication failed (wrong bind key or MAC address?)');
    this.name = 'CcmAuthError';
  }
}

export async function aesCcmDecrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  tag: Uint8Array,
  aad: Uint8Array = new Uint8Array(),
): Promise<Uint8Array> {
  const L = 15 - nonce.length; // length-field size in bytes
  if (L < 2 || L > 8) throw new RangeError('Nonce must be 7..13 bytes');
  const M = tag.length;
  if (M < 4 || M > 16 || M % 2) throw new RangeError('Tag must be 4..16 bytes, even');
  if (aad.length >= 0xff00) throw new RangeError('AAD too long');

  const s = subtle();
  const ctrKey = await s.importKey('raw', key as BufferSource, 'AES-CTR', false, ['encrypt']);
  const cbcKey = await s.importKey('raw', key as BufferSource, 'AES-CBC', false, ['encrypt']);

  // Counter block A0 = flags(L-1) || nonce || counter(0)
  const a0 = new Uint8Array(BLOCK);
  a0[0] = L - 1;
  a0.set(nonce, 1);
  const keystream = new Uint8Array(
    await s.encrypt({ name: 'AES-CTR', counter: a0, length: L * 8 }, ctrKey, new Uint8Array(BLOCK + ciphertext.length)),
  );
  const s0 = keystream.subarray(0, BLOCK);
  const plaintext = ciphertext.map((b, i) => b ^ keystream[BLOCK + i]!);

  // B0 = flags || nonce || len(P)
  const b0 = new Uint8Array(BLOCK);
  b0[0] = (aad.length ? 0x40 : 0) | (((M - 2) / 2) << 3) | (L - 1);
  b0.set(nonce, 1);
  for (let i = 0, n = plaintext.length; i < L; i++, n = Math.floor(n / 256)) b0[15 - i] = n & 0xff;

  const aadBlock = aad.length ? padToBlock(Uint8Array.of(aad.length >> 8, aad.length & 0xff, ...aad)) : new Uint8Array();
  const macInput = new Uint8Array(BLOCK + aadBlock.length + padToBlock(plaintext).length);
  macInput.set(b0);
  macInput.set(aadBlock, BLOCK);
  macInput.set(plaintext, BLOCK + aadBlock.length);
  const cbc = new Uint8Array(await s.encrypt({ name: 'AES-CBC', iv: new Uint8Array(BLOCK) }, cbcKey, macInput));
  const mac = cbc.subarray(macInput.length - BLOCK, macInput.length); // skip trailing PKCS#7 block

  let diff = 0;
  for (let i = 0; i < M; i++) diff |= (mac[i]! ^ s0[i]!) ^ tag[i]!;
  if (diff !== 0) throw new CcmAuthError();
  return plaintext;
}
