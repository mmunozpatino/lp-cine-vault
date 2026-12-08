// Pedidos unificado: la regla de fusión y de estado es una función pura. Se prueba con datos inventados, sin programas.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { downloadView, mergeOrders, PENDING_NOTE, seasonStats, timeLeftText } from '../backend/orders-merge.js';

const local = (over = {}) => ({
  id: 'o0123456789ab',
  type: 'movie',
  tmdbId: 101,
  tvdbId: null,
  title: 'La Isla Falsa',
  year: 2020,
  poster: null,
  profileKey: '1080-latino',
  profileName: '1080 Latino',
  requestedBy: 'app',
  createdAt: '2026-03-01T10:00:00.000Z',
  seasons: [],
  state: 'sent',
  reason: null,
  waitReason: null,
  addedByUs: true,
  sentAt: '2026-03-01T10:00:05.000Z',
  ...over,
});

const download = (over = {}) => ({ id: 'radarr-1', source: 'radarr', tmdbId: 101, mediaType: 'movie', title: 'La Isla Falsa', subtitle: '2020', status: 'downloading', trackedState: 'downloading', trackedStatus: 'ok', progress: 0.62, timeLeft: '00:12:10', problems: [], downloadId: 'ABC', ...over });

const ONE = { movies: [{ id: 50, tmdbId: 101, hasFile: false }], moviesOk: true };

describe('estado de lo pedido desde la app', () => {
  it('sin archivo y fuera de la cola es Pendiente, con la nota de siempre', () => {
    const [row] = mergeOrders({ local: [local()], snapshot: ONE });
    assert.equal(row.group, 'pend');
    assert.equal(row.state, 'Pendiente');
    assert.equal(row.note, PENDING_NOTE);
    assert.equal(row.note, 'Todavía no está en tus fuentes. Se baja sola cuando aparezca.');
    assert.equal(row.profile, '1080 Latino');
    assert.equal(row.requestedBy, 'app');
    assert.equal(row.cancelId, `app-o0123456789ab`);
  });

  it('en la cola es Bajando con su porcentaje y el tiempo que falta, sin repetirse', () => {
    const rows = mergeOrders({ local: [local()], snapshot: ONE, downloads: [download()] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].group, 'down');
    assert.equal(rows[0].state, 'Bajando 62%');
    assert.equal(rows[0].note, 'Faltan 12 min');
    assert.equal(rows[0].requestedBy, 'app');
  });

  it('con el archivo es Lista, y solo es borrable si el pedido lo agregó', () => {
    const done = { movies: [{ id: 50, tmdbId: 101, hasFile: true }], moviesOk: true };
    const [mine] = mergeOrders({ local: [local()], snapshot: done });
    assert.deepEqual([mine.group, mine.state, mine.deleteId], ['ready', 'Lista', 'app-o0123456789ab']);
    const [theirs] = mergeOrders({ local: [local({ addedByUs: false })], snapshot: done });
    assert.equal(theirs.deleteId, null);
    assert.equal(theirs.cancelId, null);
  });

  it('en espera: Pendiente con el motivo, y se cancela sin contraseña (localId)', () => {
    const [row] = mergeOrders({ local: [local({ state: 'waiting', waitReason: 'frozen', reason: 'Todo está frenado a propósito.' })] });
    assert.deepEqual([row.group, row.state, row.note, row.localId, row.cancelId], ['pend', 'Pendiente', 'Todo está frenado a propósito.', 'o0123456789ab', null]);
  });

  it('rechazado: Con problema con el motivo y la forma de pedirlo con otro perfil', () => {
    const [row] = mergeOrders({ local: [local({ state: 'failed', reason: 'Radarr rechazó La Isla Falsa: ya existe' })] });
    assert.deepEqual([row.group, row.state, row.note], ['bad', 'Con problema', 'Radarr rechazó La Isla Falsa: ya existe']);
    assert.deepEqual(row.reorderRef, { type: 'movie', id: 101 });
  });

  it('si Radarr lo sacó, ya no se muestra; si Radarr no contesta, se muestra lo último que se sabe', () => {
    assert.deepEqual(mergeOrders({ local: [local()], snapshot: { movies: [], moviesOk: true } }), []);
    assert.equal(mergeOrders({ local: [local()], snapshot: { moviesOk: false } }).length, 1);
  });

  it('el pedido más nuevo del mismo título es el que se ve', () => {
    const rows = mergeOrders({
      local: [local({ id: 'o1111111111aa', state: 'failed', reason: 'viejo', createdAt: '2026-02-01T00:00:00.000Z' }), local({ id: 'o2222222222bb', state: 'waiting', createdAt: '2026-03-02T00:00:00.000Z' })],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].localId, 'o2222222222bb');
  });
});

