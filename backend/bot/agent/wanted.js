// Tells the mailbox what Radarr and Sonarr are still waiting for, so /pending can show more
// than the requests the PC hasn't picked up, and /cancel choose from them. Only Radarr's or Sonarr's
// number for the item, titles, years, episode counts and fixed states leave the PC.
export const MAX_WANTED = 100;

const yearOnly = (date) => (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : null);

const queueState = (records) => {
  if (!records.length) return null;
  if (records.every((r) => r.status === 'paused')) return 'paused';
  return records.some((r) => r.status === 'downloading' && r.trackedDownloadStatus !== 'warning' && !r.errorMessage) ? 'downloading' : 'stalled';
};

export function collectWanted({ movies, movieQueue, series, seriesQueue }) {
  const items = [];
  for (const movie of movies) {
    if (!movie.monitored || movie.hasFile) continue;
    const state = queueState(movieQueue.filter((r) => r.movieId === movie.id));
    items.push({
      kind: 'movie',
      id: movie.id,
      files: 0,
      title: movie.title,
      year: Number.isInteger(movie.year) && movie.year > 0 ? movie.year : null,
      state: state ?? (movie.isAvailable ? 'searching' : 'waiting'),
      // The date it can be searched for: a digital or physical release, whichever comes first.
      release: state || movie.isAvailable ? null : [yearOnly(movie.digitalRelease), yearOnly(movie.physicalRelease)].filter(Boolean).sort()[0] ?? null,
    });
  }
  for (const show of series) {
    const stats = show.statistics ?? {};
    // episodeCount only counts monitored episodes already aired.
    if (!show.monitored || !(stats.episodeFileCount < stats.episodeCount)) continue;
    const state = queueState(seriesQueue.filter((r) => r.seriesId === show.id));
    items.push({
      kind: 'series',
      id: show.id,
      files: Number.isInteger(stats.episodeFileCount) ? stats.episodeFileCount : null,
      title: show.title,
      year: Number.isInteger(show.year) && show.year > 0 ? show.year : null,
      state: state ?? 'searching',
      release: null,
    });
  }
  return items.slice(0, MAX_WANTED);
}

export async function runWantedOnce({ radarr, sonarr, mailbox, state }) {
  // Both must answer: a list missing one side would hide things that are still waiting.
  const [movies, movieQueue, series, seriesQueue] = await Promise.all([
    radarr('GET', '/movie'),
    radarr('GET', '/queue?pageSize=500'),
    sonarr('GET', '/series'),
    sonarr('GET', '/queue?pageSize=500'),
  ]);
  const items = collectWanted({
    movies,
    movieQueue: movieQueue?.records ?? [],
    series,
    seriesQueue: seriesQueue?.records ?? [],
  });
  const signature = JSON.stringify(items);
  if (signature === state.wantedSignature) return;
  await mailbox('PUT', '/api/wanted', { items });
  state.wantedSignature = signature;
}

export function createWantedPass(deps, log) {
  let lastError = null;
  return async () => {
    try {
      await runWantedOnce(deps);
      deps.saveState(deps.state);
      if (lastError) log('pendientes: se recuperó');
      lastError = null;
    } catch (err) {
      if (err.message !== lastError) log(`pendientes: error (${err.message})`);
      lastError = err.message;
    }
  };
}
