// Vista previa de desarrollo de la interfaz: `npm run preview`. Sirve la carpeta ui/ y un servicio SIMULADO con datos inventados,
// solo en 127.0.0.1 (puerto 8899). No toca ningún programa, ninguna carpeta del usuario ni internet; frenar o prender solo cambia
// datos en memoria. Se abre con http://127.0.0.1:8899/?scenario=ok|problem|down|stopped|firstrun|searchdown|sourcesdown|nosources|care|remote|remote-off|remote-down|pair|pairrequest y, para ver la versión del
// celular, con &mobile=1. Abrir el index con ?scenario reinicia el escenario. No viaja en la app (la carpeta scripts/ queda fuera).

import { createCipheriv, createDecipheriv, createECDH, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeOrders } from '../backend/orders-merge.js';
import { commitOf, createPairRequests } from '../backend/pair-requests.js';
import { FAKE_SCENARIOS, runFakeEngine } from './fake-engine.mjs';

const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const HOST = '127.0.0.1';
const PORT = Number(process.env.PREVIEW_PORT ?? 8899);
const DEMO_PASSWORD = 'demo1234';
const SCENARIOS = ['ok', 'problem', 'down', 'stopped', 'firstrun', 'searchdown', 'sourcesdown', 'nosources', 'care', 'remote', 'remote-off', 'remote-down', 'pair', 'pairrequest'];
const CARE_IDS = ['jellyfin', 'radarr', 'sonarr', 'prowlarr', 'qbittorrent', 'bazarr'];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const daysAgo = (days) => minutesAgo(days * 1440);

// --- Datos inventados ---

const CONTROL = { kind: 'program', bulk: true };
const basePart = (id, name, port, extra = {}) => ({ id, name, state: 'ok', port, startedAt: daysAgo(3), version: null, detail: null, issues: [], control: CONTROL, ...extra });

function freshParts() {
  return [
    basePart('jellyfin', 'Jellyfin', 8096),
    basePart('radarr', 'Radarr', 7878, { update: { current: '5.0.0.1', latest: '5.1.0.2', major: false, canInstall: true, reason: null } }),
    basePart('sonarr', 'Sonarr', 8989),
    basePart('prowlarr', 'Prowlarr', 9696),
    basePart('qbittorrent', 'qBittorrent', 8080),
    basePart('bazarr', 'Bazarr', 6767),
    basePart('seerr', 'Seerr', 5055),
    basePart('bot', 'Bot de Telegram', null, { startedAt: minutesAgo(95) }),
    basePart('tailscale', 'Tailscale', null, { control: { kind: 'connection' } }),
  ];
}

const DOWNLOADS = [
  { id: 'd1', title: 'Película de ejemplo', subtitle: null, mediaType: 'movie', quality: '1080p', status: 'downloading', progress: 0.62, timeLeft: '00:25:10', tmdbId: 101 },
  { id: 'd2', title: 'Serie de ejemplo', subtitle: 'T1E3', mediaType: 'tv', quality: '1080p', status: 'downloading', progress: 0.18, timeLeft: '01:10:00', tmdbId: 102 },
  { id: 'd4', title: 'Película con problema', subtitle: null, mediaType: 'movie', quality: '1080p', status: 'failed', progress: 0.4, timeLeft: null, tmdbId: 104, problems: ['La descarga se cortó (simulado)'] },
  { id: 'd3', title: 'Otra película de ejemplo', subtitle: null, mediaType: 'movie', quality: '1080p', status: 'queued', progress: 0, timeLeft: null, tmdbId: 103 },
];
const REQUESTS = [
  { id: 'r1', title: 'Película en espera', year: 2024, kind: 'movie', status: 'waiting', origin: 'telegram', createdAt: minutesAgo(40) },
  { id: 'r2', title: 'Serie en espera', year: null, kind: 'tv', status: 'approved', origin: 'seerr', createdAt: daysAgo(1), seasons: [2] },
];
const LIBRARY = {
  generatedAt: minutesAgo(1),
  recent: [
    { key: 'm1', title: 'Película reciente', year: 2023, kind: 'movie', arrivedAt: minutesAgo(30), quality: '1080p', deletable: true, deleteId: 'm1' },
    { key: 'm2', title: 'Serie reciente', year: 2022, kind: 'tv', seasons: [1], arrivedAt: daysAgo(1), quality: '1080p' },
    { key: 'm3', title: 'Película de la semana', year: 2021, kind: 'movie', arrivedAt: daysAgo(4), quality: '1080p' },
  ],
  items: [
    { key: 'm1', title: 'Película reciente', year: 2023, kind: 'movie' },
    { key: 'm2', title: 'Serie reciente', year: 2022, kind: 'tv' },
    { key: 'm3', title: 'Película de la semana', year: 2021, kind: 'movie' },
    { key: 'm4', title: 'Clásico de ejemplo', year: 1990, kind: 'movie' },
  ],
  errors: [],
};
const SERVER_INFO = {
  profiles: { movies: [{ name: '1080 and up', usedByDefault: true }, { name: '1080 Latino', usedByDefault: false, minFormatScore: 1000 }], series: [{ name: '1080 and up', usedByDefault: true }] },
  caps: { movieGb: 15, episodeGb: 4 },
  folders: { movies: ['X:\\Peliculas'], series: ['X:\\Series'], downloads: 'X:\\Descargas' },
  subtitles: [{ name: 'Español latino', languages: ['es'] }],
  errors: [],
};

