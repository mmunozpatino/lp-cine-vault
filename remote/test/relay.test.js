// The relay Worker with a simulated Durable Objects environment (no wrangler, no network).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CIPHER, DEVICE, HOUSE, HOUSE_B, HOUSE_C, IV, KEY_A, KEY_B, connectPc, makeEnv, phone, route, tick } from './fakes.js';

const get = (env, path, init) => route(new Request(`https://relay.example${path}`, init), env);

describe('rutas y cabeceras', () => {
  it('/health responde ok, sin cache y con CORS abierto', async () => {
    const response = await get(makeEnv(), '/health');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, v: 1 });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
  });

  it('OPTIONS contesta el preflight', async () => {
    const response = await get(makeEnv(), `/h/${HOUSE}/r`, { method: 'OPTIONS' });
    assert.equal(response.status, 204);
    assert.match(response.headers.get('access-control-allow-methods'), /POST/);
  });

  it('un houseId inválido o una ruta desconocida es 404', async () => {
    const env = makeEnv();
    for (const id of ['corto', `${HOUSE}x`, 'A'.repeat(21), 'A'.repeat(23), `${HOUSE.slice(0, 21)}!`, '..%2F..%2Fx']) {
      assert.equal((await phone(env, { houseId: id })).status, 404, id);
      assert.equal((await get(env, `/h/${id}/pc`, { headers: { upgrade: 'websocket' } })).status, 404, id);
    }
    assert.equal((await get(env, '/otra')).status, 404);
    assert.equal((await get(env, `/h/${HOUSE}/x`)).status, 404);
    assert.equal((await get(env, `/h/${HOUSE}/r/mas`)).status, 404);
  });

  it('el método equivocado es 405', async () => {
    const env = makeEnv();
    assert.equal((await phone(env, { method: 'GET' })).status, 405);
    assert.equal((await get(env, `/h/${HOUSE}/pc`, { method: 'POST', body: '{}' })).status, 405);
  });

  it('todas las respuestas llevan no-store', async () => {
    const env = makeEnv();
    for (const result of [await phone(env), await phone(env, { raw: 'no es json' }), await phone(env, { houseId: 'zz' })]) {
      assert.equal(result.headers.get('cache-control'), 'no-store');
    }
  });
});

describe('la PC (WebSocket)', () => {
  it('sin Upgrade responde 426', async () => {
    const response = await get(makeEnv(), `/h/${HOUSE}/pc`);
    assert.equal(response.status, 426);
  });

  it('el primer hello guarda la clave y deja la PC lista', async () => {
    const env = makeEnv();
    const { socket } = await connectPc(env);
    assert.deepEqual(socket.messages, [{ t: 'ready', v: 1 }]);
    assert.equal(socket.closed, null);
  });

  it('ping se contesta con pong sin molestar al Relay', async () => {
    const env = makeEnv();
    const { socket } = await connectPc(env);
    await socket.send('ping');
    assert.equal(socket.inbox.at(-1), 'pong');
  });

  it('confianza en el primero: otra PC con otra clave se rechaza y la original sigue', async () => {
    const env = makeEnv();
    const first = await connectPc(env);
    const intruder = await connectPc(env, { key: KEY_B });
    assert.deepEqual(intruder.socket.messages, [{ t: 'error', code: 'bad-key' }]);
    assert.ok(intruder.socket.closed);
    assert.equal(first.socket.closed, null);
    // La conexión original todavía atiende.
    const waiting = phone(env);
    await tick();
    assert.equal(first.socket.messages.at(-1).t, 'req');
    await first.socket.send(JSON.stringify({ t: 'res', id: first.socket.messages.at(-1).id, iv: IV, c: CIPHER }));
    assert.equal((await waiting).status, 200);
  });

  it('un hello mal formado se rechaza sin guardar nada', async () => {
    const env = makeEnv();
    const bad = await connectPc(env, { key: 'corta' });
    assert.deepEqual(bad.socket.messages, [{ t: 'error', code: 'bad-key' }]);
    // La casa sigue libre para la clave verdadera.
    const good = await connectPc(env);
    assert.deepEqual(good.socket.messages, [{ t: 'ready', v: 1 }]);
  });

  it('un mensaje antes del hello no vale', async () => {
    const env = makeEnv();
    const { socket } = await connectPc(env, { hello: false });
    await socket.send(JSON.stringify({ t: 'res', id: '1', iv: IV, c: CIPHER }));
    assert.deepEqual(socket.inbox, []);
    assert.equal((await phone(env)).body.code, 'pc-offline', 'sin hello no cuenta como PC conectada');
  });

  it('una PC nueva válida reemplaza la conexión anterior', async () => {
    const env = makeEnv();
    const old = await connectPc(env);
    const fresh = await connectPc(env);
    assert.deepEqual(fresh.socket.messages, [{ t: 'ready', v: 1 }]);
    assert.ok(old.socket.closed, 'la anterior se cerró');
    assert.equal(old.socket.closed.reason, 'reemplazada');
    const waiting = phone(env);
    await tick();
    assert.equal(old.socket.messages.filter((m) => m.t === 'req').length, 0);
    assert.equal(fresh.socket.messages.at(-1).t, 'req');
    await fresh.socket.send(JSON.stringify({ t: 'res', id: fresh.socket.messages.at(-1).id, iv: IV, c: CIPHER }));
    assert.equal((await waiting).status, 200);
  });

  it('lo que la vieja conexión estaba atendiendo falla enseguida como pc-offline', async () => {
    const env = makeEnv({ timeoutMs: 2000 });
    await connectPc(env);
    const waiting = phone(env);
    await tick();
    await connectPc(env);
    const result = await waiting;
    assert.equal(result.status, 503);
    assert.equal(result.body.code, 'pc-offline');
  });

  it('una conexión que no dijo hello queda reemplazada por la más nueva', async () => {
    const env = makeEnv();
    const lazy = await connectPc(env, { hello: false });
    await connectPc(env, { hello: false });
    assert.ok(lazy.socket.closed);
  });
});

