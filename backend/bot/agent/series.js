// One polling pass for TV series, next to the movie pass in core.js. All I/O comes
// in through `deps` (sonarr, mailbox, state, now, saveState), so tests need no network.
//
// HARD RULE: the existing library must not change. Series already in Sonarr keep their
// path and files; only requested seasons get monitored and only missing episodes searched.
import { NO_RELEASE_AFTER_MS, noSubtitlesTagId } from './core.js';

export const SERIES_ROOT_FOLDER = 'F:\\Series';
export const SERIES_PROFILE_NAME = '1080 and up';
// Requires Latin American Spanish audio; created by setup/sonarr-latino.ps1.
export const LATINO_SERIES_PROFILE_NAME = '1080 Latino';

const missingLatinoProfile = () =>
  `❌ Sonarr no tiene el perfil "${LATINO_SERIES_PROFILE_NAME}". Hay que ejecutar setup/sonarr-latino.ps1 en la PC.`;

const choiceText = (request) => {
  if (request.latino === true) return ' Solo acepta versiones con audio en español latino. Sin subtítulos automáticos.';
  return request.subtitles === false ? ' Sin subtítulos automáticos.' : '';
};

const SEARCH_COMMANDS = new Set(['EpisodeSearch', 'SeasonSearch']);

// Every Sonarr write goes through this list, so a future bug can't reach a rename,
// organize or move endpoint: moveFiles=false is part of the only accepted PUT.
export function guardSonarr(sonarr) {
  return async (method, path, body) => {
    const allowed =
      (method === 'GET' && !/rename|organize/i.test(path)) ||
      (method === 'POST' && path === '/series') ||
      (method === 'POST' && path === '/tag') ||
      (method === 'PUT' && /^\/series\/\d+\?moveFiles=false$/.test(path)) ||
      (method === 'POST' && path === '/command' && SEARCH_COMMANDS.has(body?.name));
    if (!allowed) throw new Error(`Blocked Sonarr call: ${method} ${path}`);
    return sonarr(method, path, body);
  };
}

const seriesName = (r) => (r.year ? `${r.title} (${r.year})` : r.title);

const seasonsText = (numbers) =>
  numbers.length === 1 ? `temporada ${numbers[0]}` : `temporadas ${numbers.join(', ')}`;

const requestText = (r) =>
  `${seriesName(r)}, ${r.seasons === 'all' ? 'todas las temporadas' : Array.isArray(r.seasons) ? seasonsText(r.seasons) : `temporada ${r.seasons}`}`;

const isAired = (episode, now) => Boolean(episode.airDateUtc) && Date.parse(episode.airDateUtc) <= now;

// Specials (season 0) are never part of a request. TMDB and TVDB can number seasons
// differently, so a single season is only valid if Sonarr knows it too.
function resolveSeasons(wanted, seasons) {
  const known = seasons.map((s) => s.seasonNumber).filter((n) => n > 0).sort((a, b) => a - b);
  if (wanted === 'all') return known;
  // The app can ask for several seasons at once (the bot always asks for one or all).
  if (Array.isArray(wanted)) return known.filter((n) => wanted.some((w) => String(w) === String(n)));
  return known.filter((n) => String(n) === String(wanted));
}

class Rejected extends Error {}

// Only a rejected write is final. Outages and auth problems stay pending and are retried.
async function write(call) {
  try {
    return await call();
  } catch (err) {
    if (err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403) {
      throw new Rejected(err.detail ?? 'sin detalle');
    }
    throw err;
  }
}

