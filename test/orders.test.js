// Pedir: crear y mandar pedidos, esperas con reintento, duplicados, rechazos, cancelar y cambiar de perfil.
// Radarr, Sonarr y qBittorrent son simulados (orders-fakes.js) y la carpeta de datos es temporal: nada toca programas reales.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createOrders, guardRadarr } from '../backend/orders.js';
import { createProfiles, createSearch } from '../backend/orders-search.js';
import { fakeArr } from './orders-fakes.js';

const START = Date.parse('2026-03-01T12:00:00Z');

function setup(over = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lp-orders-'));
  const file = path.join(dir, 'orders.json');
  const fake = over.fake ?? fakeArr(over.arr);
  const env = { time: START, frozen: false, qbit: true };
  const build = () => {
    let orders = null;
    const search = createSearch({ arr: fake.arr, now: () => env.time, localStatus: (type, id) => orders?.localStatus(type, id) ?? null });
    const profiles = createProfiles({ arr: fake.arr });
    orders = createOrders({
      file,
      arr: fake.arr,
      search,
      profiles,
      now: () => env.time,
      isFrozen: () => env.frozen,
      qbitUp: async () => env.qbit,
      setTimer: () => ({ unref() {} }),
      clearTimer() {},
      ...over.options,
    });
    return { orders, search };
  };
  return { ...build(), fake, env, file, restart: build, saved: () => JSON.parse(readFileSync(file, 'utf8')).orders };
}

/** Lo que el servidor ya vio en una búsqueda: así puede pedir aunque Radarr o Sonarr se apaguen después. */
const prime = (t) => t.search.search({ q: 'isla' });
const posts = (fake, apiPath) => fake.state.calls.filter((call) => call.method === 'POST' && call.path === apiPath);
const movie = (profile = '1080-latino', extra = {}) => ({ type: 'movie', id: 101, profile, ...extra });
const show = (profile = '1080-latino', extra = {}) => ({ type: 'tv', id: 201, profile, ...extra });

describe('pedir una película', () => {
  it('la guarda antes de mandarla y la manda como el bot: carpeta, disponibilidad, búsqueda y etiqueta', async () => {
    const t = setup();
    const [status, body] = await t.orders.create(movie(), { via: 'app' });
    assert.equal(status, 201);
    assert.equal(body.order.state, 'sent');
    assert.equal(body.order.requestedBy, 'app');
    const sent = posts(t.fake, '/movie')[0].body;
    assert.equal(sent.rootFolderPath, 'F:\\Movies\\_inbox');
    assert.equal(sent.minimumAvailability, 'inCinemas');
    assert.deepEqual(sent.addOptions, { monitor: 'movieOnly', searchForMovie: true });
    assert.equal(sent.qualityProfileId, 9);
    assert.deepEqual(sent.tags, [5]);
    assert.equal(sent.monitored, true);
    assert.equal(t.saved()[0].state, 'sent');
    assert.equal(t.saved()[0].addedByUs, true);
  });

  it('el pedido ya está en orders.json cuando Radarr recibe el POST', async () => {
    const t = setup();
    const inner = t.fake.arr;
    let seen = null;
    const spied = setup({
      fake: {
        ...t.fake,
        arr: async (source, method, apiPath, body) => {
          if (method === 'POST' && apiPath === '/movie') seen = JSON.parse(readFileSync(spied.file, 'utf8')).orders.map((order) => order.state);
          return inner(source, method, apiPath, body);
        },
      },
    });
    await spied.orders.create(movie(), { via: 'app' });
    assert.deepEqual(seen, ['waiting']);
  });

  it('según el perfil: Subtitulado sin etiqueta y con el perfil de siempre; Cualquiera con etiqueta sin-subs', async () => {
    const a = setup();
    await a.orders.create(movie('1080-subs'), { via: 'app' });
    assert.deepEqual([posts(a.fake, '/movie')[0].body.qualityProfileId, posts(a.fake, '/movie')[0].body.tags], [7, []]);
    const b = setup();
    await b.orders.create(movie('1080-any'), { via: 'celular' });
    assert.deepEqual([posts(b.fake, '/movie')[0].body.qualityProfileId, posts(b.fake, '/movie')[0].body.tags], [7, [5]]);
    assert.equal(b.saved()[0].requestedBy, 'celular');
  });

  it('un perfil con su propio nombre ("1080 Subtitulado") se usa tal cual', async () => {
    const t = setup({ arr: { profiles: { radarr: [{ id: 7, name: '1080 and up' }, { id: 12, name: '1080 Subtitulado' }], sonarr: [{ id: 3, name: '1080 and up' }] } } });
    await t.orders.create(movie('1080-subs'), { via: 'app' });
    assert.equal(posts(t.fake, '/movie')[0].body.qualityProfileId, 12);
  });

  it('el título, el año y el póster salen de la consulta del servidor, no de lo que mande el cliente', async () => {
    const t = setup();
    const [, body] = await t.orders.create(movie('1080-latino', { title: 'HACKEADO', year: 1, poster: 'https://evil.example/x.jpg', tmdbId: 999, requestedBy: 'celular' }), { via: 'app' });
    assert.equal(body.order.title, 'La Isla Falsa');
    assert.equal(body.order.year, 2020);
    assert.equal(body.order.poster, 'https://image.tmdb.org/t/p/w342/poster1.jpg');
    assert.equal(body.order.requestedBy, 'app');
    assert.equal(posts(t.fake, '/movie')[0].body.title, 'La Isla Falsa');
    assert.doesNotMatch(readFileSync(t.file, 'utf8'), /HACKEADO|evil/);
  });

  it('un perfil, tipo o id inválidos se rechazan sin tocar nada', async () => {
    const t = setup();
    for (const bad of [{ ...movie(), profile: 'x' }, { ...movie(), type: 'musica' }, { ...movie(), id: -1 }, { ...movie(), id: '101' }, null]) {
      assert.equal((await t.orders.create(bad, { via: 'app' }))[0], 400);
    }
    assert.deepEqual(t.fake.writes(), []);
  });

  it('lo que ya está en Jellyfin no se pide', async () => {
    const t = setup();
    const [status, body] = await t.orders.create({ type: 'movie', id: 103, profile: '1080-latino' }, { via: 'app' });
    assert.equal(status, 409);
    assert.equal(body.code, 'in-library');
    assert.deepEqual(t.fake.writes(), []);
  });

  it('un título que no existe da 404 y no se guarda', async () => {
    const t = setup();
    assert.equal((await t.orders.create({ type: 'movie', id: 424242, profile: '1080-latino' }, { via: 'app' }))[0], 404);
    assert.equal(t.orders.store.all().length, 0);
  });
});

