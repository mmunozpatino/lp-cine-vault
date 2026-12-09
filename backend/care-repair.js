// The care's check of the programs' settings: the same "connect" and "quality" steps the installer runs (backend/setup/connect.js
// and quality.js, not copied), but only for what this app installed, only for programs that answer, and through a narrow gate.
//
// What is different from the installer:
//   - only the ids in `installedByUs` of setup.json (and only with mode "install"); never Jellyfin (it needs its password);
//   - qBittorrent's API key is never rotated (the bot uses it);
//   - everything goes through `guardedFetch`: the only writes that can get out are the ones in WRITES below. Nothing deletes,
//     nothing touches an indexer, no profile is written with a lower `minFormatScore`, no folder or file is created or moved;
//   - the credentials come from programs.json (`readPrograms`); they never leave this module.
// A result of "kept" (what was there is different, and somebody's choice) is not a problem. A "done" that wrote nothing
// ("ya estaba") is not a repair: `changed` says which one it was, counted from the writes that really went out.
import { readFile } from 'node:fs/promises';
import { samePath } from './setup/apps.js';
import { applyConnect } from './setup/connect.js';
import { portOf } from './setup/ports.js';
import { applyQuality } from './setup/quality.js';
import { CATEGORIES } from './setup/qbit.js';
import { readPrograms, readSetup } from './setup/state.js';

export const REPAIR_IDS = ['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent'];
const ARR = ['radarr', 'sonarr'];
const READS = new Set(['GET', 'HEAD']);

const asJson = (body) => {
  try {
    return typeof body === 'string' ? JSON.parse(body) : null;
  } catch {
    return null;
  }
};
const asForm = (body) => {
  try {
    return typeof body === 'string' ? [...new URLSearchParams(body).entries()] : null;
  } catch {
    return null;
  }
};

const BAZARR_KEYS = [
  /^settings-general-use_(radarr|sonarr)$/,
  /^settings-(radarr|sonarr)-(ip|port|apikey|only_monitored|excluded_tags)$/,
  /^settings-radarr-sync_only_monitored_movies$/,
  /^settings-sonarr-sync_only_monitored_(series|episodes)$/,
  /^languages-(enabled|profiles)$/,
  /^settings-general-(serie|movie)_default_(enabled|profile)$/,
];

/**
 * The gate. `fetchImpl(url, init)` is what the engine functions use; it only lets through reads and the writes below, and only to
 * 127.0.0.1 on the ports of the programs being looked at. `writes` counts, per program, the writes that really went out.
 * `blocked` lists what was refused (a bug, or somebody asking for something that is not allowed): the care reports it.
 */