// --- Pedir (simulado) ---
// Búsqueda de ejemplo. Pedir la 102 queda en espera ("Radarr apagado"), la 103 la rechaza Radarr, el resto sale bien.
const SEARCH_MOVIES = [
  { type: 'movie', id: 901, title: 'La Isla Falsa', year: 2020, overview: 'Una historia inventada para probar la pantalla.', runtime: 110, seasons: [], poster: null, status: 'available' },
  { type: 'movie', id: 902, title: 'Isla del Norte', year: 2019, overview: 'Al pedirla, Radarr está apagado y queda en espera.', runtime: 95, seasons: [], poster: null, status: 'available' },
  { type: 'movie', id: 903, title: 'Isla Rechazada', year: 2018, overview: 'Al pedirla, Radarr la rechaza.', runtime: 101, seasons: [], poster: null, status: 'available' },
  { type: 'movie', id: 904, title: 'Isla en la Biblioteca', year: 2010, overview: 'Ya está en Jellyfin.', runtime: 100, seasons: [], poster: null, status: 'library' },
  { type: 'movie', id: 905, title: 'Isla Pendiente', year: 2024, overview: 'Ya la pidieron y todavía no aparece.', runtime: 130, seasons: [], poster: null, status: 'ordered', orderedDetail: 'pendiente' },
];
const SEARCH_SERIES = [
  { type: 'tv', id: 951, title: 'Serie Isla', year: 2021, overview: 'Una serie inventada con tres temporadas.', runtime: 45, seasons: [{ number: 1, episodes: 10 }, { number: 2, episodes: 8 }, { number: 3, episodes: null }], poster: null, status: 'available' },
  { type: 'tv', id: 952, title: 'Serie Isla Completa', year: 2015, overview: 'Está en Jellyfin, pero le falta la temporada 3.', runtime: 40, seasons: [{ number: 1, episodes: 10 }, { number: 2, episodes: 10 }, { number: 3, episodes: 6 }], poster: null, status: 'library', missingSeasons: [3] },
];
const STATUS_TEXT = { available: 'Disponible para pedir', library: 'Ya está en Jellyfin' };
const PROFILE_LIST = [
  { key: '1080-latino', name: '1080 Latino', hint: 'Doblada al español latino' },
  { key: '1080-subs', name: '1080 Subtitulado', hint: 'Idioma original con subtítulos en español' },
  { key: '1080-any', name: '1080 Cualquiera', hint: 'Lo primero que aparezca' },
];
let orderSeq = 0;
let searchedAgainAt = 0;

function searchBody(q, type) {
  const radarr = state.parts.find((part) => part.id === 'radarr').state !== 'down';
  const sonarr = state.parts.find((part) => part.id === 'sonarr').state !== 'down';
  const term = String(q ?? '').trim().toLowerCase();
  if (term.length < 2 || term.length > 100) return [400, { error: 'Escribí entre 2 y 100 letras para buscar.', code: 'bad-query' }];
  const warnings = [];
  const wanted = (kind) => type === 'all' || type === kind;
  const warn = (source, name) => warnings.push({ source, code: 'down', message: `${name} está apagado o no responde.` });
  const list = [];
  const sources = [['movie', radarr, 'radarr', 'Radarr', SEARCH_MOVIES], ['tv', sonarr, 'sonarr', 'Sonarr', SEARCH_SERIES]];
  for (const [kind, up, source, name, items] of sources) {
    if (!wanted(kind)) continue;
    if (!up) warn(source, name);
    else list.push(items.filter((item) => item.title.toLowerCase().includes(term)));
  }
  if (warnings.length && warnings.length === sources.filter(([kind]) => wanted(kind)).length) return [502, { error: warnings.map((w) => w.message).join(' '), code: 'unavailable', warnings, results: [] }];
  const results = [];
  for (let index = 0; list.some((items) => index < items.length); index += 1) for (const items of list) if (index < items.length) results.push(items[index]);
  const local = (item) => state.orders.find((order) => order.type === item.type && (order.tmdbId ?? order.tvdbId) === item.id && order.state !== 'failed');
  return [200, { q: term, type, warnings, results: results.map((item) => {
    const ordered = item.status === 'ordered' || (local(item) && item.status === 'available');
    const status = ordered && !item.missingSeasons ? 'ordered' : item.status;
    return { ...item, status, statusText: status === 'ordered' ? `Ya pedida: ${item.orderedDetail ?? 'pendiente'}` : STATUS_TEXT[status] };
  }) }];
}

function handleOrderPost(pathname, body) {
  if (pathname === '/api/orders') {
    const item = [...SEARCH_MOVIES, ...SEARCH_SERIES].find((entry) => entry.type === body.type && entry.id === body.id);
    if (!item) return [404, { error: 'No se encontró ese título.' }];
    const profile = PROFILE_LIST.find((entry) => entry.key === body.profile);
    if (!profile) return [400, { error: 'Elegí cómo la querés.' }];
    const same = state.orders.find((order) => order.type === item.type && order.tmdbId === (item.type === 'movie' ? item.id : null) && order.tvdbId === (item.type === 'tv' ? item.id : null) && order.state !== 'failed');
    if (same) return [200, { duplicate: true, order: same }];
    const previous = state.orders.find((order) => (order.tmdbId ?? order.tvdbId) === item.id && order.type === item.type);
    const order = {
      id: previous?.id ?? `o${String((orderSeq += 1)).padStart(12, '0')}`,
      type: item.type,
      tmdbId: item.type === 'movie' ? item.id : null,
      tvdbId: item.type === 'tv' ? item.id : null,
      title: item.title,
      year: item.year,
      poster: null,
      profileKey: profile.key,
      profileName: profile.name,
      requestedBy: 'app',
      createdAt: new Date().toISOString(),
      seasons: item.type === 'tv' ? (Array.isArray(body.seasons) ? body.seasons : [1, 2, 3]) : [],
      state: 'sent',
      reason: null,
      waitReason: null,
      addedByUs: true,
      sentAt: new Date().toISOString(),
    };
    let status = 201;
    if (item.id === 902) {
      Object.assign(order, { state: 'waiting', waitReason: 'down', reason: 'Radarr está apagado o no responde. El pedido se manda solo cuando vuelva.', sentAt: null });
      status = 202;
    } else if (item.id === 903) {
      Object.assign(order, { state: 'failed', reason: 'Radarr rechazó La Isla Rechazada: This movie has already been added', sentAt: null });
      status = 422;
    }
    state.orders = [...state.orders.filter((entry) => entry !== previous), order];
    if (status === 422) return [422, { error: order.reason, code: 'rejected', order }];
    return [status, { order, ...(status === 202 ? { queued: true } : {}) }];
  }
  if (pathname === '/api/orders/search-again') {
    if (Date.now() - searchedAgainAt < 10 * 60000) return [429, { error: 'Ya se buscó hace poco. Probá de nuevo en 10 min.', code: 'too-soon', retryAfterSec: 600 }];
    searchedAgainAt = Date.now();
    return [200, { ok: true, message: 'Se buscó de nuevo. Si aparece una versión, empieza a bajar sola.' }];
  }
  const cancel = /^\/api\/orders\/(o\w+)\/cancel$/.exec(pathname);
  if (cancel) {
    state.orders = state.orders.filter((order) => order.id !== cancel[1]);
    return [200, { ok: true }];
  }
  const change = /^\/api\/orders\/(o\w+)\/profile$/.exec(pathname);
  if (change) return [200, { ok: true }];
  return [404, { error: 'No existe' }];
}

