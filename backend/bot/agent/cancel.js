// Cancels a movie or series when asked from Telegram.
//
// HARD RULE: the library is never deleted. Only a torrent still in the download queue loses its
// data. Every delete goes through guardCancel, which accepts deleteFiles=false and nothing else.
const ALLOWED_WRITES = [
  ['DELETE', /^\/queue\/\d+\?removeFromClient=true&blocklist=false$/],
  ['DELETE', /^\/movie\/\d+\?deleteFiles=false&addImportExclusion=false$/],
  ['DELETE', /^\/series\/\d+\?deleteFiles=false&addImportListExclusion=false$/],
  ['PUT', /^\/series\/\d+\?moveFiles=false$/],
];

export function guardCancel(api) {
  return (method, path, body) => {
    const allowed = method === 'GET' || ALLOWED_WRITES.some(([m, pattern]) => m === method && pattern.test(path));
    if (!allowed) throw new Error(`Blocked call: ${method} ${path}`);
    return api(method, path, body);
  };
}

class Refused extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const gone = (err) => err.status === 404;

// A season pack is one torrent but one queue record per episode, so each torrent is removed once.
async function removeDownloads(api, field, id) {
  const queue = await api('GET', '/queue?pageSize=500');
  const seen = new Set();
  let removed = 0;
  for (const record of queue?.records ?? []) {
    if (record[field] !== id) continue;
    if (record.downloadId) {
      if (seen.has(record.downloadId)) continue;
      seen.add(record.downloadId);
    }
    try {
      await api('DELETE', `/queue/${record.id}?removeFromClient=true&blocklist=false`);
      removed += 1;
    } catch (err) {
      if (!gone(err)) throw err;
    }
  }
  return removed;
}

// The title must still match: the command was queued from a list that can be minutes old.
async function current(api, path, title) {
  let item;
  try {
    item = await api('GET', path);
  } catch (err) {
    if (gone(err)) return null;
    throw err;
  }
  if (item.title !== title) throw new Refused('changed');
  return item;
}

async function cancelMovie({ radarr, state }, command) {
  const movie = await current(radarr, `/movie/${command.targetId}`, command.title);
  if (!movie) return { action: 'gone', torrents: 0, files: 0 };
  // It finished in the meantime: it is part of the library now.
  if (movie.hasFile) throw new Refused('has_file');
  const torrents = await removeDownloads(radarr, 'movieId', movie.id);
  await radarr('DELETE', `/movie/${movie.id}?deleteFiles=false&addImportExclusion=false`);
  state.watch = (state.watch ?? []).filter((item) => item.movieId !== movie.id);
  return { action: 'removed', torrents, files: 0 };
}

// With episodes on disk the series stays in Sonarr, unmonitored like the rest of the imported
// library. Removing it would also make Sonarr and Bazarr forget episodes that remain on disk.
async function cancelSeries({ sonarr, state }, command) {
  const series = await current(sonarr, `/series/${command.targetId}`, command.title);
  if (!series) return { action: 'gone', torrents: 0, files: 0 };
  const files = series.statistics?.episodeFileCount;
  let result;
  if (files === 0) {
    const torrents = await removeDownloads(sonarr, 'seriesId', series.id);
    await sonarr('DELETE', `/series/${series.id}?deleteFiles=false&addImportListExclusion=false`);
    result = { action: 'removed', torrents, files: 0 };
  } else {
    // In this order, so a new search can't grab another copy after the torrent is gone.
    await sonarr('PUT', `/series/${series.id}?moveFiles=false`, {
      ...series,
      monitored: false,
      seasons: (series.seasons ?? []).map((s) => ({ ...s, monitored: false })),
    });
    const torrents = await removeDownloads(sonarr, 'seriesId', series.id);
    result = { action: 'unmonitored', torrents, files: Number.isInteger(files) ? files : null };
  }
  state.seriesWatch = (state.seriesWatch ?? []).filter((item) => item.seriesId !== series.id);
  return result;
}

export async function runCancelOnce({ radarr, sonarr, mailbox, state, saveState, isUp }) {
  const ctx = { radarr: guardCancel(radarr), sonarr: guardCancel(sonarr), state };
  const { commands } = await mailbox('GET', '/api/cancel-commands');
  for (const command of commands) {
    let answer;
    try {
      // Radarr and Sonarr can't see torrents while it is closed, so they would stay behind.
      if (!(await isUp('qbittorrent'))) throw new Refused('qbittorrent_down');
      if (command.kind === 'movie') answer = { ok: true, ...(await cancelMovie(ctx, command)) };
      else if (command.kind === 'series') answer = { ok: true, ...(await cancelSeries(ctx, command)) };
      else throw new Refused('failed');
      saveState(state);
    } catch (err) {
      // Only fixed words leave the PC. A failed call has a status; no status means no answer at all.
      const reason = err instanceof Refused ? err.reason : err.status ? 'failed' : 'down';
      answer = { ok: false, reason };
    }
    await mailbox('POST', `/api/cancel-commands/${command.id}/result`, answer);
  }
}

export function createCancelPass(deps, log) {
  let lastError = null;
  return async () => {
    try {
      await runCancelOnce(deps);
      lastError = null;
    } catch (err) {
      if (err.message !== lastError) log(`cancelar: error (${err.message})`);
      lastError = err.message;
    }
  };
}