describe('duplicados', () => {
  it('pedir dos veces lo mismo, aunque sea a la vez, no duplica', async () => {
    const t = setup();
    const results = await Promise.all([t.orders.create(movie(), { via: 'app' }), t.orders.create(movie(), { via: 'celular' })]);
    assert.deepEqual(results.map(([status]) => status).sort(), [200, 201]);
    assert.equal(posts(t.fake, '/movie').length, 1);
    assert.equal(t.saved().length, 1);
    const again = await t.orders.create(movie('1080-any'), { via: 'celular' });
    assert.equal(again[0], 200);
    assert.equal(again[1].duplicate, true);
    assert.equal(posts(t.fake, '/movie').length, 1);
  });

  it('si lo sacaron de Radarr después, se puede pedir de nuevo', async () => {
    const t = setup();
    await t.orders.create(movie(), { via: 'app' });
    t.fake.state.movies.length = 0;
    const [status] = await t.orders.create(movie(), { via: 'app' });
    assert.equal(status, 201);
    assert.equal(t.saved().length, 1);
    assert.equal(posts(t.fake, '/movie').length, 2);
  });

  it('lo que Radarr ya tenía no se pide de nuevo ni se toca', async () => {
    const t = setup();
    t.fake.state.movies.push({ id: 80, tmdbId: 101, title: 'La Isla Falsa', year: 2020, hasFile: false, monitored: true, tags: [], qualityProfileId: 7 });
    const [status, body] = await t.orders.create(movie(), { via: 'app' });
    assert.equal(status, 409, JSON.stringify(body)); // el lookup ya lo marca como pedido
    assert.equal(posts(t.fake, '/movie').length, 0);
    assert.equal(t.fake.writes().length, 0);
  });

  it('si la película estaba en Radarr sin que la búsqueda lo supiera, el bot dice "exists" y no la borramos', async () => {
    const t = setup();
    await t.search.search({ q: 'isla falsa', type: 'movie' });
    t.fake.state.movies.push({ id: 80, tmdbId: 101, title: 'La Isla Falsa', year: 2020, hasFile: false, monitored: true, tags: [], qualityProfileId: 7 });
    const [status, body] = await t.orders.create(movie(), { via: 'app' });
    assert.equal(status, 201);
    assert.equal(body.order.addedByUs, false);
    assert.equal(posts(t.fake, '/movie').length, 0);
    assert.equal(t.orders.find(body.order.id).addedByUs, false);
  });
});

