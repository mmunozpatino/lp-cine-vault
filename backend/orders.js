// Orders made from the app (the PC and the phone): saved first in <dataDir>\orders.json, then sent to Radarr or Sonarr the
// same way the Telegram bot does it (backend/bot/agent/core.js and series.js are reused, not copied: same folders,
// minimumAvailability, addOptions, tags and seasons). If the program is off, or everything was stopped on purpose, the order
// waits and the `orders` module of the service tries again with a growing wait, also after a restart.
//
// Rules that do not bend:
//  - The title, year and images come from the server's own lookup, never from the client.
//  - What is already in Radarr or Sonarr is not touched (a series only gets the seasons it lacks, as the bot does).
//  - Nothing here creates or changes a quality profile: every write goes through the guards below.
//  - Logs never carry titles or keys.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { noSubtitlesTagId, processRequest, QUALITY_PROFILE_ID } from './bot/agent/core.js';
import { guardSonarr, processSeriesRequest, SERIES_PROFILE_NAME } from './bot/agent/series.js';
import { mergeOrders } from './orders-merge.js';
import { PROFILE_KEYS } from './orders-search.js';

const MIN_RESEARCH_MS = 10 * 60 * 1000;
const BACKOFF_FIRST_MS = 15_000;
const BACKOFF_MAX_MS = 10 * 60 * 1000;
const FROZEN_RECHECK_MS = 30_000;
const TICK_MS = 15_000;
const SNAPSHOT_MS = 10_000;

const PROGRAM = { movie: 'Radarr', tv: 'Sonarr' };
const SOURCE = { movie: 'radarr', tv: 'sonarr' };

/** Radarr's writes, same idea as guardSonarr: a future bug cannot reach a profile, a rename, a move or a delete. */
export function guardRadarr(radarr) {
  return async (method, apiPath, body) => {
    const allowed =
      (method === 'GET' && !/rename|organize/i.test(apiPath)) ||
      (method === 'POST' && (apiPath === '/movie' || apiPath === '/tag')) ||
      (method === 'PUT' && /^\/movie\/\d+(\?moveFiles=false)?$/.test(apiPath)) ||
      (method === 'POST' && apiPath === '/command' && body?.name === 'MoviesSearch');
    if (!allowed) throw new Error(`Blocked Radarr call: ${method} ${apiPath}`);
    return radarr(method, apiPath, body);
  };
}

// --- orders.json ---

const isInt = (value) => Number.isInteger(value) && value > 0;
const STATES = new Set(['waiting', 'sent', 'failed']);

function validOrder(order) {
  return (
    order !== null &&
    typeof order === 'object' &&
    typeof order.id === 'string' &&
    /^o[a-f0-9]{8,24}$/.test(order.id) &&
    (order.type === 'movie' || order.type === 'tv') &&
    isInt(order.type === 'movie' ? order.tmdbId : order.tvdbId) &&
    typeof order.title === 'string' &&
    STATES.has(order.state)
  );
}

export function createOrderStore({ file }) {
  const read = () => {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
      return Array.isArray(data?.orders) ? data.orders.filter(validOrder) : [];
    } catch {
      return [];
    }
  };
  let orders = read();
  /** Atomic: a temporary file next to it, then a rename. Throws if it cannot, so nothing is sent without being saved. */
  function save() {
    mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, orders }, null, 2), { mode: 0o600 });
    renameSync(temporary, file);
  }
  return {
    all: () => orders,
    get: (id) => orders.find((order) => order.id === id) ?? null,
    reload() {
      orders = read();
    },
    save,
    add(order) {
      orders.push(order);
      try {
        save();
      } catch (error) {
        orders = orders.filter((item) => item !== order);
        throw error;
      }
    },
    remove(id) {
      const before = orders;
      orders = orders.filter((order) => order.id !== id);
      try {
        save();
      } catch (error) {
        orders = before;
        throw error;
      }
    },
  };
}

