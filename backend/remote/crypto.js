// "Fuera de casa": the end-to-end encryption between a phone and this PC. AES-256-GCM with node:crypto; the relay (Cloudflare) only
// carries bytes it cannot read. Contract: diseno-cine-vault/contrato-fuera-de-casa.md.
//
//   request  AAD = lpcv1|<houseId>|<d>|q|<n>     content { op, args }
//   response AAD = lpcv1|<houseId>|<d>|r|<n>     content { status, body }
//
// `iv` is 12 random bytes and `c` is ciphertext + 16-byte tag, both in base64url (no padding), the way WebCrypto produces them.
// Anything that does not decrypt answers `null`, with no detail: a caller must not learn why (wrong key, other house, other device,
// changed byte, wrong counter or a bad shape all look the same).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const URL_SAFE = /^[A-Za-z0-9_-]+$/;
/** The biggest plaintext this PC sends back (the relay carries 64 KB up and 512 KB down). */
export const MAX_PLAIN_RESPONSE = 300 * 1024;

export const toUrl = (buffer) => Buffer.from(buffer).toString('base64url');

/** The bytes of a base64url text, or null if it is not exactly that (Buffer alone would accept almost anything). */
export function fromUrl(text, { bytes = null, min = 0, max = Infinity } = {}) {
  if (typeof text !== 'string' || !text || text.length > 1_000_000 || !URL_SAFE.test(text)) return null;
  const buffer = Buffer.from(text, 'base64url');
  if (buffer.toString('base64url') !== text) return null;
  if (bytes !== null && buffer.length !== bytes) return null;
  return buffer.length >= min && buffer.length <= max ? buffer : null;
}

/** A new random key (32 bytes) in base64url. */
export const newKey = () => toUrl(randomBytes(KEY_BYTES));
/** A new random id (16 bytes, 22 letters) in base64url, for houses and devices. */
export const newId = () => toUrl(randomBytes(16));

export const HOUSE_ID = /^[A-Za-z0-9_-]{22}$/;
export const KEY = /^[A-Za-z0-9_-]{43}$/;

/** The associated data. `direction` is "q" (phone to PC) or "r" (PC to phone); `n` the counter of the request. */
export function aad(houseId, device, direction, n) {
  return Buffer.from(`lpcv1|${houseId}|${device}|${direction}|${n}`, 'utf8');
}

/** Decrypts { iv, c } with the device key and that exact AAD. Returns the parsed content, or null for anything wrong. */
export function open({ key, houseId, device, direction, n, iv, c }) {
  try {
    const keyBytes = fromUrl(key, { bytes: KEY_BYTES });
    const ivBytes = fromUrl(iv, { bytes: IV_BYTES });
    const all = fromUrl(c, { min: TAG_BYTES + 2, max: 2 * MAX_PLAIN_RESPONSE });
    if (!keyBytes || !ivBytes || !all || !Number.isSafeInteger(n) || n < 1) return null;
    const decipher = createDecipheriv('aes-256-gcm', keyBytes, ivBytes, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(houseId, device, direction, n));
    decipher.setAuthTag(all.subarray(all.length - TAG_BYTES));
    const plain = Buffer.concat([decipher.update(all.subarray(0, all.length - TAG_BYTES)), decipher.final()]);
    if (plain.length > MAX_PLAIN_RESPONSE) return null;
    const value = JSON.parse(plain.toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Encrypts a value with a fresh random iv. Returns { iv, c } or null if the value is too big. */
export function seal({ key, houseId, device, direction, n, value }) {
  const keyBytes = fromUrl(key, { bytes: KEY_BYTES });
  if (!keyBytes) return null;
  const plain = Buffer.from(JSON.stringify(value), 'utf8');
  if (plain.length > MAX_PLAIN_RESPONSE) return null;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyBytes, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(houseId, device, direction, n));
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { iv: toUrl(iv), c: toUrl(body) };
}