describe('MAX_HOUSES', () => {
  it('una casa nueva por encima del tope recibe 403 full, también sin Upgrade', async () => {
    const env = makeEnv({ maxHouses: '2' });
    await connectPc(env, { houseId: HOUSE });
    await connectPc(env, { houseId: HOUSE_B });
    const third = await connectPc(env, { houseId: HOUSE_C });
    assert.equal(third.response.status, 403);
    assert.equal((await third.response.json()).code, 'full');
    assert.equal((await get(env, `/h/${HOUSE_C}/pc`)).status, 403);
  });

  it('una casa que ya existe sigue entrando con el tope lleno', async () => {
    const env = makeEnv({ maxHouses: '1' });
    await connectPc(env, { houseId: HOUSE });
    const again = await connectPc(env, { houseId: HOUSE });
    assert.deepEqual(again.socket.messages, [{ t: 'ready', v: 1 }]);
  });

  it('una casa solo entra al registro con su primer hello válido', async () => {
    const env = makeEnv({ maxHouses: '1' });
    // Conectarse sin hello o con una clave mala no ocupa lugar.
    await connectPc(env, { houseId: HOUSE_B, hello: false });
    await connectPc(env, { houseId: HOUSE_B, key: 'mala' });
    const real = await connectPc(env, { houseId: HOUSE });
    assert.deepEqual(real.socket.messages, [{ t: 'ready', v: 1 }]);
  });

  it('dos primeros hello a la vez con tope 1: entra uno solo', async () => {
    const env = makeEnv({ maxHouses: '1' });
    const [a, b] = await Promise.all([connectPc(env, { houseId: HOUSE }), connectPc(env, { houseId: HOUSE_B })]);
    const ready = [a, b].filter((pc) => pc.socket?.messages.some((m) => m.t === 'ready'));
    assert.equal(ready.length, 1);
  });

  it('MAX_HOUSES roto vale 5', async () => {
    const env = makeEnv({ maxHouses: 'mucho' });
    const ids = ['A', 'B', 'C', 'D', 'E', 'F'].map((letter) => letter.repeat(22));
    const results = [];
    for (const houseId of ids) results.push((await connectPc(env, { houseId })).response.status);
    assert.deepEqual(results, [101, 101, 101, 101, 101, 403]);
  });
});