function profilesBody() {
  return { movie: { profiles: PROFILE_LIST, default: '1080-latino' }, tv: { profiles: PROFILE_LIST, default: '1080-latino' }, warnings: [] };
}

function ordersBody() {
  const local = state.orders.map((order) => ({ ...order }));
  const items = mergeOrders({
    local,
    snapshot: {},
    downloads: state.allStopped ? [] : state.downloads,
    requests: REQUESTS,
    ready: LIBRARY.recent,
    paused: state.paused,
  });
  return { items, errors: { downloads: [], requests: null } };
}

// --- Fuera de casa (simulado) ---
// El relevo de mentira habla el mismo protocolo del contrato (AES-256-GCM con la AAD de la casa, el dispositivo y el contador) con una
// clave INVENTADA que solo sirve acá. Escenarios: `remote` (la PC de casa no se alcanza por la red; los pedidos van por el relevo),
// `remote-off` (el relevo dice pc-offline) y `remote-down` (el relevo falla). En los tres, `GET /__preview/home` simula que el celular
// volvió a casa. En el resto de los escenarios, "Usar fuera de casa" entrega estas mismas credenciales de mentira.
const REMOTE_HOUSE = 'EjemploCasaEjemploCasa';
const REMOTE_DEVICE = 'dispositivo-ejemplo';
const REMOTE_KEY = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + 3) & 255));
const b64u = (buffer) => Buffer.from(buffer).toString('base64url');
const remoteAad = (kind, n) => Buffer.from(`lpcv1|${REMOTE_HOUSE}|${REMOTE_DEVICE}|${kind}|${n}`);

function remoteCreds(origin) {
  return { u: origin, h: REMOTE_HOUSE, d: REMOTE_DEVICE, k: b64u(REMOTE_KEY) };
}

