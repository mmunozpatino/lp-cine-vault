// Vista previa de desarrollo de la interfaz: `npm run preview`. Sirve la carpeta ui/ y un servicio SIMULADO con datos inventados,
// solo en 127.0.0.1 (puerto 8899). No toca ningún programa, ninguna carpeta del usuario ni internet; frenar o prender solo cambia
// datos en memoria. Se abre con http://127.0.0.1:8899/?scenario=ok|problem|down|stopped|firstrun y, para ver la versión del
// celular, con &mobile=1. Abrir el index con ?scenario reinicia el escenario. No viaja en la app (la carpeta scripts/ queda fuera).

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const HOST = '127.0.0.1';
const PORT = Number(process.env.PREVIEW_PORT ?? 8899);
const DEMO_PASSWORD = 'demo1234';
const SCENARIOS = ['ok', 'problem', 'down', 'stopped', 'firstrun'];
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

let scenario = 'ok';
let state = null;

function reset(name) {
  scenario = SCENARIOS.includes(name) ? name : 'ok';
  state = {
    parts: freshParts(),
    paused: false,
    allStopped: false,
    stoppedIds: [],
    botEnabled: true,
    featuresConfigured: scenario !== 'firstrun',
    adminConfigured: true,
  };
  if (scenario === 'problem') {
    state.parts.find((part) => part.id === 'radarr').state = 'down';
    state.parts.find((part) => part.id === 'radarr').startedAt = null;
    const sonarr = state.parts.find((part) => part.id === 'sonarr');
    sonarr.state = 'warning';
    sonarr.issues = [{ message: 'Sonarr no puede ver la carpeta de descargas', fix: 'downloadFolder' }];
  }
  if (scenario === 'stopped') stopAll();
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
    downloads: { items: stopped ? [] : DOWNLOADS, errors: [] },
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
const ALLOWED_ORIGINS = new Set(['app://lp-cine-vault', 'http://localhost']);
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
  part.startedAt = on ? minutesAgo(0) : null;
  if (id === 'bot') state.botEnabled = on;
  return true;
}

async function handleApi(req, res, pathname) {
  const post = req.method === 'POST';
  const body = post ? await readBody(req) : {};
  if (scenario === 'down') return send(res, 503, { error: 'El servicio no responde' });
  if (!post) {
    if (pathname === '/api/status') return send(res, 200, statusBody());
    if (pathname === '/api/bot') return send(res, 200, botBody());
    if (pathname === '/api/service') return send(res, 200, { version: 'dev', startedAt: daysAgo(1), pid: 1, memoryBytes: 90 * 1024 ** 2, modules: [{ name: 'http', state: 'running', since: daysAgo(1) }, { name: 'bot', state: state.botEnabled ? 'running' : 'stopped', since: minutesAgo(95) }] });
    if (pathname === '/api/control') return send(res, 200, controlBody());
    if (pathname === '/api/library') return send(res, 200, LIBRARY);
    if (pathname === '/api/server-info') return send(res, 200, SERVER_INFO);
    if (pathname === '/api/bot/candidate') return send(res, 200, { candidate: null });
    if (pathname === '/api/setup') return send(res, 200, { devices: [{ id: 'dev1', name: 'Celular de ejemplo', createdAt: minutesAgo(12) }] });
    if (pathname === '/api/setup/detect') return send(res, 200, { servers: Object.fromEntries(['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent', 'jellyfin', 'seerr', 'bot', 'tailscale'].map((id) => [id, { running: true }])) });
    if (pathname === '/api/jellyfin') return send(res, 200, { configured: true, quickConnect: true, users: [{ id: 'u1', name: 'Usuario de ejemplo' }], devices: [{ id: 'x1', name: 'Tele de ejemplo', app: 'Jellyfin', user: 'Usuario de ejemplo' }], playing: [], activity: [] });
    return send(res, 404, { error: 'No existe' });
  }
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

async function serveFile(res, pathname) {
  const relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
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
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url.pathname);
    if ((url.pathname === '/' || url.pathname === '/index.html') && url.searchParams.has('scenario')) reset(url.searchParams.get('scenario'));
    return await serveFile(res, url.pathname);
  } catch (error) {
    return send(res, 500, { error: error.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Vista previa en http://${HOST}:${PORT}/?scenario=ok  (escenarios: ${SCENARIOS.join(', ')}; agregá &mobile=1 para el celular)`);
  console.log(`Todo es simulado. Contraseña de administrador de prueba: ${DEMO_PASSWORD}`);
});
