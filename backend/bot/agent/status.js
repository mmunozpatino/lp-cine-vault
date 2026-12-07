// Collects the service status snapshot and uploads it for the bot's /status.
// The mailbox code never reaches the PC by itself, so the bot pushes what it sees.
//
// The snapshot leaves the PC: it is built only from booleans and numbers, never
// from response text, so keys, IPs, paths, titles and errors cannot end up in it.
import { readFile, statfs } from 'node:fs/promises';
import { DEFAULT_DRIVES, SERVICE_NAMES } from './monitor.js';
import { DEFAULT_PORTS, currentPorts, localUrl } from './ports.js';

export const STATUS_TIMEOUT_MS = 5 * 1000;

const API_KEY_PATTERN = /<ApiKey>([^<]+)<\/ApiKey>/;
const BYTES_PER_GB = 1024 ** 3;

const ok = (status) => status >= 200 && status < 300;

// Built from the ports in config.json, read again on every check.
const servicesFor = (p) => [
  { name: 'jellyfin', url: localUrl(p.jellyfin, '/health'), isUp: ok },
  { name: 'seerr', url: localUrl(p.seerr, '/api/v1/status'), isUp: ok },
  { name: 'radarr', url: localUrl(p.radarr, '/ping'), isUp: ok },
  { name: 'sonarr', url: localUrl(p.sonarr, '/ping'), isUp: ok },
  { name: 'prowlarr', url: localUrl(p.prowlarr, '/ping'), isUp: ok },
  // Only "does the page respond": a login redirect or an auth error still means it is running.
  { name: 'bazarr', url: localUrl(p.bazarr, '/'), isUp: (status) => status < 500 },
  // Answers 403 without a login, which proves it is up. Its password is never used.
  { name: 'qbittorrent', url: localUrl(p.qbittorrent, '/api/v2/app/version'), isUp: (status) => ok(status) || status === 403 },
];

const apisFor = (p) => [
  { name: 'radarr', base: localUrl(p.radarr, '/api/v3'), config: 'C:\\ProgramData\\Radarr\\config.xml', queue: true },
  { name: 'sonarr', base: localUrl(p.sonarr, '/api/v3'), config: 'C:\\ProgramData\\Sonarr\\config.xml', queue: true },
  { name: 'prowlarr', base: localUrl(p.prowlarr, '/api/v1'), config: 'C:\\ProgramData\\Prowlarr\\config.xml', queue: false },
];

// deps.ports is a ports object or a function returning one; without it, the usual ports.
const portsOf = (deps) => (typeof deps.ports === 'function' ? deps.ports() : deps.ports ?? DEFAULT_PORTS);

export const realStatusDeps = {
  fetch: (url, init) => fetch(url, init),
  readFile: (path) => readFile(path, 'utf8'),
  statfs: (path) => statfs(path),
  ports: () => currentPorts(),
};

// Redirects are not followed, so a request can never leave localhost.
const requestInit = (deps, headers) => ({
  headers,
  redirect: 'manual',
  signal: AbortSignal.timeout(deps.timeoutMs ?? STATUS_TIMEOUT_MS),
});

async function isServiceUp(deps, service) {
  try {
    const res = await deps.fetch(service.url, requestInit(deps));
    await res.body?.cancel();
    return service.isUp(res.status);
  } catch {
    return false;
  }
}

// The same check /status uses, for one service by name.
export function checkService(name, deps = realStatusDeps) {
  return isServiceUp(deps, servicesFor(portsOf(deps)).find((s) => s.name === name));
}

async function readApiKey(deps, path) {
  try {
    return (await deps.readFile(path)).match(API_KEY_PATTERN)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function apiGet(deps, api, key, path) {
  const res = await deps.fetch(`${api.base}${path}`, requestInit(deps, { 'X-Api-Key': key }));
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error('unexpected status');
  }
  return res.json();
}

function countWarnings(health) {
  if (!Array.isArray(health)) throw new Error('unexpected health format');
  return health.filter((check) => ['warning', 'error'].includes(String(check?.type).toLowerCase())).length;
}

function countActiveDownloads(queue) {
  if (!Array.isArray(queue?.records)) throw new Error('unexpected queue format');
  const active = queue.records.filter((r) => !['completed', 'failed'].includes(String(r?.status).toLowerCase()));
  // Sonarr lists a season pack once per episode, all under the same downloadId.
  const ids = active.map((r) => r.downloadId).filter(Boolean);
  return new Set(ids).size + active.filter((r) => !r.downloadId).length;
}

const orUnknown = (promise) => promise.catch(() => null);

async function collectApi(deps, api) {
  const key = await readApiKey(deps, api.config);
  if (!key) return { warnings: null, downloads: null };
  const [warnings, downloads] = await Promise.all([
    orUnknown(apiGet(deps, api, key, '/health').then(countWarnings)),
    api.queue ? orUnknown(apiGet(deps, api, key, '/queue?pageSize=500').then(countActiveDownloads)) : null,
  ]);
  return { warnings, downloads };
}

async function freeGb(deps, drive) {
  try {
    const { bavail, bsize } = await deps.statfs(`${drive}:\\`);
    const gb = Math.floor((bavail * bsize) / BYTES_PER_GB);
    return Number.isFinite(gb) && gb >= 0 ? gb : null;
  } catch {
    return null;
  }
}

// Never rejects: whatever cannot be checked comes back as down or null (unknown).
// Only what deps.services and deps.drives list is checked; a service left out is never contacted.
export async function collectStatus(deps) {
  const names = deps.services ?? SERVICE_NAMES;
  const ports = portsOf(deps);
  const services = servicesFor(ports).filter((s) => names.includes(s.name));
  const apis = apisFor(ports).filter((a) => names.includes(a.name));
  const drives = deps.drives ?? DEFAULT_DRIVES;
  const [up, apiData, free] = await Promise.all([
    Promise.all(services.map((s) => isServiceUp(deps, s))),
    Promise.all(apis.map((a) => collectApi(deps, a))),
    Promise.all(drives.map((d) => freeGb(deps, d))),
  ]);
  const snapshot = { services: {}, downloads: {}, warnings: {}, freeGb: {} };
  services.forEach((s, i) => (snapshot.services[s.name] = up[i]));
  apis.forEach((a, i) => {
    snapshot.warnings[a.name] = apiData[i].warnings;
    if (a.queue) snapshot.downloads[a.name] = apiData[i].downloads;
  });
  drives.forEach((d, i) => (snapshot.freeGb[d] = free[i]));
  return snapshot;
}

// One upload. Never rejects, so a failure here cannot affect the request cycle.
export function createStatusPass({ log, ...deps }) {
  let lastError = null;
  return async () => {
    try {
      await deps.mailbox('PUT', '/api/status', await collectStatus(deps));
      if (lastError) log('estado: se recuperó');
      lastError = null;
    } catch (err) {
      if (err.message !== lastError) log(`estado: error (${err.message})`);
      lastError = err.message;
    }
  };
}