function openRelayRequest(message) {
  if (message?.d !== REMOTE_DEVICE || !Number.isInteger(message.n) || message.n <= state.relayLastN) return null;
  try {
    const sealed = Buffer.from(message.c, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', REMOTE_KEY, Buffer.from(message.iv, 'base64url'));
    decipher.setAAD(remoteAad('q', message.n));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
    state.relayLastN = message.n;
    return JSON.parse(plain.toString('utf8'));
  } catch {
    return null;
  }
}

function sealRelayReply(n, content) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', REMOTE_KEY, iv);
  cipher.setAAD(remoteAad('r', n));
  const sealed = Buffer.concat([cipher.update(JSON.stringify(content), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { iv: b64u(iv), c: b64u(sealed) };
}

/** Lo que hace la PC con un pedido ya descifrado: SOLO las cinco operaciones del contrato. */
function runRemoteOp({ op, args }) {
  if (op === 'search') return searchBody(args?.q, args?.type ?? 'all');
  if (op === 'profiles') return [200, profilesBody()];
  if (op === 'orders.list') return [200, ordersBody()];
  if (op === 'orders.create') {
    const reply = handleOrderPost('/api/orders', args ?? {});
    if ((reply[0] === 201 || reply[0] === 202) && reply[1].order) reply[1].order.requestedBy = 'remoto';
    return reply;
  }
  if (op === 'orders.cancel' && /^o\w+$/.test(String(args?.id))) return handleOrderPost(`/api/orders/${args.id}/cancel`, {});
  return [403, { error: 'Eso no se puede hacer fuera de casa.', code: 'forbidden' }];
}

async function handleRelay(req, res, pathname) {
  if (pathname === '/health') return send(res, 200, { ok: true, v: 1 });
  if (pathname === '/__preview/remote.json') return send(res, 200, remoteCreds(`http://${HOST}:${PORT}`));
  if (pathname === '/__preview/home') {
    state.away = false;
    return send(res, 200, { ok: true, message: 'El celular volvió a casa: la PC ya responde por la red.' });
  }
  if (pathname !== `/h/${REMOTE_HOUSE}/r` || req.method !== 'POST') return send(res, 404, { error: 'No existe' });
  if (scenario === 'remote-off') return send(res, 503, { code: 'pc-offline' });
  if (scenario === 'remote-down') return send(res, 500, {});
  const message = await readBody(req);
  const call = openRelayRequest(message);
  if (!call) return send(res, 400, { code: 'bad' });
  await new Promise((resolve) => setTimeout(resolve, 400)); // el viaje por internet
  const [status, body] = runRemoteOp(call);
  return send(res, 200, sealRelayReply(message.n, { status, body }));
}

function handleRemoteSettings(pathname, body, origin) {
  const remote = state.remote;
  if (pathname === '/api/remote/setup') {
    const url = String(body.relayUrl ?? '');
    if (!/^https:\/\/[a-z0-9.-]+\.[a-z]+$/.test(url) && !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) return [400, { error: 'Esa dirección no sirve para el relevo.' }];
    if (url.includes('caido')) return [502, { error: 'No se pudo conectar con el relevo. Revisá la dirección y que esté publicado.' }];
    Object.assign(remote, { configured: true, enabled: true, relayUrl: url, connected: true });
    return [200, { ok: true }];
  }
  if (pathname === '/api/remote/enable' || pathname === '/api/remote/disable') {
    remote.enabled = pathname.endsWith('enable');
    remote.connected = remote.enabled && remote.configured;
    return [200, { ok: true }];
  }
  const remove = /^\/api\/remote\/devices\/([^/]+)\/remove$/.exec(pathname);
  if (remove) {
    remote.devices = remote.devices.filter((device) => device.id !== decodeURIComponent(remove[1]));
    return [200, { ok: true }];
  }
  if (pathname === '/api/remote/my-phone') {
    if (!remote.enabled) return [409, { error: 'Fuera de casa está apagado en la PC.' }];
    if (!remote.devices.some((device) => device.id === REMOTE_DEVICE)) remote.devices.push({ id: REMOTE_DEVICE, name: 'Celular de ejemplo', createdAt: minutesAgo(1), lastSeenAt: null });
    return [200, remoteCreds(origin)];
  }
  return [404, { error: 'No existe' }];
}

// --- Fuentes (simulado) ---
// Catálogo inventado de 45 fuentes en orden alfabético (para probar "Ver más"), más cuatro casos: una que pide cuenta, una con captcha,
// una con FlareSolverr y una que falla al agregarla. Agregar y probar tardan un poco, para ver el estado "Probando…".
const SOURCE_DELAY_MS = 1200;
const letterOf = (index) => (index < 26 ? String.fromCharCode(65 + index) : `A${String.fromCharCode(65 + index - 26)}`);
const CATALOG = [
  ...Array.from({ length: 45 }, (_, index) => {
    const account = index % 4 === 1;
    return {
      key: `ejemplo-${letterOf(index).toLowerCase()}`,
      name: `Fuente de ejemplo ${letterOf(index)}`,
      language: 'es-AR',
      movies: index % 7 !== 0 || index % 5 === 0,
      tv: index % 5 !== 0 || index % 7 === 0,
      account,
      blocked: null,
      note: null,
      fields: account ? [{ name: 'username', label: 'Usuario', secret: false, required: false }, { name: 'password', label: 'Contraseña', secret: true, required: false }] : [],
    };
  }),
  { key: 'ejemplo-cuenta', name: 'Fuente de ejemplo con cuenta y clave', language: 'es-AR', movies: true, tv: true, account: true, blocked: null, note: null, fields: [{ name: 'username', label: 'Usuario', secret: false, required: false }, { name: 'apikey', label: 'Clave de API', secret: true, required: false }, { name: 'cookie', label: 'Cookie', secret: true, required: false }] },
  { key: 'ejemplo-captcha', name: 'Fuente de ejemplo con captcha', language: 'en-US', movies: true, tv: true, account: false, blocked: 'captcha', note: null, fields: [] },
  { key: 'ejemplo-flare', name: 'Fuente de ejemplo con FlareSolverr', language: 'en-US', movies: true, tv: false, account: false, blocked: null, note: 'flaresolverr', fields: [] },
  { key: 'ejemplo-falla', name: 'Fuente de ejemplo que falla al agregarla', language: 'es-AR', movies: false, tv: true, account: false, blocked: null, note: null, fields: [] },
].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
const SOURCE_PAGE = 30;
let sourceSeq = 100;
const searchable = (value) => String(value).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freshSources() {
  const named = (key, extra) => ({ key, name: CATALOG.find((entry) => entry.key === key).name, state: 'ok', since: null, grabsWeek: 0, lastTest: null, ...extra });
  return [
    named('ejemplo-a', { id: 1, grabsWeek: 3 }),
    named('ejemplo-c', { id: 2, lastTest: { at: minutesAgo(60), ok: true } }),
    named('ejemplo-e', { id: 3, state: 'failing', since: daysAgo(1) }),
    named('ejemplo-g', { id: 4, state: 'paused' }),
  ];
}

const sourcesDown = () => (state.parts.find((part) => part.id === 'prowlarr').state === 'down' ? [503, state.allStopped ? { error: 'Todo está frenado a propósito. Prendé todo de nuevo para ver las fuentes.', code: 'down', stopped: true } : { error: 'Prowlarr está apagado o no responde.', code: 'down' }] : null);

function sourcesBody() {
  return { sources: state.sources.map(({ key, ...source }) => source), warnings: scenario === 'ok' ? [{ code: 'no-sonarr', message: 'Prowlarr no está conectado con Sonarr: lo que agregues no se usaría para las series.' }] : [] };
}

function sourcesCatalogBody(params) {
  const q = (params.get('q') ?? '').trim();
  const kind = params.get('kind') ?? 'all';
  const offset = Number(params.get('offset') || 0);
  if (q.length > 60 || !['all', 'open', 'account'].includes(kind) || !Number.isInteger(offset) || offset < 0) return [400, { error: 'Pedido inválido.', code: 'bad-query' }];
  const words = searchable(q).split(/\s+/).filter(Boolean);
  const found = CATALOG.filter((entry) => (kind === 'all' || (kind === 'account') === entry.account) && words.every((word) => searchable(entry.name).includes(word)));
  const added = new Set(state.sources.map((source) => source.key));
  const items = found.slice(offset, offset + SOURCE_PAGE).map((entry) => ({ ...entry, added: added.has(entry.key) }));
  return [200, { items, total: found.length, offset, nextOffset: offset + items.length < found.length ? offset + items.length : null }];
}

async function handleSourcePost(pathname, body) {
  const down = sourcesDown();
  if (down) return down;
  if (pathname === '/api/sources') {
    const entry = CATALOG.find((item) => item.key === body.key);
    if (!entry) return [404, { error: 'Esa fuente no está en el catálogo.', code: 'not-found' }];
    if (entry.blocked) return [422, { error: 'Esa fuente pide un captcha: se agrega desde Prowlarr, en Ajustes avanzados.', code: 'captcha' }];
    if (state.sources.some((source) => source.key === entry.key)) return [409, { error: 'Esa fuente ya está agregada.', code: 'already-added' }];
    await wait(SOURCE_DELAY_MS);
    if (entry.key === 'ejemplo-falla') return [422, { error: 'La fuente no responde ahora. Probá de nuevo más tarde.', code: 'test-failed' }];
    if (entry.account && !Object.values(body.fields ?? {}).some(Boolean)) return [422, { error: 'La fuente no aceptó los datos de la cuenta. Revisalos y probá de nuevo.', code: 'test-failed' }];
    const source = { id: (sourceSeq += 1), key: entry.key, name: entry.name, state: 'ok', since: null, grabsWeek: 0, lastTest: { at: new Date().toISOString(), ok: true } };
    state.sources.push(source);
    return [201, { ok: true, id: source.id, name: source.name }];
  }
  const action = /^\/api\/sources\/(\d+)\/(test|pause|resume|remove)$/.exec(pathname);
  const source = action ? state.sources.find((item) => item.id === Number(action[1])) : null;
  if (!source) return [404, { error: 'Esa fuente ya no está en Prowlarr.', code: 'not-found' }];
  if (action[2] === 'test') {
    await wait(SOURCE_DELAY_MS);
    if (source.state === 'failing') return [422, { error: 'La fuente no responde ahora. Probá de nuevo más tarde.', code: 'test-failed' }];
    source.lastTest = { at: new Date().toISOString(), ok: true };
    return [200, { ok: true, id: source.id, message: 'La fuente responde bien.', lastTest: source.lastTest }];
  }
  if (action[2] === 'remove') state.sources = state.sources.filter((item) => item !== source);
  else source.state = action[2] === 'pause' ? 'paused' : 'ok';
  return [200, { ok: true, id: source.id, message: 'Listo.' }];
}

// --- Autocuidado (simulado) ---
// Solo los escenarios `ok` y `care` lo tienen; en los demás /api/care da 404, como un servicio viejo.
// `care`: Radarr levantándose, Sonarr que no arranca (gave-up), la carpeta de series que falta y un problema de configuración.
function freshCare() {
  const base = { enabled: true, default: true, canRepair: true, overrides: {}, folders: [{ role: 'movies', ok: true }, { role: 'series', ok: true }, { role: 'downloads', ok: true }], config: { state: 'ok', checkedAt: minutesAgo(50), problems: [] }, history: [
    { at: minutesAgo(25), kind: 'restarted', id: 'bazarr', text: 'Bazarr se había cerrado y lo volví a prender.' },
    { at: minutesAgo(60 * 20), kind: 'repaired', id: 'prowlarr', text: 'Prowlarr no estaba conectado con Sonarr y lo conecté.' },
    { at: minutesAgo(60 * 24 * 3), kind: 'restarted', id: 'qbittorrent', text: 'qBittorrent se había cerrado y lo volví a prender.' },
  ] };
  if (scenario !== 'care') return base;
  base.overrides = { radarr: { state: 'restarting', attempts: 1 }, sonarr: { state: 'gave-up', attempts: 4 } };
  base.folders[1].ok = false;
  base.config = { state: 'problem', checkedAt: minutesAgo(5), problems: [{ id: 'prowlarr', text: 'Prowlarr no está conectado con Radarr' }] };
  return base;
}

function careBody() {
  const care = state.care;
  const programs = [];
  if (care.enabled) {
    for (const id of CARE_IDS) {
      const part = state.parts.find((item) => item.id === id);
      const name = part.name;
      const stoppedOnPurpose = state.allStopped || state.purposeStops.has(id);
      const over = care.overrides[id];
      const current = part.state === 'down' ? (stoppedOnPurpose ? 'stopped' : (over?.state ?? 'down')) : 'ok';
      programs.push({ id, name, state: current, since: part.state === 'down' ? minutesAgo(3) : null, attempts: over?.attempts ?? 0, nextAt: current === 'restarting' ? minutesAgo(-1) : null, reason: null });
    }
  }
  return { enabled: care.enabled, default: care.default, canRepair: care.canRepair, programs, folders: care.enabled ? care.folders : [], config: care.enabled ? care.config : { state: 'off', checkedAt: null, problems: [] }, history: care.history.slice(0, 20) };
}

function careNote(entry) {
  state.care.history.unshift({ at: new Date().toISOString(), ...entry });
}

function handleCarePost(pathname, body) {
  if (!state.care) return [404, { error: 'No existe' }];
  if (pathname === '/api/care/enabled') {
    state.care.enabled = body.enabled === true;
    return [200, careBody()];
  }
  if (pathname === '/api/care/fix') {
    const target = body.target;
    if (target === 'config') {
      state.care.config = { state: 'ok', checkedAt: new Date().toISOString(), problems: [] };
      careNote({ kind: 'repaired', id: 'prowlarr', text: 'Prowlarr no estaba conectado con Radarr y lo conecté.' });
      return [200, { ok: true, message: 'Revisé la configuración y la dejé en orden.', care: careBody() }];
    }
    if (!CARE_IDS.includes(target)) return [400, { error: 'Ese programa no se puede cuidar.' }];
    if (state.allStopped || state.purposeStops.has(target)) return [409, { error: 'Lo frenaste a propósito. Prendelo desde Ajustes avanzados si querés que ande.', code: 'stopped' }];
    setPart(target, true);
    delete state.care.overrides[target];
    careNote({ kind: 'restarted', id: target, text: `${state.parts.find((item) => item.id === target).name} se había cerrado y lo volví a prender.` });
    return [200, { ok: true, message: `${state.parts.find((item) => item.id === target).name} volvió a andar.`, care: careBody() }];
  }
  return [404, { error: 'No existe' }];
}

let scenario = 'ok';
let state = null;

// "Pedir permiso": el intercambio de claves y el código de 6 dígitos son los reales (backend/pair-requests.js); solo se simula dar de alta
// el dispositivo. `pair`: la PC "permite" sola a los 8 segundos, para ver el flujo del celular en una sola pestaña. `pairrequest`: la
// PC ya tiene un pedido esperando y no lo contesta nadie hasta que se toque Permitir o Rechazar.
const PAIR_AUTO_ALLOW_MS = 8000;
let pairing = null;

function freshPairing(name) {
  const created = createPairRequests({
    auth: { enroll: () => ({ deviceId: randomBytes(16).toString('hex'), secret: randomBytes(32).toString('hex'), token: randomBytes(32).toString('hex') }) },
    cleanName: (value) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60) : ''),
    limits: { perIpMax: 1000, ttlMs: name === 'pairrequest' ? 30 * 60 * 1000 : 2 * 60 * 1000 },
  });
  if (name === 'pairrequest') {
    const phone = createECDH('prime256v1');
    phone.generateKeys();
    const first = created.request({ name: 'Celular de ejemplo', commit: commitOf(phone.getPublicKey()) }, '192.0.2.10');
    created.reveal(first[1].requestId, { pub: phone.getPublicKey().toString('base64url') });
  }
  return created;
}

function handlePair(req, pathname, body) {
  if (req.method === 'GET' && pathname === '/api/pair/hello') return [200, pairing.hello()];
  if (req.method === 'GET' && pathname === '/api/pair/requests') return [200, pairing.list()];
  if (req.method !== 'POST') return null;
  if (pathname === '/api/pair/request') {
    const answer = pairing.request(body, req.socket.remoteAddress);
    if (answer[0] === 200 && scenario === 'pair') setTimeout(() => pairing.allow(answer[1].requestId), PAIR_AUTO_ALLOW_MS);
    return answer;
  }
  const reveal = /^\/api\/pair\/request\/([a-f0-9]{32})\/reveal$/.exec(pathname);
  if (reveal) return pairing.reveal(reveal[1], body);
  const status = /^\/api\/pair\/request\/([a-f0-9]{32})\/status$/.exec(pathname);
  if (status) return pairing.status(status[1], body);
  const decision = /^\/api\/pair\/requests\/([a-f0-9]{32})\/(allow|deny)$/.exec(pathname);
  if (decision) return decision[2] === 'allow' ? pairing.allow(decision[1]) : pairing.deny(decision[1]);
  return null;
}

function reset(name) {
  scenario = SCENARIOS.includes(name) ? name : 'ok';
  pairing = freshPairing(scenario);
  state = {
    parts: freshParts(),
    paused: false,
    allStopped: false,
    stoppedIds: [],
    botEnabled: true,
    featuresConfigured: scenario !== 'firstrun',
    orders: [],
    sources: scenario === 'nosources' ? [] : freshSources(),
    downloads: DOWNLOADS.map((item) => ({ ...item })),
    adminConfigured: true,
    purposeStops: new Set(),
    care: scenario === 'ok' || scenario === 'care' ? freshCare() : null,
    away: scenario.startsWith('remote'),
    relayLastN: 0,
    remote: {
      enabled: scenario.startsWith('remote'),
      configured: scenario.startsWith('remote'),
      relayUrl: scenario.startsWith('remote') ? 'https://lp-cine-vault-2-remoto.ejemplo.workers.dev' : '',
      connected: scenario === 'remote',
      lastError: scenario.startsWith('remote') && scenario !== 'remote' ? 'No se pudo conectar (simulado).' : null,
      devices: scenario.startsWith('remote') ? [{ id: REMOTE_DEVICE, name: 'Celular de ejemplo', createdAt: daysAgo(2), lastSeenAt: minutesAgo(25) }] : [],
    },
  };
  if (scenario === 'care') {
    for (const id of ['radarr', 'sonarr']) {
      const part = state.parts.find((item) => item.id === id);
      part.state = 'down';
      part.startedAt = null;
    }
  }
  if (scenario === 'problem') {
    state.parts.find((part) => part.id === 'radarr').state = 'down';
    state.parts.find((part) => part.id === 'radarr').startedAt = null;
    const sonarr = state.parts.find((part) => part.id === 'sonarr');
    sonarr.state = 'warning';
    sonarr.issues = [{ message: 'Sonarr no puede ver la carpeta de descargas', fix: 'downloadFolder' }];
  }
  if (scenario === 'stopped') stopAll();
  // sourcesdown: Prowlarr apagado, para ver el aviso de Fuentes y el botón "Prender Prowlarr".
  if (scenario === 'sourcesdown') {
    const prowlarr = state.parts.find((part) => part.id === 'prowlarr');
    prowlarr.state = 'down';
    prowlarr.startedAt = null;
  }
  // searchdown: Radarr y Sonarr apagados, para ver el aviso de la búsqueda y el botón "Prender".
  if (scenario === 'searchdown') {
    for (const id of ['radarr', 'sonarr']) {
      const part = state.parts.find((item) => item.id === id);
      part.state = 'down';
      part.startedAt = null;
    }
  }
}

function stopAll() {
  const ids = [];
  for (const part of state.parts) {
    if (!part.control || part.control.kind === 'connection' || part.state === 'down') continue;
    part.state = 'down';
    part.startedAt = null;
    ids.push(part.id === 'bot' ? 'bot-included' : part.id);
  }
  state.botEnabled = false;
  state.allStopped = true;
  state.stoppedIds = ids;
  state.paused = true;
}

function startAll() {
  for (const part of state.parts) {
    if (state.stoppedIds.includes(part.id) || (part.id === 'bot' && state.stoppedIds.includes('bot-included'))) {
      part.state = 'ok';
      part.startedAt = minutesAgo(0);
    }
  }
  state.botEnabled = true;
  state.allStopped = false;
  state.stoppedIds = [];
  state.paused = false;
}

const botState = () => (!state.botEnabled ? 'off' : state.parts.find((part) => part.id === 'bot').state === 'down' ? 'off' : 'ok');

function statusBody() {
  const stopped = state.allStopped;
  return {
    generatedAt: new Date().toISOString(),
    network: { lanIp: '192.0.2.10', tailscaleIp: '198.51.100.7' },
    parts: state.parts,
    downloads: { items: stopped ? [] : state.downloads, errors: [] },
    requests: { items: REQUESTS, total: REQUESTS.length, error: null },
    paused: state.paused,
    disks: {
      items: [
        { id: 'C:', label: 'Sistema', totalBytes: 500 * 1024 ** 3, freeBytes: 210 * 1024 ** 3, low: false },
        { id: 'F:', label: 'Biblioteca', totalBytes: 4000 * 1024 ** 3, freeBytes: 190 * 1024 ** 3, low: scenario === 'problem' },
      ],
    },
    admin: { configured: state.adminConfigured, user: 'admin' },
    features: {
      configured: state.featuresConfigured,
      servers: Object.fromEntries(['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent', 'jellyfin', 'seerr', 'bot', 'tailscale'].map((id) => [id, true])),
      functions: {},
    },
  };
}

const controlBody = () => ({
  ram: { totalBytes: 16 * 1024 ** 3, serviceBytes: 90 * 1024 ** 2, appBytes: 240 * 1024 ** 2, programsBytes: 2.4 * 1024 ** 3, usedBytes: 2.7 * 1024 ** 3, items: [], complete: true },
  keys: ['radarr', 'sonarr', 'prowlarr', 'bazarr'],
  allStopped: state.allStopped,
  stoppedAt: state.allStopped ? minutesAgo(2) : null,
  stoppedIds: state.stoppedIds,
});

const botBody = () => ({ configured: true, enabled: state.botEnabled, state: botState(), botName: 'bot_de_ejemplo', people: [{ id: 1, name: 'Persona de ejemplo' }], hasTmdbKey: true });

// --- Servidor ---

// Solo para probar la interfaz empaquetada (app://) contra la vista previa: lo mismo que permite el servicio real.
const ALLOWED_ORIGINS = new Set(['app://lp-cine-vault-2', 'http://localhost']);
const corsHeaders = (req) => {
  const origin = req?.headers?.origin;
  return ALLOWED_ORIGINS.has(origin) ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'content-type, authorization, x-device-id', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', Vary: 'Origin' } : {};
};

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(res.req) });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

