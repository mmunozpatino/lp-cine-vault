// "Fuera de casa": las reglas puras. Sin DOM ni red, así se prueban solo con Node (test/ui-remote-logic.test.js).
// El mensaje que viaja por el relevo es el del contrato (diseno-cine-vault/contrato-fuera-de-casa.md): el celular manda
// { d, n, iv, c } (c = AES-256-GCM en base64url, con la AAD `lpcv1|<casa>|<d>|q|<n>`) y la PC responde { iv, c } con la AAD
// `lpcv1|<casa>|<d>|r|<n>`. El relevo solo ve bytes cifrados. Lo que se pide es SIEMPRE una de las cinco operaciones de la
// lista blanca; cualquier otra ruta de la interfaz no sale del celular.

const RELAY_OPS = ['search', 'profiles', 'orders.list', 'orders.create', 'orders.cancel'];
const RELAY_HOUSE_ID = /^[A-Za-z0-9_-]{22}$/;
const RELAY_DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const RELAY_MAX_BODY_CHARS = 60000; // el relevo acepta hasta 64 KB
const RELAY_AAD_PREFIX = 'lpcv1';

// --- base64url ---

function b64uEncode(bytes) {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Los bytes de un texto base64url, o null si no es base64url válido (nada de "+", "/" ni "="). */
function b64uDecode(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  try {
    return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

// --- La dirección del relevo y las credenciales ---

/**
 * Valida la dirección del relevo. Solo https, sin usuario, sin puerto, sin ruta, sin IP y con un dominio de verdad (por ejemplo
 * `algo.ejemplo.workers.dev`). Devuelve { url } (el origen, sin barra final) o { error } con el motivo en español. `allowLoopback`
 * es solo para la vista previa de desarrollo, que simula el relevo en 127.0.0.1 por http.
 */
function parseRelayUrl(text, { allowLoopback = false } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) return { error: 'Pegá la dirección del relevo.' };
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return { error: 'Esa dirección no es válida.' };
  }
  if (allowLoopback && url.protocol === 'http:' && url.hostname === '127.0.0.1' && /^\d+$/.test(url.port) && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) {
    return { url: url.origin };
  }
  if (url.protocol !== 'https:') return { error: 'La dirección tiene que empezar con https://' };
  if (url.username || url.password) return { error: 'La dirección no puede llevar usuario ni contraseña.' };
  if (url.port) return { error: 'La dirección no puede llevar un puerto.' };
  if (url.pathname !== '/' || url.search || url.hash) return { error: 'Pegá solo la dirección, sin nada después del .workers.dev (ni /health).' };
  const host = url.hostname.toLowerCase();
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[');
  const labels = host.split('.');
  const validLabels = labels.length >= 2 && labels.every((label) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) && /[a-z]/.test(labels.at(-1));
  if (isIp || !validLabels || host === 'localhost') return { error: 'Tiene que ser un nombre de dominio, no una IP (por ejemplo algo.workers.dev).' };
  return { url: `https://${host}` };
}

/** Las credenciales que da la PC ({ u, h, d, k }) más el contador `n`, o null si algo no cierra. Nunca devuelve campos de más. */
function parseRemoteCredentials(value, { allowLoopback = false } = {}) {
  if (!value || typeof value !== 'object') return null;
  const relay = parseRelayUrl(value.u, { allowLoopback });
  if (relay.error || typeof value.h !== 'string' || !RELAY_HOUSE_ID.test(value.h)) return null;
  if (typeof value.d !== 'string' || !RELAY_DEVICE_ID.test(value.d)) return null;
  if (b64uDecode(value.k)?.length !== 32) return null;
  const n = value.n === undefined ? 0 : value.n;
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return { u: relay.url, h: value.h, d: value.d, k: value.k, n };
}

// --- Lo que se puede pedir por el relevo ---

/**
 * La operación del contrato que corresponde a una llamada de la interfaz, o null si no está en la lista blanca. Solo se copian
 * los campos conocidos: nada más sale del celular.
 */
function remoteCallFor(method, path, body) {
  let url;
  try {
    url = new URL(String(path), 'http://relay.invalid');
  } catch {
    return null;
  }
  const verb = String(method ?? 'GET').toUpperCase();
  const route = url.pathname;
  if (verb === 'GET' && route === '/api/search') {
    const q = url.searchParams.get('q') ?? '';
    const type = url.searchParams.get('type') ?? 'all';
    if (q.length < 1 || q.length > 100 || !['all', 'movie', 'tv'].includes(type)) return null;
    return { op: 'search', args: { q, type } };
  }
  if (verb === 'GET' && route === '/api/order-profiles') return { op: 'profiles', args: {} };
  if (verb === 'GET' && route === '/api/orders') return { op: 'orders.list', args: {} };
  if (verb === 'POST' && route === '/api/orders') {
    if (!body || typeof body !== 'object' || !['movie', 'tv'].includes(body.type) || !Number.isInteger(body.id) || typeof body.profile !== 'string') return null;
    const args = { type: body.type, id: body.id, profile: body.profile };
    if (body.seasons === 'all' || (Array.isArray(body.seasons) && body.seasons.every(Number.isInteger))) args.seasons = body.seasons;
    return { op: 'orders.create', args };
  }
  const cancel = /^\/api\/orders\/([A-Za-z0-9_-]{1,64})\/cancel$/.exec(route);
  if (verb === 'POST' && cancel) return { op: 'orders.cancel', args: { id: cancel[1] } };
  return null;
}

// --- El mensaje cifrado ---

const remoteAad = (houseId, deviceId, kind, n) => [RELAY_AAD_PREFIX, houseId, deviceId, kind, n].join('|');

async function remoteCryptoKey(creds) {
  return crypto.subtle.importKey('raw', b64uDecode(creds.k), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** Arma el cuerpo del pedido al relevo: { d, n, iv, c }. `iv` solo se pasa en los tests (12 bytes). */
async function buildRemoteRequest(creds, n, call, iv = crypto.getRandomValues(new Uint8Array(12))) {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('Contador inválido');
  if (!RELAY_OPS.includes(call?.op)) throw new Error('Operación no permitida');
  const plain = new TextEncoder().encode(JSON.stringify({ op: call.op, args: call.args ?? {} }));
  const additionalData = new TextEncoder().encode(remoteAad(creds.h, creds.d, 'q', n));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, await remoteCryptoKey(creds), plain);
  const body = { d: creds.d, n, iv: b64uEncode(iv), c: b64uEncode(new Uint8Array(sealed)) };
  if (body.c.length > RELAY_MAX_BODY_CHARS) throw new Error('El pedido es demasiado grande');
  return body;
}

/** Descifra la respuesta de la PC ({ iv, c }) y devuelve { status, body }. Tira si no es auténtica o no tiene el formato. */
async function openRemoteReply(creds, n, reply) {
  const iv = b64uDecode(reply?.iv);
  const sealed = b64uDecode(reply?.c);
  if (iv?.length !== 12 || !sealed || sealed.length < 16) throw new Error('Respuesta ilegible');
  const additionalData = new TextEncoder().encode(remoteAad(creds.h, creds.d, 'r', n));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, await remoteCryptoKey(creds), sealed);
  const content = JSON.parse(new TextDecoder().decode(plain));
  if (!Number.isInteger(content?.status) || content.status < 200 || content.status > 599 || [204, 205, 304].includes(content.status)) throw new Error('Respuesta ilegible');
  return { status: content.status, body: content.body ?? {} };
}

// --- Cuando algo falla ---

const REMOTE_MESSAGES = {
  'pc-offline': 'La PC de casa está apagada o sin internet.',
  timeout: 'La PC de casa no respondió a tiempo. Probá de nuevo en un momento.',
  'relay-down': 'No se pudo llegar al relevo. Revisá la conexión a internet del celular.',
  'too-many': 'Demasiados intentos seguidos. Esperá un minuto y probá de nuevo.',
  bad: 'La PC no pudo leer el pedido. Estando en casa, tocá "Dejar de usar fuera de casa" y volvé a activarlo.',
  'not-allowed': 'Eso no se puede hacer fuera de casa.',
};

/** El código de falla ("pc-offline", "timeout", "relay-down", "too-many", "bad") según lo que contestó el relevo. */
function remoteFailureCode(status, json) {
  const code = json?.code;
  if (code === 'pc-offline') return 'pc-offline';
  if (code === 'timeout' || status === 504) return 'timeout';
  if (status === 429) return 'too-many';
  if (code === 'bad' || status === 400 || status === 401 || status === 403) return 'bad';
  return 'relay-down';
}

const remoteMessage = (code) => REMOTE_MESSAGES[code] ?? REMOTE_MESSAGES['relay-down'];

// --- Ajustes: lo que dicen las tarjetas (usa `sourceAgo` de logic.js) ---

/** El estado de "Fuera de casa" en la PC según GET /api/remote: { chip, level, note, configured }. Desde el celular solo llegan `enabled` y `connected`. */
function remoteStatusView(info) {
  if (!info) return { chip: 'Leyendo…', level: 'neutral', note: '', configured: false };
  if (info.unavailable) return { chip: 'No disponible', level: 'neutral', note: 'Esta versión del servicio no tiene Fuera de casa.', configured: false };
  if (info.configured === false) return { chip: 'Sin configurar', level: 'neutral', note: 'Pegá la dirección del relevo para empezar.', configured: false };
  if (!info.enabled) return { chip: 'Apagado', level: 'neutral', note: 'Mientras esté apagado, la PC no se conecta a nada de afuera.', configured: true };
  if (info.connected) return { chip: 'Conectado', level: 'ok', note: '', configured: true };
  const why = typeof info.lastError === 'string' && info.lastError ? ` ${info.lastError}` : '';
  return { chip: 'Sin conexión', level: 'warn', note: `La PC todavía no se conectó con el relevo.${why}`, configured: true };
}

/** Un celular de la lista de la PC. */
function remoteDeviceRow(device, now = Date.now()) {
  const ago = sourceAgo(device.lastSeenAt, now);
  return { key: device.id, name: device.name, seen: ago ? `Última vez: ${ago}` : 'Todavía no se usó' };
}

/** Qué ofrece Ajustes en el celular: activar o dejar de usar Fuera de casa. `info` es lo que la PC dice ({ enabled, connected }). */
function remoteMobileView(info, activated, { away = false } = {}) {
  if (activated) {
    return {
      text: away
        ? 'Estás usando la PC de casa por internet. Se puede pedir y ver los pedidos; lo demás espera a que vuelvas a casa.'
        : 'Activado en este celular. Si no encontrás la PC en el wifi, se puede pedir y ver los pedidos por internet.',
      action: 'stop',
      canUse: true,
      reason: '',
    };
  }
  const ready = Boolean(info?.enabled) && !info?.unavailable;
  return {
    text: 'Para usarlo, el celular tiene que estar en casa y con la sesión iniciada.',
    action: 'use',
    canUse: ready,
    reason: ready ? '' : info?.unavailable ? 'Esta versión del servicio no tiene Fuera de casa.' : 'Primero hay que prenderlo en la app de la PC: Ajustes → Fuera de casa.',
  };
}

/** Los pasos para publicar el relevo propio (los mismos que el README de remote/). */
const REMOTE_PUBLISH_STEPS = [
  'Creá una cuenta gratuita en Cloudflare (cloudflare.com) y tené Node instalado en la PC.',
  'Bajá el repo de LP Cine Vault 2.0 desde GitHub y abrí una terminal dentro de su carpeta remote.',
  'Corré: npx wrangler login (se abre el navegador para que entres a tu cuenta).',
  'Corré: npx wrangler deploy. Al terminar muestra la dirección del relevo, algo como https://lp-cine-vault-2-remoto.tu-cuenta.workers.dev.',
  'Pegá esa dirección acá arriba y tocá "Probar y guardar".',
  'Pasales la misma dirección a tus amigos: cada uno la pega en la app de su PC. Cada uno usa su propio servidor; solo comparten el relevo (hasta 5 casas).',
];
const REMOTE_PUBLISH_COMMANDS = ['npx wrangler login', 'npx wrangler deploy'];