const publicView = (order) => ({
  id: order.id,
  type: order.type,
  tmdbId: order.tmdbId ?? null,
  tvdbId: order.tvdbId ?? null,
  title: order.title,
  year: order.year ?? null,
  poster: order.poster ?? null,
  profileKey: order.profileKey,
  profileName: order.profileName,
  requestedBy: order.requestedBy,
  createdAt: order.createdAt,
  seasons: order.seasons ?? [],
  state: order.state,
  reason: order.reason ?? null,
  waitReason: order.waitReason ?? null,
  nextAttemptAt: order.nextAttemptAt ?? null,
  addedByUs: Boolean(order.addedByUs),
  sentAt: order.sentAt ?? null,
});

const PROFILE_NAMES = { '1080-latino': '1080 Latino', '1080-subs': '1080 Subtitulado', '1080-any': '1080 Cualquiera', '4k-latino': '4K Latino', '4k-subs': '4K Subtitulado' };

const refKey = (order) => `${order.type}:${order.type === 'movie' ? order.tmdbId : order.tvdbId}`;
const isActive = (order) => order.state === 'waiting' || order.state === 'sent';
const stripIcon = (text) => String(text).replace(/^\S+\s+/u, '');

/** "1080 and up" or the name in the library settings: the usual profile when none is named. */
function defaultProfileId(type, qualityProfiles, library) {
  const name = type === 'movie' ? library?.movieProfile : library?.seriesProfile ?? SERIES_PROFILE_NAME;
  if (name) return qualityProfiles.find((profile) => profile.name === name)?.id ?? null;
  return type === 'movie' ? qualityProfiles.find((profile) => profile.id === QUALITY_PROFILE_ID)?.id ?? null : null;
}

