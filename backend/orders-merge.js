// One list of orders without duplicates: what was ordered from the app or the phone (orders.json), what Radarr and Sonarr
// are downloading, what waits (Seerr, the Telegram bot, its mailbox, anything added in Radarr or Sonarr) and what already
// arrived. A PURE function: everything comes in as arguments, so it is tested with plain data and touches nothing.
//
// Groups: pend (Pendiente), down (Bajando), ready (Lista), bad (Con problema). The texts are in Spanish, written for the user.

export const PENDING_NOTE = 'Todavía no está en tus fuentes. Se baja sola cuando aparezca.';

const GROUP_RANK = { bad: 0, down: 1, pend: 2, ready: 3 };
const list = (value) => (Array.isArray(value) ? value : []);

/** `hh:mm:ss` or `d.hh:mm:ss` from Radarr and Sonarr, as "12 min". Null if it is not one. */
export function timeLeftText(text) {
  const match = /^(?:(\d+)\.)?(\d{1,2}):(\d{2}):(\d{2})/.exec(text ?? '');
  if (!match) return null;
  const [days, hours, minutes] = match.slice(1, 4).map((value) => Number(value ?? 0));
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes} min`;
  if (minutes > 0) return `${minutes} min`;
  return 'menos de 1 min';
}

const GB = 1024 ** 3;
const bytesText = (bytes) => (typeof bytes === 'number' && bytes >= 0 ? `${(bytes / GB >= 0.1 ? bytes / GB : bytes / 1024 ** 2).toFixed(1).replace('.', ',')} ${bytes / GB >= 0.1 ? 'GB' : 'MB'}` : null);

/** Episodes on disk and expected in the seasons that count: the requested ones, or every monitored season. */
export function seasonStats(series, wanted = 'all') {
  let files = 0;
  let total = 0;
  for (const season of list(series?.seasons)) {
    const number = season?.seasonNumber;
    if (!Number.isInteger(number) || number <= 0 || !season.statistics) continue;
    const counts = Array.isArray(wanted) ? wanted.includes(number) : season.monitored;
    if (!counts) continue;
    files += season.statistics.episodeFileCount ?? 0;
    total += season.statistics.episodeCount || season.statistics.totalEpisodeCount || 0;
  }
  return { files, total };
}

const chaptersText = (files, total) => `${files} de ${total} ${total === 1 ? 'capítulo' : 'capítulos'}`;

/** How a download in a queue reads: its group, state and note. Series with counts say "Bajando 3 de 10 capítulos". */
export function downloadView(item, { paused = false, stats = null } = {}) {
  const problem = item.problems?.[0] ?? null;
  const blocked = item.trackedState === 'importBlocked';
  const failed = item.status === 'failed' || ['failed', 'failedPending'].includes(item.trackedState) || item.trackedStatus === 'error';
  if (blocked) return { group: 'bad', state: 'Con problema', note: problem ?? 'Se bajó pero no se pudo pasar a la biblioteca. Hay que importarla a mano.', progress: 1 };
  if (failed) return { group: 'bad', state: 'Con problema', note: problem ?? 'La descarga falló.', progress: 1 };
  if (item.trackedStatus === 'warning' && problem) return { group: 'bad', state: 'Con problema', note: problem, progress: 1 };
  const progress = typeof item.progress === 'number' ? item.progress : null;
  if (paused || item.status === 'paused') return { group: 'down', state: 'En pausa', note: 'Sigue cuando reanudes las descargas.', progress };
  if (item.status === 'queued' || item.status === 'delay') return { group: 'down', state: 'En cola', note: 'Espera su turno.', progress };
  if (['importPending', 'importing'].includes(item.trackedState)) return { group: 'down', state: 'Pasando a la biblioteca', note: 'Ya se bajó, falta importarla.', progress };
  const left = timeLeftText(item.timeLeft);
  const leftNote = left ? `Faltan ${left}` : bytesText(item.leftBytes) ? `Faltan ${bytesText(item.leftBytes)}` : null;
  if (item.mediaType === 'tv' && stats?.total > 0) {
    return {
      group: 'down',
      state: `Bajando ${chaptersText(stats.files, stats.total)}`,
      note: stats.files > 0 ? 'Los listos ya se ven en Jellyfin' : leftNote ?? 'Bajando',
      progress: stats.files / stats.total,
    };
  }
  const pct = progress === null ? null : Math.round(progress * 100);
  return { group: 'down', state: pct === null ? 'Bajando' : `Bajando ${pct}%`, note: leftNote ?? 'Bajando', progress };
}

const REQUEST_VIEW = {
  approval: { group: 'pend', state: 'Pendiente', note: 'Espera que lo aprueben en Seerr.' },
  approved: { group: 'pend', state: 'Pendiente', note: 'Todavía no empezó a bajar.' },
  notGrabbed: { group: 'pend', state: 'Pendiente', note: PENDING_NOTE },
  notReleased: { group: 'pend', state: 'Pendiente', note: 'Todavía no salió. Se baja sola cuando salga.' },
  waiting: { group: 'pend', state: 'Pendiente', note: 'Espera que la PC lo tome.' },
  failed: { group: 'bad', state: 'Con problema', note: 'No se pudo pedir. Probá cancelarlo y pedirlo de nuevo.' },
};

const WAIT_NOTES = {
  frozen: 'Todo está frenado a propósito. El pedido se manda cuando prendas todo de nuevo.',
  qbit: 'qBittorrent está apagado. El pedido se manda cuando vuelva.',
  down: 'El programa está apagado. El pedido se manda solo cuando vuelva.',
  off: 'El programa está apagado en Programas y funciones. El pedido espera.',
};

const keyOf = (kind, tmdbId, tvdbId) => (tmdbId ? `${kind}-${tmdbId}` : tvdbId ? `${kind}-tvdb${tvdbId}` : null);
const named = (title, year) => (year ? `${title} (${year})` : title);

const base = (over) => ({
  seasons: [],
  profile: null,
  requestedBy: null,
  createdAt: null,
  arrivedAt: null,
  poster: null,
  posterPath: null,
  localId: null,
  cancelId: null,
  deleteId: null,
  importItem: null,
  searchRef: null,
  reorderRef: null,
  canChangeProfile: false,
  ...over,
});

function localRow(order, { downloadFor, arrEntry, snapshotOk }) {
  const kind = order.type;
  const row = base({
    key: `o-${order.id}`,
    kind,
    tmdbId: order.tmdbId ?? null,
    tvdbId: order.tvdbId ?? null,
    title: named(order.title, order.year),
    seasons: Array.isArray(order.seasons) ? order.seasons : [],
    profile: order.profileName ?? null,
    requestedBy: order.requestedBy,
    createdAt: order.createdAt,
    poster: order.poster ?? null,
    localId: order.id,
    source: 'local',
  });
  if (order.state === 'waiting') {
    return { ...row, group: 'pend', state: 'Pendiente', progress: 0, note: order.reason || WAIT_NOTES[order.waitReason] || 'El pedido espera para mandarse.', cancelId: null };
  }
  if (order.state === 'failed') {
    return { ...row, group: 'bad', state: 'Con problema', progress: 1, note: order.reason || 'No se pudo pedir.', reorderRef: { type: kind, id: kind === 'movie' ? order.tmdbId : order.tvdbId } };
  }
  // Sent: Radarr or Sonarr know it now. If they were asked and it is gone, someone removed it there: nothing to show.
  if (snapshotOk && !arrEntry) return null;
  const searchRef = { type: kind, tmdbId: order.tmdbId ?? null, tvdbId: order.tvdbId ?? null };
  const common = { ...row, searchRef, cancelId: order.addedByUs ? `app-${order.id}` : null };
  const stats = kind === 'tv' && arrEntry ? seasonStats(arrEntry, order.seasons) : null;
  if (downloadFor) {
    const view = downloadView(downloadFor.item, { paused: downloadFor.paused, stats });
    return { ...common, ...view, importItem: downloadFor.item.trackedState === 'importBlocked' && downloadFor.item.downloadId ? { source: downloadFor.item.source, downloadId: downloadFor.item.downloadId } : null, canChangeProfile: order.addedByUs && view.group === 'bad' };
  }
  const done = kind === 'movie' ? Boolean(arrEntry?.hasFile) : stats?.total > 0 && stats.files >= stats.total;
  if (done) {
    return { ...common, group: 'ready', state: 'Lista', progress: 1, note: 'Ya está en Jellyfin', cancelId: null, deleteId: order.addedByUs ? `app-${order.id}` : null, arrivedAt: order.sentAt ?? null };
  }
  const extra = stats?.files > 0 ? ` Ya tenés ${chaptersText(stats.files, stats.total)}.` : '';
  const noFiles = kind === 'movie' ? !arrEntry?.hasFile : !(stats?.files > 0);
  return { ...common, group: 'pend', state: 'Pendiente', progress: 0, note: `${PENDING_NOTE}${extra}`, canChangeProfile: order.addedByUs && noFiles };
}

/**
 * @param local      orders.json entries (sanitized)
 * @param snapshot   { movies, series, moviesOk, seriesOk }: Radarr's and Sonarr's lists, only as far as needed
 * @param downloads  /api/status downloads.items
 * @param requests   /api/status requests.items (Seerr, the bot, its mailbox, what Radarr or Sonarr wait for)
 * @param ready      library.recent entries
 * @param paused     whether the downloads are paused on purpose
 */
export function mergeOrders({ local = [], snapshot = {}, downloads = [], requests = [], ready = [], paused = false } = {}) {
  const claimed = new Set();
  const rows = [];
  const claim = (kind, tmdbId, tvdbId) => {
    const key = keyOf(kind, tmdbId, tvdbId);
    if (key) claimed.add(key);
  };

  const downloadsByKey = new Map();
  for (const item of list(downloads)) {
    const key = keyOf(item.mediaType, item.tmdbId, null);
    if (key && !downloadsByKey.has(key)) downloadsByKey.set(key, { item, paused });
  }
  const requestByKey = new Map();
  for (const request of list(requests)) {
    const key = keyOf(request.kind, request.tmdbId, null);
    if (key && !requestByKey.has(key)) requestByKey.set(key, request);
  }
  const arrEntryOf = (order) =>
    order.type === 'movie'
      ? list(snapshot.movies).find((movie) => movie.tmdbId === order.tmdbId)
      : list(snapshot.series).find((show) => (order.tvdbId && show.tvdbId === order.tvdbId) || (order.tmdbId && show.tmdbId === order.tmdbId));

  // 1. What was ordered from the app: the newest order of each title wins.
  const seenLocal = new Set();
  for (const order of [...list(local)].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))) {
    const key = keyOf(order.type, order.tmdbId, order.tvdbId) ?? `o-${order.id}`;
    if (seenLocal.has(key)) continue;
    const arrEntry = arrEntryOf(order);
    const row = localRow(order, {
      downloadFor: downloadsByKey.get(keyOf(order.type, order.tmdbId, null)),
      arrEntry,
      snapshotOk: order.type === 'movie' ? snapshot.moviesOk === true : snapshot.seriesOk === true,
    });
    if (!row) continue;
    seenLocal.add(key);
    rows.push(row);
    claim(order.type, order.tmdbId, order.tvdbId);
  }

  // 2. Downloads that did not come from the app.
  for (const [key, entry] of downloadsByKey) {
    if (claimed.has(key)) continue;
    const { item } = entry;
    const request = requestByKey.get(key);
    const show = item.mediaType === 'tv' ? list(snapshot.series).find((candidate) => candidate.tmdbId === item.tmdbId) : null;
    const view = downloadView(item, { paused, stats: show ? seasonStats(show) : null });
    claimed.add(key);
    rows.push(
      base({
        key: `d-${item.id}`,
        kind: item.mediaType,
        tmdbId: item.tmdbId,
        title: item.subtitle && item.mediaType === 'tv' ? `${item.title} · ${item.subtitle}` : item.title,
        ...view,
        requestedBy: request?.origin ?? null,
        createdAt: request?.createdAt ?? null,
        cancelId: item.tmdbId ? `cola-${item.mediaType}-${item.tmdbId}` : null,
        importItem: item.trackedState === 'importBlocked' && item.downloadId ? { source: item.source, downloadId: item.downloadId } : null,
        searchRef: item.tmdbId ? { type: item.mediaType, tmdbId: item.tmdbId, tvdbId: null } : null,
        quality: item.quality ?? null,
        source: 'download',
      }),
    );
  }
  // Extra downloads of the same title (a season pack next to an episode) are not listed twice.
  for (const key of downloadsByKey.keys()) claimed.add(key);

  // 3. What waits.
  for (const request of list(requests)) {
    const key = keyOf(request.kind, request.tmdbId, null);
    if (key && claimed.has(key)) continue;
    if (key) claimed.add(key);
    const view = REQUEST_VIEW[request.status] ?? { group: 'pend', state: 'Pendiente', note: 'En proceso.' };
    rows.push(
      base({
        key: `r-${request.id}`,
        kind: request.kind,
        tmdbId: request.tmdbId ?? null,
        title: named(request.title, request.year),
        seasons: list(request.seasons),
        ...view,
        progress: view.group === 'bad' ? 1 : 0,
        requestedBy: request.origin === 'seerr' ? 'seerr' : 'telegram',
        createdAt: request.createdAt ?? null,
        cancelId: String(request.id),
        searchRef: request.tmdbId && request.source ? { type: request.kind, tmdbId: request.tmdbId, tvdbId: null } : null,
        source: 'request',
      }),
    );
  }

  // 4. What arrived. Whatever is already listed above (same title) is not repeated.
  for (const entry of list(ready)) {
    const key = keyOf(entry.kind, entry.tmdbId, entry.tvdbId);
    if (key && claimed.has(key)) continue;
    const season = entry.kind === 'tv' && entry.seasons?.length === 1 ? ` · T${String(entry.seasons[0]).padStart(2, '0')}` : '';
    rows.push(
      base({
        key: `l-${entry.key}`,
        kind: entry.kind,
        tmdbId: entry.tmdbId ?? null,
        title: `${named(entry.title, entry.year)}${season}`,
        group: 'ready',
        state: 'Lista',
        progress: 1,
        note: 'Ya está en Jellyfin',
        requestedBy: entry.origin === 'seerr' ? 'seerr' : entry.origin === 'telegram' ? 'telegram' : null,
        arrivedAt: entry.arrivedAt ?? null,
        posterPath: entry.posterPath ?? null,
        deleteId: entry.deletable && entry.deleteId ? entry.deleteId : null,
        quality: entry.quality ?? null,
        source: 'library',
      }),
    );
  }

  const when = (row) => String(row.createdAt ?? row.arrivedAt ?? '');
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => GROUP_RANK[a.row.group] - GROUP_RANK[b.row.group] || when(b.row).localeCompare(when(a.row)) || a.index - b.index)
    .map(({ row }) => row);
}
