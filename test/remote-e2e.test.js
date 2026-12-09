// "Fuera de casa" de punta a punta, todo en memoria: celular simulado (WebCrypto) -> Worker simulado (remote/src, con Durable Objects
// de mentira) -> módulo de la PC (backend/remote, con Radarr y Sonarr simulados) -> respuesta descifrada en el celular.
// Sin red, sin Cloudflare y sin la carpeta de datos real.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createOrders } from '../backend/orders.js';
import { createProfiles, createSearch } from '../backend/orders-search.js';
import { makeEnv, phone as postFromPhone, route } from '../remote/test/fakes.js';
import { fakeArr } from './orders-fakes.js';
import { phoneCrypto, startedRemote, tempDir, until } from './remote-fakes.js';

/** The PC's WebSocket, but connected to the simulated Worker instead of the internet. It records everything that goes to the relay. */
function simulatedSocketClass(env, traffic) {
  return class SimulatedWebSocket {
    constructor(url) {
      this.listeners = {};
      this.readyState = 0;
      const { pathname } = new URL(url.replace(/^wss:/, 'https:'));
      void route(new Request(`https://relay.example${pathname}`, { headers: { upgrade: 'websocket' } }), env).then((response) => {
        if (response.status !== 101) return this.emit('close', { code: 1006 });
        this.client = response.webSocket;
        this.client.listener = (text) => {
          traffic.push(['relay->pc', text]);
          this.emit('message', { data: text });
        };
        this.client.closeListener = () => {
          this.readyState = 3;
          this.emit('close', { code: 1000 });
        };
        this.readyState = 1;
        return this.emit('open');
      });
    }

    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    }

    emit(type, event = {}) {
      for (const fn of this.listeners[type] ?? []) fn(event);
    }

    send(text) {
      traffic.push(['pc->relay', text]);
      void this.client.send(text);
    }

    close(code) {
      this.readyState = 3;
      void this.client?.close(code ?? 1000);
      queueMicrotask(() => this.emit('close', { code }));
    }
  };
}

async function setup() {
  const env = makeEnv({ timeoutMs: 3000 });
  const traffic = [];
  const fake = fakeArr();
  let orders;
  const search = createSearch({ arr: fake.arr, localStatus: (type, id) => orders.localStatus(type, id) });
  const profiles = createProfiles({ arr: fake.arr });
  orders = createOrders({ file: path.join(tempDir(), 'orders.json'), arr: fake.arr, search, profiles, setTimer: () => ({ unref() {} }), clearTimer() {} });
  const pairing = new Set(['aa11']);
  const pc = await startedRemote({
    ordering: { search, profiles, orders },
    pairing: { set: pairing, isPaired: (id) => pairing.has(id) },
    WebSocketImpl: simulatedSocketClass(env, traffic),
  });
  assert.equal((await pc.control.setup({ relayUrl: 'https://ejemplo.workers.dev' }))[0], 200);
  assert.equal(await until(() => pc.control.info({ local: false })[1].connected), true, 'la PC se conecta al relevo');
  const [, credentials] = await pc.control.myPhone({ pairedDeviceId: 'aa11', name: 'Celu de prueba' });
  const crypto = phoneCrypto({ houseId: credentials.h, device: credentials.d, key: credentials.k });
  let counter = 0;
  /** What the phone does: seals, posts to the Worker, and opens the answer. Returns { http, answer }. */
  const ask = async (op, args, { n = ++counter, envelope = null } = {}) => {
    const sealed = envelope ?? (await crypto.seal(n, { op, args }));
    const http = await postFromPhone(env, { houseId: credentials.h, envelope: sealed });
    const answer = http.status === 200 ? await crypto.open(n, http.body) : null;
    return { http, answer, sealed };
  };
  return { env, traffic, fake, pc, credentials, crypto, ask, pairing };
}