export function createRepairGate({ fetchImpl, ports, folders, signal = null }) {
  const writes = new Map();
  const blocked = [];
  // The profile minimums seen in the program's answers: a PUT may keep or raise them, never lower.
  const minimums = new Map();

  const idOfPort = (url) => {
    if (url.hostname !== '127.0.0.1') return null;
    return REPAIR_IDS.find((id) => String(portOf(id, ports)) === url.port) ?? null;
  };

  const rules = (id, method, pathname, query, body) => {
    const json = () => asJson(body);
    if (ARR.includes(id)) {
      const root = id === 'radarr' ? folders.movies : folders.series;
      if (method === 'POST' && pathname === '/api/v3/rootfolder') return query === '' && samePath(json()?.path, root);
      if (method === 'PUT' && pathname === '/api/v3/config/naming') return query === '';
      if (method === 'POST' && pathname === '/api/v3/downloadclient') {
        const data = json();
        return query === '?forceSave=true' && data?.implementation === 'QBittorrent' && ['127.0.0.1', 'localhost'].includes(String(data.fields?.find((f) => f.name === 'host')?.value ?? ''));
      }
      if (method === 'POST' && (pathname === '/api/v3/customformat' || pathname === '/api/v3/qualityprofile')) return query === '';
      const put = /^\/api\/v3\/qualityprofile\/(\d+)$/.exec(pathname);
      if (method === 'PUT' && put) {
        const known = minimums.get(`${id}:${put[1]}`);
        const next = json()?.minFormatScore;
        // Unknown profile or no number: refused. A lower minimum than the one seen: refused (the Latino profile must keep its 1000).
        return query === '' && known !== undefined && Number.isFinite(next) && next >= known;
      }
      if (id === 'sonarr' && method === 'PUT' && /^\/api\/v3\/qualitydefinition\/\d+$/.test(pathname)) return query === '';
      return false;
    }
    if (id === 'prowlarr') {
      if (method === 'POST' && pathname === '/api/v1/applications') return query === '' && ['Radarr', 'Sonarr'].includes(json()?.implementation);
      return false;
    }
    if (id === 'bazarr') {
      if (method !== 'POST' || pathname !== '/api/system/settings' || query !== '') return false;
      const form = asForm(body);
      return Array.isArray(form) && form.length > 0 && form.every(([key]) => BAZARR_KEYS.some((rule) => rule.test(key)));
    }
    if (id === 'qbittorrent') {
      if (method === 'POST' && (pathname === '/api/v2/auth/login' || pathname === '/api/v2/auth/logout')) return true;
      if (method === 'POST' && pathname === '/api/v2/torrents/createCategory') {
        const form = Object.fromEntries(asForm(body) ?? []);
        const down = String(folders.downloads ?? '').replace(/[\\/]+$/, '').toLowerCase();
        const target = String(form.savePath ?? '').replace(/\//g, '\\').toLowerCase();
        return Object.values(CATEGORIES).includes(form.category) && down !== '' && target === `${down}\\${form.category}`;
      }
      return false;
    }
    return false;
  };

  async function gatedFetch(input, init = {}) {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
    const url = new URL(String(input));
    const method = String(init.method ?? 'GET').toUpperCase();
    const id = idOfPort(url);
    const refuse = (why) => {
      blocked.push(`${method} ${id ?? 'otro'} ${why}`);
      throw Object.assign(new Error('blocked'), { code: 'blocked' });
    };
    if (!id) refuse('destino');
    if (/indexer/i.test(url.pathname)) refuse('indexer');
    const isRead = READS.has(method);
    // Reading never needs a body; everything else has to be on the list, written down in `rules`.
    if (!isRead && !rules(id, method, url.pathname, url.search, init.body)) refuse(url.pathname);
    const merged = signal && init.signal ? AbortSignal.any([signal, init.signal]) : (init.signal ?? signal ?? undefined);
    const response = await fetchImpl(String(input), { ...init, signal: merged });
    if (isRead && ARR.includes(id) && /^\/api\/v3\/qualityprofile(\/\d+)?$/.test(url.pathname) && response.ok) {
      try {
        const data = await response.clone().json();
        for (const profile of Array.isArray(data) ? data : [data]) if (Number.isFinite(profile?.id)) minimums.set(`${id}:${profile.id}`, Number(profile.minFormatScore ?? 0));
      } catch {
        // Not readable: the PUT of that profile will be refused.
      }
    }
    // The creation of a profile gives its id back: its minimum is what it was created with.
    if (!isRead && response.ok && method === 'POST' && /\/qualityprofile$/.test(url.pathname)) {
      try {
        const data = await response.clone().json();
        if (Number.isFinite(data?.id)) minimums.set(`${id}:${data.id}`, Number(data.minFormatScore ?? 0));
      } catch {
        // Nothing to remember.
      }
    }
    const login = id === 'qbittorrent' && /\/auth\/(login|logout)$/.test(url.pathname);
    if (!isRead && !login && response.ok) writes.set(id, (writes.get(id) ?? 0) + 1);
    return response;
  }

  return { fetch: gatedFetch, writes, blocked };
}

/**
 * `createCareRepair({ dataDir, ports })` gives `repair({ ids, signal })` -> `{ results: [{ id, status, changed }] }`, where `status` is
 * 'done', 'kept', 'failed' or 'skipped'. Everything it uses from outside can be replaced (`readSetupFile`, `readProgramsFile`,
 * `fetchImpl`, `read`), so the tests run it against an in-memory Radarr, Sonarr, Prowlarr, Bazarr and qBittorrent.
 */
export function createCareRepair({
  dataDir,
  ports = () => ({}),
  fetchImpl = (url, init) => fetch(url, init),
  read = readFile,
  readSetupFile = readSetup,
  readProgramsFile = readPrograms,
  log = { info() {}, warn() {}, error() {} },
}) {
  return async function repair({ ids = [], signal = null } = {}) {
    const setup = await readSetupFile(dataDir);
    const out = [];
    if (!setup || setup.state !== 'done' || setup.mode !== 'install') return { results: out };
    const ours = Array.isArray(setup.installedByUs) ? setup.installedByUs.filter((id) => REPAIR_IDS.includes(id)) : [];
    const folders = setup.folders ?? {};
    const mine = ids.filter((id) => ours.includes(id));
    if (!mine.length || typeof folders.movies !== 'string' || typeof folders.series !== 'string' || typeof folders.downloads !== 'string') return { results: out };

    const programs = await readProgramsFile(dataDir);
    const currentPorts = ports();
    const gate = createRepairGate({ fetchImpl, ports: currentPorts, folders, signal });
    // qBittorrent without its own user and password cannot be logged into: it is left out (and so is its download client).
    const available = mine.filter((id) => id !== 'qbittorrent' || programs.qbittorrent);
    const ctx = {
      fetchImpl: gate.fetch,
      read,
      ports: currentPorts,
      folders,
      available,
      qbitCreds: available.includes('qbittorrent') ? programs.qbittorrent : null,
      rotateKey: false,
    };
    const found = [];
    found.push(...(await applyConnect(ctx)).results);
    found.push(...(await applyQuality({ available: available.filter((id) => ARR.includes(id)), ours }, ctx)));

    for (const id of mine) {
      if (!available.includes(id)) {
        out.push({ id, status: 'skipped', changed: false });
        continue;
      }
      const mineResults = found.filter((item) => item.id === id);
      const status = mineResults.some((item) => item.status === 'failed') ? 'failed' : mineResults.some((item) => item.status === 'done') ? 'done' : 'kept';
      out.push({ id, status, changed: (gate.writes.get(id) ?? 0) > 0 });
    }
    if (gate.blocked.length) {
      log.warn?.(`Cuidado: la revisión de configuración pidió algo que no está permitido (${gate.blocked.length}) y se frenó`);
      for (const item of out) if (item.status !== 'skipped') item.status = 'failed';
    }
    return { results: out };
  };
}
