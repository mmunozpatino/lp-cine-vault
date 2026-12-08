// Searching and choosing a quality profile to order a movie or a series from the app. Everything here only READS:
// Radarr and Sonarr do the searching themselves (their lookup uses TMDB and TVDB), so the app needs no key of its own.
// The reading goes through `arr(source, method, path, body)`, which the server wires with each program's key (the keys never
// come in here); tests use fakes. Nothing here creates or changes a quality profile.

import { QUALITY_PROFILE_ID } from './bot/agent/core.js';
import { SERIES_PROFILE_NAME } from './bot/agent/series.js';

export const POSTER_HOSTS = ['image.tmdb.org', 'artworks.thetvdb.com'];
export const MAX_RESULTS = 20;

/** Only https posters from the two known image hosts. TMDB's "original" size is far too big for a thumbnail. */
export function safePoster(url) {
  if (typeof url !== 'string' || url.length > 400) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !POSTER_HOSTS.includes(parsed.hostname) || parsed.username || parsed.password || parsed.port) return null;
  return parsed.href.replace('/t/p/original/', '/t/p/w342/');
}

const list = (value) => (Array.isArray(value) ? value : []);
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const positive = (value) => (Number.isInteger(value) && value > 0 ? value : null);

function posterOf(raw) {
  const image = list(raw.images).find((item) => item?.coverType === 'poster');
  return safePoster(image?.remoteUrl);
}

/** What the app shows of one lookup result, without the state (that depends on the library). Null if it is unusable. */
export function normalizeLookup(type, raw) {
  const id = positive(type === 'movie' ? raw?.tmdbId : raw?.tvdbId);
  const title = text(raw?.title, 200);
  if (!id || !title) return null;
  return {
    type,
    id,
    title,
    year: positive(raw.year),
    overview: text(raw.overview, 1200) || null,
    runtime: positive(raw.runtime),
    seasons:
      type === 'tv'
        ? list(raw.seasons)
            .filter((season) => Number.isInteger(season?.seasonNumber) && season.seasonNumber > 0)
            .map((season) => ({ number: season.seasonNumber, episodes: positive(season.statistics?.totalEpisodeCount) }))
        : [],
    poster: posterOf(raw),
  };
}

/** Seasons of a series already in Sonarr that are not (fully) there. When it is only ordered, just the ones not monitored. */
export function missingSeasonsOf(raw, { onlyUnmonitored }) {
  return list(raw.seasons)
    .filter((season) => Number.isInteger(season?.seasonNumber) && season.seasonNumber > 0)
    .filter((season) => {
      if (!season.monitored) return true;
      if (onlyUnmonitored) return false;
      const stats = season.statistics;
      return Boolean(stats) && stats.episodeFileCount < stats.episodeCount;
    })
    .map((season) => season.seasonNumber);
}

const STATUS_TEXT = { available: 'Disponible para pedir', library: 'Ya está en Jellyfin' };
export const orderedText = (detail) => `Ya pedida: ${detail}`;