async function addNewSeries({ sonarr, library }, request, finish) {
  const found = await sonarr('GET', `/series/lookup?term=tvdb:${request.tvdb_id}`);
  const lookup = (found ?? []).find((s) => s.tvdbId === request.tvdb_id);
  if (!lookup) return finish('failed', `❌ Sonarr no encontró ${seriesName(request)} en TVDB.`);

  const numbers = resolveSeasons(request.seasons, lookup.seasons ?? []);
  if (!numbers.length) return finish('failed', `❌ Sonarr no tiene esa temporada de ${seriesName(request)}.`);

  const profiles = await sonarr('GET', '/qualityprofile');
  const latino = request.latino === true;
  const profileName = latino ? LATINO_SERIES_PROFILE_NAME : request.profileName ?? library?.seriesProfile ?? SERIES_PROFILE_NAME;
  const profile = profiles.find((p) => p.name === profileName);
  if (!profile) return finish('failed', latino ? missingLatinoProfile() : `❌ Sonarr no tiene el perfil "${profileName}".`);

  const noSubtitles = request.subtitles === false;
  const tags = noSubtitles ? [await write(() => noSubtitlesTagId(sonarr, { create: true }))] : [];

  // No `path` and no addOptions.monitor: Sonarr builds the folder from the root, and
  // its "monitor" presets would override the per-season flags sent here.
  const added = await write(() =>
    sonarr('POST', '/series', {
      title: lookup.title,
      year: lookup.year,
      tvdbId: lookup.tvdbId,
      titleSlug: lookup.titleSlug,
      images: lookup.images,
      seriesType: lookup.seriesType,
      seasons: (lookup.seasons ?? []).map((s) => ({
        seasonNumber: s.seasonNumber,
        monitored: numbers.includes(s.seasonNumber),
      })),
      qualityProfileId: profile.id,
      rootFolderPath: library?.seriesFolder ?? SERIES_ROOT_FOLDER,
      seasonFolder: true,
      monitored: true,
      monitorNewItems: 'none',
      tags,
      addOptions: { ignoreEpisodesWithFiles: true, searchForMissingEpisodes: true },
    }),
  );
  return finish(
    'added',
    `✅ Agregada a Sonarr: ${seriesName(request)}, ${seasonsText(numbers)}. Ya la está buscando.${choiceText(request)}`,
    { seriesId: added.id, seasons: numbers },
  );
}

