// "Fuera de casa", el módulo de la PC: lista blanca, función Pedir, cancelar, contador contra repeticiones, emparejamiento, reconexión y
// apagado rápido. Con WebSocket, temporizadores, archivos y programas simulados: nunca la red ni la carpeta de datos real.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createOrders } from '../backend/orders.js';
import { createProfiles, createSearch } from '../backend/orders-search.js';
import { OPERATIONS } from '../backend/remote/handler.js';
import { open } from '../backend/remote/crypto.js';
import { fakeArr } from './orders-fakes.js';
import { fakeOrdering, featuresOn, phoneCrypto, startedRemote, until } from './remote-fakes.js';

/** A started module with its phone activated: the credentials that /api/remote/my-phone gave. */
async function activated(options = {}) {
  const world = await startedRemote(options);
  assert.equal((await world.control.setup({ relayUrl: 'https://ejemplo.workers.dev' }))[0], 200);
  const [status, credentials] = await world.control.myPhone({ pairedDeviceId: 'aa11', name: 'Celular de prueba' });
  assert.equal(status, 200);
  const phone = phoneCrypto({ houseId: credentials.h, device: credentials.d, key: credentials.k });
  /** Sends one request through the module like the relay would, and returns the decrypted answer (or null for "bad"). */
  let counter = 0;
  const ask = async (op, args, { n = ++counter } = {}) => {
    const reply = await world.handleRequest(await phone.seal(n, { op, args }));
    return reply ? phone.open(n, reply) : null;
  };
  return { ...world, credentials, phone, ask, setCounter: (value) => (counter = value) };
}

describe('lista blanca', () => {
  it('son exactamente cinco operaciones', () => {
    assert.deepEqual([...OPERATIONS], ['search', 'profiles', 'orders.list', 'orders.create', 'orders.cancel']);
  });

  it('las cinco se atienden con el mismo ordering de las rutas', async () => {
    const world = await activated();
    assert.deepEqual(await world.ask('search', { q: 'isla', type: 'movie' }), { status: 200, body: world.ordering.answers.search[1] });
    assert.equal((await world.ask('profiles', {})).status, 200);
    assert.equal((await world.ask('orders.list', {})).status, 200);
    assert.equal((await world.ask('orders.create', { type: 'movie', id: 101, profile: '1080-latino' })).status, 201);
    assert.equal((await world.ask('orders.cancel', { id: 'o0123456789ab' })).status, 200);
    const names = world.ordering.calls.map((call) => call.name);
    assert.deepEqual(names, ['search', 'profiles', 'list', 'create', 'cancel']);
    assert.deepEqual(world.ordering.calls[0].args[0], { q: 'isla', type: 'movie' });
    assert.deepEqual(world.ordering.calls[3].args[1], { via: 'remoto' }, 'el pedido queda como requestedBy "remoto"');
    assert.deepEqual(world.ordering.calls[4].args, ['o0123456789ab']);
  });

  it('cualquier otra operación es forbidden y no toca nada', async () => {
    const world = await activated();
    for (const op of [
      'status', 'home', 'settings', 'sources', 'sources.add', 'orders.delete', 'orders.changeProfile', 'orders.searchAgain', 'requests.delete', 'key',
      'control.stopAll', 'startAll', 'jellyfin', 'library', 'setup', 'bot', 'care.fix', 'remote.setup', 'login', 'password', 'orders.cancel ', 'Search', '', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 7, null, {},
    ]) {
      const answer = await world.ask(op, {});
      assert.equal(answer.status, 403, `op ${JSON.stringify(op)}`);
      assert.equal(answer.body.code, 'forbidden');
    }
    assert.equal(world.ordering.calls.length, 0);
  });

  it('argumentos que no son un objeto son 400, y sin args se toma {}', async () => {
    const world = await activated();
    assert.equal((await world.ask('search', 'isla')).status, 400);
    assert.equal((await world.ask('search', [1])).status, 400);
    assert.equal((await world.ask('profiles', undefined)).status, 200);
  });

  it('con la función Pedir apagada, las cinco dan 403 feature-off sin tocar nada', async () => {
    let features = featuresOn();
    const world = await activated({ features: () => features });
    features = { enabled: { functions: { order: false }, servers: {} } };
    for (const op of OPERATIONS) {
      const answer = await world.ask(op, { id: 'o0123456789ab', q: 'isla' });
      assert.equal(answer.status, 403, op);
      assert.equal(answer.body.code, 'feature-off');
    }
    assert.equal(world.ordering.calls.length, 0);
    features = featuresOn();
    assert.equal((await world.ask('profiles', {})).status, 200, 'vuelve cuando se prende');
  });

  it('si el ordering falla, es 500 sin detalle', async () => {
    const ordering = fakeOrdering();
    ordering.profiles.list = async () => { throw new Error('clave-secreta-123 en la ruta C:\\datos'); };
    const world = await activated({ ordering });
    const answer = await world.ask('profiles', {});
    assert.equal(answer.status, 500);
    assert.equal(JSON.stringify(answer).includes('secreta'), false);
  });
});

