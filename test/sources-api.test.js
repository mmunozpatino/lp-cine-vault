// Fuentes: las rutas de la API (quién puede qué), con Prowlarr simulado.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, createAuth, FUNCTIONS, listen, resolveFeatures } from '../backend/server.js';
import { createSources } from '../backend/sources.js';
import { fakeProwlarr, SECRET } from './sources-fakes.js';

const ORIGIN = 'app://lp-cine-vault-2';
const lanIp = Object.values(os.networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal && /^(192\.168|10\.)/.test(entry.address))?.address;

function call(host, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`http://${host}${pathname}`, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null, text }));
    });
    req.on('error', reject);
    req.end(body !== undefined ? JSON.stringify(body) : undefined);
  });
}

describe('rutas de fuentes', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lp-sources-routes-'));
  const servers = [];
  const fake = fakeProwlarr();
  const sources = createSources({ prowlarr: fake.prowlarr });
  const auth = createAuth({ file: path.join(dir, 'auth.json') });
  let features = { enabled: { functions: { sources: true, control: false }, servers: {} } };
  let local;
  let lan;
  let token;
  const hmacHex = (key, message) => createHmac('sha256', key).update(message).digest('hex');
  const post = (host, pathname, body = {}, headers = { Origin: ORIGIN }) => call(host, pathname, { method: 'POST', headers, body });
  const phone = (extra = {}) => ({ Origin: 'http://localhost', Authorization: `Bearer ${token}`, ...extra });

  before(async () => {
    const server = createApp(async () => ({}), { allowedOrigins: [ORIGIN, 'http://localhost'], auth, sources, features: { read: () => features } });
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
    const login = await call(lan, '/api/login', { method: 'POST', headers: { Origin: 'http://localhost' }, body: { deviceId: paired.deviceId, user: 'm', password: 'una-clave-larga' } });
    token = login.json.token;
  });
  after(() => servers.forEach((server) => server.close()));

  it('la función "sources" existe, necesita Prowlarr y no depende de "control"', () => {
    assert.deepEqual(FUNCTIONS.sources, { needs: ['prowlarr'] });
    // Encendida aunque nunca se haya elegido, igual que "order".
    assert.equal(resolveFeatures(null).enabled.functions.sources, true);
    assert.equal(resolveFeatures({ servers: { prowlarr: false }, functions: {} }).enabled.functions.sources, false);
    const withoutControl = resolveFeatures({ servers: {}, functions: { control: false } });
    assert.equal(withoutControl.enabled.functions.control, false);
    assert.equal(withoutControl.enabled.functions.sources, true);
    assert.equal(resolveFeatures({ servers: {}, functions: { sources: false } }).enabled.functions.sources, false);
  });

  it('desde la PC lee la lista y el catálogo sin sesión, y no devuelve ningún valor de campo', async () => {
    const list = await call(local, '/api/sources');
    assert.equal(list.status, 200);
    assert.equal(list.json.sources.length, 3);
    assert.equal(list.text.includes(SECRET), false);
    const catalog = await call(local, '/api/sources/catalog?q=ejemplo&kind=open&offset=0');
    assert.equal(catalog.status, 200);
    assert.ok(catalog.json.items.length > 0);
    assert.equal(catalog.text.includes('ejemplo.invalid'), false);
    assert.equal((await call(local, '/api/sources/catalog?kind=otra')).status, 400);
  });

  it('desde la red hace falta sesión, para leer y para cambiar', { skip: !lanIp }, async () => {
    assert.equal((await call(lan, '/api/sources')).status, 401);
    assert.equal((await call(lan, '/api/sources/catalog')).status, 401);
    assert.equal((await post(lan, '/api/sources', { key: 'ejemplo-a' }, { Origin: 'http://localhost' })).status, 401);
    assert.equal((await post(lan, '/api/sources/1/remove', {}, { Origin: 'http://localhost' })).status, 401);
    assert.equal((await call(lan, '/api/sources', { headers: { Authorization: 'Bearer inventado' } })).status, 401);
    assert.equal(fake.writes().length, 0);
  });

  it('con sesión el celular lee la lista', { skip: !lanIp }, async () => {
    const list = await call(lan, '/api/sources', { headers: phone() });
    assert.equal(list.status, 200);
  });

  it('sin el origen de la app, ninguna escritura pasa', async () => {
    for (const [pathname, body] of [['/api/sources', { key: 'ejemplo-a' }], ['/api/sources/1/test'], ['/api/sources/1/pause'], ['/api/sources/1/resume'], ['/api/sources/1/remove']]) {
      assert.equal((await post(local, pathname, body ?? {}, {})).status, 403, pathname);
    }
    assert.equal((await post(local, '/api/sources', { key: 'ejemplo-a' }, { Origin: 'https://sitio.invalid' })).status, 403);
    assert.equal(fake.writes().length, 0);
  });

  it('solo los métodos que corresponden, y lo desconocido no existe', async () => {
    assert.equal((await call(local, '/api/sources', { method: 'DELETE', headers: { Origin: ORIGIN } })).status, 405);
    assert.equal((await call(local, '/api/sources/1/remove')).status, 405);
    assert.equal((await call(local, '/api/sources/catalog', { method: 'POST', headers: { Origin: ORIGIN }, body: {} })).status, 405);
    assert.equal((await post(local, '/api/sources/1/borrar-todo')).status, 404);
    assert.equal((await post(local, '/api/sources/abc/remove')).status, 404);
    assert.equal((await post(local, '/api/sources/1/remove/otro')).status, 404);
    assert.equal((await post(local, '/api/sources/catalog/x')).status, 404);
    assert.equal(fake.writes().length, 0);
  });

  it('con la función apagada responde 403 y no toca Prowlarr, pero apagar "control" no la afecta', async () => {
    const calls = fake.calls().length;
    features = { enabled: { functions: { sources: false }, servers: {} } };
    for (const reply of [await call(local, '/api/sources'), await call(local, '/api/sources/catalog'), await post(local, '/api/sources', { key: 'ejemplo-a' }), await post(local, '/api/sources/1/pause'), await post(local, '/api/sources/1/test'), await post(local, '/api/sources/1/remove')]) {
      assert.equal(reply.status, 403);
      assert.equal(reply.json.code, 'feature-off');
    }
    assert.equal(fake.calls().length, calls);
    features = { enabled: { functions: { sources: true, control: false }, servers: {} } };
    assert.equal((await call(local, '/api/sources')).status, 200);
  });

  it('agregar una fuente abierta anda desde la PC y desde el celular', async () => {
    const first = await post(local, '/api/sources', { key: 'ejemplo-a' });
    assert.equal(first.status, 201);
    assert.equal((await post(local, '/api/sources', { key: 'ejemplo-a' })).status, 409);
    if (lanIp) {
      const second = await post(lan, '/api/sources', { key: 'ejemplo-z' }, phone());
      assert.equal(second.status, 201);
    }
  });

  it('una fuente con cuenta se agrega desde la PC, y desde la red da 403 pc-only aunque los campos vengan vacíos', { skip: !lanIp }, async () => {
    const before = fake.writes().length;
    for (const body of [{ key: 'ejemplo-b' }, { key: 'ejemplo-b', fields: {} }, { key: 'ejemplo-b', fields: { username: '', password: '' } }, { key: 'ejemplo-b', fields: { username: 'persona', password: 'clave-de-prueba' } }]) {
      const reply = await post(lan, '/api/sources', body, phone());
      assert.equal(reply.status, 403);
      assert.equal(reply.json.code, 'pc-only');
      assert.equal(reply.text.includes('clave-de-prueba'), false);
    }
    assert.equal(fake.writes().length, before);
    const ok = await post(local, '/api/sources', { key: 'ejemplo-b', fields: { username: 'persona', password: 'clave-de-prueba' } });
    assert.equal(ok.status, 201);
    assert.equal(ok.text.includes('clave-de-prueba'), false);
    assert.equal(ok.text.includes('persona'), false);
  });

  it('probar, pausar, reanudar y quitar solo toman el número de la dirección, no lo que mande el cliente', async () => {
    const junk = { enable: false, name: 'otro', fields: [{ name: 'baseUrl', value: 'https://malo.invalid/' }], id: 2, priority: 1 };
    assert.equal((await post(local, '/api/sources/1/test', junk)).status, 200);
    assert.equal((await post(local, '/api/sources/1/pause', junk)).status, 200);
    const put = fake.writes().filter((call) => call.method === 'PUT').at(-1);
    assert.equal(put.body.name, 'Fuente existente Uno');
    assert.equal(put.body.priority, 25);
    assert.equal(JSON.stringify(put.body).includes('malo.invalid'), false);
    assert.equal(put.body.enable, false);
    assert.equal((await post(local, '/api/sources/1/resume', junk)).status, 200);
    assert.equal((await post(local, '/api/sources/2/remove', junk)).status, 200);
    assert.equal((await post(local, '/api/sources/2/remove', junk)).status, 404);
    const sent = fake.writes().map((call) => `${call.method} ${call.path}`);
    assert.ok(sent.includes('DELETE /indexer/2'));
    assert.equal(sent.filter((line) => line.startsWith('DELETE')).length, 1);
  });

  it('con Prowlarr apagado, 503 down', async () => {
    fake.state.down = true;
    assert.equal((await call(local, '/api/sources')).status, 503);
    assert.equal((await call(local, '/api/sources')).json.code, 'down');
    assert.equal((await post(local, '/api/sources/3/pause')).status, 503);
    fake.state.down = false;
  });

  it('un cuerpo que no es JSON o no es un objeto es un error 400, sin escribir', async () => {
    const before = fake.writes().length;
    const raw = await new Promise((resolve, reject) => {
      const req = http.request(`http://${local}/api/sources`, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end('{no es json');
    });
    assert.equal(raw, 400);
    assert.equal((await post(local, '/api/sources', [1, 2])).status, 400);
    assert.equal(fake.writes().length, before);
  });
});