describe('esperas y reintentos', () => {
  it('con Radarr apagado queda en espera y se reintenta con espera creciente hasta que vuelve', async () => {
    const t = setup();
    await prime(t);
    t.fake.state.down.radarr = true;
    const [status, body] = await t.orders.create(movie(), { via: 'app' });
    assert.equal(status, 202);
    assert.equal(body.order.state, 'waiting');
    assert.equal(body.order.waitReason, 'down');
    const waits = [];
    for (let i = 0; i < 4; i += 1) {
      const next = Date.parse(t.saved()[0].nextAttemptAt);
      waits.push(next - t.env.time);
      t.env.time = next;
      await t.orders.tick();
    }
    assert.deepEqual(waits, [15_000, 30_000, 60_000, 120_000]);
    assert.equal(posts(t.fake, '/movie').length, 0);
    t.fake.state.down.radarr = false;
    t.env.time = Date.parse(t.saved()[0].nextAttemptAt);
    await t.orders.tick();
    assert.equal(t.saved()[0].state, 'sent');
    assert.equal(posts(t.fake, '/movie').length, 1);
  });

  it('el reintento no se adelanta: antes de su hora no vuelve a llamar', async () => {
    const t = setup();
    await prime(t);
    t.fake.state.down.radarr = true;
    await t.orders.create(movie(), { via: 'app' });
    const calls = t.fake.state.calls.length;
    await t.orders.tick();
    assert.equal(t.fake.state.calls.length, calls);
  });

  it('también tras reiniciar el servicio: lo en espera sigue en el archivo y el módulo lo manda al arrancar', async () => {
    const t = setup();
    await prime(t);
    t.fake.state.down.radarr = true;
    await t.orders.create(movie(), { via: 'app' });
    t.fake.state.down.radarr = false;
    t.env.time += 3_600_000;
    const second = t.restart();
    assert.equal(second.orders.store.all().length, 1);
    await second.orders.module.start();
    await second.orders.tick();
    await second.orders.module.stop();
    assert.equal(t.saved()[0].state, 'sent');
    assert.equal(posts(t.fake, '/movie').length, 1);
  });

  it('el módulo se llama "orders" y no es crítico', () => {
    const { orders } = setup();
    assert.equal(orders.module.name, 'orders');
    assert.equal(Boolean(orders.module.critical), false);
  });

  it('mientras todo está frenado a propósito, el pedido espera y no despierta a Radarr', async () => {
    const t = setup();
    await prime(t);
    const before = t.fake.state.calls.length;
    t.env.frozen = true;
    const [status, body] = await t.orders.create(movie(), { via: 'app' });
    assert.equal(status, 202);
    assert.equal(body.order.waitReason, 'frozen');
    assert.equal(t.fake.state.calls.length, before);
    t.env.time += 60_000;
    await t.orders.tick();
    assert.equal(t.fake.state.calls.length, before);
    t.env.frozen = false;
    t.env.time += 60_000;
    await t.orders.tick();
    assert.equal(t.saved()[0].state, 'sent');
  });

  it('si qBittorrent está apagado espera, como el bot', async () => {
    const t = setup();
    t.env.qbit = false;
    const [status, body] = await t.orders.create(movie(), { via: 'app' });
    assert.equal(status, 202);
    assert.equal(body.order.waitReason, 'qbit');
    assert.equal(posts(t.fake, '/movie').length, 0);
  });

  it('un programa apagado en Programas y funciones tampoco recibe pedidos', async () => {
    const t = setup({ options: { features: () => ({ enabled: { servers: { radarr: false } } }) } });
    const [status] = await t.orders.create(movie(), { via: 'app' });
    assert.equal(status, 409);
    assert.equal(t.fake.state.calls.length, 0);
  });
});

