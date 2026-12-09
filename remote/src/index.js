// Relay of "Fuera de casa" of LP Cine Vault 2.0 (Cloudflare Worker). The contract is diseno-cine-vault/contrato-fuera-de-casa.md.
//
//   GET  /health            -> { ok: true, v: 1 }
//   GET  /h/<houseId>/pc    -> WebSocket of the PC of that house (the first message is { t: 'hello', proof })
//   POST /h/<houseId>/r     -> a phone's encrypted envelope { d, n, iv, c } (up to 64 KB); the answer is { iv, c }
//
// The Worker only routes: every house lives in its own Durable Object (Relay) and the list of houses in another (Registry).
import { HOUSE_ID, MAX_BODY_BYTES, PROTOCOL_VERSION, json, noContent, readCapped } from './common.js';
import { Registry } from './registry.js';
import { Relay } from './relay.js';

export { Registry, Relay };

const ROUTE = /^\/h\/([^/]+)\/(pc|r)$/;

export async function route(request, env) {
  const { pathname } = new URL(request.url);
  if (request.method === 'OPTIONS') return noContent();
  if (pathname === '/health') return request.method === 'GET' ? json(200, { ok: true, v: PROTOCOL_VERSION }) : json(405, { code: 'method' }, { allow: 'GET' });

  const match = ROUTE.exec(pathname);
  if (!match || !HOUSE_ID.test(match[1])) return json(404, { code: 'not-found' });
  const [, houseId, kind] = match;
  if (kind === 'pc' && request.method !== 'GET') return json(405, { code: 'method' }, { allow: 'GET' });
  if (kind === 'r' && request.method !== 'POST') return json(405, { code: 'method' }, { allow: 'POST' });

  const headers = new Headers();
  // Only what the Relay needs. Whatever the client sent as "x-lpcv-*" is dropped here: these are set by the Worker alone.
  headers.set('x-lpcv-house', houseId);
  headers.set('x-lpcv-ip', request.headers.get('cf-connecting-ip') ?? 'unknown');
  const stub = env.RELAY.get(env.RELAY.idFromName(houseId));

  if (kind === 'pc') {
    const upgrade = request.headers.get('upgrade');
    if (upgrade) headers.set('upgrade', upgrade);
    return stub.fetch(`https://relay.invalid/pc`, { method: 'GET', headers });
  }
  const body = await readCapped(request, MAX_BODY_BYTES);
  if (body === null) return json(413, { code: 'too-big' });
  return stub.fetch('https://relay.invalid/r', { method: 'POST', headers, body });
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch {
      return json(500, { code: 'error' });
    }
  },
};