describe('cancelar', () => {
  it('el id tiene que tener la forma de un pedido de la app', async () => {
    const world = await activated();
    for (const id of ['', 'abc', 'o12', '../x', 'o0123456789AB', 42, null, 'o0123456789ab\n', 'x0123456789ab']) {
      assert.equal((await world.ask('orders.cancel', { id })).status, 400, JSON.stringify(id));
    }
    assert.equal(world.ordering.calls.length, 0);
  });

  it('con pedidos de verdad: solo cancela lo que está en espera, sin contraseña; lo ya enviado, no', async () => {
    const fake = fakeArr();
    const dir = (await import('node:fs')).mkdtempSync(path.join((await import('node:os')).tmpdir(), 'lp-remote-orders-'));
    let orders;
    const search = createSearch({ arr: fake.arr, localStatus: (type, id) => orders.localStatus(type, id) });
    const profiles = createProfiles({ arr: fake.arr });
    orders = createOrders({ file: path.join(dir, 'orders.json'), arr: fake.arr, search, profiles, setTimer: () => ({ unref() {} }), clearTimer() {} });
    const world = await activated({ ordering: { search, profiles, orders } });

    assert.equal((await world.ask('search', { q: 'isla', type: 'movie' })).status, 200); // la búsqueda deja el título conocido
    fake.state.down.radarr = true; // Radarr apagado: el pedido queda en espera.
    const waiting = await world.ask('orders.create', { type: 'movie', id: 101, profile: '1080-latino' });
    assert.equal(waiting.status, 202);
    assert.equal(waiting.body.order.requestedBy, 'remoto');
    const listed = await world.ask('orders.list', {});
    assert.equal(listed.body.items.some((item) => item.requestedBy === 'remoto'), true);
    assert.equal((await world.ask('orders.cancel', { id: waiting.body.order.id })).status, 200);
    assert.equal((await world.ask('orders.cancel', { id: waiting.body.order.id })).status, 404);

    fake.state.down.radarr = false;
    const sent = await world.ask('orders.create', { type: 'movie', id: 101, profile: '1080-latino' });
    assert.equal(sent.status, 201);
    const refused = await world.ask('orders.cancel', { id: sent.body.order.id });
    assert.equal(refused.status, 409, 'lo que ya está en Radarr o Sonarr necesita la contraseña, que acá no existe');
    assert.equal(refused.body.code, 'sent');
    assert.equal(fake.state.calls.some((call) => call.method === 'DELETE'), false, 'nunca se borra nada de Radarr o Sonarr');
  });
});

