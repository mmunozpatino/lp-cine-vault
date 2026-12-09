// The care's routes (who can ask what) with the care itself simulated, and what the controller now says about each act (the `code`
// the care needs to tell "no permission" from "already running"). No real program, service or folder is touched.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp, createAuth, createController, listen } from '../backend/server.js';
import { makeCare, makeWorld } from './care-fakes.js';

const ORIGIN = 'app://lp-cine-vault-2';
const lanIp = Object.values(os.networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal && /^(192\.168|10\.)/.test(entry.address))?.address;

function call(host, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`http://${host}${pathname}`, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null, text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body !== undefined ? JSON.stringify(body) : undefined);
  });
}

describe('rutas del autocuidado', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lp-care-routes-'));
  const servers = [];
  const world = makeWorld();
  const { care } = makeCare(world);
  const auth = createAuth({ file: path.join(dir, 'auth.json') });
  let features = { enabled: { functions: { control: true }, servers: {} } };
  let local;
  let lan;
  let token;
  const hmacHex = (key, message) => createHmac('sha256', key).update(message).digest('hex');
  const post = (host, pathname, body = {}, headers = { Origin: ORIGIN }) => call(host, pathname, { method: 'POST', headers, body });
  const phone = (extra = {}) => ({ Origin: 'http://localhost', Authorization: `Bearer ${token}`, ...extra });

  before(async () => {
    const server = createApp(async () => ({}), { allowedOrigins: [ORIGIN, 'http://localhost'], auth, care, features: { read: () => features } });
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

  it('GET /api/care desde la PC no pide sesión y tiene la forma del contrato', async () => {
    const { status, json } = await call(local, '/api/care');
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(json).sort(), ['canRepair', 'config', 'default', 'enabled', 'folders', 'history', 'programs']);
    assert.deepEqual(Object.keys(json.programs[0]).sort(), ['attempts', 'id', 'name', 'nextAt', 'reason', 'since', 'state']);
    assert.deepEqual(Object.keys(json.config).sort(), ['checkedAt', 'problems', 'state']);
  });

  it('solo GET en /api/care, y lo que no existe es 404', async () => {
    const wrong = await call(local, '/api/care', { method: 'POST', headers: { Origin: ORIGIN }, body: {} });
    assert.equal(wrong.status, 405);
    assert.equal(wrong.headers.allow, 'GET');
    assert.equal((await call(local, '/api/care/otra')).status, 404);
    assert.equal((await post(local, '/api/care/otra')).status, 404);
  });

  it('desde la red hace falta sesión para leer y para solucionar', { skip: !lanIp }, async () => {
    assert.equal((await call(lan, '/api/care')).status, 401);
    assert.equal((await call(lan, '/api/care', { headers: { Authorization: 'Bearer inventado' } })).status, 401);
    assert.equal((await post(lan, '/api/care/fix', { target: 'radarr' }, { Origin: 'http://localhost' })).status, 401);
    assert.equal((await call(lan, '/api/care', { headers: phone() })).status, 200);
  });

  it('prender o apagar solo desde la app de la PC (mismo Origin que /api/setup)', async () => {
    assert.equal((await post(local, '/api/care/enabled', { enabled: false }, {})).status, 403, 'sin Origin');
    assert.equal((await post(local, '/api/care/enabled', { enabled: false }, { Origin: 'https://sitio.ejemplo' })).status, 403);
    assert.equal((await call(local, '/api/care/enabled')).status, 405);
    if (lanIp) {
      const remote = await post(lan, '/api/care/enabled', { enabled: false }, phone());
      assert.equal(remote.status, 403, 'el celular con sesión solo lo ve');
      assert.equal((await call(lan, '/api/care')).status, 401);
    }
    assert.equal((await post(local, '/api/care/enabled', { enabled: 'si' })).status, 400);
    assert.equal((await post(local, '/api/care/enabled', {})).status, 400);
    const off = await post(local, '/api/care/enabled', { enabled: false });
    assert.equal(off.status, 200);
    assert.equal(off.json.enabled, false);
    assert.deepEqual(off.json.programs, []);
    const on = await post(local, '/api/care/enabled', { enabled: true });
    assert.equal(on.json.enabled, true);
    assert.equal(on.json.programs.length, 6);
  });

  it('solucionar necesita el Origin de la app, el celular con sesión, y respeta la función control', async () => {
    assert.equal((await post(local, '/api/care/fix', { target: 'radarr' }, {})).status, 403);
    world.programs.radarr.up = false;
    const done = await post(local, '/api/care/fix', { target: 'radarr' });
    assert.equal(done.status, 200);
    assert.equal(done.json.ok, true);
    assert.ok(done.json.care.programs.length > 0);
    if (lanIp) {
      world.programs.sonarr.up = false;
      const fromPhone = await post(lan, '/api/care/fix', { target: 'sonarr' }, phone());
      assert.equal(fromPhone.status, 200);
      assert.equal(fromPhone.json.ok, true);
    }
    features = { enabled: { functions: { control: false }, servers: {} } };
    const off = await post(local, '/api/care/fix', { target: 'radarr' });
    assert.equal(off.status, 403);
    assert.equal(off.json.code, 'feature-off');
    features = { enabled: { functions: { control: true }, servers: { radarr: false } } };
    assert.equal((await post(local, '/api/care/fix', { target: 'radarr' })).status, 403);
    features = { enabled: { functions: { control: true }, servers: {} } };
  });

  it('solucionar: objetivo inválido es 400, frenado a propósito es 409 stopped, ocupado es 409 busy', async () => {
    for (const target of ['seerr', 'tailscale', '', 7, null, undefined, '../x']) assert.equal((await post(local, '/api/care/fix', { target })).status, 400, String(target));
    assert.equal((await post(local, '/api/care/fix', {})).status, 400);
    world.programs.bazarr.up = false;
    world.control.parts.bazarr = 'x';
    const stopped = await post(local, '/api/care/fix', { target: 'bazarr' });
    assert.deepEqual([stopped.status, stopped.json.code], [409, 'stopped']);
    world.control = { all: null, parts: {} };
    world.busy.add('bazarr');
    const busy = await post(local, '/api/care/fix', { target: 'bazarr' });
    assert.deepEqual([busy.status, busy.json.code], [409, 'busy']);
    world.busy.delete('bazarr');
  });

  it('nunca devuelve claves ni direcciones', async () => {
    const { text } = await call(local, '/api/care');
    assert.doesNotMatch(text, /127\.0\.0\.1|apikey|password|token/i);
  });
});