describe('rechazos', () => {
  it('un 4xx de Radarr queda "Con problema" con el motivo, no se reintenta y se puede pedir con otro perfil', async () => {
    const t = setup();
    t.fake.state.reject.radarr = 400;
    const [status, body] = await t.orders.create(movie(), { via: 'app' });
    assert.equal(status, 422);
    assert.match(body.error, /Radarr rechazó/);
    assert.equal(body.order.state, 'failed');
    t.env.time += 3_600_000;
    await t.orders.tick();
    assert.equal(posts(t.fake, '/movie').length, 1);
    t.fake.state.reject.radarr = null;
    const [again, second] = await t.orders.create(movie('1080-any'), { via: 'app' });
    assert.equal(again, 201);
    assert.equal(second.order.id, body.order.id);
    assert.equal(t.saved().length, 1);
  });

  it('un perfil que ya no existe en Radarr es un rechazo claro', async () => {
    const t = setup({ arr: { profiles: { radarr: [{ id: 7, name: '1080 and up' }], sonarr: [] } } });
    const [status, body] = await t.orders.create(movie('1080-latino'), { via: 'app' });
    assert.equal(status, 422);
    assert.match(body.error, /ya no tiene el perfil/);
  });
});

describe('pedir una serie', () => {
  it('manda las temporadas elegidas como el bot: monitoreadas solo esas, carpeta de series y búsqueda', async () => {
    const t = setup();
    const [status] = await t.orders.create(show('1080-any', { seasons: [2] }), { via: 'celular' });
    assert.equal(status, 201);
    const sent = posts(t.fake, '/series')[0].body;
    assert.deepEqual(sent.seasons, [{ seasonNumber: 0, monitored: false }, { seasonNumber: 1, monitored: false }, { seasonNumber: 2, monitored: true }]);
    assert.equal(sent.rootFolderPath, 'F:\\Series');
    assert.equal(sent.monitorNewItems, 'none');
    assert.deepEqual(sent.addOptions, { ignoreEpisodesWithFiles: true, searchForMissingEpisodes: true });
    assert.deepEqual(sent.tags, [5]);
    assert.equal(sent.qualityProfileId, 3);
    assert.equal(t.saved()[0].addedByUs, true);
  });

  it('por defecto pide todas las temporadas menos los especiales', async () => {
    const t = setup();
    await t.orders.create(show(), { via: 'app' });
    const sent = posts(t.fake, '/series')[0].body;
    assert.deepEqual(sent.seasons.filter((s) => s.monitored).map((s) => s.seasonNumber), [1, 2]);
    assert.equal(sent.qualityProfileId, 4);
  });

  it('una serie en biblioteca solo pide las temporadas que faltan', async () => {
    const t = setup();
    t.fake.state.series.push({
      id: 60, tvdbId: 201, tmdbId: 9201, title: 'Serie Isla', monitored: true, monitorNewItems: 'none', qualityProfileId: 3, tags: [], path: 'F:\\Series\\Serie Isla',
      statistics: { episodeFileCount: 8, episodeCount: 8 },
      seasons: [{ seasonNumber: 0, monitored: false }, { seasonNumber: 1, monitored: true, statistics: { episodeFileCount: 8, episodeCount: 8 } }, { seasonNumber: 2, monitored: false }],
    });
    t.fake.state.episodes.push({ id: 1, seriesId: 60, seasonNumber: 1, hasFile: true }, { id: 2, seriesId: 60, seasonNumber: 2, hasFile: false, monitored: false, airDateUtc: '2020-01-01T00:00:00Z' });
    await t.search.search({ q: 'serie isla', type: 'tv' });
    const [status, body] = await t.orders.create(show('1080-subs'), { via: 'app' });
    assert.equal(status, 201, JSON.stringify(body));
    assert.deepEqual(body.order.seasons, [2]);
    assert.equal(body.order.addedByUs, false);
    assert.equal(posts(t.fake, '/series').length, 0);
    const put = t.fake.state.calls.find((call) => call.method === 'PUT');
    assert.deepEqual(put.body.seasons.map((s) => [s.seasonNumber, s.monitored]), [[0, false], [1, true], [2, true]]);
  });

  it('una serie con todo en biblioteca no se pide', async () => {
    const t = setup();
    t.fake.state.series.push({ id: 60, tvdbId: 201, statistics: { episodeFileCount: 8 }, seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeFileCount: 8, episodeCount: 8 } }] });
    await t.search.search({ q: 'serie isla', type: 'tv' });
    const [status] = await t.orders.create(show(), { via: 'app' });
    assert.equal(status, 409);
  });

  it('valida las temporadas', async () => {
    const t = setup();
    for (const seasons of [[], [0], ['1'], [1.5], 'todas']) assert.equal((await t.orders.create(show('1080-latino', { seasons }), { via: 'app' }))[0], 400, JSON.stringify(seasons));
  });
});