function setPart(id, on) {
  const part = state.parts.find((item) => item.id === id);
  if (!part) return false;
  part.state = on ? 'ok' : 'down';
  if (on) state.purposeStops.delete(id);
  else state.purposeStops.add(id);
  if (on && state.care) delete state.care.overrides[id];
  part.startedAt = on ? minutesAgo(0) : null;
  if (id === 'bot') state.botEnabled = on;
  return true;
}

async function handleApi(req, res, pathname) {
  const post = req.method === 'POST';
  const body = post ? await readBody(req) : {};
  if (scenario === 'down' || state.away) return send(res, 503, { error: 'El servicio no responde' });
  if (pathname.startsWith('/api/remote/')) return send(res, ...handleRemoteSettings(pathname, body, `http://${req.headers.host ?? `${HOST}:${PORT}`}`));
  if (pathname.startsWith('/api/pair/')) {
    const answer = handlePair(req, pathname, body);
    return answer ? send(res, ...answer) : send(res, 404, { error: 'No existe' });
  }
  if (!post) {
    if (pathname === '/api/status') return send(res, 200, statusBody());
    if (pathname === '/api/bot') return send(res, 200, botBody());
    if (pathname === '/api/service') return send(res, 200, { version: 'dev', startedAt: daysAgo(1), pid: 1, memoryBytes: 90 * 1024 ** 2, modules: [{ name: 'http', state: 'running', since: daysAgo(1) }, { name: 'bot', state: state.botEnabled ? 'running' : 'stopped', since: minutesAgo(95) }] });
    if (pathname === '/api/control') return send(res, 200, controlBody());
    if (pathname === '/api/library') return send(res, 200, LIBRARY);
    if (pathname === '/api/server-info') return send(res, 200, SERVER_INFO);
    if (pathname === '/api/care') return state.care ? send(res, 200, careBody()) : send(res, 404, { error: 'No existe' });
    if (pathname === '/api/orders') return send(res, 200, ordersBody());
    if (pathname === '/api/order-profiles') return send(res, 200, profilesBody());
    if (pathname === '/api/remote') return send(res, 200, state.remote);
    if (pathname === '/api/search') {
      const params = new URL(req.url, 'http://preview').searchParams;
      return send(res, ...searchBody(params.get('q'), params.get('type') ?? 'all'));
    }
    if (pathname === '/api/sources') return send(res, ...(sourcesDown() ?? [200, sourcesBody()]));
    if (pathname === '/api/sources/catalog') return send(res, ...(sourcesDown() ?? sourcesCatalogBody(new URL(req.url, 'http://preview').searchParams)));
    if (pathname === '/api/bot/candidate') return send(res, 200, { candidate: null });
    if (pathname === '/api/setup') return send(res, 200, { devices: [{ id: 'dev1', name: 'Celular de ejemplo', createdAt: minutesAgo(12) }] });
    if (pathname === '/api/setup/detect') return send(res, 200, { servers: Object.fromEntries(['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent', 'jellyfin', 'seerr', 'bot', 'tailscale'].map((id) => [id, { running: true }])) });
    if (pathname === '/api/jellyfin') return send(res, 200, { configured: true, quickConnect: true, users: [{ id: 'u1', name: 'Usuario de ejemplo' }], devices: [{ id: 'x1', name: 'Tele de ejemplo', app: 'Jellyfin', user: 'Usuario de ejemplo' }], playing: [], activity: [] });
    return send(res, 404, { error: 'No existe' });
  }
  if (pathname.startsWith('/api/care/')) return send(res, ...handleCarePost(pathname, body));
  if (pathname === '/api/control/stop-all') {
    stopAll();
    return send(res, 200, { ok: true, results: [] });
  }
  if (pathname === '/api/control/start-all') {
    if (!state.allStopped) return send(res, 409, { error: 'No hay nada frenado' });
    startAll();
    return send(res, 200, { ok: true, results: [] });
  }
  const part = /^\/api\/parts\/([a-z]+)\/(start|stop|key|update|fix-download-folder)$/.exec(pathname);
  if (part) {
    const [, id, action] = part;
    if (action === 'start' || action === 'stop') return send(res, setPart(id, action === 'start') ? 200 : 404, { ok: true, message: action === 'start' ? 'Prendido' : 'Frenado' });
    if (action === 'key') {
      if (body.password !== DEMO_PASSWORD) return send(res, 401, { error: 'Contraseña incorrecta' });
      return send(res, 200, { key: 'clave-de-ejemplo-0000', name: id });
    }
    if (action === 'fix-download-folder') {
      const sonarr = state.parts.find((item) => item.id === id);
      if (sonarr) {
        sonarr.issues = [];
        sonarr.state = 'ok';
      }
      return send(res, 200, { ok: true, fixed: true, done: ['Revisé la carpeta (simulado)'], message: 'Quedó arreglado (simulado).' });
    }
    return send(res, 200, { ok: true, job: { phase: 'done', ok: true, message: 'Actualizado (simulado)' } });
  }
  if (pathname === '/api/orders' || pathname.startsWith('/api/orders/')) return send(res, ...handleOrderPost(pathname, body));
  if (pathname === '/api/sources' || pathname.startsWith('/api/sources/')) return send(res, ...(await handleSourcePost(pathname, body)));
  if (pathname === '/api/downloads/pause' || pathname === '/api/downloads/resume') {
    state.paused = pathname.endsWith('pause');
    return send(res, 200, { ok: true, message: state.paused ? 'Descargas pausadas' : 'Descargas reanudadas' });
  }
  if (pathname === '/api/setup/features') {
    state.featuresConfigured = true;
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/setup/password') return send(res, 200, { ok: true, message: 'Contraseña guardada (simulado)' });
  if (pathname === '/api/setup/pairing') return send(res, 200, { code: 'ABCD-2345' });
  if (pathname === '/api/bot/enable' || pathname === '/api/bot/disable') {
    state.botEnabled = pathname.endsWith('enable');
    return send(res, 200, { ok: true });
  }
  if (/^\/api\/requests\/.+\/plan$/.test(pathname)) {
    if (body.password !== DEMO_PASSWORD) return send(res, 401, { error: 'Contraseña incorrecta' });
    return send(res, 200, { token: 'plan-de-ejemplo', title: 'Pedido de ejemplo', steps: ['Cancelar el pedido (simulado)'], notes: [] });
  }
  if (/^\/api\/requests\/.+\/delete$/.test(pathname)) return send(res, 200, { ok: true, results: [{ ok: true, step: 'Listo (simulado)' }] });
  return send(res, 200, { ok: true });
}

// --- El asistente de instalación y la ventana de desinstalar (/setup/), con el motor simulado de fake-engine.mjs ---
// Escenarios: ?scenario=ok|download-error|admin-denied|existing|partial|resume|blocker|uninstall-fail; &update=1 ofrece una versión
// más nueva. Abrir la página con ?scenario reinicia el escenario. El shim reemplaza al preload de Electron (no viaja en la app).

const fakeRun = { attempts: 0, cancelled: false };

async function serveSetupPage(res, pathname) {
  const relative = pathname.endsWith('/') ? `${pathname}index.html` : pathname;
  const file = normalize(join(UI_DIR, decodeURIComponent(relative)));
  if (!/[\\/]setup[\\/](index|uninstall)\.html$/.test(file) || !file.startsWith(UI_DIR)) return false;
  const html = (await readFile(file, 'utf8')).replace('<script src="logic.js">', '<script src="/__preview/shim.js"></script>\n    <script src="logic.js">');
  res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-store' });
  res.end(html);
  return true;
}

async function handleFakeEngine(req, res, pathname) {
  if (pathname === '/__preview/shim.js') {
    res.writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-store' });
    return res.end(await readFile(fileURLToPath(new URL('./preview-setup-shim.js', import.meta.url))));
  }
  if (pathname === '/__preview/cancel') {
    fakeRun.cancelled = true;
    return send(res, 200, { ok: true });
  }
  const { scenario, command, payload } = await readBody(req);
  const chosen = FAKE_SCENARIOS.includes(scenario) ? scenario : 'ok';
  if (command === 'inspect') fakeRun.attempts = 0;
  fakeRun.cancelled = false;
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
  const result = await runFakeEngine({
    scenario: chosen,
    command,
    input: payload,
    attempt: fakeRun.attempts,
    isCancelled: () => fakeRun.cancelled,
    emit: (message) => res.write(`${JSON.stringify(message)}\n`),
  });
  if (command === 'install') fakeRun.attempts += 1;
  res.end(`${JSON.stringify(result)}\n`);
}

async function serveFile(res, pathname) {
  const relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname.endsWith('/') ? `${pathname}index.html` : pathname);
  const file = normalize(join(UI_DIR, relative));
  if (!file.startsWith(UI_DIR.replace(/[\\/]$/, '') + sep)) {
    res.writeHead(404);
    return res.end('No existe');
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    return res.end(data);
  } catch {
    res.writeHead(404);
    return res.end('No existe');
  }
}

