// Pedir: la búsqueda en Radarr y Sonarr y los perfiles para elegir. Todo con programas simulados.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildProfileChoices, createProfiles, createSearch, safePoster } from '../backend/orders-search.js';
import { fakeArr } from './orders-fakes.js';

const make = (over = {}) => {
  const fake = fakeArr(over.fake);
  let time = 1_000_000;
  const search = createSearch({ arr: fake.arr, now: () => time, ...over.search });
  return { fake, search, tick: (ms) => (time += ms) };
};

describe('pósters', () => {
  it('solo acepta https de los dos sitios de imágenes conocidos y achica el de TMDB', () => {
    assert.equal(safePoster('https://image.tmdb.org/t/p/original/a.jpg'), 'https://image.tmdb.org/t/p/w342/a.jpg');
    assert.equal(safePoster('https://artworks.thetvdb.com/banners/a.jpg'), 'https://artworks.thetvdb.com/banners/a.jpg');
    for (const bad of ['http://image.tmdb.org/a.jpg', 'https://image.tmdb.org.evil.example/a.jpg', 'https://evil.example/a.jpg', 'https://user@image.tmdb.org/a.jpg', 'javascript:alert(1)', null, 5]) {
      assert.equal(safePoster(bad), null, String(bad));
    }
  });
});

describe('búsqueda', () => {
  it('junta películas y series con su estado, y descarta pósters de sitios desconocidos', async () => {
    const { search } = make();
    const [status, body] = await search.search({ q: 'isla' });
    assert.equal(status, 200);
    const byKey = Object.fromEntries(body.results.map((r) => [`${r.type}-${r.id}`, r]));
    assert.equal(byKey['movie-101'].status, 'available');
    assert.equal(byKey['movie-101'].statusText, 'Disponible para pedir');
    assert.equal(byKey['movie-101'].poster, 'https://image.tmdb.org/t/p/w342/poster1.jpg');
    assert.equal(byKey['movie-102'].poster, null);
    assert.equal(byKey['movie-103'].status, 'library');
    assert.equal(byKey['movie-103'].statusText, 'Ya está en Jellyfin');
    assert.deepEqual(byKey['tv-201'].seasons, [{ number: 1, episodes: 10 }, { number: 2, episodes: null }]);
    assert.equal(byKey['tv-201'].poster, 'https://artworks.thetvdb.com/banners/posters/1-1.jpg');
    assert.deepEqual(body.warnings, []);
  });

  it('valida el texto (2 a 100) y el tipo', async () => {
    const { search } = make();
    assert.equal((await search.search({ q: 'a' }))[0], 400);
    assert.equal((await search.search({ q: 'x'.repeat(101) }))[0], 400);
    assert.equal((await search.search({ q: '   ' }))[0], 400);
    assert.equal((await search.search({ q: 'isla', type: 'musica' }))[0], 400);
  });

  it('con "movie" o "tv" busca solo en ese programa', async () => {
    const { search, fake } = make();
    await search.search({ q: 'isla', type: 'movie' });
    assert.ok(fake.state.calls.every((call) => call.source === 'radarr'));
  });

  it('marca lo ya pedido como pendiente o bajando', async () => {
    const { search, fake } = make();
    await fake.arr('radarr', 'POST', '/movie', { tmdbId: 101, title: 'La Isla Falsa', year: 2020 });
    let [, body] = await search.search({ q: 'isla falsa' });
    assert.equal(body.results[0].statusText, 'Ya pedida: pendiente');
    const id = fake.state.movies[0].id;
    fake.state.queue.radarr.push({ id: 1, movieId: id });
    const second = make({ fake: undefined });
    second.fake.state.movies.push({ ...fake.state.movies[0] });
    second.fake.state.queue.radarr.push({ id: 1, movieId: id });
    [, body] = await second.search.search({ q: 'isla falsa' });
    assert.equal(body.results[0].status, 'ordered');
    assert.equal(body.results[0].statusText, 'Ya pedida: bajando');
  });

  it('una serie que ya está en biblioteca ofrece las temporadas que faltan', async () => {
    const { search, fake } = make();
    fake.state.series.push({ id: 60, tvdbId: 201, statistics: { episodeFileCount: 8 }, seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeFileCount: 8, episodeCount: 8 } }, { seasonNumber: 2, monitored: false }] });
    const [, body] = await search.search({ q: 'serie isla', type: 'tv' });
    assert.equal(body.results[0].status, 'library');
    assert.deepEqual(body.results[0].missingSeasons, [2]);
  });

  it('si Radarr falla devuelve lo de Sonarr y avisa', async () => {
    const { search, fake } = make();
    fake.state.down.radarr = true;
    const [status, body] = await search.search({ q: 'isla' });
    assert.equal(status, 200);
    assert.deepEqual(body.results.map((r) => r.type), ['tv']);
    assert.equal(body.warnings[0].source, 'radarr');
    assert.equal(body.warnings[0].code, 'down');
  });

  it('si fallan los dos responde 502 con los avisos', async () => {
    const { search, fake } = make();
    fake.state.down.radarr = true;
    fake.state.down.sonarr = true;
    const [status, body] = await search.search({ q: 'isla' });
    assert.equal(status, 502);
    assert.equal(body.warnings.length, 2);
  });

  it('un programa apagado en Programas y funciones no se consulta', async () => {
    const { search, fake } = make({ search: { features: () => ({ enabled: { servers: { sonarr: false } } }) } });
    const [, body] = await search.search({ q: 'isla' });
    assert.ok(fake.state.calls.every((call) => call.source === 'radarr'));
    assert.equal(body.warnings[0].code, 'off');
  });

  it('búsquedas iguales a la vez comparten la consulta, y una repetida sale de la caché corta', async () => {
    const { search, fake, tick } = make();
    await Promise.all([search.search({ q: 'Isla', type: 'movie' }), search.search({ q: 'isla', type: 'movie' })]);
    const lookups = () => fake.state.calls.filter((call) => call.path.startsWith('/movie/lookup?')).length;
    assert.equal(lookups(), 1);
    await search.search({ q: 'isla', type: 'movie' });
    assert.equal(lookups(), 1);
    tick(61_000);
    await search.search({ q: 'isla', type: 'movie' });
    assert.equal(lookups(), 2);
  });

  it('devuelve a lo sumo 20 resultados', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ tmdbId: 1000 + i, title: `Isla ${i}`, year: 2000, images: [], id: 0 }));
    const { search } = make({ fake: { movieLookup: many } });
    const [, body] = await search.search({ q: 'isla' });
    assert.equal(body.results.length, 20);
  });

  it('recuerda lo que vio el servidor, no lo que diga el cliente', async () => {
    const { search } = make();
    assert.equal(search.known('movie', 101), null);
    await search.search({ q: 'isla' });
    assert.equal(search.known('movie', 101).title, 'La Isla Falsa');
  });

  it('no escribe nada en Radarr ni en Sonarr', async () => {
    const { search, fake } = make();
    await search.search({ q: 'isla' });
    assert.deepEqual(fake.writes(), []);
  });
});