describe('el celular', () => {
  it('sin PC conectada: 503 pc-offline', async () => {
    const result = await phone(makeEnv());
    assert.equal(result.status, 503);
    assert.deepEqual(result.body, { code: 'pc-offline' });
  });

  it('reenvía el sobre a la PC y devuelve su respuesta cifrada', async () => {
    const env = makeEnv();
    const { socket } = await connectPc(env);
    const waiting = phone(env, { envelope: { d: DEVICE, n: 7, iv: IV, c: CIPHER } });
    await tick();
    const request = socket.messages.at(-1);
    assert.deepEqual({ t: request.t, d: request.d, n: request.n, iv: request.iv, c: request.c }, { t: 'req', d: DEVICE, n: 7, iv: IV, c: CIPHER });
    assert.ok(request.id);
    await socket.send(JSON.stringify({ t: 'res', id: request.id, iv: 'rrrrrrrrrrrrrrrr', c: 'z'.repeat(30) }));
    const result = await waiting;
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { iv: 'rrrrrrrrrrrrrrrr', c: 'z'.repeat(30) });
  });

  it('la PC que no pudo descifrar responde bad, sin detalle', async () => {
    const env = makeEnv();
    const { socket } = await connectPc(env);
    const waiting = phone(env);
    await tick();
    await socket.send(JSON.stringify({ t: 'res', id: socket.messages.at(-1).id, bad: true, detail: 'secreto' }));
    const result = await waiting;
    assert.equal(result.status, 400);
    assert.deepEqual(result.body, { code: 'bad' });
  });

  it('una respuesta con otra forma no pasa', async () => {
    const env = makeEnv();
    const { socket } = await connectPc(env);
    const waiting = phone(env);
    await tick();
    await socket.send(JSON.stringify({ t: 'res', id: socket.messages.at(-1).id, iv: 'x', c: { raro: 1 }, extra: 'dato' }));
    const result = await waiting;
    assert.equal(result.status, 502);
    assert.deepEqual(result.body, { code: 'bad' });
  });

  it('una respuesta con un id ajeno se ignora', async () => {
    const env = makeEnv({ timeoutMs: 60 });
    const { socket } = await connectPc(env);
    const waiting = phone(env);
    await tick();
    await socket.send(JSON.stringify({ t: 'res', id: '999', iv: IV, c: CIPHER }));
    assert.equal((await waiting).status, 504);
  });

  it('si la PC no responde a tiempo: 504 timeout', async () => {
    const env = makeEnv({ timeoutMs: 30 });
    await connectPc(env);
    const result = await phone(env);
    assert.equal(result.status, 504);
    assert.deepEqual(result.body, { code: 'timeout' });
  });

  it('si la PC se desconecta mientras tanto: 503 pc-offline', async () => {
    const env = makeEnv({ timeoutMs: 2000 });
    const { socket } = await connectPc(env);
    const waiting = phone(env);
    await tick();
    await socket.close(1006);
    assert.equal((await waiting).body.code, 'pc-offline');
    assert.equal((await phone(env)).body.code, 'pc-offline');
  });

  it('un sobre mal formado es 400 bad', async () => {
    const env = makeEnv();
    await connectPc(env);
    const cases = [
      { raw: 'no es json' },
      { raw: '[]' },
      { raw: 'null' },
      { envelope: { d: 'corto', n: 1, iv: IV, c: CIPHER } },
      { envelope: { d: DEVICE, n: 0, iv: IV, c: CIPHER } },
      { envelope: { d: DEVICE, n: 1.5, iv: IV, c: CIPHER } },
      { envelope: { d: DEVICE, n: '1', iv: IV, c: CIPHER } },
      { envelope: { d: DEVICE, n: 1, iv: 'x', c: CIPHER } },
      { envelope: { d: DEVICE, n: 1, iv: IV, c: 'ñ'.repeat(30) } },
      { envelope: { d: DEVICE, n: 1, iv: IV } },
    ];
    for (const item of cases) {
      const result = await phone(env, item);
      assert.equal(result.status, 400, JSON.stringify(item));
      assert.deepEqual(result.body, { code: 'bad' });
    }
  });

  it('un cuerpo de más de 64 KB es 413, venga o no con Content-Length', async () => {
    const env = makeEnv();
    await connectPc(env);
    const big = JSON.stringify({ d: DEVICE, n: 1, iv: IV, c: 'c'.repeat(70 * 1024) });
    const declared = await phone(env, { raw: big, headers: { 'content-length': String(big.length) } });
    assert.equal(declared.status, 413);
    const streamed = await route(
      new Request(`https://relay.example/h/${HOUSE}/r`, {
        method: 'POST',
        body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(big)); controller.close(); } }),
        duplex: 'half',
      }),
      env,
    );
    assert.equal(streamed.status, 413);
  });

  it('justo en el tope entra', async () => {
    const env = makeEnv({ timeoutMs: 20 });
    await connectPc(env);
    const prefix = JSON.stringify({ d: DEVICE, n: 1, iv: IV, c: '' });
    const body = JSON.stringify({ d: DEVICE, n: 1, iv: IV, c: 'c'.repeat(65536 - prefix.length) });
    assert.equal(body.length, 65536);
    assert.equal((await phone(env, { raw: body })).status, 504);
  });

  it('a lo sumo 20 pedidos esperando: el 21 es 429 busy', async () => {
    const env = makeEnv({ timeoutMs: 300 });
    const { socket } = await connectPc(env);
    const waiting = [];
    for (let i = 0; i < 20; i += 1) waiting.push(phone(env, { envelope: { d: DEVICE, n: i + 1, iv: IV, c: CIPHER }, ip: `198.51.100.${i}` }));
    await tick();
    assert.equal(socket.messages.filter((m) => m.t === 'req').length, 20);
    const extra = await phone(env, { ip: '198.51.100.99' });
    assert.equal(extra.status, 429);
    assert.equal(extra.body.code, 'busy');
    assert.ok((await Promise.all(waiting)).every((result) => result.status === 504));
  });
});