describe('el controlador informa un código por cada acción', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lp-care-controller-'));
  const keyFile = path.join(dir, 'config.xml');
  writeFileSync(keyFile, '<Config><ApiKey>clave-inventada</ApiKey></Config>');
  // Port 1 refuses every connection: the program "does not answer" without anything real listening.
  const service = (id) => ({ port: 1, url: 'http://127.0.0.1:1', keyFile, name: id });
  const config = { services: { radarr: service('radarr'), qbittorrent: service('qbittorrent') }, httpTimeoutMs: 200, commandTimeoutMs: 500, actionCommandTimeoutMs: 500, tailscaleExe: 'x', botExe: 'x' };
  const failing = (code) => Object.assign(new Error(`sc ${code}`), { code });
  const controller = (run, options = {}) => createController(config, { run, waitMs: 40, pollMs: 5, ...options });

  it('sin permiso: permission', async () => {
    const result = await controller(async () => { throw failing(5); })('radarr', 'start');
    assert.deepEqual([result.ok, result.code], [false, 'permission']);
  });

  it('"ya estaba levantado" (1056) sigue sin ser un error para los botones, pero ahora se distingue', async () => {
    const result = await controller(async () => { throw failing(1056); })('radarr', 'start');
    assert.equal(result.status, 200);
    assert.equal(result.ok, false, 'no responde, así que no se dice que quedó levantado');
    assert.equal(result.code, 'already-running');
    const stopped = await controller(async () => { throw failing(1062); })('radarr', 'stop');
    assert.deepEqual([stopped.ok, stopped.code], [true, 'already-stopped']);
  });

  it('otro error de Windows: failed; pedido que no cambia nada: not-responding; sin código si salió bien', async () => {
    assert.equal((await controller(async () => { throw failing(1060); })('radarr', 'start')).code, 'failed');
    assert.equal((await controller(async () => '')('qbittorrent', 'start')).code, 'not-responding');
    const stopped = await controller(async () => '')('radarr', 'stop');
    assert.equal(stopped.ok, true);
    assert.equal(stopped.code, undefined, 'sin código cuando no hay nada que distinguir');
  });

  it('ocupado: 409 busy, con el mismo conjunto que usa el actualizador', async () => {
    const busy = new Set(['radarr']);
    const result = await controller(async () => '', { busy })('radarr', 'start');
    assert.deepEqual([result.status, result.ok, result.code], [409, false, 'busy']);
    assert.ok(busy.has('radarr'), 'lo que estaba ocupado sigue ocupado');
    const free = new Set();
    await controller(async () => '', { busy: free })('radarr', 'start');
    assert.equal(free.size, 0, 'y lo que se usó se libera');
  });

  it('con una señal cortada deja de esperar enseguida: aborted', async () => {
    const abort = new AbortController();
    const act = controller(async () => '', { waitMs: 60_000, pollMs: 60_000 });
    const pending = act('qbittorrent', 'start', { signal: abort.signal });
    setTimeout(() => abort.abort(), 20);
    const started = Date.now();
    const result = await pending;
    assert.ok(Date.now() - started < 2000);
    assert.deepEqual([result.ok, result.code], [false, 'aborted']);
  });
});
