// Pedir: las rutas de la API (búsqueda, perfiles, pedidos), con Radarr y Sonarr simulados.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, createAuth, listen } from '../backend/server.js';
import { createOrders } from '../backend/orders.js';
import { createProfiles, createSearch } from '../backend/orders-search.js';
import { fakeArr } from './orders-fakes.js';

const ORIGIN = 'app://lp-cine-vault-2';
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

describe('rutas de pedidos', () => {
  const servers = [];
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lp-orders-routes-'));
  const fake = fakeArr();
  let orders;
  const search = createSearch({ arr: fake.arr, localStatus: (type, id) => orders.localStatus(type, id) });
  const profiles = createProfiles({ arr: fake.arr });
  orders = createOrders({ file: path.join(dir, 'orders.json'), arr: fake.arr, search, profiles, setTimer: () => ({ unref() {} }), clearTimer() {} });
  const ordering = { search, profiles, orders };
  const auth = createAuth({ file: path.join(dir, 'auth.json') });
  let features = { enabled: { functions: { order: true }, servers: {} } };
  let local;
  let lan;
  let token;
  const hmacHex = (key, message) => createHmac('sha256', key).update(message).digest('hex');

  before(async () => {
    const collect = async () => ({ downloads: { items: [], errors: [] }, requests: { items: [], error: null }, paused: false });
    const server = createApp(collect, { allowedOrigins: [ORIGIN], auth, ordering, features: { read: () => features } });
    const address = await listen(server, '0.0.0.0', 0);
    servers.push(server);
    local = `127.0.0.1:${address.port}`;
    if (!lanIp) return;
    lan = `${lanIp}:${address.port}`;
    auth.setPassword({ user: 'm', password: 'una-clave-larga' });
    const key = auth.newPairing().code.replaceAll('-', '');
    const clientNonce = randomBytes(16).toString('hex');
    const [, start] = auth.pairStart({ clientNonce });
    const nonces = `${clientNonce}|${start.serverNonce}`;
    const [, paired] = auth.pairFinish({ clientNonce, serverNonce: start.serverNonce, proof: hmacHex(key, `device|${nonces}`), name: 'Celu' });
    const login = await call(lan, '/api/login', { method: 'POST', headers: { Origin: ORIGIN }, body: { deviceId: paired.deviceId, user: 'm', password: 'una-clave-larga' } });
    token = login.json.token;
  });
  after(() => servers.forEach((server) => server.close()));

  const post = (host, pathname, body, headers = { Origin: ORIGIN }) => call(host, pathname, { method: 'POST', headers, body });

  it('sin el origen de la app no pide nada', async () => {
    assert.equal((await post(local, '/api/orders', { type: 'movie', id: 101, profile: '1080-latino' }, {})).status, 403);
    assert.equal(fake.writes().length, 0);
  });

  it('desde la red hace falta sesión, y con sesión el pedido queda como "celular"', { skip: !lanIp }, async () => {
    assert.equal((await post(lan, '/api/orders', { type: 'movie', id: 101, profile: '1080-latino' })).status, 401);
    assert.equal((await call(lan, '/api/orders')).status, 401);
    assert.equal((await post(lan, '/api/orders/search-again', { type: 'movie', tmdbId: 101 })).status, 401);
    assert.equal(fake.writes().length, 0);
    const made = await post(lan, '/api/orders', { type: 'movie', id: 101, profile: '1080-latino' }, { Origin: ORIGIN, Authorization: `Bearer ${token}` });
    assert.equal(made.status, 201);
    assert.equal(made.json.order.requestedBy, 'celular');
  });

  it('desde la PC el pedido queda como "app", sin contraseña de administrador', async () => {
    const made = await post(local, '/api/orders', { type: 'tv', id: 201, profile: '1080-subs', seasons: [1] });
    assert.equal(made.status, 201);
    assert.equal(made.json.order.requestedBy, 'app');
  });

  it('el listado trae lo pedido, sin duplicados', async () => {
    const { status, json } = await call(local, '/api/orders');
    assert.equal(status, 200);
    assert.equal(json.items.filter((item) => item.title.startsWith('La Isla Falsa')).length, 1);
  });

  it('pedir lo mismo otra vez no duplica', async () => {
    const again = await post(local, '/api/orders', { type: 'movie', id: 101, profile: '1080-latino' });
    assert.equal(again.status, 200);
    assert.equal(again.json.duplicate, true);
  });

  it('con la función Pedir apagada, nada de esto funciona', async () => {
    features = { enabled: { functions: { order: false }, servers: {} } };
    assert.equal((await post(local, '/api/orders', { type: 'movie', id: 101, profile: '1080-latino' })).status, 403);
    assert.equal((await post(local, '/api/orders/search-again', { type: 'movie', tmdbId: 101 })).status, 403);
    features = { enabled: { functions: { order: true }, servers: {} } };
  });

  it('cancelar y cambiar de perfil validan el id; un método que no es POST se rechaza', async () => {
    assert.equal((await post(local, '/api/orders/o000000000000/cancel', {})).status, 404);
    assert.equal((await post(local, '/api/orders/xx/cancel', {})).status, 404);
    assert.equal((await post(local, '/api/orders/o000000000000/profile', { profile: '1080-any' })).status, 404);
    assert.equal((await call(local, '/api/orders/search-again')).status, 405);
  });
});