describe('límite por IP', () => {
  it('60 por minuto por IP: el 61 es 429, otra IP no se ve afectada y el minuto siguiente vuelve', async () => {
    let time = 1_000_000;
    const env = makeEnv({ clock: () => time });
    for (let i = 0; i < 60; i += 1) assert.equal((await phone(env, { ip: '203.0.113.1' })).status, 503);
    const blocked = await phone(env, { ip: '203.0.113.1' });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, 'rate-limit');
    assert.equal(blocked.headers.get('retry-after'), '30');
    assert.equal((await phone(env, { ip: '203.0.113.2' })).status, 503);
    time += 60_001;
    assert.equal((await phone(env, { ip: '203.0.113.1' })).status, 503);
  });

  it('el límite es por casa: otra casa tiene el suyo', async () => {
    const env = makeEnv();
    for (let i = 0; i < 61; i += 1) await phone(env, { ip: '203.0.113.1' });
    assert.equal((await phone(env, { ip: '203.0.113.1', houseId: HOUSE_B })).status, 503);
  });

  it('una cabecera x-lpcv-ip del cliente no se hace pasar por otra IP', async () => {
    const env = makeEnv();
    for (let i = 0; i < 60; i += 1) await phone(env, { ip: '203.0.113.1', headers: { 'x-lpcv-ip': `10.0.0.${i}` } });
    assert.equal((await phone(env, { ip: '203.0.113.1', headers: { 'x-lpcv-ip': '10.9.9.9' } })).status, 429);
  });
});

describe('casas aisladas', () => {
  it('lo que manda un celular de una casa nunca llega a la PC de otra', async () => {
    const env = makeEnv({ timeoutMs: 30 });
    const a = await connectPc(env, { houseId: HOUSE });
    const b = await connectPc(env, { houseId: HOUSE_B, key: KEY_B });
    await phone(env, { houseId: HOUSE });
    assert.equal(a.socket.messages.filter((m) => m.t === 'req').length, 1);
    assert.equal(b.socket.messages.filter((m) => m.t === 'req').length, 0);
  });

  it('la clave de una casa no abre otra', async () => {
    const env = makeEnv();
    await connectPc(env, { houseId: HOUSE, key: KEY_A });
    const other = await connectPc(env, { houseId: HOUSE_B, key: KEY_B });
    assert.deepEqual(other.socket.messages, [{ t: 'ready', v: 1 }]);
    const wrong = await connectPc(env, { houseId: HOUSE_B, key: KEY_A });
    assert.deepEqual(wrong.socket.messages, [{ t: 'error', code: 'bad-key' }]);
  });
});

describe('privacidad del relevo', () => {
  it('el código del Worker no guarda ni registra cuerpos', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const dir = new URL('../src/', import.meta.url);
    for (const name of readdirSync(dir)) {
      const text = readFileSync(new URL(name, dir), 'utf8');
      assert.equal(/console\./.test(text), false, `${name} no escribe en consola`);
      assert.equal(/storage\.put\((?!key|'pcHash')/.test(text), false, `${name} solo guarda lo previsto`);
    }
  });
});