async function updateExistingSeries({ sonarr, now }, request, series, finish) {
  const numbers = resolveSeasons(request.seasons, series.seasons ?? []);
  if (!numbers.length) return finish('failed', `❌ Sonarr no tiene esa temporada de ${seriesName(request)}.`);

  const episodes = await sonarr('GET', `/episode?seriesId=${series.id}`);
  const plans = numbers.map((number) => {
    const inSeason = episodes.filter((e) => e.seasonNumber === number);
    const withoutFile = inSeason.filter((e) => !e.hasFile);
    return {
      number,
      inSeason,
      missing: withoutFile.filter((e) => isAired(e, now())),
      upcoming: withoutFile.filter((e) => !isAired(e, now())),
      wasMonitored: series.seasons.some((s) => s.seasonNumber === number && s.monitored),
    };
  });
  // Empty must not read as "all present": Sonarr may not have the episode list yet.
  if (plans.every((p) => !p.inSeason.length)) {
    return finish('failed', `❌ Sonarr todavía no tiene episodios de ${requestText(request)}. Probá de nuevo más tarde.`);
  }

  // A season with every episode on disk stays exactly as it is, even within "Todas".
  const targets = plans.filter((p) => p.missing.length || p.upcoming.length);
  if (!targets.length) return finish('exists', `✅ Ya la tenés: ${requestText(request)}. No cambié nada.`);

  // The profile belongs to the whole series. Switching one with files on disk could make Sonarr
  // replace them with Latino versions, so that is left for the user to decide in Sonarr.
  let qualityProfileId = series.qualityProfileId;
  if (request.latino === true) {
    const profile = (await sonarr('GET', '/qualityprofile')).find((p) => p.name === LATINO_SERIES_PROFILE_NAME);
    if (!profile) return finish('failed', missingLatinoProfile());
    if (series.qualityProfileId !== profile.id) {
      if (episodes.some((e) => e.hasFile)) {
        return finish(
          'failed',
          `❌ ${seriesName(request)} ya está en Sonarr con otro perfil y tiene episodios bajados. El audio latino vale para toda la serie, así que no lo cambié para no reemplazar lo que ya tenés. Si lo querés igual, cambiale el perfil a "${LATINO_SERIES_PROFILE_NAME}" en Sonarr.`,
        );
      }
      qualityProfileId = profile.id;
    }
  }

  // The choice applies to the whole series: Bazarr's exclusion works per series, not per season.
  const currentTags = series.tags ?? [];
  let tags = currentTags;
  if (request.subtitles === false) {
    const id = await write(() => noSubtitlesTagId(sonarr, { create: true }));
    if (!currentTags.includes(id)) tags = [...currentTags, id];
  } else if (request.subtitles === true && currentTags.length) {
    const id = await noSubtitlesTagId(sonarr, { create: false });
    tags = currentTags.filter((t) => t !== id);
  }
  const tagsChanged = tags.length !== currentTags.length;
  const profileChanged = qualityProfileId !== series.qualityProfileId;

  if (!series.monitored || tagsChanged || profileChanged || targets.some((t) => !t.wasMonitored)) {
    const numbersToMonitor = new Set(targets.map((t) => t.number));
    const updated = {
      ...series,
      monitored: true,
      tags,
      qualityProfileId,
      // Imported series say "all", which was inert while unmonitored. Keep future
      // seasons from downloading on their own now that the series is monitored.
      monitorNewItems: series.monitored ? series.monitorNewItems : 'none',
      seasons: series.seasons.map((s) => (numbersToMonitor.has(s.seasonNumber) ? { ...s, monitored: true } : s)),
    };
    await write(() => sonarr('PUT', `/series/${series.id}?moveFiles=false`, updated));
  }

  // Season search so packs qualify, but only where nothing is on disk. Anywhere else,
  // the exact missing episodes. A monitored season can hold unmonitored episodes,
  // which a season search would skip.
  const episodeIds = [];
  const searching = targets.filter((t) => t.missing.length);
  for (const t of searching) {
    const noFiles = t.inSeason.every((e) => !e.hasFile);
    if (noFiles && (!t.wasMonitored || t.missing.every((e) => e.monitored))) {
      await write(() => sonarr('POST', '/command', { name: 'SeasonSearch', seriesId: series.id, seasonNumber: t.number }));
    } else {
      episodeIds.push(...t.missing.map((e) => e.id));
    }
  }
  if (episodeIds.length) await write(() => sonarr('POST', '/command', { name: 'EpisodeSearch', episodeIds }));

  if (!searching.length) {
    return finish(
      'added',
      `✅ Ya tenés lo emitido de ${requestText(request)}. Lo que falta se baja cuando salga.`,
    );
  }
  const count = searching.reduce((sum, t) => sum + t.missing.length, 0);
  return finish(
    'added',
    `✅ ${seriesName(request)} ya estaba en Sonarr. Busco ${count === 1 ? 'el episodio que falta' : `los ${count} episodios que faltan`} (${seasonsText(searching.map((t) => t.number))}). Lo que ya tenés no se toca.${request.latino === true ? ' Solo acepta versiones con audio en español latino.' : ''}${request.subtitles === false ? ' Sin subtítulos automáticos para esta serie.' : ''}`,
    { seriesId: series.id, seasons: searching.map((t) => t.number) },
  );
}

