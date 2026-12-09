// "Fuera de casa": las rutas /api/remote/* con los mismos controles de acceso que /api/setup y un celular emparejado con sesión.
// El relevo, el WebSocket y los archivos son simulados; el servidor HTTP es el de verdad, en un puerto libre.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, createAuth, listen } from '../backend/server.js';
import { phoneCrypto, startedRemote, tempDir } from './remote-fakes.js';

const ORIGIN = 'app://lp-cine-vault-2';
const lanIp = Object.values(os.networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal && /^(192\.168|10\.)/.test(entry.address))?.address;

function call(host, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`http://${host}${pathname}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null, text }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

describe('rutas /api/remote', () => {
  const servers = [];
  const dir = tempDir();
  const auth = createAuth({ file: path.join(dir, 'auth.json') });
  let world;
  let local;
  let lan;
  let token;
  let deviceId;
  const hmacHex = (key, message) => createHmac('sha256', key).update(message).digest('hex');

  before(async () => {
    auth.setPassword({ user: 'm', password: 'una-clave-larga' });
    const key = auth.newPairing().code.replaceAll('-', '');
    const clientNonce = randomBytes(16).toString('hex');
    const [, start] = auth.pairStart({ clientNonce });
    const nonces = `${clientNonce}|${start.serverNonce}`;
    const [, paired] = auth.pairFinish({ clientNonce, serverNonce: start.serverNonce, proof: hmacHex(key, `device|${nonces}`), name: 'Celu de prueba' });
    deviceId = paired.deviceId;
    world = await startedRemote({ dir, pairing: { isPaired: (id) => auth.hasDevice(id) } });
    const server = createApp(async () => ({}), { allowedOrigins: [ORIGIN], auth, remote: world.control });
    const address = await listen(server, '0.0.0.0', 0);
    servers.push(server);
    local = `127.0.0.1:${address.port}`;
    if (!lanIp) return;
    lan = `${lanIp}:${address.port}`;
    const login = await call(lan, '/api/login', { method: 'POST', headers: { Origin: ORIGIN }, body: { deviceId, user: 'm', password: 'una-clave-larga' } });
    token = login.json.token;
  });
  after(() => servers.forEach((server) => server.close()));

  const post = (host, pathname, body, headers = { Origin: ORIGIN }) => call(host, pathname, { method: 'POST', headers, body });
  const session = { Origin: ORIGIN, get Authorization() { return `Bearer ${token}`; } };

  it('apagado por defecto: la PC ve que no está configurado', async () => {
    const { status, json } = await call(local, '/api/remote');
    assert.equal(status, 200);
    assert.equal(json.enabled, false);
    assert.equal(json.configured, false);
    assert.equal(world.sockets.instances.length, 0);
  });

  it('configurar, prender, apagar y quitar: solo desde la app de la PC, con su Origin', async () => {
    for (const pathname of ['/api/remote/setup', '/api/remote/enable', '/api/remote/disable', '/api/remote/devices/AAAAAAAAAAAAAAAAAAAAAA/remove']) {
      assert.equal((await post(local, pathname, { relayUrl: 'https://ejemplo.workers.dev' }, {})).status, 403, `${pathname} sin Origin`);
      assert.equal((await call(local, pathname)).status, 405, `${pathname} por GET`);
    }
    assert.equal(world.sockets.instances.length, 0, 'nada se conectó');
    assert.equal((await post(local, '/api/remote/setup', { relayUrl: 'http://ejemplo.workers.dev' })).status, 400);
    assert.equal((await post(local, '/api/remote/enable')).status, 409, 'sin dirección no se puede prender');
    const setup = await post(local, '/api/remote/setup', { relayUrl: 'https://ejemplo.workers.dev' });
    assert.equal(setup.status, 200);
    assert.equal(setup.json.enabled, true);
    assert.equal(setup.json.configured, true);
    assert.equal(world.sockets.instances.length, 1);
    assert.equal((await post(local, '/api/remote/disable')).json.enabled, false);
    assert.equal((await post(local, '/api/remote/enable')).json.enabled, true);
    assert.equal((await post(local, '/api/remote/otra')).status, 404);
  });

  it('desde la red, esas rutas necesitan sesión y aun con sesión son solo de la PC', { skip: !lanIp }, async () => {
    for (const pathname of ['/api/remote/setup', '/api/remote/enable', '/api/remote/disable', '/api/remote/devices/AAAAAAAAAAAAAAAAAAAAAA/remove']) {
      assert.equal((await post(lan, pathname, { relayUrl: 'https://ejemplo.workers.dev' })).status, 401, `${pathname} sin sesión`);
      assert.equal((await post(lan, pathname, { relayUrl: 'https://ejemplo.workers.dev' }, session)).status, 403, `${pathname} con sesión`);
    }
  });

  it('GET /api/remote desde la red pide sesión y solo muestra enabled y connected', { skip: !lanIp }, async () => {
    assert.equal((await call(lan, '/api/remote')).status, 401);
    const { status, json } = await call(lan, '/api/remote', { headers: session });
    assert.equal(status, 200);
    assert.deepEqual(json, { enabled: true, connected: false });
  });

  it('my-phone: un celular emparejado con sesión recibe sus credenciales; quedan en la lista sin clave', { skip: !lanIp }, async () => {
    const made = await post(lan, '/api/remote/my-phone', undefined, session);
    assert.equal(made.status, 200);
    assert.deepEqual(Object.keys(made.json).sort(), ['d', 'h', 'k', 'u']);
    assert.equal(made.json.u, 'https://ejemplo.workers.dev');
    assert.match(made.json.d, /^[A-Za-z0-9_-]{22}$/);
    const list = await call(local, '/api/remote');
    assert.equal(list.json.devices.length, 1);
    assert.equal(list.json.devices[0].name, 'Celu de prueba');
    assert.equal(list.text.includes(made.json.k), false, 'la clave del celular nunca vuelve a salir');
    const stored = JSON.parse(readFileSync(path.join(dir, 'remote.json'), 'utf8'));
    assert.equal(list.text.includes(stored.pcKey), false);
    // Y las credenciales andan de verdad.
    const phone = phoneCrypto({ houseId: made.json.h, device: made.json.d, key: made.json.k });
    assert.equal((await phone.open(1, await world.handleRequest(await phone.seal(1, { op: 'profiles', args: {} })))).status, 200);
  });

  it('my-phone: sin sesión, con sesión inventada o sin Origin no entrega nada', { skip: !lanIp }, async () => {
    assert.equal((await post(lan, '/api/remote/my-phone')).status, 401);
    assert.equal((await post(lan, '/api/remote/my-phone', undefined, { Origin: ORIGIN, Authorization: 'Bearer inventado' })).status, 401);
    assert.equal((await call(lan, '/api/remote/my-phone', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status, 403);
    assert.equal((await call(lan, '/api/remote/my-phone', { headers: session })).status, 405);
  });

  it('my-phone: nunca desde la app de la PC (no tiene celular)', async () => {
    const answer = await post(local, '/api/remote/my-phone');
    assert.equal(answer.status, 403);
    assert.equal(answer.json.code, 'phone-only');
    assert.equal((await call(local, '/api/remote/my-phone', { method: 'POST', headers: { Authorization: 'Bearer cualquiera', Origin: ORIGIN } })).status, 403);
  });

  it('my-phone con Fuera de casa apagado: 409 y nada se entrega', { skip: !lanIp }, async () => {
    await post(local, '/api/remote/disable');
    const answer = await post(lan, '/api/remote/my-phone', undefined, session);
    assert.equal(answer.status, 409);
    assert.equal(answer.json.code, 'off');
    assert.equal(answer.json.k, undefined);
    await post(local, '/api/remote/enable');
  });

  it('quitar el emparejamiento en la app invalida el celular remoto, y quitarlo desde Fuera de casa también', { skip: !lanIp }, async () => {
    const credentials = (await post(lan, '/api/remote/my-phone', undefined, session)).json;
    const phone = phoneCrypto({ houseId: credentials.h, device: credentials.d, key: credentials.k });
    assert.ok(await world.handleRequest(await phone.seal(1, { op: 'profiles', args: {} })));
    // Desde Fuera de casa, con la id del dispositivo remoto.
    const id = (await call(local, '/api/remote')).json.devices[0].id;
    assert.equal((await post(local, `/api/remote/devices/${id}/remove`)).status, 200);
    assert.equal(await world.handleRequest(await phone.seal(2, { op: 'profiles', args: {} })), null);
    // Volver a activar y quitar el emparejamiento de la app.
    const again = (await post(lan, '/api/remote/my-phone', undefined, session)).json;
    const phone2 = phoneCrypto({ houseId: again.h, device: again.d, key: again.k });
    assert.ok(await world.handleRequest(await phone2.seal(1, { op: 'profiles', args: {} })));
    auth.removeDevice(deviceId);
    assert.equal(await world.handleRequest(await phone2.seal(2, { op: 'profiles', args: {} })), null);
    assert.equal((await call(lan, '/api/remote', { headers: session })).status, 401, 'y su sesión también murió');
  });
});
