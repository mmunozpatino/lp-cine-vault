// Protocolo de emparejamiento y búsqueda de la PC. Sin DOM, para poder probarlo solo con Node. El mismo protocolo del
// lado de la PC está en backend/server.js.


/** Acepta la IP como se la escriba o se la pegue: con http://, con el puerto o con espacios. */
const normalizeHost = (text) =>
  String(text ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/:\d+$/, '');

const normalizeCode = (text) => String(text).toUpperCase().replace(/[^A-Z0-9]/g, '');

function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(key, message) {
  const encoder = new TextEncoder();
  const imported = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', imported, encoder.encode(message));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function xorHex(a, b) {
  const bytes = (hex) => hex.match(/../g).map((pair) => parseInt(pair, 16));
  const right = bytes(b);
  return bytes(a).map((byte, index) => (byte ^ right[index]).toString(16).padStart(2, '0')).join('');
}

function ipv4Parts(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host ?? '');
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every((part) => part <= 255) ? parts : null;
}

function isPrivateLan(host) {
  const parts = ipv4Parts(host);
  if (!parts) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isTailscaleHost(host) {
  const parts = ipv4Parts(host);
  return Boolean(parts) && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

/** El HTTP solo se usa hacia esta PC, direcciones privadas y Tailscale. */
const isAllowedPcHost = (host) => host === '127.0.0.1' || isPrivateLan(host) || isTailscaleHost(host);

/** Solo redes privadas: nunca se recorre una red de Tailscale ni una pública. */
function subnetOf(ip) {
  return isPrivateLan(ip) ? ip.split('.').slice(0, 3).join('.') : null;
}

function subnetHosts(subnet) {
  return Array.from({ length: 254 }, (_, index) => subnet + '.' + (index + 1));
}

/** Prueba de a pocos y frena en el primero que dé algo: nunca más de concurrency a la vez. */
async function findFirst(hosts, test, concurrency) {
  const pending = [...hosts];
  let found = null;
  const worker = async () => {
    while (pending.length && !found) {
      const host = pending.shift();
      const value = await test(host);
      if (value && !found) found = { host, value };
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return found;
}

/**
 * Prueba todas, de a pocas, y avisa de cada una que dé algo apenas la encuentra (`onFound({ host, value })`). Devuelve las
 * encontradas. `isCancelled` corta la búsqueda, por ejemplo si se cerró la pantalla.
 */
async function findAll(hosts, test, concurrency, onFound = () => {}, isCancelled = () => false) {
  const pending = [...hosts];
  const found = [];
  const worker = async () => {
    while (pending.length && !isCancelled()) {
      const host = pending.shift();
      const value = await test(host);
      if (value && !isCancelled()) {
        const item = { host, value };
        found.push(item);
        onFound(item);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return found;
}

// Enlace que lleva el QR. La cámara del celular lo abre en la app; también lo lee "Escanear QR".
const PAIR_LINK_PREFIX = 'lpcinevault2://emparejar';

function pairLink(code, host) {
  const params = new URLSearchParams({ codigo: code });
  if (host) params.set('pc', host);
  return PAIR_LINK_PREFIX + '?' + params;
}

/** Lee el enlace del QR. Null si no es nuestro; una dirección que no sea privada ni de Tailscale se ignora. */
function parsePairLink(text) {
  if (typeof text !== 'string' || !text.startsWith(PAIR_LINK_PREFIX + '?')) return null;
  const params = new URLSearchParams(text.slice(PAIR_LINK_PREFIX.length + 1));
  const code = params.get('codigo') ?? '';
  if (normalizeCode(code).length !== 12) return null;
  const host = normalizeHost(params.get('pc') ?? '');
  return { code, host: host && isAllowedPcHost(host) ? host : '' };
}