reset('ok');
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      return res.end();
    }
    if (url.pathname === '/health' || url.pathname === '/__preview/home' || url.pathname === '/__preview/remote.json' || /^\/h\/[A-Za-z0-9_-]{22}\/r$/.test(url.pathname)) return await handleRelay(req, res, url.pathname);
    if (url.pathname.startsWith('/__preview/')) return await handleFakeEngine(req, res, url.pathname);
    if (url.pathname.startsWith('/setup/') && (await serveSetupPage(res, url.pathname))) return;
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url.pathname);
    if ((url.pathname === '/' || url.pathname === '/index.html') && url.searchParams.has('scenario')) reset(url.searchParams.get('scenario'));
    return await serveFile(res, url.pathname);
  } catch (error) {
    return send(res, 500, { error: error.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Vista previa en http://${HOST}:${PORT}/?scenario=ok  (escenarios: ${SCENARIOS.join(', ')}; agregá &mobile=1 para el celular)`);
  console.log(`Asistente: http://${HOST}:${PORT}/setup/?scenario=ok  y  http://${HOST}:${PORT}/setup/uninstall.html?scenario=ok  (escenarios: ${FAKE_SCENARIOS.join(', ')}; &update=1 ofrece una versión nueva)`);
  console.log(`Todo es simulado. Contraseña de administrador de prueba: ${DEMO_PASSWORD}`);
});
