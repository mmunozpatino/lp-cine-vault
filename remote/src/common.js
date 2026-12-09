// Shared bits of the relay: the answers, the limits and the ids. No dependencies: only what Workers and Node 22 both have.

export const PROTOCOL_VERSION = 1;
export const HOUSE_ID = /^[A-Za-z0-9_-]{22}$/;
/** The proof of the PC is its key (32 bytes) in base64url. */
export const PROOF = /^[A-Za-z0-9_-]{43}$/;
export const MAX_BODY_BYTES = 64 * 1024;
/** What the PC may send back in one WebSocket message (a list of orders with posters is far below this). */
export const MAX_SOCKET_MESSAGE = 512 * 1024;
export const MAX_PENDING = 20;
export const REQUEST_TIMEOUT_MS = 25_000;
export const RATE_LIMIT = { perMinute: 60, windowMs: 60_000 };
export const DEFAULT_MAX_HOUSES = 5;

const BASE = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' };

/** A JSON answer: never cached, open CORS (there are no cookies and nothing readable travels here). */
export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE, ...headers } });
}

export function noContent() {
  return new Response(null, {
    status: 204,
    headers: {
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type',
      'access-control-max-age': '600',
    },
  });
}

/** MAX_HOUSES from the Wrangler vars: a whole number from 1 to 100, 5 when missing or wrong. */
export function maxHouses(env) {
  const value = Number(env?.MAX_HOUSES);
  return Number.isInteger(value) && value >= 1 && value <= 100 ? value : DEFAULT_MAX_HOUSES;
}

export function toBase64Url(bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** sha256 of a text, in base64url. */
export async function sha256Url(text) {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

/** Same-length comparison that does not stop at the first difference. */
export function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomId() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(9)));
}

/**
 * The body of a request as text, or null if it is larger than `max` bytes. It never reads more than max + one chunk, so a huge body
 * is not held in memory.
 */
export async function readCapped(request, max = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * The envelope a phone sends: { d, n, iv, c } and nothing else matters. It is only checked for shape: Cloudflare cannot read what
 * is inside (c is the encrypted message). Returns the clean envelope or null.
 */
export function parseEnvelope(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { d, n, iv, c } = value;
  if (typeof d !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(d)) return null;
  if (!Number.isSafeInteger(n) || n < 1) return null;
  if (typeof iv !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(iv)) return null;
  if (typeof c !== 'string' || !/^[A-Za-z0-9_-]{22,}$/.test(c) || c.length > MAX_BODY_BYTES) return null;
  return { d, n, iv, c };
}
