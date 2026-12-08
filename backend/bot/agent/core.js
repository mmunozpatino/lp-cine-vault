// One polling pass of the home-PC agent. All I/O comes in through `deps`
// so tests can run it without touching the real Radarr or the mailbox.

export const QUALITY_PROFILE_ID = 7; // "1080 and up"; the id survives renames
// Requires Latin American Spanish audio; created by setup/radarr-latino.ps1.
export const LATINO_PROFILE_NAME = '1080 Latino';
export const ROOT_FOLDER = 'F:\\Movies\\_inbox';
export const NO_RELEASE_AFTER_MS = 15 * 60 * 1000;

// Bazarr skips anything with this tag (excluded_tags in setup/bazarr-configure.ps1).
export const NO_SUBTITLES_TAG = 'sin-subs';

// Radarr and Sonarr share this API. Returns null if the tag is missing and create is false.
export async function noSubtitlesTagId(api, { create }) {
  const tags = await api('GET', '/tag');
  const found = (tags ?? []).find((t) => t.label === NO_SUBTITLES_TAG);
  if (found) return found.id;
  if (!create) return null;
  return (await api('POST', '/tag', { label: NO_SUBTITLES_TAG })).id;
}

const name = (r) => (r.year ? `${r.title} (${r.year})` : r.title);

async function syncLibrary({ radarr, mailbox, state }) {
  const movies = await radarr('GET', '/movie');
  const tmdbIds = movies.map((m) => m.tmdbId).sort((a, b) => a - b);
  const signature = tmdbIds.join(',');
  if (signature === state.librarySignature) return;
  await mailbox('PUT', '/api/library', { tmdbIds });
  state.librarySignature = signature;
}

export async function processRequest({ radarr, mailbox, state, now, library }, request) {
  const report = (status, text) => mailbox('POST', `/api/requests/${request.id}/result`, { status, text });

  // Anything already in Radarr stays exactly as it is, including unmonitored movies.
  const existing = await radarr('GET', `/movie?tmdbId=${request.tmdb_id}`);
  if (existing.length) {
    await report('exists', `ℹ️ ${name(request)} ya estaba en Radarr. No toqué nada.`);
    return;
  }

  const movie = await radarr('GET', `/movie/lookup/tmdb?tmdbId=${request.tmdb_id}`);
  const noSubtitles = request.subtitles === false;
  const latino = request.latino === true;
  let profileId = QUALITY_PROFILE_ID;
  // Profile ids differ from one server to another, so the library settings can name the profile instead.
  // A request made from the app can name the profile it wants; the bot never sets it.
  const profileName = request.profileName ?? library?.movieProfile;
  if (profileName && !latino) {
    const profile = (await radarr('GET', '/qualityprofile')).find((p) => p.name === profileName);
    if (!profile) {
      await report('failed', `❌ Radarr no tiene el perfil "${profileName}".`);
      return;
    }
    profileId = profile.id;
  }
  if (latino) {
    const profile = (await radarr('GET', '/qualityprofile')).find((p) => p.name === LATINO_PROFILE_NAME);
    if (!profile) {
      await report('failed', `❌ Radarr no tiene el perfil "${LATINO_PROFILE_NAME}". Hay que ejecutar setup/radarr-latino.ps1 en la PC.`);
      return;
    }
    profileId = profile.id;
  }
  const tags = noSubtitles ? [await noSubtitlesTagId(radarr, { create: true })] : [];
  let added;
  try {
    added = await radarr('POST', '/movie', {
      title: movie.title,
      year: movie.year,
      tmdbId: movie.tmdbId,
      titleSlug: movie.titleSlug,
      images: movie.images,
      qualityProfileId: profileId,
      rootFolderPath: library?.moviesFolder ?? ROOT_FOLDER,
      monitored: true,
      minimumAvailability: 'inCinemas', // a stated release date can be missing; the profile already rules out cam copies
      tags,
      addOptions: { monitor: 'movieOnly', searchForMovie: true },
    });
  } catch (err) {
    // Only a rejection is final; outages stay pending and are retried on the next pass.
    if (err.status >= 400 && err.status < 500) {
      await report('failed', `❌ Radarr rechazó ${name(request)}: ${err.detail ?? 'sin detalle'}`);
      return;
    }
    throw err;
  }
  const extra = latino ? ' Solo acepta versiones con audio en español latino. Sin subtítulos automáticos.' : noSubtitles ? ' Sin subtítulos automáticos.' : '';
  await report('added', `✅ Agregada a Radarr: ${name(request)}. Ya la está buscando.${extra}`);
  state.watch.push({ requestId: request.id, movieId: added.id, label: name(request), addedAt: now() });
}