describe('cancelar', () => {
  it('un pedido en espera se cancela sin contraseña y no se manda nunca', async () => {
    const t = setup();
    await prime(t);
    t.fake.state.down.radarr = true;
    const [, body] = await t.orders.create(movie(), { via: 'app' });
    assert.deepEqual(t.orders.cancel(body.order.id), [200, { ok: true }]);
    assert.deepEqual(t.saved(), []);
    t.fake.state.down.radarr = false;
    t.env.time += 3_600_000;
    await t.orders.tick();
    assert.equal(posts(t.fake, '/movie').length, 0);
    assert.equal(t.orders.cancel(body.order.id)[0], 404);
  });

  it('lo que ya está en Radarr no se cancela por acá: pide el camino con contraseña', async () => {
    const t = setup();
    const [, body] = await t.orders.create(movie(), { via: 'app' });
    const [status, error] = t.orders.cancel(body.order.id);
    assert.equal(status, 409);
    assert.equal(error.code, 'sent');
    assert.equal(t.saved().length, 1);
  });
});

describe('buscar de nuevo y otro perfil', () => {
  it('manda el comando de búsqueda y no deja repetirlo antes de 10 minutos', async () => {
    const t = setup();
    await t.orders.create(movie(), { via: 'app' });
    const id = t.fake.state.movies[0].id;
    assert.equal((await t.orders.searchAgain({ type: 'movie', tmdbId: 101 }))[0], 200);
    assert.deepEqual(posts(t.fake, '/command').at(-1).body, { name: 'MoviesSearch', movieIds: [id] });
    const [status, body] = await t.orders.searchAgain({ type: 'movie', tmdbId: 101 });
    assert.equal(status, 429);
    assert.ok(body.retryAfterSec > 0);
    t.env.time += 10 * 60_000;
    assert.equal((await t.orders.searchAgain({ type: 'movie', tmdbId: 101 }))[0], 200);
  });

  it('en una serie busca solo los episodios emitidos que faltan', async () => {
    const t = setup();
    await t.orders.create(show(), { via: 'app' });
    const id = t.fake.state.series[0].id;
    t.fake.state.episodes.push(
      { id: 1, seriesId: id, hasFile: false, monitored: true, airDateUtc: '2020-01-01T00:00:00Z' },
      { id: 2, seriesId: id, hasFile: false, monitored: true, airDateUtc: '2099-01-01T00:00:00Z' },
      { id: 3, seriesId: id, hasFile: true, monitored: true, airDateUtc: '2020-01-01T00:00:00Z' },
    );
    assert.equal((await t.orders.searchAgain({ type: 'tv', tvdbId: 201 }))[0], 200);
    assert.deepEqual(posts(t.fake, '/command').at(-1).body, { name: 'EpisodeSearch', episodeIds: [1] });
  });

  it('no busca lo que no está en Radarr ni lo que ya tiene archivo', async () => {
    const t = setup();
    assert.equal((await t.orders.searchAgain({ type: 'movie', tmdbId: 101 }))[0], 404);
    t.fake.state.movies.push({ id: 80, tmdbId: 101, hasFile: true });
    assert.equal((await t.orders.searchAgain({ type: 'movie', tmdbId: 101 }))[0], 409);
    assert.equal((await t.orders.searchAgain({ type: 'movie' }))[0], 400);
  });

  it('cambia el perfil y la etiqueta de un pedido de la app sin archivos, y busca de nuevo', async () => {
    const t = setup();
    const [, body] = await t.orders.create(movie('1080-latino'), { via: 'app' });
    const [status, result] = await t.orders.changeProfile(body.order.id, { profile: '1080-subs' });
    assert.equal(status, 200);
    assert.equal(result.order.profileName, '1080 Subtitulado');
    const stored = t.fake.state.movies[0];
    assert.equal(stored.qualityProfileId, 7);
    assert.deepEqual(stored.tags, []);
    assert.equal(posts(t.fake, '/command').at(-1).body.name, 'MoviesSearch');
    await t.orders.changeProfile(body.order.id, { profile: '1080-any' });
    assert.deepEqual(t.fake.state.movies[0].tags, [5]);
  });

  it('no cambia el perfil si ya hay archivos, si no es un pedido de la app o si el perfil no existe', async () => {
    const t = setup();
    const [, body] = await t.orders.create(movie('1080-latino'), { via: 'app' });
    assert.equal((await t.orders.changeProfile(body.order.id, { profile: '4k-latino' }))[0], 409);
    assert.equal((await t.orders.changeProfile(body.order.id, { profile: 'x' }))[0], 400);
    t.fake.state.movies[0].hasFile = true;
    assert.equal((await t.orders.changeProfile(body.order.id, { profile: '1080-subs' }))[0], 409);
    assert.equal((await t.orders.changeProfile('o0000000000000', { profile: '1080-subs' }))[0], 404);
    assert.equal(t.fake.state.movies[0].qualityProfileId, 9);

    const existing = setup();
    await existing.search.search({ q: 'isla falsa', type: 'movie' });
    existing.fake.state.movies.push({ id: 80, tmdbId: 101, title: 'La Isla Falsa', year: 2020, hasFile: false, monitored: true, tags: [], qualityProfileId: 7 });
    const [, theirs] = await existing.orders.create(movie(), { via: 'app' });
    assert.equal((await existing.orders.changeProfile(theirs.order.id, { profile: '1080-any' }))[0], 409);
    assert.equal(existing.fake.state.movies[0].qualityProfileId, 7);
  });
});

