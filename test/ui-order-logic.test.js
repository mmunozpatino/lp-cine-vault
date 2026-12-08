// Pedir y Pedidos unificado: las reglas puras de ui/logic.js, sin pantalla.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (name) => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8');
const names = ['runtimeText', 'orderResultMeta', 'orderableSeasons', 'canOrderResult', 'pickOrderProfile', 'orderButtonLabel', 'orderSearchProblem', 'orderPartialNotice', 'orderResultMessage', 'resultAfterOrder', 'buildUnifiedRows', 'orderOptionsFor', 'posterUrl', 'FUNCTION_CHOICES'];
const logic = new Function(`${read('logic.js')}; return { ${names.join(', ')} };`)();

const NOW = Date.parse('2026-03-10T12:00:00Z');
const movie = (over = {}) => ({ type: 'movie', id: 1, title: 'Peli', year: 2024, runtime: 166, seasons: [], status: 'available', ...over });
const show = (over = {}) => ({ type: 'tv', id: 2, title: 'Serie', year: 2021, seasons: [{ number: 1, episodes: 10 }, { number: 2, episodes: null }], status: 'available', ...over });

describe('qué se ve de un resultado', () => {
  it('la duración y la línea de datos', () => {
    assert.equal(logic.runtimeText(166), '2 h 46 min');
    assert.equal(logic.runtimeText(120), '2 h');
    assert.equal(logic.runtimeText(45), '45 min');
    assert.equal(logic.runtimeText(null), '');
    assert.equal(logic.orderResultMeta(movie()), 'Película · 2024 · 2 h 46 min');
    assert.equal(logic.orderResultMeta(show()), 'Serie · 2021 · 2 temporadas');
    assert.equal(logic.orderResultMeta(show({ seasons: [{ number: 1 }] })), 'Serie · 2021 · 1 temporada');
  });

  it('se ofrece pedir lo disponible y las temporadas que le faltan a una serie, nunca lo que ya está', () => {
    assert.equal(logic.canOrderResult(movie()), true);
    assert.equal(logic.canOrderResult(movie({ status: 'library' })), false);
    assert.equal(logic.canOrderResult(movie({ status: 'ordered' })), false);
    assert.equal(logic.canOrderResult(show({ status: 'library', missingSeasons: [] })), false);
    assert.equal(logic.canOrderResult(show({ status: 'library', missingSeasons: [2] })), true);
    assert.deepEqual(logic.orderableSeasons(show()), [1, 2]);
    assert.deepEqual(logic.orderableSeasons(show({ status: 'library', missingSeasons: [2] })), [2]);
    assert.deepEqual(logic.orderableSeasons(movie()), []);
  });

  it('después de pedir, el resultado cambia de estado y lo que falta sigue pidiéndose', () => {
    assert.equal(logic.resultAfterOrder(movie(), []).status, 'ordered');
    assert.equal(logic.resultAfterOrder(movie(), []).statusText, 'Ya pedida: pendiente');
    const partial = logic.resultAfterOrder(show({ status: 'library', missingSeasons: [1, 2] }), [1]);
    assert.equal(partial.status, 'library');
    assert.deepEqual(partial.missingSeasons, [2]);
    assert.equal(logic.canOrderResult(logic.resultAfterOrder(show(), [1, 2])), false);
  });

  it('el póster acepta TMDB y TVDB, y nada más', () => {
    assert.equal(logic.posterUrl('https://image.tmdb.org/t/p/w342/a.jpg'), 'https://image.tmdb.org/t/p/w342/a.jpg');
    assert.equal(logic.posterUrl('https://artworks.thetvdb.com/banners/p/a.jpg'), 'https://artworks.thetvdb.com/banners/p/a.jpg');
    for (const bad of ['http://image.tmdb.org/a.jpg', 'https://evil.example/a.jpg', 'https://image.tmdb.org.evil.example/a.jpg', 'https://image.tmdb.org@evil.example/a.jpg', 'javascript:x', '']) {
      assert.equal(logic.posterUrl(bad), null, bad);
    }
    assert.equal(logic.posterUrl('/abc.jpg'), 'https://image.tmdb.org/t/p/w185/abc.jpg');
  });
});

describe('perfiles y avisos', () => {
  const choices = { profiles: [{ key: '1080-latino', name: '1080 Latino' }, { key: '1080-subs', name: '1080 Subtitulado' }], default: '1080-latino' };

  it('recuerda lo elegido la última vez si todavía se ofrece, y si no usa el del servicio', () => {
    assert.equal(logic.pickOrderProfile(choices, '1080-subs'), '1080-subs');
    assert.equal(logic.pickOrderProfile(choices, '4k-latino'), '1080-latino');
    assert.equal(logic.pickOrderProfile(choices, null), '1080-latino');
    assert.equal(logic.pickOrderProfile({ profiles: [] }, null), null);
    assert.equal(logic.orderButtonLabel('1080 Latino'), 'Pedir en 1080 Latino');
    assert.equal(logic.orderButtonLabel(null), 'Pedir');
  });

  it('dice qué programa no responde y cuál se puede prender', () => {
    const down = logic.orderSearchProblem({ warnings: [{ source: 'radarr', code: 'down' }, { source: 'sonarr', code: 'down' }] }, 502);
    assert.equal(down.kind, 'down');
    assert.match(down.text, /Radarr y Sonarr no responden/);
    assert.deepEqual(down.canStart, ['radarr', 'sonarr']);
    assert.equal(logic.orderSearchProblem({}, 0).kind, 'error');
    const partial = logic.orderPartialNotice([{ source: 'radarr', code: 'down', message: 'Radarr está apagado o no responde.' }]);
    assert.match(partial.text, /las películas/);
    assert.deepEqual(partial.canStart, ['radarr']);
    assert.equal(logic.orderPartialNotice([]), null);
  });

  it('explica cada resultado de pedir', () => {
    assert.equal(logic.orderResultMessage(201, { order: {} }).kind, 'ok');
    assert.match(logic.orderResultMessage(200, { duplicate: true }).text, /Ya estaba pedida/);
    assert.match(logic.orderResultMessage(202, { order: { reason: 'Radarr está apagado.' } }).text, /Radarr está apagado/);
    assert.deepEqual([logic.orderResultMessage(422, { error: 'Radarr rechazó X' }).kind, logic.orderResultMessage(422, { error: 'Radarr rechazó X' }).text], ['bad', 'Radarr rechazó X']);
    assert.equal(logic.orderResultMessage(500, {}).kind, 'bad');
  });

  it('"Pedir" es una función más, encendida salvo que la apaguen', () => {
    const option = logic.FUNCTION_CHOICES.find((choice) => choice.id === 'order');
    assert.equal(option.name, 'Pedir');
    assert.deepEqual(option.needs, ['radarr', 'sonarr']);
  });
});