async function checkWatched({ radarr, mailbox, state, now }) {
  if (!state.watch.length) return;
  const queue = await radarr('GET', '/queue?pageSize=500');
  const records = queue.records ?? [];
  // A torrent paused from /pause is in the queue, but it isn't downloading and it did find a version.
  const inQueue = new Set(records.map((r) => r.movieId));
  const downloading = new Set(records.filter((r) => r.status !== 'paused').map((r) => r.movieId));
  const keep = [];
  for (const item of state.watch) {
    const notify = (text) => mailbox('POST', `/api/requests/${item.requestId}/notify`, { text });
    let movie;
    try {
      movie = await radarr('GET', `/movie/${item.movieId}`);
    } catch (err) {
      if (err.status === 404) continue; // removed from Radarr by hand
      throw err;
    }
    if (movie.hasFile) {
      await notify(`🎬 ${item.label} ya está lista en la biblioteca.`);
      continue;
    }
    if (downloading.has(item.movieId)) {
      if (!item.downloadNotified) {
        await notify(`⬇️ Bajando ${item.label}.`);
        item.downloadNotified = true;
      }
    } else if (!inQueue.has(item.movieId) && !item.downloadNotified && !item.noReleaseNotified && now() - item.addedAt > NO_RELEASE_AFTER_MS) {
      await notify(`⏳ Todavía no hay una versión de ${item.label} para tu perfil. Radarr la sigue buscando.`);
      item.noReleaseNotified = true;
    }
    keep.push(item);
  }
  state.watch = keep;
}

// Radarr searches right when a movie is added, and a grab that finds qBittorrent closed is
// lost for good: Radarr won't retry it. After a reboot Radarr, a Windows service, is up
// before qBittorrent, which starts with the session, so the bot must not add anything yet.
// Once qBittorrent is back, the bot's own movies that are still missing get searched again.
async function searchAgain({ radarr, state }) {
  if (!state.watch.length) return;
  const queue = await radarr('GET', '/queue?pageSize=500');
  const inQueue = new Set((queue.records ?? []).map((r) => r.movieId));
  const movieIds = [];
  for (const item of state.watch) {
    if (inQueue.has(item.movieId)) continue;
    try {
      if (!(await radarr('GET', `/movie/${item.movieId}`)).hasFile) movieIds.push(item.movieId);
    } catch (err) {
      if (err.status !== 404) throw err; // removed by hand: checkWatched drops it
    }
  }
  if (movieIds.length) await radarr('POST', '/command', { name: 'MoviesSearch', movieIds });
}

export async function runOnce(deps) {
  const qbitUp = deps.qbitUp ? await deps.qbitUp() : true;
  if (!qbitUp) {
    // Requests stay in the mailbox, like with the PC off, and are added once it answers.
    deps.state.searchAgainMovies = true;
    deps.saveState(deps.state);
  } else if (deps.state.searchAgainMovies) {
    await searchAgain(deps);
    deps.state.searchAgainMovies = false;
    deps.saveState(deps.state);
  }
  // Always asked: the mailbox takes the call as the sign that the PC is on.
  const { requests } = await deps.mailbox('GET', '/api/pending');
  const pending = qbitUp ? requests : [];
  for (const request of pending) {
    await processRequest(deps, request);
    deps.saveState(deps.state);
  }
  await checkWatched(deps);
  deps.saveState(deps.state);
  await syncLibrary(deps);
  deps.saveState(deps.state);
}