describe('perfiles intocables', () => {
  it('nada de esto escribe en los perfiles de calidad ni borra nada', async () => {
    const t = setup();
    const [, body] = await t.orders.create(movie('1080-latino'), { via: 'app' });
    await t.orders.create(show(), { via: 'celular' });
    await t.orders.changeProfile(body.order.id, { profile: '1080-any' });
    await t.orders.searchAgain({ type: 'movie', tmdbId: 101 });
    await t.search.search({ q: 'isla' });
    await createProfiles({ arr: t.fake.arr }).list();
    const writes = t.fake.writes();
    assert.ok(writes.length > 0);
    assert.deepEqual(writes.filter((call) => /qualityprofile|customformat|delete/i.test(call.path) || call.method === 'DELETE'), []);
    assert.deepEqual([...new Set(writes.map((call) => call.method))].sort(), ['POST', 'PUT']);
    const latino = t.fake.state.profiles.radarr.find((profile) => profile.name === '1080 Latino');
    assert.equal(latino.minFormatScore, 1000);
  });

  it('las guardas de Radarr frenan perfiles, borrados, mover y renombrar', async () => {
    const calls = [];
    const guarded = guardRadarr(async (method, apiPath) => calls.push(`${method} ${apiPath}`));
    for (const [method, apiPath, body] of [['POST', '/qualityprofile', {}], ['PUT', '/qualityprofile/9', {}], ['DELETE', '/movie/1'], ['POST', '/movie/editor', {}], ['PUT', '/movie/1?moveFiles=true', {}], ['GET', '/rename?movieId=1'], ['POST', '/command', { name: 'RenameMovie' }], ['POST', '/customformat', {}]]) {
      await assert.rejects(guarded(method, apiPath, body), /Blocked Radarr call/, `${method} ${apiPath}`);
    }
    await guarded('GET', '/qualityprofile');
    await guarded('POST', '/movie', {});
    await guarded('POST', '/command', { name: 'MoviesSearch' });
    assert.deepEqual(calls, ['GET /qualityprofile', 'POST /movie', 'POST /command']);
  });
});

describe('registros', () => {
  it('los mensajes del servicio no llevan títulos', async () => {
    const lines = [];
    const log = { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) };
    const t = setup({ options: { log } });
    await t.orders.create(movie(), { via: 'app' });
    t.fake.state.down.sonarr = true;
    await t.orders.create(show(), { via: 'app' });
    assert.ok(lines.length > 0);
    assert.doesNotMatch(lines.join('\n'), /Isla|isla|clave|key/i);
  });
});

describe('en el servicio', () => {
  it('el módulo orders se engancha después de http y del bot', async () => {
    const { createModules } = await import('../backend/service.js');
    const { orders } = setup();
    const names = createModules({ createServer: () => ({}), host: '127.0.0.1', port: 0, bot: { module: { name: 'bot' } }, orders }).map((module) => module.name);
    assert.deepEqual(names, ['http', 'bot', 'orders']);
  });
});