describe('series', () => {
  const show = (over = {}) => ({
    id: 60,
    tvdbId: 201,
    tmdbId: 9201,
    seasons: [
      { seasonNumber: 0, monitored: false, statistics: { episodeFileCount: 0, episodeCount: 0, totalEpisodeCount: 2 } },
      { seasonNumber: 1, monitored: true, statistics: { episodeFileCount: 3, episodeCount: 10 } },
      { seasonNumber: 2, monitored: false, statistics: { episodeFileCount: 0, episodeCount: 0, totalEpisodeCount: 8 } },
    ],
    ...over,
  });
  const order = (over = {}) => local({ type: 'tv', tmdbId: 9201, tvdbId: 201, title: 'Serie Isla', seasons: [1], ...over });

  it('cuenta los capítulos de las temporadas que cuentan, sin especiales', () => {
    assert.deepEqual(seasonStats(show(), 'all'), { files: 3, total: 10 });
    assert.deepEqual(seasonStats(show(), [1]), { files: 3, total: 10 });
    assert.deepEqual(seasonStats(show(), [2]), { files: 0, total: 8 });
  });

  it('bajando: "Bajando 3 de 10 capítulos" con su avance', () => {
    const [row] = mergeOrders({ local: [order()], snapshot: { series: [show()], seriesOk: true }, downloads: [download({ id: 'sonarr-1', source: 'sonarr', mediaType: 'tv', tmdbId: 9201, title: 'Serie Isla', subtitle: 'Temporada 1 · 7 episodios' })] });
    assert.equal(row.state, 'Bajando 3 de 10 capítulos');
    assert.equal(row.group, 'down');
    assert.equal(row.progress, 0.3);
    assert.equal(row.note, 'Los listos ya se ven en Jellyfin');
  });

  it('no está en la cola y falta: Pendiente, y dice cuántos ya hay', () => {
    const [row] = mergeOrders({ local: [order()], snapshot: { series: [show()], seriesOk: true } });
    assert.equal(row.state, 'Pendiente');
    assert.equal(row.note, `${PENDING_NOTE} Ya tenés 3 de 10 capítulos.`);
  });

  it('con todos los capítulos pedidos en disco es Lista', () => {
    const complete = show({ seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeFileCount: 10, episodeCount: 10 } }] });
    const [row] = mergeOrders({ local: [order()], snapshot: { series: [complete], seriesOk: true } });
    assert.equal(row.group, 'ready');
  });

  it('una serie que baja sin haber sido pedida desde la app también dice "X de Y capítulos"', () => {
    const [row] = mergeOrders({ downloads: [download({ id: 'sonarr-2', source: 'sonarr', mediaType: 'tv', tmdbId: 9201, title: 'Serie Isla', subtitle: null })], snapshot: { series: [show()], seriesOk: true } });
    assert.equal(row.state, 'Bajando 3 de 10 capítulos');
  });
});

