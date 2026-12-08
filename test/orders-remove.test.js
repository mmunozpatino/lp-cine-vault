// Borrar lo pedido desde la app: se reconoce por orders.json y mantiene todas las protecciones del borrado de siempre.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG, createRequestRemover, parseRequestId } from '../backend/server.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-orders-remove-'));
const keyFile = (name) => {
  const file = path.join(tmp, `${name}.xml`);
  fs.writeFileSync(file, `<Config><ApiKey>clave-${name}</ApiKey></Config>`);
  return file;
};
const config = {
  ...DEFAULT_CONFIG,
  httpTimeoutMs: 1000,
  services: { ...DEFAULT_CONFIG.services, radarr: { url: 'http://radarr', keyFile: keyFile('radarr') }, sonarr: { url: 'http://sonarr', keyFile: keyFile('sonarr') }, jellyfin: { url: 'http://jellyfin' } },
};

const inbox = { id: 7, tmdbId: 101, title: 'La Isla Falsa', monitored: true, hasFile: true, path: 'F:\\Movies\\_inbox\\La Isla Falsa (2020)', movieFile: { path: 'F:\\Movies\\_inbox\\La Isla Falsa (2020)\\a.mkv' } };
const ORDER_ID = 'o0123456789ab';

function programs(movie) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const method = options.method ?? 'GET';
    const { host, pathname, search } = new URL(url);
    calls.push(`${method} ${host}${pathname}${search}`);
    if (host === 'radarr' && method === 'GET' && pathname === '/api/v3/movie/7') return Response.json(movie);
    if (host === 'radarr' && method === 'GET' && pathname === '/api/v3/movie') return Response.json([movie]);
    if (host === 'radarr' && pathname === '/api/v3/queue') return Response.json({ records: [] });
    if (method === 'DELETE') return Response.json({});
    return new Response('', { status: 404 });
  };
  return { fetchImpl, calls, deletes: () => calls.filter((call) => call.startsWith('DELETE')) };
}

function remover(prog, order) {
  const forgotten = [];
  const localOrders = { find: (id) => (id === ORDER_ID ? order : null), forget: (id) => forgotten.push(id) };
  return { forgotten, remover: createRequestRemover(config, { fetchImpl: prog.fetchImpl, sleep: async () => {}, jellyfinKeyFile: path.join(tmp, 'sin-clave'), localOrders }) };
}

describe('borrar un pedido de la app', () => {
  it('reconoce el id app-<pedido>', () => {
    assert.deepEqual(parseRequestId(`app-${ORDER_ID}`), { origin: 'app', orderId: ORDER_ID });
    assert.equal(parseRequestId('app-xx'), null);
    assert.equal(parseRequestId('app-o1'), null);
  });

  it('borra lo que el pedido agregó, en la carpeta de pedidos, y olvida el registro', async () => {
    const prog = programs(inbox);
    const { remover: r, forgotten } = remover(prog, { id: ORDER_ID, type: 'movie', tmdbId: 101, tvdbId: null, state: 'sent', addedByUs: true });
    const [status, planned] = await r.plan(`app-${ORDER_ID}`);
    assert.equal(status, 200, JSON.stringify(planned));
    const [removeStatus, result] = await r.remove(`app-${ORDER_ID}`, { token: planned.token });
    assert.equal(removeStatus, 200);
    assert.equal(result.ok, true);
    assert.deepEqual(prog.deletes(), ['DELETE radarr/api/v3/movie/7?deleteFiles=true&addImportExclusion=false']);
    assert.deepEqual(forgotten, [ORDER_ID]);
  });

  it('si el título ya estaba en la biblioteca antes del pedido, no se borra nada', async () => {
    const prog = programs(inbox);
    const { remover: r } = remover(prog, { id: ORDER_ID, type: 'movie', tmdbId: 101, tvdbId: null, state: 'sent', addedByUs: false });
    const [status, body] = await r.plan(`app-${ORDER_ID}`);
    assert.equal(status, 409);
    assert.match(body.error, /ya estaba en la biblioteca/);
    assert.deepEqual(prog.deletes(), []);
  });

  it('aunque el pedido diga que lo agregó, si la carpeta no es la de pedidos no se borra (carpeta exacta)', async () => {
    for (const folder of ['F:\\Movies\\Drama\\La Isla Falsa (2020)', 'F:\\Movies\\_inbox', 'F:\\Movies\\_inbox\\a\\b']) {
      const prog = programs({ ...inbox, path: folder, movieFile: { path: `${folder}\a.mkv` } });
      const { remover: r } = remover(prog, { id: ORDER_ID, type: 'movie', tmdbId: 101, tvdbId: null, state: 'sent', addedByUs: true });
      const [status] = await r.plan(`app-${ORDER_ID}`);
      assert.equal(status, 409, folder);
      assert.deepEqual(prog.deletes(), []);
    }
  });

  it('un pedido todavía en espera no se borra por acá, y uno desconocido tampoco', async () => {
    const prog = programs(inbox);
    const waiting = remover(prog, { id: ORDER_ID, type: 'movie', tmdbId: 101, tvdbId: null, state: 'waiting', addedByUs: false });
    assert.equal((await waiting.remover.plan(`app-${ORDER_ID}`))[0], 409);
    const none = remover(prog, null);
    assert.equal((await none.remover.plan(`app-${ORDER_ID}`))[0], 409);
    assert.equal((await none.remover.plan('app-o999999999999'))[0], 409);
    assert.deepEqual(prog.deletes(), []);
  });

  it('sin orders.json conectado, el id no sirve', async () => {
    const prog = programs(inbox);
    const r = createRequestRemover(config, { fetchImpl: prog.fetchImpl, sleep: async () => {}, jellyfinKeyFile: path.join(tmp, 'sin-clave') });
    assert.equal((await r.plan(`app-${ORDER_ID}`))[0], 409);
  });

  it('el código de confirmación sigue siendo obligatorio', async () => {
    const prog = programs(inbox);
    const { remover: r } = remover(prog, { id: ORDER_ID, type: 'movie', tmdbId: 101, tvdbId: null, state: 'sent', addedByUs: true });
    assert.equal((await r.remove(`app-${ORDER_ID}`, { token: 'inventado' }))[0], 403);
    assert.deepEqual(prog.deletes(), []);
  });
});