describe('de punta a punta', () => {
  it('buscar, pedir, ver y cancelar desde el celular, con todo cifrado en el camino', async () => {
    const world = await setup();

    const search = await world.ask('search', { q: 'isla', type: 'movie' });
    assert.equal(search.http.status, 200);
    assert.equal(search.answer.status, 200);
    assert.ok(search.answer.body.results.some((item) => item.title === 'La Isla Falsa'));

    const profiles = await world.ask('profiles', {});
    assert.equal(profiles.answer.status, 200);
    assert.equal(profiles.answer.body.movie.default, '1080-latino');

    world.fake.state.down.radarr = true; // Radarr apagado: el pedido queda en espera y se puede cancelar.
    const created = await world.ask('orders.create', { type: 'movie', id: 101, profile: '1080-latino' });
    assert.equal(created.answer.status, 202);
    assert.equal(created.answer.body.order.requestedBy, 'remoto');

    const listed = await world.ask('orders.list', {});
    assert.equal(listed.answer.status, 200);
    assert.equal(listed.answer.body.items.filter((item) => item.requestedBy === 'remoto').length, 1);

    const cancelled = await world.ask('orders.cancel', { id: created.answer.body.order.id });
    assert.deepEqual(cancelled.answer, { status: 200, body: { ok: true } });
    assert.equal((await world.ask('orders.list', {})).answer.body.items.length, 0);

    // El relevo y todo lo que pasó por él: nada en claro.
    const everything = JSON.stringify(world.traffic);
    for (const plain of ['La Isla Falsa', 'isla', 'orders.create', 'profiles', '1080-latino', world.credentials.k, 'Celu de prueba']) {
      assert.equal(everything.includes(plain), false, `"${plain}" no tiene que verse en el relevo`);
    }
    assert.ok(world.traffic.filter(([direction]) => direction === 'pc->relay').length >= 5);
    // La clave de la PC viaja una sola vez, en el hello.
    const hellos = world.traffic.filter(([, text]) => text.includes('"hello"'));
    assert.equal(hellos.length, 1);
  });

  it('una operación fuera de la lista vuelve como forbidden, cifrada', async () => {
    const world = await setup();
    const forbidden = await world.ask('sources.add', { key: 'algo' });
    assert.equal(forbidden.http.status, 200, 'la PC contesta, no el relevo');
    assert.equal(forbidden.answer.status, 403);
    assert.equal(forbidden.answer.body.code, 'forbidden');
  });

  it('repetir un mensaje capturado no sirve: el relevo lo entrega y la PC lo descarta', async () => {
    const world = await setup();
    const first = await world.ask('profiles', {});
    assert.equal(first.answer.status, 200);
    const replay = await world.ask('profiles', {}, { envelope: first.sealed });
    assert.equal(replay.http.status, 400);
    assert.deepEqual(replay.http.body, { code: 'bad' });
    assert.equal(replay.answer, null);
  });

  it('un byte cambiado, otro dispositivo o una casa ajena: bad, sin detalle', async () => {
    const world = await setup();
    const sealed = await world.crypto.seal(1, { op: 'profiles', args: {} });
    const flipped = { ...sealed, c: `${sealed.c.slice(0, 5)}${sealed.c[5] === 'A' ? 'B' : 'A'}${sealed.c.slice(6)}` };
    for (const envelope of [flipped, { ...sealed, d: 'Z'.repeat(22) }, { ...sealed, n: 2 }]) {
      const result = await world.ask('profiles', {}, { envelope });
      assert.equal(result.http.status, 400);
      assert.deepEqual(result.http.body, { code: 'bad' });
    }
    // Otra casa del mismo relevo: no hay PC, o no es la de ella.
    const stranger = await postFromPhone(world.env, { houseId: 'Q'.repeat(22), envelope: sealed });
    assert.equal(stranger.status, 503);
    // Y la verdadera sigue andando con el mensaje bueno.
    assert.equal((await world.ask('profiles', {}, { n: 1, envelope: sealed })).answer.status, 200);
  });

  it('quitar el emparejamiento en la app: el celular remoto recibe bad de inmediato', async () => {
    const world = await setup();
    assert.equal((await world.ask('profiles', {})).answer.status, 200);
    world.pairing.delete('aa11');
    const refused = await world.ask('profiles', {});
    assert.equal(refused.http.status, 400);
    assert.equal(refused.answer, null);
  });

  it('con la PC apagada o sin internet: pc-offline, y al volver anda de nuevo', async () => {
    const world = await setup();
    await world.pc.module.stop();
    const offline = await world.ask('profiles', {});
    assert.equal(offline.http.status, 503);
    assert.deepEqual(offline.http.body, { code: 'pc-offline' });
    await world.pc.module.start({});
    assert.equal(await until(() => world.pc.control.info({ local: false })[1].connected), true);
    // El contador sigue donde estaba: el que mandó el celular antes de apagarse no se repite.
    assert.equal((await world.ask('profiles', {})).answer.status, 200);
  });

  it('con la función Pedir apagada, todo vuelve como feature-off', async () => {
    const env = makeEnv({ timeoutMs: 3000 });
    let on = true;
    const pc = await startedRemote({ WebSocketImpl: simulatedSocketClass(env, []), features: () => ({ enabled: { functions: { order: on }, servers: {} } }) });
    await pc.control.setup({ relayUrl: 'https://ejemplo.workers.dev' });
    await until(() => pc.control.info({ local: false })[1].connected);
    const [, credentials] = await pc.control.myPhone({ pairedDeviceId: 'aa11', name: 'x' });
    const crypto = phoneCrypto({ houseId: credentials.h, device: credentials.d, key: credentials.k });
    on = false;
    const http = await postFromPhone(env, { houseId: credentials.h, envelope: await crypto.seal(1, { op: 'search', args: { q: 'isla' } }) });
    assert.deepEqual(await crypto.open(1, http.body), { status: 403, body: { error: 'Esa función está apagada en Settings → Programas y funciones', code: 'feature-off' } });
  });
});