describe('fusión de todas las fuentes', () => {
  it('una película que está en la app, en Seerr, en el buzón y entre las llegadas sale una sola vez', () => {
    const request = (over) => ({ id: 5, kind: 'movie', tmdbId: 101, status: 'approved', title: 'La Isla Falsa', year: '2020', seasons: [], requestedBy: 'Ana', createdAt: '2026-03-01T09:00:00.000Z', origin: 'seerr', ...over });
    const rows = mergeOrders({
      local: [local()],
      snapshot: ONE,
      requests: [request({}), request({ id: 'buzon-movie-3-101', origin: 'telegram', status: 'waiting' })],
      ready: [{ key: 'movie-50', kind: 'movie', tmdbId: 101, title: 'La Isla Falsa', year: '2020', arrivedAt: '2026-03-02T00:00:00.000Z', origin: 'telegram', deletable: true, deleteId: 'cola-movie-101' }],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, 'local');
  });

  it('junta Seerr, Telegram, el buzón, lo agregado en Radarr y lo que llegó, cada uno con su origen', () => {
    const rows = mergeOrders({
      requests: [
        { id: 5, kind: 'movie', tmdbId: 1, status: 'approved', title: 'Uno', year: '2020', seasons: [], origin: 'seerr', createdAt: '2026-03-01T00:00:00.000Z' },
        { id: 'radarr-9', kind: 'movie', tmdbId: 2, status: 'notGrabbed', title: 'Dos', year: '2020', seasons: [], origin: 'telegram', source: 'radarr' },
        { id: 'buzon-movie-3-3', kind: 'movie', tmdbId: 3, status: 'waiting', title: 'Tres', year: null, seasons: [], origin: 'telegram' },
        { id: 7, kind: 'movie', tmdbId: 4, status: 'failed', title: 'Cuatro', year: null, seasons: [], origin: 'seerr' },
      ],
      ready: [{ key: 'movie-8', kind: 'movie', tmdbId: 5, title: 'Cinco', year: '2019', arrivedAt: '2026-03-02T00:00:00.000Z', origin: 'seerr', deletable: true, deleteId: 'cola-movie-5' }],
    });
    const byTitle = Object.fromEntries(rows.map((row) => [row.title, row]));
    assert.equal(byTitle['Uno (2020)'].requestedBy, 'seerr');
    assert.equal(byTitle['Dos (2020)'].note, PENDING_NOTE);
    assert.equal(byTitle.Dos === undefined, true);
    assert.equal(byTitle.Tres.state, 'Pendiente');
    assert.equal(byTitle.Cuatro.group, 'bad');
    assert.equal(byTitle['Cinco (2019)'].deleteId, 'cola-movie-5');
    assert.equal(rows.length, 5);
  });

  it('lo que Radarr baja sin pedido de la app se ve una vez y se cancela por su tmdbId', () => {
    const rows = mergeOrders({ downloads: [download(), download({ id: 'radarr-2', downloadId: 'DEF' })] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cancelId, 'cola-movie-101');
  });

  it('ordena: con problema, bajando, pendiente y lista', () => {
    const rows = mergeOrders({
      requests: [{ id: 5, kind: 'movie', tmdbId: 1, status: 'approved', title: 'A', seasons: [], origin: 'seerr' }, { id: 7, kind: 'movie', tmdbId: 4, status: 'failed', title: 'D', seasons: [], origin: 'seerr' }],
      downloads: [download({ tmdbId: 9, title: 'B' })],
      ready: [{ key: 'movie-1', kind: 'movie', tmdbId: 6, title: 'C', arrivedAt: '2026-03-02T00:00:00.000Z' }],
    });
    assert.deepEqual(rows.map((row) => row.group), ['bad', 'down', 'pend', 'ready']);
  });
});

describe('descargas', () => {
  it('una importación trabada o una descarga que falló es "Con problema" y ofrece importar a mano', () => {
    const blocked = download({ trackedState: 'importBlocked', problems: ['Nombre dudoso'] });
    assert.deepEqual([downloadView(blocked).group, downloadView(blocked).state, downloadView(blocked).note], ['bad', 'Con problema', 'Nombre dudoso']);
    const [row] = mergeOrders({ downloads: [blocked] });
    assert.deepEqual(row.importItem, { source: 'radarr', downloadId: 'ABC' });
    assert.equal(downloadView(download({ status: 'failed' })).group, 'bad');
  });

  it('en pausa, en cola y pasando a la biblioteca siguen en Bajando', () => {
    assert.equal(downloadView(download(), { paused: true }).state, 'En pausa');
    assert.equal(downloadView(download({ status: 'queued' })).state, 'En cola');
    assert.equal(downloadView(download({ trackedState: 'importing' })).state, 'Pasando a la biblioteca');
    assert.equal(downloadView(download({ trackedState: 'importing' })).group, 'down');
  });

  it('el tiempo que falta se lee en español', () => {
    assert.equal(timeLeftText('00:12:10'), '12 min');
    assert.equal(timeLeftText('02:05:00'), '2 h 5 min');
    assert.equal(timeLeftText('1.03:00:00'), '1 d 3 h');
    assert.equal(timeLeftText('00:00:30'), 'menos de 1 min');
    assert.equal(timeLeftText('raro'), null);
  });

  it('no inventa frecuencias de búsqueda en ninguna nota', () => {
    const rows = mergeOrders({ local: [local()], snapshot: ONE, requests: [{ id: 1, kind: 'movie', tmdbId: 7, status: 'notGrabbed', title: 'X', seasons: [], origin: 'telegram' }] });
    for (const row of rows) assert.doesNotMatch(row.note, /cada \d|horas|minutos/i);
  });
});