describe('perfiles para elegir', () => {
  const latino = { id: 9, name: '1080 Latino' };
  const base = { id: 7, name: '1080 and up' };

  it('con "1080 Latino" lo ofrece primero y es el predeterminado; los 4K no aparecen si no existen', async () => {
    const fake = fakeArr();
    const [, body] = await createProfiles({ arr: fake.arr }).list();
    assert.deepEqual(body.movie.profiles.map((p) => p.name), ['1080 Latino', '1080 Subtitulado', '1080 Cualquiera']);
    assert.equal(body.movie.default, '1080-latino');
    assert.equal(body.tv.default, '1080-latino');
    assert.deepEqual(fake.writes(), []);
  });

  it('sin "1080 Latino" no se ofrece y el predeterminado es otro', () => {
    const choices = buildProfileChoices('radarr', [base]);
    assert.deepEqual(choices.map((c) => c.key), ['1080-subs', '1080-any']);
  });

  it('"Subtitulado" usa el perfil de ese nombre si existe, y si no el predeterminado sin etiqueta', () => {
    const named = buildProfileChoices('radarr', [base, latino, { id: 11, name: '1080 Subtitulado' }]).find((c) => c.key === '1080-subs');
    assert.deepEqual([named.profileName, named.noSubs], ['1080 Subtitulado', false]);
    const fallback = buildProfileChoices('radarr', [base, latino]).find((c) => c.key === '1080-subs');
    assert.deepEqual([fallback.profileName, fallback.noSubs, fallback.latino], [null, false, false]);
    const any = buildProfileChoices('radarr', [base, latino]).find((c) => c.key === '1080-any');
    assert.equal(any.noSubs, true);
    assert.equal(buildProfileChoices('radarr', [base, latino])[0].noSubs, true);
  });

  it('los 4K aparecen solo si existen los perfiles con esos nombres', () => {
    const choices = buildProfileChoices('sonarr', [{ id: 3, name: '1080 and up' }, { id: 20, name: '4K Latino' }, { id: 21, name: '4K Subtitulado' }]);
    assert.deepEqual(choices.map((c) => c.key), ['1080-subs', '1080-any', '4k-latino', '4k-subs']);
  });

  it('el predeterminado de películas sigue el nombre de la configuración de la biblioteca, si lo hay', () => {
    assert.equal(buildProfileChoices('radarr', [{ id: 1, name: 'Mi perfil' }], { movieProfile: 'Mi perfil' }).length, 2);
    assert.equal(buildProfileChoices('radarr', [{ id: 1, name: 'Mi perfil' }], {}).length, 0);
  });

  it('un programa caído deja su lista vacía y avisa', async () => {
    const fake = fakeArr();
    fake.state.down.sonarr = true;
    const [, body] = await createProfiles({ arr: fake.arr }).list();
    assert.equal(body.tv.profiles.length, 0);
    assert.equal(body.tv.default, null);
    assert.equal(body.warnings[0].source, 'sonarr');
    assert.ok(body.movie.profiles.length > 0);
  });
});