export function createOrders({
  file,
  arr,
  search,
  profiles,
  library = () => ({}),
  features = () => ({ enabled: { servers: {} } }),
  isFrozen = () => false,
  qbitUp = async () => true,
  now = Date.now,
  log = { info() {}, warn() {}, error() {} },
  setTimer = setInterval,
  clearTimer = clearInterval,
}) {
  const store = createOrderStore({ file });
  const sending = new Set();
  const searchedAt = new Map();
  let timer = null;
  let ticking = null;
  let stopped = false;
  let snapshotAt = -Infinity;
  let snapshotCache = null;
  const on = (source) => features().enabled.servers[source] !== false;

  const radarrCall = guardRadarr((method, apiPath, body) => arr('radarr', method, apiPath, body));
  const sonarrCall = guardSonarr((method, apiPath, body) => arr('sonarr', method, apiPath, body));
  const callFor = (type) => (type === 'movie' ? radarrCall : sonarrCall);

  // --- Sending ---

  function markWaiting(order, waitReason, text, { backoff }) {
    order.state = 'waiting';
    order.waitReason = waitReason;
    order.reason = text;
    if (backoff) order.attempts = (order.attempts ?? 0) + 1;
    const wait = backoff ? Math.min(BACKOFF_FIRST_MS * 2 ** (order.attempts - 1), BACKOFF_MAX_MS) : FROZEN_RECHECK_MS;
    order.nextAttemptAt = new Date(now() + wait).toISOString();
    store.save();
  }

  function markFailed(order, text) {
    order.state = 'failed';
    order.reason = text;
    order.waitReason = null;
    order.nextAttemptAt = null;
    store.save();
  }

  /** Radarr or Sonarr answered with a final no (4xx other than a rejected key): the order cannot succeed as it is. */
  const isFinal = (error) => Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 403 && error.status !== 408 && error.status !== 429;

  async function sendMovie(order, entry) {
    const reports = [];
    await processRequest(
      { radarr: radarrCall, mailbox: async (_method, _path, body) => reports.push(body), state: { watch: [] }, now, library: library() },
      {
        id: order.id,
        tmdb_id: order.tmdbId,
        title: order.title,
        year: order.year,
        subtitles: !entry.noSubs,
        latino: entry.latino,
        ...(entry.profileName ? { profileName: entry.profileName } : {}),
      },
    );
    return { report: reports[0], preexisting: reports[0]?.status === 'exists' };
  }

  async function sendSeries(order, entry) {
    const found = await sonarrCall('GET', `/series?tvdbId=${order.tvdbId}`);
    const preexisting = (Array.isArray(found) ? found : []).some((show) => show.tvdbId === order.tvdbId);
    const reports = [];
    await processSeriesRequest(
      { sonarr: sonarrCall, mailbox: async (_method, _path, body) => reports.push(body), state: { seriesWatch: [], watch: [] }, now, saveState() {}, library: library() },
      {
        id: order.id,
        tvdb_id: order.tvdbId,
        title: order.title,
        year: order.year,
        seasons: order.seasons,
        subtitles: !entry.noSubs,
        latino: entry.latino,
        ...(entry.profileName ? { profileName: entry.profileName } : {}),
      },
    );
    return { report: reports[0], preexisting };
  }

  async function attemptNow(order) {
    const type = order.type;
    const program = PROGRAM[type];
    if (!on(SOURCE[type])) return markWaiting(order, 'off', `${program} está apagado en Programas y funciones. El pedido espera.`, { backoff: false });
    if (isFrozen()) return markWaiting(order, 'frozen', 'Todo está frenado a propósito. El pedido se manda cuando prendas todo de nuevo.', { backoff: false });
    if (on('qbittorrent') && !(await qbitUp().catch(() => false))) {
      return markWaiting(order, 'qbit', 'qBittorrent está apagado. El pedido se manda cuando vuelva.', { backoff: true });
    }
    try {
      const entry = (await profiles.choicesFor(SOURCE[type])).find((choice) => choice.key === order.profileKey);
      if (!entry) return markFailed(order, `${program} ya no tiene el perfil "${order.profileName}". Elegí otro y pedila de nuevo.`);
      const { report, preexisting } = type === 'movie' ? await sendMovie(order, entry) : await sendSeries(order, entry);
      if (!report) return markWaiting(order, 'down', `${program} no contestó. Se reintenta solo.`, { backoff: true });
      if (report.status === 'failed') return markFailed(order, stripIcon(report.text));
      order.state = 'sent';
      order.sentAt = new Date(now()).toISOString();
      order.waitReason = null;
      order.nextAttemptAt = null;
      order.addedByUs = report.status === 'added' && !preexisting;
      order.reason = report.status === 'exists' ? stripIcon(report.text) : null;
      store.save();
      log.info(`Pedido de la app mandado a ${program}.`);
    } catch (error) {
      if (isFinal(error)) return markFailed(order, `${program} rechazó el pedido${error.detail ? `: ${error.detail}` : '.'}`);
      markWaiting(order, 'down', `${program} está apagado o no responde. El pedido se manda solo cuando vuelva.`, { backoff: true });
      log.warn(`No se pudo mandar un pedido a ${program} (se reintenta).`);
    }
    return undefined;
  }

  async function attempt(order) {
    // Cancelled while it waited for its turn: nothing to send.
    if (sending.has(order.id) || !store.get(order.id)) return;
    sending.add(order.id);
    try {
      await attemptNow(order);
    } finally {
      sending.delete(order.id);
    }
  }

  async function tick() {
    if (stopped) return;
    const due = store.all().filter((order) => order.state === 'waiting' && (!order.nextAttemptAt || Date.parse(order.nextAttemptAt) <= now()));
    for (const order of due) {
      if (stopped) break;
      await attempt(order);
    }
  }

  const runTick = () => {
    ticking ??= tick()
      .catch(() => log.warn('Falló una pasada de pedidos de la app.'))
      .finally(() => {
        ticking = null;
      });
    return ticking;
  };

  // --- Creating ---

  /** If this title is in Radarr or Sonarr right now. Null when they cannot be asked. */
  async function existsInArr(order) {
    try {
      if (order.type === 'movie') return (await radarrCall('GET', `/movie?tmdbId=${order.tmdbId}`)).some((movie) => movie.tmdbId === order.tmdbId);
      return (await sonarrCall('GET', `/series?tvdbId=${order.tvdbId}`)).some((show) => show.tvdbId === order.tvdbId);
    } catch {
      return null;
    }
  }

  const coversSeasons = (order, wanted) => order.seasons === 'all' || (wanted !== 'all' && Array.isArray(order.seasons) && wanted.every((season) => order.seasons.includes(season)));

  // Two orders for the same title at the same time wait for each other, so the second one finds the first.
  const locks = new Map();
  async function create(body, context) {
    const lockKey = `${body?.type}:${body?.id}`;
    const run = (locks.get(lockKey) ?? Promise.resolve()).then(() => createNow(body, context));
    const tail = run.catch(() => {});
    locks.set(lockKey, tail);
    try {
      return await run;
    } finally {
      if (locks.get(lockKey) === tail) locks.delete(lockKey);
    }
  }

  async function createNow(body, { via }) {
    const type = body?.type;
    if (type !== 'movie' && type !== 'tv') return [400, { error: 'Tipo inválido.', code: 'bad-type' }];
    const id = body.id;
    if (!isInt(id) || id > 999_999_999) return [400, { error: 'Título inválido.', code: 'bad-id' }];
    if (!PROFILE_KEYS.includes(body.profile)) return [400, { error: 'Elegí cómo la querés.', code: 'bad-profile' }];
    let wanted = 'all';
    if (type === 'tv' && body.seasons !== undefined && body.seasons !== 'all') {
      const valid = Array.isArray(body.seasons) && body.seasons.length > 0 && body.seasons.length <= 100 && body.seasons.every((season) => isInt(season) && season <= 200);
      if (!valid) return [400, { error: 'Temporadas inválidas.', code: 'bad-seasons' }];
      wanted = [...new Set(body.seasons)].sort((a, b) => a - b);
    }
    if (!on(SOURCE[type])) return [409, { error: `${PROGRAM[type]} está apagado en Programas y funciones.`, code: 'off' }];

    // What the title is comes from the server's own lookup. Whatever the client says about it is ignored.
    let info = search.known(type, id);
    if (!info) {
      try {
        info = await search.lookup(type, id);
      } catch (error) {
        const down = error?.code !== 'off';
        return [503, { error: `${PROGRAM[type]} ${down ? 'está apagado o no responde' : 'está apagado'}. Buscá de nuevo cuando esté prendido.`, code: down ? 'down' : 'off' }];
      }
      if (!info) return [404, { error: 'No se encontró ese título.', code: 'not-found' }];
    }

    let seasons = wanted;
    if (type === 'movie') {
      if (info.status === 'library') return [409, { error: 'Ya está en Jellyfin.', code: 'in-library' }];
      seasons = [];
    } else if (info.status !== 'available') {
      // A series that is in Sonarr only takes the seasons it lacks.
      const missing = info.missingSeasons ?? [];
      seasons = wanted === 'all' ? missing : wanted.filter((season) => missing.includes(season));
      if (!seasons.length) return [409, { error: info.status === 'library' ? 'Ya tenés todas las temporadas.' : 'Ya está pedida.', code: info.status === 'library' ? 'in-library' : 'already-ordered' }];
    }

    // Asking twice for the same thing does not duplicate it.
    const key = `${type}:${id}`;
    const same = store.all().filter((order) => refKey(order) === key);
    for (const order of same.filter(isActive)) {
      if (type === 'tv' && !coversSeasons(order, seasons)) continue;
      if (order.state === 'sent' && (await existsInArr(order)) === false) {
        store.remove(order.id);
        continue;
      }
      return [200, { order: publicView(order), duplicate: true }];
    }
    if (type === 'movie' && info.status === 'ordered' && !same.some(isActive)) {
      return [409, { error: 'Ya está pedida.', code: 'already-ordered' }];
    }

    // A failed one is tried again with what was just chosen, in the same record.
    let order = same.find((item) => item.state === 'failed');
    const profileName = PROFILE_NAMES[body.profile];
    const fields = {
      type,
      tmdbId: type === 'movie' ? id : info.tmdbId ?? null,
      tvdbId: type === 'tv' ? id : null,
      title: info.title,
      year: info.year,
      poster: info.poster ?? null,
      profileKey: body.profile,
      profileName,
      requestedBy: via,
      createdAt: new Date(now()).toISOString(),
      seasons,
      state: 'waiting',
      reason: null,
      waitReason: null,
      attempts: 0,
      nextAttemptAt: new Date(now()).toISOString(),
      addedByUs: false,
    };
    try {
      if (order) {
        Object.assign(order, fields);
        store.save();
      } else {
        order = { id: `o${randomBytes(6).toString('hex')}`, ...fields };
        store.add(order);
      }
    } catch {
      return [500, { error: 'No se pudo guardar el pedido.', code: 'save-failed' }];
    }
    await attempt(order);
    if (order.state === 'sent') return [201, { order: publicView(order) }];
    if (order.state === 'failed') return [422, { error: order.reason, code: 'rejected', order: publicView(order) }];
    return [202, { order: publicView(order), queued: true }];
  }

  // --- Cancelling, searching again, another profile ---

  function cancel(id) {
    const order = store.get(id);
    if (!order) return [404, { error: 'Ese pedido no existe.', code: 'not-found' }];
    if (order.state === 'sent') return [409, { error: 'Ya está en Radarr o Sonarr: para sacarlo hace falta la contraseña de administrador.', code: 'sent' }];
    if (sending.has(order.id)) return [409, { error: 'Se está mandando ahora. Probá en un momento.', code: 'busy' }];
    try {
      store.remove(order.id);
    } catch {
      return [500, { error: 'No se pudo guardar el cambio.', code: 'save-failed' }];
    }
    return [200, { ok: true }];
  }

  const limited = (key) => {
    const last = searchedAt.get(key);
    if (last === undefined || now() - last >= MIN_RESEARCH_MS) return null;
    const retryAfterSec = Math.ceil((MIN_RESEARCH_MS - (now() - last)) / 1000);
    return [429, { error: `Ya se buscó hace poco. Probá de nuevo en ${Math.ceil(retryAfterSec / 60)} min.`, code: 'too-soon', retryAfterSec }];
  };

  async function findInArr(type, { tmdbId, tvdbId }) {
    if (type === 'movie') {
      const movies = await radarrCall('GET', `/movie?tmdbId=${tmdbId}`);
      return (Array.isArray(movies) ? movies : []).find((movie) => movie.tmdbId === tmdbId) ?? null;
    }
    const all = await sonarrCall('GET', '/series');
    return (Array.isArray(all) ? all : []).find((show) => (tvdbId && show.tvdbId === tvdbId) || (tmdbId && show.tmdbId === tmdbId)) ?? null;
  }

  /** The search command of Radarr or Sonarr for what still lacks files. Never more than once every 10 minutes per title. */
  async function runSearch(type, item) {
    if (type === 'movie') {
      await radarrCall('POST', '/command', { name: 'MoviesSearch', movieIds: [item.id] });
      return true;
    }
    const episodes = await sonarrCall('GET', `/episode?seriesId=${item.id}`);
    const missing = (Array.isArray(episodes) ? episodes : []).filter((episode) => episode.monitored && !episode.hasFile && episode.airDateUtc && Date.parse(episode.airDateUtc) <= now());
    if (!missing.length) return false;
    await sonarrCall('POST', '/command', { name: 'EpisodeSearch', episodeIds: missing.slice(0, 500).map((episode) => episode.id) });
    return true;
  }

  async function searchAgain(body) {
    const type = body?.type;
    const tmdbId = isInt(body?.tmdbId) ? body.tmdbId : null;
    const tvdbId = isInt(body?.tvdbId) ? body.tvdbId : null;
    if ((type !== 'movie' && type !== 'tv') || (!tmdbId && !tvdbId)) return [400, { error: 'Pedido inválido.', code: 'bad-request' }];
    if (!on(SOURCE[type])) return [409, { error: `${PROGRAM[type]} está apagado en Programas y funciones.`, code: 'off' }];
    const key = `${type}:${tmdbId ?? ''}:${tvdbId ?? ''}`;
    const wait = limited(key);
    if (wait) return wait;
    try {
      const item = await findInArr(type, { tmdbId, tvdbId });
      if (!item) return [404, { error: `No está en ${PROGRAM[type]}.`, code: 'not-found' }];
      if (type === 'movie' && item.hasFile) return [409, { error: 'Ya tiene el archivo.', code: 'has-file' }];
      if (!(await runSearch(type, item))) return [409, { error: 'No falta ningún capítulo ya emitido.', code: 'nothing-missing' }];
    } catch (error) {
      return [502, { error: `${PROGRAM[type]} no pudo buscar ahora.${error?.code === 'down' ? ' Está apagado o no responde.' : ''}`, code: 'unavailable' }];
    }
    searchedAt.set(key, now());
    return [200, { ok: true, message: 'Se buscó de nuevo. Si aparece una versión, empieza a bajar sola.' }];
  }

  /** Another profile for an order made through the app that has no files yet: changes the profile and tag, and searches again. */
  async function changeProfile(id, body) {
    const order = store.get(id);
    if (!order) return [404, { error: 'Ese pedido no existe.', code: 'not-found' }];
    if (order.state !== 'sent' || !order.addedByUs) {
      return [409, { error: 'Solo se puede cambiar el perfil de un pedido hecho desde la app y que todavía no bajó nada.', code: 'not-changeable' }];
    }
    if (!PROFILE_KEYS.includes(body?.profile)) return [400, { error: 'Elegí cómo la querés.', code: 'bad-profile' }];
    const type = order.type;
    const call = callFor(type);
    try {
      const qualityProfiles = await call('GET', '/qualityprofile');
      const entry = (await profiles.choicesFor(SOURCE[type])).find((choice) => choice.key === body.profile);
      if (!entry) return [409, { error: 'Ese perfil no existe en el servidor.', code: 'no-profile' }];
      const profileName = entry.latino ? '1080 Latino' : entry.profileName;
      const profileId = profileName ? qualityProfiles.find((profile) => profile.name === profileName)?.id : defaultProfileId(type, qualityProfiles, library());
      if (!profileId) return [409, { error: 'Ese perfil no existe en el servidor.', code: 'no-profile' }];
      const item = await findInArr(type, { tmdbId: order.tmdbId, tvdbId: order.tvdbId });
      if (!item) return [404, { error: `Ya no está en ${PROGRAM[type]}.`, code: 'not-found' }];
      const hasFiles = type === 'movie' ? Boolean(item.hasFile) : (item.statistics?.episodeFileCount ?? 0) > 0;
      if (hasFiles) return [409, { error: 'Ya bajó archivos: el perfil no se cambia para no reemplazarlos.', code: 'has-files' }];
      const subTag = await noSubtitlesTagId(call, { create: entry.noSubs });
      const others = (item.tags ?? []).filter((tag) => tag !== subTag);
      const tags = entry.noSubs && subTag !== null ? [...others, subTag] : others;
      await call('PUT', type === 'movie' ? `/movie/${item.id}` : `/series/${item.id}?moveFiles=false`, { ...item, qualityProfileId: profileId, tags });
      order.profileKey = entry.key;
      order.profileName = entry.name;
      store.save();
      searchedAt.delete(`${type}:${order.tmdbId ?? ''}:${order.tvdbId ?? ''}`);
      if (type === 'movie') await radarrCall('POST', '/command', { name: 'MoviesSearch', movieIds: [item.id] });
      else await runSearch('tv', item);
    } catch (error) {
      return [502, { error: `${PROGRAM[type]} no pudo cambiarlo ahora.${error?.code === 'down' ? ' Está apagado o no responde.' : ''}`, code: 'unavailable' }];
    }
    return [200, { ok: true, order: publicView(order) }];
  }

  // --- The list ---

  async function snapshot(local, downloads) {
    const wantMovies = local.some((order) => order.type === 'movie' && order.state === 'sent') && on('radarr');
    const wantSeries = (local.some((order) => order.type === 'tv' && order.state === 'sent') || downloads.some((item) => item.mediaType === 'tv')) && on('sonarr');
    if (!wantMovies && !wantSeries) return {};
    if (snapshotCache && now() - snapshotAt < SNAPSHOT_MS && snapshotCache.wantMovies === wantMovies && snapshotCache.wantSeries === wantSeries) return snapshotCache.value;
    const [movies, series] = await Promise.allSettled([wantMovies ? radarrCall('GET', '/movie') : null, wantSeries ? sonarrCall('GET', '/series') : null]);
    const value = {
      movies: movies.status === 'fulfilled' && Array.isArray(movies.value) ? movies.value : [],
      moviesOk: movies.status === 'fulfilled' && Array.isArray(movies.value),
      series: series.status === 'fulfilled' && Array.isArray(series.value) ? series.value : [],
      seriesOk: series.status === 'fulfilled' && Array.isArray(series.value),
    };
    snapshotCache = { wantMovies, wantSeries, value };
    snapshotAt = now();
    return value;
  }

  return {
    store,
    create,
    cancel,
    searchAgain,
    changeProfile,
    /** For the remover: an order from the app, or null. Only the fields it needs. */
    find(id) {
      const order = store.get(id);
      return order ? { id: order.id, type: order.type, tmdbId: order.tmdbId ?? null, tvdbId: order.tvdbId ?? null, state: order.state, addedByUs: Boolean(order.addedByUs) } : null;
    },
    /** After a confirmed removal in Radarr or Sonarr: the record has nothing left to say. */
    forget(id) {
      try {
        if (store.get(id)) store.remove(id);
      } catch {
        // Nothing sensible to do: the list ignores a sent order that is no longer in Radarr or Sonarr.
      }
    },
    /** GET /api/orders: one list without duplicates, from what the caller already read (status and library). */
    async list({ status = null, library: libraryList = null } = {}) {
      const local = store.all().map(publicView);
      const downloads = status?.downloads?.items ?? [];
      const rows = mergeOrders({
        local,
        snapshot: await snapshot(local, downloads),
        downloads,
        requests: status?.requests?.error ? [] : status?.requests?.items ?? [],
        ready: libraryList?.recent ?? [],
        paused: Boolean(status?.paused),
      });
      return [200, { items: rows, errors: { downloads: status?.downloads?.errors ?? [], requests: status?.requests?.error ?? null } }];
    },
    /** What the search shows as "Ya pedida": an order of ours that is waiting or sent. */
    localStatus(type, id) {
      return store.all().some((order) => refKey(order) === `${type}:${id}` && isActive(order)) ? 'ordered' : null;
    },
    /** The service module: it retries the waiting orders, also after a restart (the file is read again on start). */
    module: {
      name: 'orders',
      critical: false,
      async start() {
        stopped = false;
        store.reload();
        timer = setTimer(runTick, TICK_MS);
        timer?.unref?.();
        void runTick();
      },
      async stop() {
        stopped = true;
        if (timer) clearTimer(timer);
        timer = null;
        await ticking?.catch(() => {});
      },
    },
    tick: runTick,
  };
}