export async function processSeriesRequest(ctx, request) {
  const { sonarr, mailbox, state, now, saveState } = ctx;
  const report = (status, text) => mailbox('POST', `/api/series/requests/${request.id}/result`, { status, text });

  // Sonarr already took this one and only the report was lost: send it again, change nothing.
  const unreported = state.seriesWatch.find((i) => i.requestId === request.id && i.pendingResult);
  if (unreported) {
    await report(unreported.pendingResult.status, unreported.pendingResult.text);
    delete unreported.pendingResult;
    return;
  }

  // Saved before reporting, so a failed report can't make the next pass repeat the work.
  const finish = async (status, text, watch) => {
    if (!watch) return report(status, text);
    const item = {
      requestId: request.id,
      label: requestText(request),
      addedAt: now(),
      pendingResult: { status, text },
      ...watch,
    };
    state.seriesWatch.push(item);
    saveState(state);
    await report(status, text);
    delete item.pendingResult;
  };

  if (!Number.isInteger(request.tvdb_id) || request.tvdb_id <= 0) {
    return finish('failed', `❌ ${seriesName(request)} no tiene ID de TVDB: no se puede pedir automáticamente.`);
  }
  try {
    // Filtered here too: the id is the only thing tying this request to a library series.
    const found = await sonarr('GET', `/series?tvdbId=${request.tvdb_id}`);
    const existing = (found ?? []).find((s) => s.tvdbId === request.tvdb_id);
    if (existing) await updateExistingSeries(ctx, request, existing, finish);
    else await addNewSeries(ctx, request, finish);
  } catch (err) {
    if (!(err instanceof Rejected)) throw err;
    await report('failed', `❌ Sonarr rechazó ${requestText(request)}: ${err.message}`);
  }
}

// Returns false once the item needs no more watching.
async function checkItem({ sonarr, mailbox, now }, item, queueRecords) {
  const notify = (text) => mailbox('POST', `/api/series/requests/${item.requestId}/notify`, { text });
  try {
    await sonarr('GET', `/series/${item.seriesId}`);
  } catch (err) {
    if (err.status === 404) return false; // removed from Sonarr by hand
    throw err;
  }
  const episodes = (await sonarr('GET', `/episode?seriesId=${item.seriesId}`)).filter((e) =>
    item.seasons.includes(e.seasonNumber),
  );
  const aired = episodes.filter((e) => isAired(e, now()));
  const missing = aired.filter((e) => !e.hasFile);

  // A new series has no episodes until Sonarr refreshes it: that is not "ready".
  if (aired.length && !missing.length) {
    const complete = episodes.every((e) => e.hasFile);
    await notify(
      complete
        ? `🎬 ${item.label}: ya está lista en la biblioteca.`
        : `🎬 ${item.label}: ya está todo lo emitido. Lo que falta se baja cuando salga.`,
    );
    return false;
  }

  const inQueue = queueRecords.filter(
    (r) => r.seriesId === item.seriesId && (r.seasonNumber == null || item.seasons.includes(r.seasonNumber)),
  );
  // A torrent paused from /pause isn't downloading, but it did find a version.
  const downloading = inQueue.some((r) => r.status !== 'paused');
  if (downloading) {
    if (!item.downloadNotified) {
      await notify(`⬇️ Bajando ${item.label}.`);
      item.downloadNotified = true;
    }
  } else if (!inQueue.length && missing.length && !item.downloadNotified && !item.noReleaseNotified && now() - item.addedAt > NO_RELEASE_AFTER_MS) {
    await notify(`⏳ Todavía no hay una versión de ${item.label} para tu perfil. Sonarr la sigue buscando.`);
    item.noReleaseNotified = true;
  }
  return true;
}

async function checkSeriesWatch(ctx, errors) {
  const { sonarr, state } = ctx;
  if (!state.seriesWatch.length) return;
  const queue = await sonarr('GET', '/queue?pageSize=500');
  const keep = [];
  for (const item of state.seriesWatch) {
    try {
      if (await checkItem(ctx, item, queue?.records ?? [])) keep.push(item);
    } catch (err) {
      errors.push(err);
      keep.push(item);
    }
  }
  state.seriesWatch = keep;
}