describe('contador contra repeticiones', () => {
  it('el mismo mensaje dos veces: la segunda se descarta', async () => {
    const world = await activated();
    const envelope = await world.phone.seal(5, { op: 'profiles', args: {} });
    assert.ok(await world.handleRequest(envelope));
    assert.equal(await world.handleRequest(envelope), null);
    assert.equal(world.ordering.calls.length, 1);
  });

  it('el mismo mensaje dos veces A LA VEZ: entra una sola', async () => {
    const world = await activated();
    const envelope = await world.phone.seal(5, { op: 'orders.create', args: { type: 'movie', id: 101, profile: '1080-latino' } });
    const results = await Promise.all([world.handleRequest(envelope), world.handleRequest(envelope), world.handleRequest(envelope)]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(world.ordering.calls.length, 1);
  });

  it('un contador menor o igual al guardado se rechaza; uno mayor entra (puede saltear)', async () => {
    const world = await activated();
    assert.ok(await world.ask('profiles', {}, { n: 10 }));
    assert.equal(await world.ask('profiles', {}, { n: 9 }), null);
    assert.equal(await world.ask('profiles', {}, { n: 10 }), null);
    assert.equal(await world.ask('profiles', {}, { n: 1 }), null);
    assert.ok(await world.ask('profiles', {}, { n: 50 }));
  });

  it('el contador queda guardado en el archivo ANTES de atender, y sobrevive a un reinicio', async () => {
    const world = await activated();
    await world.ask('profiles', {}, { n: 12 });
    assert.equal(JSON.parse(readFileSync(path.join(world.dir, 'remote.json'), 'utf8')).devices[0].counter, 12);
    await world.module.stop();
    const again = await startedRemote({ dir: world.dir, pairing: world.pairing });
    const phone = phoneCrypto({ houseId: world.credentials.h, device: world.credentials.d, key: world.credentials.k });
    assert.equal(await again.handleRequest(await phone.seal(12, { op: 'profiles', args: {} })), null, 'una repetición de antes del reinicio');
    assert.ok(await again.handleRequest(await phone.seal(13, { op: 'profiles', args: {} })));
  });

  it('un mensaje que no se descifra no mueve el contador (nadie lo quema sin la clave)', async () => {
    const world = await activated();
    const envelope = await world.phone.seal(1_000_000, { op: 'profiles', args: {} });
    assert.equal(await world.handleRequest({ ...envelope, c: envelope.c.slice(0, -4) + 'AAAA' }), null);
    assert.equal(await world.handleRequest({ ...envelope, n: 2_000_000 }), null);
    assert.ok(await world.ask('profiles', {}, { n: 1 }), 'el contador real sigue en 0');
  });

  it('el AAD es de este dispositivo y esta casa: un mensaje cifrado para otro no entra', async () => {
    const world = await activated();
    const other = await world.phone.seal(3, { op: 'profiles', args: {} }, { dev: 'Z'.repeat(22) });
    assert.equal(await world.handleRequest(other), null);
    const otherHouse = await world.phone.seal(3, { op: 'profiles', args: {} }, { house: 'Y'.repeat(22) });
    assert.equal(await world.handleRequest(otherHouse), null);
    const asResponse = await world.phone.seal(3, { op: 'profiles', args: {} }, { direction: 'r' });
    assert.equal(await world.handleRequest(asResponse), null);
  });

  it('la respuesta va cifrada con el AAD de respuesta y el mismo n', async () => {
    const world = await activated();
    const reply = await world.handleRequest(await world.phone.seal(4, { op: 'profiles', args: {} }));
    assert.ok(open({ key: world.credentials.k, houseId: world.credentials.h, device: world.credentials.d, direction: 'r', n: 4, ...reply }));
    assert.equal(open({ key: world.credentials.k, houseId: world.credentials.h, device: world.credentials.d, direction: 'r', n: 5, ...reply }), null);
    assert.equal(open({ key: world.credentials.k, houseId: world.credentials.h, device: world.credentials.d, direction: 'q', n: 4, ...reply }), null);
  });
});

describe('emparejamiento y dispositivos', () => {
  it('un celular que se quita del emparejamiento de la app deja de valer, aunque su clave siga en el archivo', async () => {
    const world = await activated();
    assert.ok(await world.ask('profiles', {}));
    world.pairing.set.delete('aa11');
    assert.equal(await world.ask('profiles', {}), null);
    assert.equal(world.control.info({ local: true })[1].devices.length, 0, 'tampoco aparece en la lista');
    // Se vuelve a emparejar con la misma id (no pasa en la práctica): la clave sigue valiendo hasta que se limpie el archivo.
    await world.control.setEnabled(true); // cualquier guardado limpia lo que ya no está emparejado
    assert.equal(JSON.parse(readFileSync(path.join(world.dir, 'remote.json'), 'utf8')).devices.length, 0);
  });

  it('un dispositivo quitado desde la PC deja de valer', async () => {
    const world = await activated();
    const id = world.control.info({ local: true })[1].devices[0].id;
    assert.equal((await world.control.removeDevice(id))[0], 200);
    assert.equal(await world.ask('profiles', {}), null);
    assert.equal((await world.control.removeDevice(id))[0], 404);
  });

  it('my-phone crea un dispositivo por celular emparejado y al repetirlo lo renueva (misma id, clave nueva, contador a cero)', async () => {
    const world = await activated();
    const first = world.credentials;
    await world.ask('profiles', {}, { n: 5 });
    const [status, second] = await world.control.myPhone({ pairedDeviceId: 'aa11', name: 'Otro nombre' });
    assert.equal(status, 200);
    assert.equal(second.d, first.d);
    assert.notEqual(second.k, first.k);
    assert.equal(second.u, 'https://ejemplo.workers.dev');
    assert.equal(world.control.info({ local: true })[1].devices.length, 1);
    assert.equal(world.control.info({ local: true })[1].devices[0].name, 'Otro nombre');
    // La clave vieja ya no sirve; la nueva arranca de cero.
    assert.equal(await world.ask('profiles', {}, { n: 6 }), null);
    const phone = phoneCrypto({ houseId: second.h, device: second.d, key: second.k });
    assert.ok(await world.handleRequest(await phone.seal(1, { op: 'profiles', args: {} })));
  });

  it('my-phone no entrega nada si no está configurado, está apagado o el celular no está emparejado', async () => {
    const world = await startedRemote();
    assert.equal((await world.control.myPhone({ pairedDeviceId: 'aa11', name: 'x' }))[1].code, 'not-configured');
    await world.control.setup({ relayUrl: 'https://ejemplo.workers.dev' });
    assert.equal((await world.control.myPhone({ pairedDeviceId: 'bb22', name: 'x' }))[0], 403);
    assert.equal((await world.control.myPhone({ pairedDeviceId: undefined, name: 'x' }))[0], 403);
    await world.control.setEnabled(false);
    assert.equal((await world.control.myPhone({ pairedDeviceId: 'aa11', name: 'x' }))[1].code, 'off');
  });

  it('a lo sumo 20 celulares', async () => {
    const ids = Array.from({ length: 21 }, (_, index) => index.toString(16).padStart(4, 'a'));
    const world = await startedRemote({ pairing: (await import('./remote-fakes.js')).fakePairing(ids) });
    await world.control.setup({ relayUrl: 'https://ejemplo.workers.dev' });
    for (const id of ids.slice(0, 20)) assert.equal((await world.control.myPhone({ pairedDeviceId: id, name: id }))[0], 200);
    assert.equal((await world.control.myPhone({ pairedDeviceId: ids[20], name: 'x' }))[1].code, 'too-many');
  });

  it('GET /api/remote: desde la PC todo salvo claves; desde la red solo enabled y connected', async () => {
    const world = await activated();
    const local = world.control.info({ local: true })[1];
    assert.deepEqual(Object.keys(local).sort(), ['configured', 'connected', 'devices', 'enabled', 'lastError', 'relayUrl']);
    assert.deepEqual(Object.keys(local.devices[0]).sort(), ['createdAt', 'id', 'lastSeenAt', 'name']);
    assert.deepEqual(world.control.info({ local: false })[1], { enabled: true, connected: false });
    for (const answer of [local, world.control.info({ local: false })[1]]) {
      const text = JSON.stringify(answer);
      assert.equal(text.includes(world.credentials.k), false);
      assert.equal(text.includes(JSON.parse(readFileSync(path.join(world.dir, 'remote.json'), 'utf8')).pcKey), false);
      assert.equal(text.includes(world.credentials.h), false, 'ni el id de la casa');
    }
  });
});

describe('apagado por defecto y archivo roto', () => {
  it('sin remote.json no se conecta a nada', async () => {
    const world = await startedRemote();
    assert.equal(world.sockets.instances.length, 0);
    assert.equal(world.timers.pending().length, 0);
    assert.deepEqual(world.control.info({ local: true })[1], { enabled: false, configured: false, relayUrl: '', connected: false, lastError: null, devices: [] });
    assert.equal(await world.handleRequest({ d: 'x', n: 1, iv: 'x', c: 'x' }), null);
  });

  it('configurado pero apagado tampoco se conecta; prender conecta y apagar corta', async () => {
    const world = await activated();
    assert.equal(world.sockets.instances.length, 1);
    await world.control.setEnabled(false);
    assert.equal(world.sockets.instances.at(-1).closedWith.code, 1000);
    const count = world.sockets.instances.length;
    await world.control.setEnabled(true);
    assert.equal(world.sockets.instances.length, count + 1);
  });

  it('remote.json roto: el módulo arranca apagado, avisa en la pantalla y no se conecta', async () => {
    const world = await startedRemote({ config: '{roto' });
    assert.equal(world.sockets.instances.length, 0);
    const info = world.control.info({ local: true })[1];
    assert.equal(info.enabled, false);
    assert.match(info.lastError, /dañado/);
    assert.equal((await world.control.setEnabled(true))[1].code, 'not-configured');
    // Cargar la dirección de nuevo lo arregla.
    assert.equal((await world.control.setup({ relayUrl: 'https://ejemplo.workers.dev' }))[0], 200);
    assert.equal(world.control.info({ local: true })[1].lastError, null);
  });

  it('setup rechaza direcciones inválidas sin llamar a nadie', async () => {
    const calls = [];
    const world = await startedRemote({ fetchImpl: async (url) => void calls.push(url) });
    for (const relayUrl of ['http://ejemplo.workers.dev', 'https://10.0.0.5', 'https://ejemplo.workers.dev:8787', 'https://ejemplo.workers.dev/x', 'wss://ejemplo.workers.dev', undefined]) {
      const [status, body] = await world.control.setup({ relayUrl });
      assert.equal(status, 400);
      assert.equal(body.code, 'bad-url');
    }
    assert.deepEqual(calls, []);
    assert.equal(world.sockets.instances.length, 0);
  });

  it('setup prueba /health: si no responde como relevo, no guarda nada', async () => {
    for (const fetchImpl of [
      async () => ({ status: 200, json: async () => ({ ok: true, v: 2 }) }),
      async () => ({ status: 500, json: async () => ({}) }),
      async () => ({ status: 200, json: async () => { throw new Error('no json'); } }),
      async () => { throw new Error('sin red'); },
    ]) {
      const world = await startedRemote({ fetchImpl });
      const [status, body] = await world.control.setup({ relayUrl: 'https://ejemplo.workers.dev' });
      assert.equal(status, 502);
      assert.equal(body.code, 'relay-down');
      assert.equal(world.control.info({ local: true })[1].configured, false);
    }
  });

  it('setup llama solo a /health de la dirección pedida y genera la casa y la clave una vez', async () => {
    const urls = [];
    const world = await startedRemote({ fetchImpl: async (url) => (urls.push(url), { status: 200, json: async () => ({ ok: true, v: 1 }) }) });
    await world.control.setup({ relayUrl: 'https://ejemplo.workers.dev/' });
    const first = JSON.parse(readFileSync(path.join(world.dir, 'remote.json'), 'utf8'));
    await world.control.setup({ relayUrl: 'https://otro.workers.dev' });
    const second = JSON.parse(readFileSync(path.join(world.dir, 'remote.json'), 'utf8'));
    assert.deepEqual(urls, ['https://ejemplo.workers.dev/health', 'https://otro.workers.dev/health']);
    assert.equal(second.houseId, first.houseId);
    assert.equal(second.pcKey, first.pcKey);
    assert.equal(second.relayUrl, 'https://otro.workers.dev');
    assert.match(first.houseId, /^[A-Za-z0-9_-]{22}$/);
    assert.match(first.pcKey, /^[A-Za-z0-9_-]{43}$/);
  });
});

describe('conexión: reconexión y apagado', () => {
  it('manda el hello con la clave de la PC al abrir y queda conectado al recibir ready', async () => {
    const world = await activated();
    const ws = world.sockets.instances[0];
    assert.equal(ws.url, `wss://ejemplo.workers.dev/h/${world.credentials.h}/pc`);
    ws.open();
    const settings = JSON.parse(readFileSync(path.join(world.dir, 'remote.json'), 'utf8'));
    assert.deepEqual(ws.messages, [{ t: 'hello', proof: settings.pcKey }]);
    assert.equal(world.control.info({ local: false })[1].connected, false);
    ws.receive({ t: 'ready', v: 1 });
    assert.equal(world.control.info({ local: false })[1].connected, true);
    assert.equal(world.logs.some((line) => /conectado con el relevo/.test(line)), true);
  });

  it('reconecta a 1, 2, 5, 10, 30 y 60 s, y se queda en 60', async () => {
    const world = await activated();
    const waits = [];
    for (let i = 0; i < 8; i += 1) {
      world.sockets.instances.at(-1).drop();
      await until(() => world.timers.pending().length > 0);
      waits.push(world.timers.fire((timer) => timer.ms >= 1000));
    }
    assert.deepEqual(waits, [1000, 2000, 5000, 10_000, 30_000, 60_000, 60_000, 60_000]);
  });

  it('al conectar bien, la espera vuelve a empezar desde 1 s', async () => {
    const world = await activated();
    for (let i = 0; i < 3; i += 1) {
      world.sockets.instances.at(-1).drop();
      await until(() => world.timers.pending().length > 0);
      world.timers.fire((timer) => timer.ms >= 1000);
    }
    const ws = world.sockets.instances.at(-1);
    ws.open();
    ws.receive({ t: 'ready', v: 1 });
    ws.drop();
    await until(() => world.timers.pending().some((timer) => timer.ms === 1000));
  });

  it('un rechazo del relevo se muestra y reintenta despacio (60 s)', async () => {
    const world = await activated();
    const ws = world.sockets.instances[0];
    ws.open();
    ws.receive({ t: 'error', code: 'bad-key' });
    ws.drop();
    await until(() => world.timers.pending().length > 0);
    assert.equal(world.timers.pending()[0].ms, 60_000);
    assert.match(world.control.info({ local: true })[1].lastError, /otra PC/);
  });

  it('manda ping cada 30 s y, si no vuelve el pong, cierra y reconecta', async () => {
    const world = await activated();
    const ws = world.sockets.instances[0];
    ws.open();
    ws.receive({ t: 'ready', v: 1 });
    world.timers.fire((timer) => timer.ms === 30_000);
    assert.equal(ws.messages.at(-1), 'ping');
    ws.receive('pong');
    // Con el pong, la espera de 10 s ya no cierra nada.
    assert.equal(world.timers.pending().some((timer) => timer.ms === 10_000), false);
    world.timers.fire((timer) => timer.ms === 30_000);
    assert.equal(ws.messages.filter((message) => message === 'ping').length, 2);
    world.timers.fire((timer) => timer.ms === 10_000);
    assert.equal(ws.closedWith.code, 4000);
    await until(() => world.timers.pending().some((timer) => timer.ms === 1000));
  });

  it('atiende un pedido del relevo y contesta con el mismo id; lo que no se descifra va como bad', async () => {
    const world = await activated();
    const ws = world.sockets.instances[0];
    ws.open();
    ws.receive({ t: 'ready', v: 1 });
    const good = await world.phone.seal(1, { op: 'profiles', args: {} });
    ws.receive({ t: 'req', id: '7', ...good });
    await until(() => ws.messages.some((message) => message.t === 'res'));
    const answer = ws.messages.find((message) => message.t === 'res');
    assert.equal(answer.id, '7');
    assert.equal((await world.phone.open(1, answer)).status, 200);
    ws.receive({ t: 'req', id: '8', ...good, n: 2 });
    await until(() => ws.messages.filter((message) => message.t === 'res').length === 2);
    assert.deepEqual(ws.messages.at(-1), { t: 'res', id: '8', bad: true });
  });

  it('stop() corta en menos de 8 s aunque el relevo no conteste el cierre', async () => {
    const world = await activated();
    const ws = world.sockets.instances[0];
    ws.close = (code, reason) => { ws.closedWith = { code, reason }; }; // un relevo que nunca confirma el cierre
    ws.open();
    const started = Date.now();
    const stopping = world.module.stop();
    await until(() => world.timers.pending().some((timer) => timer.ms === 1500));
    world.timers.fire((timer) => timer.ms === 1500);
    await stopping;
    assert.ok(Date.now() - started < 1000, 'con el temporizador de 1,5 s disparado, termina de inmediato');
    assert.equal(ws.closedWith.code, 1000);
    assert.equal(world.timers.pending().length, 0, 'no quedan temporizadores');
  });

  it('stop() durante la conexión (antes del open) y sin conexión no cuelga ni deja nada vivo', async () => {
    const world = await activated();
    await world.module.stop();
    assert.equal(world.timers.pending().length, 0);
    // Lo que llegue de una conexión vieja no hace nada.
    world.sockets.instances[0].open();
    world.sockets.instances[0].receive({ t: 'ready', v: 1 });
    assert.equal(world.control.info({ local: false })[1].connected, false);
    await world.module.stop();
  });

  it('tras stop() no reconecta aunque la conexión vieja se caiga', async () => {
    const world = await activated();
    const ws = world.sockets.instances[0];
    await world.module.stop();
    ws.drop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(world.timers.pending().length, 0);
    assert.equal(world.sockets.instances.length, 1);
  });

  it('si el relevo está lleno, la conexión fallida lo explica', async () => {
    const calls = [];
    const world = await activated({ fetchImpl: async (url) => { calls.push(url); return url.endsWith('/health') ? { status: 200, json: async () => ({ ok: true, v: 1 }) } : { status: 403, json: async () => ({ code: 'full' }) }; } });
    world.sockets.instances[0].drop();
    await until(() => /no admite más casas/.test(world.control.info({ local: true })[1].lastError ?? ''));
  });
});

describe('registro y privacidad', () => {
  it('el registro dice la operación y el estado, nunca títulos, búsquedas, claves ni nombres', async () => {
    const world = await activated();
    await world.ask('search', { q: 'palabra-secreta-de-busqueda' });
    await world.ask('orders.create', { type: 'movie', id: 101, profile: '1080-latino' });
    await world.ask('borrar-todo', {});
    const lines = world.logs.filter((line) => /pedido remoto/.test(line));
    assert.deepEqual(lines, ['pedido remoto, op search, 200', 'pedido remoto, op orders.create, 201', 'pedido remoto, op no permitida, 403']);
    const all = world.logs.join('\n');
    for (const secret of ['palabra-secreta', 'La Isla Falsa', world.credentials.k, 'Celular de prueba', world.credentials.h, 'ejemplo.workers.dev']) assert.equal(all.includes(secret), false, secret);
  });

  it('el código del módulo no escribe claves, dirección, títulos ni nombres en el registro', () => {
    const text = readFileSync(new URL('../backend/remote/index.js', import.meta.url), 'utf8');
    assert.equal(/log\.(info|warn|error)\([^)]*(key|Key|relayUrl|houseId|title|name)\b/.test(text), false, 'ningún registro con claves, dirección, títulos ni nombres');
  });
});