describe('Pedidos unificado en pantalla', () => {
  const item = (over = {}) => ({ key: 'o-1', kind: 'movie', group: 'pend', state: 'Pendiente', note: 'Todavía no está en tus fuentes. Se baja sola cuando aparezca.', progress: 0, title: 'Nosferatu (2024)', profile: '1080 Latino', requestedBy: 'celular', createdAt: '2026-03-06T10:00:00Z', seasons: [], source: 'local', localId: 'o0123456789ab', cancelId: null, deleteId: null, searchRef: null, ...over });
  const on = { enabled: { functions: {}, servers: {} } };
  const rows = (items, over = {}) => logic.buildUnifiedRows({ orders: { items }, features: on, now: NOW, ...over });

  it('arma la línea de datos: perfil, quién la pidió y hace cuánto', () => {
    const [row] = rows([item()]);
    assert.equal(row.meta, 'Película · 1080 Latino · pedida desde el celular · hace 4 días');
    assert.equal(row.state, 'Pendiente');
    assert.deepEqual(row.actions.map((a) => [a.type, a.label]), [['cancel-local', 'Cancelar']]);
  });

  it('Lo pedido por Telegram o Seerr dice su origen, y lo que ya llegó se borra con contraseña', () => {
    const [telegram, seerr, ready] = rows([
      item({ key: 'a', requestedBy: 'telegram', localId: null, cancelId: 'radarr-3' }),
      item({ key: 'b', requestedBy: 'seerr', localId: null, cancelId: '9' }),
      item({ key: 'c', group: 'ready', state: 'Lista', requestedBy: null, localId: null, arrivedAt: '2026-03-10T08:00:00Z', deleteId: 'cola-movie-5', profile: null, quality: 'WEB-1080p' }),
    ]);
    assert.match(telegram.meta, /pedida por Telegram/);
    assert.match(seerr.meta, /pedida por Seerr/);
    assert.deepEqual(telegram.actions.map((a) => a.type), ['cancel']);
    assert.equal(ready.meta, 'Película · WEB-1080p · llegó hoy');
    assert.deepEqual(ready.actions.map((a) => [a.type, a.id]), [['delete', 'cola-movie-5']]);
  });

  it('una serie dice sus temporadas y "Con problema" ofrece "Ver opciones" (en el celular, "Opciones")', () => {
    const bad = item({ key: 'd', kind: 'tv', group: 'bad', state: 'Con problema', seasons: [2], searchRef: { type: 'tv', tmdbId: 1 } });
    const [row] = rows([bad]);
    assert.match(row.meta, /^Serie · temporada 2 /);
    assert.deepEqual(row.actions.map((a) => a.label), ['Ver opciones']);
    assert.deepEqual(rows([bad], { isMobile: true })[0].actions.map((a) => a.label), ['Opciones']);
  });

  it('respeta las funciones apagadas: sin "Borrar pedidos" no hay Borrar ni Cancelar con contraseña', () => {
    const off = { enabled: { functions: { deleteRequests: false }, servers: {} } };
    const [ready, pending] = rows([item({ key: 'e', group: 'ready', state: 'Lista', localId: null, deleteId: 'cola-movie-5' }), item({ key: 'f', localId: null, cancelId: '9' })], { features: off });
    assert.deepEqual([ready.actions, pending.actions], [[], []]);
  });

  it('las opciones dependen de lo que el servicio dice que se puede', () => {
    const base = item({ group: 'bad', state: 'Con problema' });
    assert.deepEqual(logic.orderOptionsFor({ ...base, searchRef: { type: 'movie', tmdbId: 1 }, canChangeProfile: true, localId: base.localId, cancelId: 'app-o1', importItem: { source: 'radarr', downloadId: 'A' } }, { features: on }), ['search', 'profile', 'import', 'cancel-local']);
    assert.deepEqual(logic.orderOptionsFor({ ...base, importItem: { source: 'radarr', downloadId: 'A' }, localId: null, cancelId: 'cola-movie-1' }, { features: on, isMobile: true }), ['cancel']);
    assert.deepEqual(logic.orderOptionsFor({ ...base, reorderRef: { type: 'movie', id: 1 } }, { features: on }), ['profile', 'cancel-local']);
    const off = { enabled: { functions: { order: false }, servers: {} } };
    assert.deepEqual(logic.orderOptionsFor({ ...base, searchRef: { type: 'movie', tmdbId: 1 } }, { features: off }), []);
  });
});