// Aired episodes still without a file and with nothing in the queue, searched by id:
// EpisodeSearch is one of the few writes guardSonarr allows.
async function searchAgain({ sonarr, state, now }) {
  if (!state.seriesWatch.length) return;
  const queue = (await sonarr('GET', '/queue?pageSize=500'))?.records ?? [];
  const episodeIds = [];
  for (const item of state.seriesWatch) {
    let episodes;
    try {
      episodes = await sonarr('GET', `/episode?seriesId=${item.seriesId}`);
    } catch (err) {
      if (err.status === 404) continue; // removed by hand: checkSeriesWatch drops it
      throw err;
    }
    const queued = new Set(queue.filter((r) => r.seriesId === item.seriesId).map((r) => r.episodeId));
    episodeIds.push(
      ...episodes
        .filter((e) => item.seasons.includes(e.seasonNumber) && e.monitored && !e.hasFile && isAired(e, now()) && !queued.has(e.id))
        .map((e) => e.id),
    );
  }
  if (episodeIds.length) await sonarr('POST', '/command', { name: 'EpisodeSearch', episodeIds });
}

// Sonarr's own per-season counts. "Full" uses the total, not episodeCount, which only
// counts files on unmonitored seasons and would make every imported season look complete.
export function librarySnapshot(allSeries) {
  return allSeries
    .map((s) => {
      const seasons = (s.seasons ?? []).filter((x) => x.seasonNumber > 0 && x.statistics);
      const isFull = (x) => x.statistics.totalEpisodeCount > 0 && x.statistics.episodeFileCount >= x.statistics.totalEpisodeCount;
      return {
        tvdbId: s.tvdbId,
        full: seasons.filter(isFull).map((x) => x.seasonNumber).sort((a, b) => a - b),
        partial: seasons
          .filter((x) => !isFull(x) && x.statistics.episodeFileCount > 0)
          .map((x) => x.seasonNumber)
          .sort((a, b) => a - b),
      };
    })
    .sort((a, b) => a.tvdbId - b.tvdbId);
}

async function syncSeriesLibrary({ sonarr, mailbox, state }) {
  const series = librarySnapshot(await sonarr('GET', '/series'));
  const signature = JSON.stringify(series);
  if (signature === state.seriesLibrarySignature) return;
  await mailbox('PUT', '/api/series/library', { series });
  state.seriesLibrarySignature = signature;
}

// A failed request stays pending without stopping the others. Errors are rethrown at the end for logging.
export async function runSeriesOnce(deps) {
  const ctx = { ...deps, sonarr: guardSonarr(deps.sonarr) };
  const { state, saveState } = ctx;
  state.seriesWatch ??= []; // state.json files from before series have no such field

  const errors = [];
  // Same as movies in core.js: nothing is added while qBittorrent is closed, since Sonarr
  // never retries a lost grab, and the bot's missing episodes are searched once it is back.
  const qbitUp = deps.qbitUp ? await deps.qbitUp() : true;
  if (!qbitUp) {
    state.searchAgainSeries = true;
    saveState(state);
  } else if (state.searchAgainSeries) {
    try {
      await searchAgain(ctx);
      state.searchAgainSeries = false;
      saveState(state);
    } catch (err) {
      errors.push(err);
    }
  }
  // Always asked: the mailbox takes the call as the sign that the PC is on.
  const { requests: all } = await ctx.mailbox('GET', '/api/series/pending');
  const requests = qbitUp ? all : [];
  for (const request of requests) {
    try {
      await processSeriesRequest(ctx, request);
    } catch (err) {
      errors.push(err);
    }
    saveState(state);
  }
  try {
    await checkSeriesWatch(ctx, errors);
    saveState(state);
    await syncSeriesLibrary(ctx);
    saveState(state);
  } catch (err) {
    errors.push(err);
  }
  if (errors.length) throw errors[0];
}

// The agent loop's entry point: series problems are logged, never passed on to movies.
export function createSeriesPass(deps, log) {
  let lastError = null;
  return async () => {
    try {
      await runSeriesOnce(deps);
      if (lastError) log('series: se recuperó');
      lastError = null;
    } catch (err) {
      if (err.message !== lastError) log(`series: error (${err.message})`);
      lastError = err.message;
    }
  };
}