export function createArrClient({ config, readKey, fetchImpl = fetch, timeoutMs = 8000 }) {
  return async function arr(source, method, path, body) {
    const service = config.services[source];
    let key;
    try {
      key = await readKey(source);
    } catch {
      throw Object.assign(new Error(`No se pudo leer la clave de ${source}`), { code: 'error' });
    }
    let response;
    try {
      response = await fetchImpl(`${service.url}/api/v3${path}`, {
        method,
        redirect: 'manual',
        headers: { 'X-Api-Key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw Object.assign(new Error(`${source} no responde`), { code: 'down' });
    }
    const raw = await response.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const detail = Array.isArray(data) ? data.map((entry) => entry?.errorMessage).filter(Boolean).join('; ') : data?.message ?? data?.error;
      // Without the query string: it can hold titles.
      const error = new Error(`${method} ${path.split('?')[0]} -> ${response.status}`);
      error.status = response.status;
      error.detail = typeof detail === 'string' ? detail.slice(0, 300) : undefined;
      error.code = response.status === 401 || response.status === 403 ? 'error' : response.status >= 500 ? 'down' : 'rejected';
      throw error;
    }
    return data;
  };
}

const SOURCE_OF = { movie: 'radarr', tv: 'sonarr' };
const SOURCE_NAME = { radarr: 'Radarr', sonarr: 'Sonarr' };
const warningOf = (source, error) => ({
  source,
  code: error?.code === 'down' ? 'down' : 'error',
  message: error?.code === 'down' ? `${SOURCE_NAME[source]} está apagado o no responde.` : `${SOURCE_NAME[source]} no pudo buscar ahora.`,
});

export function createSearch({ arr, features = () => ({ enabled: { servers: {} } }), now = Date.now, ttlMs = 60_000, knownMs = 6 * 60 * 60_000, localStatus = () => null }) {
  const cache = new Map();
  const known = new Map();
  const on = (source) => features().enabled.servers[source] !== false;

  /** Same lookup at the same time (or just now) shares one call. Failures are never kept. */
  function shared(source, term, path) {
    const key = `${source}\n${term.toLowerCase()}`;
    const hit = cache.get(key);
    if (hit && (hit.promise || now() - hit.at < ttlMs)) return hit.promise ?? Promise.resolve(hit.value);
    const promise = arr(source, 'GET', path).then(
      (value) => {
        cache.set(key, { at: now(), value: list(value) });
        return list(value);
      },
      (error) => {
        cache.delete(key);
        throw error;
      },
    );
    cache.set(key, { promise });
    if (cache.size > 60) cache.delete(cache.keys().next().value);
    return promise;
  }

  /** "Bajando" or "pendiente" for what is already in Radarr or Sonarr: one queue read per source, and only if needed. */
  async function queued(source) {
    try {
      const queue = await arr(source, 'GET', '/queue?pageSize=500');
      return new Set(list(queue?.records).map((record) => (source === 'radarr' ? record.movieId : record.seriesId)));
    } catch {
      return new Set();
    }
  }

  function classify(type, raw, entry, queue) {
    const inArr = Number(raw.id) > 0;
    if (!inArr) {
      const local = localStatus(type, entry.id);
      return local ? { status: 'ordered', detail: 'pendiente' } : { status: 'available' };
    }
    if (type === 'movie') {
      if (raw.hasFile) return { status: 'library' };
      return { status: 'ordered', detail: queue?.has(raw.id) ? 'bajando' : 'pendiente' };
    }
    const files = raw.statistics?.episodeFileCount ?? 0;
    if (files > 0) return { status: 'library', missingSeasons: missingSeasonsOf(raw, { onlyUnmonitored: false }) };
    return { status: 'ordered', detail: queue?.has(raw.id) ? 'bajando' : 'pendiente', missingSeasons: missingSeasonsOf(raw, { onlyUnmonitored: true }) };
  }

  function remember(entry) {
    const key = `${entry.type}-${entry.id}`;
    known.delete(key);
    known.set(key, { at: now(), entry });
    while (known.size > 300) known.delete(known.keys().next().value);
  }

  async function searchOne(type, term) {
    const source = SOURCE_OF[type];
    const path = type === 'movie' ? `/movie/lookup?term=${encodeURIComponent(term)}` : `/series/lookup?term=${encodeURIComponent(term)}`;
    const raws = await shared(source, term, path);
    const pairs = raws.map((raw) => [raw, normalizeLookup(type, raw)]).filter(([, entry]) => entry);
    const needQueue = pairs.some(([raw]) => Number(raw.id) > 0 && !raw.hasFile);
    const queue = needQueue ? await queued(source) : null;
    return pairs.map(([raw, entry]) => {
      const state = classify(type, raw, entry, queue);
      const result = {
        ...entry,
        status: state.status,
        statusText: state.status === 'ordered' ? orderedText(state.detail) : STATUS_TEXT[state.status],
        ...(state.missingSeasons ? { missingSeasons: state.missingSeasons } : {}),
      };
      remember(result);
      return result;
    });
  }

  return {
    /** GET /api/search. [status, body]. If one source fails the other one's results still come, with a warning. */
    async search({ q, type = 'all' } = {}) {
      const term = typeof q === 'string' ? q.trim().replace(/\s+/g, ' ') : '';
      if (term.length < 2 || term.length > 100) return [400, { error: 'Escribí entre 2 y 100 letras para buscar.', code: 'bad-query' }];
      if (!['all', 'movie', 'tv'].includes(type)) return [400, { error: 'Tipo inválido.', code: 'bad-type' }];
      const types = type === 'all' ? ['movie', 'tv'] : [type];
      const warnings = [];
      const groups = await Promise.all(
        types.map(async (kind) => {
          const source = SOURCE_OF[kind];
          if (!on(source)) {
            warnings.push({ source, code: 'off', message: `${SOURCE_NAME[source]} está apagado en Programas y funciones.` });
            return null;
          }
          try {
            return await searchOne(kind, term);
          } catch (error) {
            warnings.push(warningOf(source, error));
            return null;
          }
        }),
      );
      if (groups.every((group) => group === null)) {
        return [502, { error: warnings.map((warning) => warning.message).join(' '), code: 'unavailable', warnings, results: [] }];
      }
      // Interleaved, so "Todo" shows the best of both kinds when there is a cap.
      const results = [];
      const lists = groups.map((group) => group ?? []);
      for (let index = 0; results.length < MAX_RESULTS && lists.some((items) => index < items.length); index += 1) {
        for (const items of lists) if (index < items.length && results.length < MAX_RESULTS) results.push(items[index]);
      }
      return [200, { q: term, type, results, warnings }];
    },

    /** What the server itself saw for this title on a search (never what a client says). Null if it has not seen it. */
    known(type, id) {
      const hit = known.get(`${type}-${id}`);
      if (!hit || now() - hit.at > knownMs) return null;
      return hit.entry;
    },

    /** The same lookup by id, for a title that was not searched in this run. Throws with `code` if the program fails. */
    async lookup(type, id) {
      const source = SOURCE_OF[type];
      if (!on(source)) throw Object.assign(new Error('apagado'), { code: 'off' });
      let raw;
      try {
        raw = type === 'movie' ? await arr('radarr', 'GET', `/movie/lookup/tmdb?tmdbId=${id}`) : list(await arr('sonarr', 'GET', `/series/lookup?term=tvdb:${id}`)).find((item) => item?.tvdbId === id);
      } catch (error) {
        if (error?.status === 404) return null;
        throw error;
      }
      const entry = raw ? normalizeLookup(type, raw) : null;
      if (!entry || entry.id !== id) return null;
      const state = classify(type, raw, entry, null);
      return { ...entry, status: state.status, ...(state.missingSeasons ? { missingSeasons: state.missingSeasons } : {}) };
    },
  };
}

// --- Quality profiles to choose from ---

export const PROFILE_KEYS = ['1080-latino', '1080-subs', '1080-any', '4k-latino', '4k-subs'];

const PROFILE_TEXT = {
  '1080-latino': { name: '1080 Latino', hint: 'Doblada al español latino' },
  '1080-subs': { name: '1080 Subtitulado', hint: 'Idioma original con subtítulos en español' },
  '1080-any': { name: '1080 Cualquiera', hint: 'Lo primero que aparezca' },
  '4k-latino': { name: '4K Latino', hint: 'En 4K, doblada al español latino' },
  '4k-subs': { name: '4K Subtitulado', hint: 'En 4K, con subtítulos en español' },
};

/**
 * The choices that exist for one program, from its quality profiles (read only). Each one says how to send it:
 * `latino` (the bot's own flag: it looks up "1080 Latino" itself), `profileName` (a profile to use by name; null means
 * the usual default profile) and `noSubs` (the "sin-subs" tag, so Bazarr leaves it alone).
 */
export function buildProfileChoices(source, qualityProfiles, library = {}) {
  const names = new Set(list(qualityProfiles).map((profile) => profile?.name));
  const has = (name) => names.has(name);
  const defaultExists =
    source === 'radarr'
      ? library?.movieProfile
        ? has(library.movieProfile)
        : list(qualityProfiles).some((profile) => profile?.id === QUALITY_PROFILE_ID)
      : has(library?.seriesProfile ?? SERIES_PROFILE_NAME);
  const choices = [];
  const add = (key, send) => choices.push({ key, ...PROFILE_TEXT[key], ...send });
  if (has('1080 Latino')) add('1080-latino', { latino: true, profileName: null, noSubs: true });
  if (has('1080 Subtitulado')) add('1080-subs', { latino: false, profileName: '1080 Subtitulado', noSubs: false });
  else if (defaultExists) add('1080-subs', { latino: false, profileName: null, noSubs: false });
  if (defaultExists) add('1080-any', { latino: false, profileName: null, noSubs: true });
  if (has('4K Latino')) add('4k-latino', { latino: false, profileName: '4K Latino', noSubs: true });
  if (has('4K Subtitulado')) add('4k-subs', { latino: false, profileName: '4K Subtitulado', noSubs: false });
  return choices;
}

export function createProfiles({ arr, features = () => ({ enabled: { servers: {} } }), library = () => ({}) }) {
  const on = (source) => features().enabled.servers[source] !== false;

  async function choicesFor(source) {
    return buildProfileChoices(source, await arr(source, 'GET', '/qualityprofile'), library());
  }

  return {
    choicesFor,
    /** GET /api/order-profiles. A program that fails leaves its list empty and says so. */
    async list() {
      const warnings = [];
      const result = {};
      for (const [kind, source] of Object.entries(SOURCE_OF)) {
        let choices = [];
        if (!on(source)) warnings.push({ source, code: 'off', message: `${SOURCE_NAME[source]} está apagado en Programas y funciones.` });
        else {
          try {
            choices = await choicesFor(source);
          } catch (error) {
            warnings.push(warningOf(source, error));
          }
        }
        const view = choices.map(({ key, name, hint }) => ({ key, name, hint }));
        result[kind] = { profiles: view, default: view.find((choice) => choice.key === '1080-latino')?.key ?? view[0]?.key ?? null };
      }
      return [200, { ...result, warnings }];
    },
  };
}
