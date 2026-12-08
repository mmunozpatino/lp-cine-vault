// Pedir: las rutas de la API (búsqueda, perfiles, pedidos), con Radarr y Sonarr simulados.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import { after, before, describe, it } from 'node:test';
import { createApp, createAuth, listen } from '../backend/server.js';
import { createProfiles, createSearch } from '../backend/orders-search.js';
import { fakeArr } from './orders-fakes.js';

const ORIGIN = 'app://lp-cine-vault';
const lanIp = Object.values(os.networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal && /^(192\.168|10\.)/.test(entry.address))?.address;

function call(host, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`http://${host}${pathname}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

describe('rutas de búsqueda y perfiles', () => {
  const servers = [];
  const fake = fakeArr();
  const ordering = { search: createSearch({ arr: fake.arr }), profiles: createProfiles({ arr: fake.arr }) };
  let local;
  let lan;
  let features = { enabled: { functions: { order: true }, servers: {} } };
  const auth = createAuth({ file: `${os.tmpdir()}/lp-orders-api-${process.pid}.json` });

  before(async () => {
    const server = createApp(async () => ({}), { allowedOrigins: [ORIGIN], auth, ordering, features: { read: () => features } });
    const address = await listen(server, '0.0.0.0', 0);
    servers.push(server);
    local = `127.0.0.1:${address.port}`;
    if (lanIp) lan = `${lanIp}:${address.port}`;
  });
  after(() => servers.forEach((server) => server.close()));

  it('desde la PC busca sin sesión', async () => {
    const { status, json } = await call(local, '/api/search?q=isla');
    assert.equal(status, 200);
    assert.ok(json.results.length > 0);
    assert.equal(JSON.stringify(json).includes('X-Api-Key'), false);
  });

  it('valida el texto y solo acepta GET', async () => {
    assert.equal((await call(local, '/api/search?q=a')).status, 400);
    assert.equal((await call(local, '/api/search')).status, 400);
    assert.equal((await call(local, '/api/search?q=isla', { method: 'POST', headers: { Origin: ORIGIN }, body: {} })).status, 405);
  });

  it('desde la red hace falta sesión', { skip: !lanIp }, async () => {
    assert.equal((await call(lan, '/api/search?q=isla')).status, 401);
    assert.equal((await call(lan, '/api/order-profiles')).status, 401);
    assert.equal((await call(lan, '/api/search?q=isla', { headers: { Authorization: 'Bearer inventado' } })).status, 401);
  });

  it('con la función Pedir apagada responde 403', async () => {
    features = { enabled: { functions: { order: false }, servers: {} } };
    assert.equal((await call(local, '/api/search?q=isla')).status, 403);
    assert.equal((await call(local, '/api/order-profiles')).status, 403);
    features = { enabled: { functions: { order: true }, servers: {} } };
  });

  it('los perfiles salen separados para películas y series', async () => {
    const { status, json } = await call(local, '/api/order-profiles');
    assert.equal(status, 200);
    assert.equal(json.movie.default, '1080-latino');
    assert.ok(json.tv.profiles.length >= 2);
  });
});
