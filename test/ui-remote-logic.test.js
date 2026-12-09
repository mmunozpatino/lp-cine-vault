// "Fuera de casa" en la interfaz: las reglas puras de ui/remote-logic.js y el envío de ui/remote.js (con fetch y almacenamiento
// simulados), sin pantalla ni red. Todos los datos son inventados: la clave y los ids no sirven en ningún lado.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (name) => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8');
const names = ['RELAY_OPS', 'b64uEncode', 'b64uDecode', 'parseRelayUrl', 'parseRemoteCredentials', 'remoteCallFor', 'remoteAad', 'buildRemoteRequest', 'openRemoteReply', 'remoteFailureCode', 'remoteMessage', 'remoteStatusView', 'remoteDeviceRow', 'remoteMobileView', 'REMOTE_PUBLISH_STEPS'];
const logic = new Function(`${read('logic.js')}\n${read('remote-logic.js')}; return { ${names.join(', ')} };`)();

const HOUSE = 'EjemploCasaEjemploCasa';
const DEVICE = 'dispositivo-ejemplo';
const KEY = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 5 + 1) & 255));
const creds = (extra = {}) => ({ u: 'https://lp-cine-vault-2-remoto.ejemplo.workers.dev', h: HOUSE, d: DEVICE, k: KEY.toString('base64url'), n: 0, ...extra });

/** Lo que haría la PC: descifrar con la AAD del contrato. */
function pcOpen(message, kind = 'q') {
  const sealed = Buffer.from(message.c, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', KEY, Buffer.from(message.iv, 'base64url'));
  decipher.setAAD(Buffer.from(`lpcv1|${HOUSE}|${DEVICE}|${kind}|${message.n}`));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]).toString('utf8'));
}

function pcSeal(n, content, kind = 'r') {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  cipher.setAAD(Buffer.from(`lpcv1|${HOUSE}|${DEVICE}|${kind}|${n}`));
  const sealed = Buffer.concat([cipher.update(JSON.stringify(content), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { iv: iv.toString('base64url'), c: sealed.toString('base64url') };
}

describe('la dirección del relevo', () => {
  it('acepta un workers.dev o un dominio propio, con o sin https:// y con barra final', () => {
    assert.deepEqual(logic.parseRelayUrl('https://lp-cine-vault-2-remoto.ejemplo.workers.dev'), { url: 'https://lp-cine-vault-2-remoto.ejemplo.workers.dev' });
    assert.deepEqual(logic.parseRelayUrl('  lp-cine-vault-2-remoto.ejemplo.workers.dev/ '), { url: 'https://lp-cine-vault-2-remoto.ejemplo.workers.dev' });
    assert.deepEqual(logic.parseRelayUrl('https://Relevo.Ejemplo.COM'), { url: 'https://relevo.ejemplo.com' });
  });

  it('rechaza http, IP, puerto, ruta, usuario, localhost y lo que no es una dirección', () => {
    for (const bad of ['http://relevo.ejemplo.workers.dev', 'https://192.168.1.5', 'https://100.64.0.1', 'https://[::1]', 'https://relevo.ejemplo.workers.dev:8443', 'https://relevo.ejemplo.workers.dev/health', 'https://relevo.ejemplo.workers.dev/?a=1', 'https://usuario:clave@relevo.ejemplo.workers.dev', 'https://localhost', 'https://sinpunto', 'https://relevo.123', 'ftp://relevo.ejemplo.workers.dev', 'https://', '', null]) {
      assert.ok(logic.parseRelayUrl(bad).error, String(bad));
    }
  });

  it('http a 127.0.0.1 solo vale para la vista previa', () => {
    assert.ok(logic.parseRelayUrl('http://127.0.0.1:8899').error);
    assert.deepEqual(logic.parseRelayUrl('http://127.0.0.1:8899', { allowLoopback: true }), { url: 'http://127.0.0.1:8899' });
    assert.ok(logic.parseRelayUrl('http://127.0.0.1:8899/x', { allowLoopback: true }).error);
    assert.ok(logic.parseRelayUrl('http://192.168.1.5:8899', { allowLoopback: true }).error);
  });
});

describe('base64url y credenciales', () => {
  it('va y vuelve, sin relleno ni "+" ni "/", y rechaza lo que no es base64url', () => {
    const bytes = Uint8Array.from({ length: 300 }, (_, index) => (index * 37) & 255);
    const text = logic.b64uEncode(bytes);
    assert.match(text, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual([...logic.b64uDecode(text)], [...bytes]);
    assert.equal(logic.b64uEncode(new Uint8Array(100000)).length, Math.ceil((100000 * 4) / 3));
    for (const bad of ['a+b', 'a/b', 'abcd=', 'a', null, 12]) assert.equal(logic.b64uDecode(bad), null, String(bad));
  });

  it('valida las credenciales y se queda solo con los cinco campos', () => {
    assert.deepEqual(logic.parseRemoteCredentials({ ...creds(), extra: 'x' }), creds());
    assert.equal(logic.parseRemoteCredentials({ u: creds().u, h: HOUSE, d: DEVICE, k: creds().k }).n, 0);
    for (const bad of [null, 'texto', { ...creds(), u: 'http://relevo.ejemplo.workers.dev' }, { ...creds(), h: 'corto' }, { ...creds(), d: '' }, { ...creds(), d: 'con espacio' }, { ...creds(), k: 'AAAA' }, { ...creds(), k: Buffer.alloc(16).toString('base64url') }, { ...creds(), n: -1 }, { ...creds(), n: 1.5 }]) {
      assert.equal(logic.parseRemoteCredentials(bad), null, JSON.stringify(bad));
    }
  });
});

describe('qué se puede pedir fuera de casa', () => {
  it('solo las cinco operaciones del contrato, con los campos conocidos', () => {
    assert.deepEqual(logic.RELAY_OPS, ['search', 'profiles', 'orders.list', 'orders.create', 'orders.cancel']);
    assert.deepEqual(logic.remoteCallFor('GET', '/api/search?q=isla%20falsa&type=movie'), { op: 'search', args: { q: 'isla falsa', type: 'movie' } });
    assert.deepEqual(logic.remoteCallFor('GET', '/api/search?q=isla'), { op: 'search', args: { q: 'isla', type: 'all' } });
    assert.deepEqual(logic.remoteCallFor('GET', '/api/order-profiles'), { op: 'profiles', args: {} });
    assert.deepEqual(logic.remoteCallFor('GET', '/api/orders'), { op: 'orders.list', args: {} });
    assert.deepEqual(logic.remoteCallFor('POST', '/api/orders', { type: 'tv', id: 951, profile: '1080-latino', seasons: [1, 2], password: 'no-sale' }), { op: 'orders.create', args: { type: 'tv', id: 951, profile: '1080-latino', seasons: [1, 2] } });
    assert.deepEqual(logic.remoteCallFor('POST', '/api/orders', { type: 'tv', id: 951, profile: 'x', seasons: 'all' }).args.seasons, 'all');
    assert.deepEqual(logic.remoteCallFor('POST', '/api/orders/o000000000001/cancel', {}), { op: 'orders.cancel', args: { id: 'o000000000001' } });
  });

  it('todo lo demás de la interfaz queda sin salir del celular', () => {
    const blocked = [
      ['GET', '/api/status'], ['GET', '/api/bot'], ['GET', '/api/control'], ['GET', '/api/library'], ['GET', '/api/service'], ['GET', '/api/server-info'], ['GET', '/api/sources'], ['GET', '/api/setup'],
      ['POST', '/api/parts/radarr/stop'], ['POST', '/api/control/stop-all'], ['POST', '/api/parts/radarr/key'], ['POST', '/api/downloads/pause'],
      ['POST', '/api/orders/search-again'], ['POST', '/api/orders/o000000000001/profile'], ['POST', '/api/requests/m1/plan'], ['POST', '/api/requests/m1/delete'],
      ['POST', '/api/remote/my-phone'], ['POST', '/api/remote/setup'], ['POST', '/api/login'], ['POST', '/api/setup/password'],
      ['DELETE', '/api/orders'], ['PUT', '/api/orders'], ['POST', '/api/orders/../status/cancel'], ['POST', '/api/orders/o1/cancel/extra'],
      ['GET', '/api/search'], ['GET', '/api/search?q=algo&type=todo'], ['GET', `/api/search?q=${'a'.repeat(101)}`], ['GET', '/api/orders/o1/cancel'],
    ];
    for (const [method, path] of blocked) assert.equal(logic.remoteCallFor(method, path, {}), null, `${method} ${path}`);
    assert.equal(logic.remoteCallFor('POST', '/api/orders', { type: 'tv' }), null);
    assert.equal(logic.remoteCallFor('POST', '/api/orders', { type: 'otro', id: 1, profile: 'x' }), null);
    assert.equal(logic.remoteCallFor('POST', '/api/orders', null), null);
  });
});

describe('el mensaje cifrado', () => {
  it('lleva { d, n, iv, c } y la PC lo descifra con la AAD exacta del contrato', async () => {
    const call = { op: 'search', args: { q: 'isla', type: 'all' } };
    const message = await logic.buildRemoteRequest(creds(), 7, call);
    assert.deepEqual(Object.keys(message).sort(), ['c', 'd', 'iv', 'n']);
    assert.equal(message.d, DEVICE);
    assert.equal(message.n, 7);
    assert.equal(Buffer.from(message.iv, 'base64url').length, 12);
    assert.match(message.c, /^[A-Za-z0-9_-]+$/);
    assert.doesNotMatch(JSON.stringify(message), /isla|search/);
    assert.deepEqual(pcOpen(message), call);
    assert.equal(logic.remoteAad(HOUSE, DEVICE, 'q', 7), `lpcv1|${HOUSE}|${DEVICE}|q|7`);
    assert.throws(() => pcOpen({ ...message, n: 8 }), 'otro contador es otra AAD');
  });

  it('cada mensaje usa un iv nuevo, y no arma nada fuera de la lista blanca ni con contador inválido', async () => {
    const a = await logic.buildRemoteRequest(creds(), 1, { op: 'orders.list', args: {} });
    const b = await logic.buildRemoteRequest(creds(), 2, { op: 'orders.list', args: {} });
    assert.notEqual(a.iv, b.iv);
    await assert.rejects(logic.buildRemoteRequest(creds(), 1, { op: 'parts.stop', args: {} }), /no permitida/);
    for (const n of [0, -1, 1.5, '3', Number.NaN]) await assert.rejects(logic.buildRemoteRequest(creds(), n, { op: 'orders.list' }), /Contador/, String(n));
  });

  it('abre la respuesta de la PC y rechaza la que no es auténtica', async () => {
    const reply = pcSeal(4, { status: 200, body: { results: [] } });
    assert.deepEqual(await logic.openRemoteReply(creds(), 4, reply), { status: 200, body: { results: [] } });
    await assert.rejects(logic.openRemoteReply(creds(), 5, reply), 'otro contador');
    await assert.rejects(logic.openRemoteReply(creds(), 4, pcSeal(4, { status: 200, body: {} }, 'q')), 'AAD de pedido, no de respuesta');
    await assert.rejects(logic.openRemoteReply(creds({ k: Buffer.alloc(32, 9).toString('base64url') }), 4, reply), 'otra clave');
    await assert.rejects(logic.openRemoteReply(creds(), 4, { ...reply, c: `${reply.c.slice(0, -2)}AA` }), 'cuerpo alterado');
    await assert.rejects(logic.openRemoteReply(creds(), 4, { iv: 'x', c: 'y' }));
    await assert.rejects(logic.openRemoteReply(creds(), 4, null));
    await assert.rejects(logic.openRemoteReply(creds(), 4, pcSeal(4, { status: 'ok', body: {} })), 'estado inválido');
    await assert.rejects(logic.openRemoteReply(creds(), 4, pcSeal(4, { status: 204, body: {} })), 'sin cuerpo');
  });
});

describe('cuando algo falla', () => {
  it('dice en palabras claras qué pasó', () => {
    assert.equal(logic.remoteFailureCode(503, { code: 'pc-offline' }), 'pc-offline');
    assert.equal(logic.remoteFailureCode(504, { code: 'timeout' }), 'timeout');
    assert.equal(logic.remoteFailureCode(504, {}), 'timeout');
    assert.equal(logic.remoteFailureCode(429, {}), 'too-many');
    assert.equal(logic.remoteFailureCode(400, { code: 'bad' }), 'bad');
    assert.equal(logic.remoteFailureCode(500, {}), 'relay-down');
    assert.equal(logic.remoteFailureCode(503, {}), 'relay-down', 'un 503 sin código no es "PC apagada"');
    assert.equal(logic.remoteMessage('pc-offline'), 'La PC de casa está apagada o sin internet.');
    assert.match(logic.remoteMessage('timeout'), /no respondió a tiempo/);
    assert.match(logic.remoteMessage('relay-down'), /relevo/);
    assert.equal(logic.remoteMessage('inventado'), logic.remoteMessage('relay-down'));
  });
});

describe('las tarjetas de Ajustes', () => {
  const NOW = Date.parse('2026-12-09T12:00:00Z');

  it('el estado en la PC: sin configurar, apagado, conectado y sin conexión', () => {
    assert.equal(logic.remoteStatusView(null).chip, 'Leyendo…');
    assert.match(logic.remoteStatusView({ unavailable: true }).note, /no tiene Fuera de casa/);
    assert.equal(logic.remoteStatusView({ configured: false, enabled: false }).chip, 'Sin configurar');
    assert.equal(logic.remoteStatusView({ configured: true, enabled: false }).chip, 'Apagado');
    assert.deepEqual(logic.remoteStatusView({ configured: true, enabled: true, connected: true }), { chip: 'Conectado', level: 'ok', note: '', configured: true });
    const down = logic.remoteStatusView({ configured: true, enabled: true, connected: false, lastError: 'El relevo no respondió.' });
    assert.equal(down.level, 'warn');
    assert.match(down.note, /El relevo no respondió/);
  });

  it('los celulares dicen cuándo se usaron por última vez', () => {
    const row = logic.remoteDeviceRow({ id: 'd1', name: 'Celular de ejemplo', lastSeenAt: new Date(NOW - 3 * 3600000).toISOString() }, NOW);
    assert.deepEqual(row, { key: 'd1', name: 'Celular de ejemplo', seen: 'Última vez: hace 3 horas' });
    assert.equal(logic.remoteDeviceRow({ id: 'd2', name: 'Otro', lastSeenAt: null }, NOW).seen, 'Todavía no se usó');
  });

  it('en el celular se activa solo si la PC lo tiene prendido, y se puede dejar de usar', () => {
    assert.equal(logic.remoteMobileView({ enabled: true, connected: true }, false).canUse, true);
    const off = logic.remoteMobileView({ enabled: false }, false);
    assert.equal(off.canUse, false);
    assert.match(off.reason, /prenderlo en la app de la PC/);
    assert.equal(logic.remoteMobileView(null, false).canUse, false);
    assert.equal(logic.remoteMobileView({ unavailable: true }, false).canUse, false);
    assert.equal(logic.remoteMobileView(null, true).action, 'stop');
    assert.match(logic.remoteMobileView(null, true, { away: true }).text, /por internet/);
  });

  it('explica cómo publicar el relevo con los comandos de remote/', () => {
    const text = logic.REMOTE_PUBLISH_STEPS.join('\n');
    assert.match(text, /npx wrangler login/);
    assert.match(text, /npx wrangler deploy/);
    assert.match(text, /carpeta remote/);
    assert.doesNotMatch(text, /https?:\/\/(?!lp-cine-vault-2-remoto\.tu-cuenta\.workers\.dev)/);
  });
});

describe('el envío por el relevo (remote.js, con fetch y almacenamiento simulados)', () => {
  function setup({ stored = creds(), preview = false } = {}) {
    const storage = new Map(stored ? [['lp-cine-vault-2:fuera', JSON.stringify(stored)]] : []);
    const localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) };
    const calls = [];
    const state = { handler: null };
    const fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push({ url, body, storedN: JSON.parse(storage.get('lp-cine-vault-2:fuera')).n, headers: options.headers });
      return state.handler(url, body);
    };
    const source = `${read('logic.js')}\n${read('remote-logic.js')}\n${read('remote.js')}; return { remoteFetch, activateRemote, deactivateRemote: () => saveRemoteCreds(null), problem: () => remoteProblem, creds: () => remoteCreds, ready: remoteCredsReady };`;
    const api = new Function('isPreview', 'isMobile', 'localStorage', 'fetch', source)(preview, true, localStorage, fetch);
    return { api, storage, calls, state };
  }
  const jsonResponse = (status, body) => new Response(JSON.stringify(body), { status });
  const echoPc = (url, body) => {
    const call = pcOpen(body);
    return jsonResponse(200, pcSeal(body.n, { status: 200, body: { echo: call.op, args: call.args } }));
  };

  it('guarda el contador ANTES de mandar y lo hace crecer con cada pedido', async () => {
    const { api, calls, state, storage } = setup({ stored: creds({ n: 10 }) });
    state.handler = echoPc;
    const first = await api.remoteFetch('/api/orders');
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { echo: 'orders.list', args: {} });
    await api.remoteFetch('/api/search?q=isla&type=tv');
    assert.deepEqual(calls.map((call) => [call.body.n, call.storedN]), [[11, 11], [12, 12]], 'al mandar, el número ya estaba guardado');
    assert.equal(calls[0].url, `${creds().u}/h/${HOUSE}/r`);
    assert.equal(JSON.parse(storage.get('lp-cine-vault-2:fuera')).n, 12);
    assert.equal(api.problem(), null);
  });

  it('manda de a un pedido y en orden, aunque la interfaz pida varios juntos', async () => {
    const { api, calls, state } = setup();
    let running = 0;
    let most = 0;
    state.handler = async (url, body) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return echoPc(url, body);
    };
    await Promise.all([api.remoteFetch('/api/orders'), api.remoteFetch('/api/order-profiles'), api.remoteFetch('/api/search?q=isla')]);
    assert.equal(most, 1);
    assert.deepEqual(calls.map((call) => call.body.n), [1, 2, 3]);
  });

  it('cualquier otra llamada tira un error y no toca la red ni el contador', async () => {
    const { api, calls, storage } = setup();
    for (const [path, options] of [['/api/status'], ['/api/parts/radarr/stop', { method: 'POST' }], ['/api/requests/m1/delete', { method: 'POST', body: { token: 'x' } }], ['/api/remote/my-phone', { method: 'POST' }]]) {
      await assert.rejects(api.remoteFetch(path, options), /Eso no se puede hacer fuera de casa/, path);
    }
    assert.equal(calls.length, 0);
    assert.equal(JSON.parse(storage.get('lp-cine-vault-2:fuera')).n, 0);
  });

  it('PC apagada, tiempo agotado, relevo caído y sin internet: cada uno con su mensaje, sin salir de la app', async () => {
    const { api, state } = setup();
    state.handler = () => jsonResponse(503, { code: 'pc-offline' });
    let reply = await api.remoteFetch('/api/orders');
    assert.equal(reply.status, 503);
    assert.deepEqual(await reply.json(), { error: 'La PC de casa está apagada o sin internet.', code: 'pc-offline', remote: true });
    assert.equal(api.problem().code, 'pc-offline');

    state.handler = () => jsonResponse(504, { code: 'timeout' });
    reply = await api.remoteFetch('/api/orders');
    assert.equal(reply.status, 504);
    assert.equal((await reply.json()).code, 'timeout');

    state.handler = () => jsonResponse(500, {});
    assert.equal((await (await api.remoteFetch('/api/orders')).json()).code, 'relay-down');

    state.handler = () => {
      throw new TypeError('Failed to fetch');
    };
    assert.equal((await (await api.remoteFetch('/api/orders')).json()).code, 'relay-down');

    state.handler = () => {
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    };
    assert.equal((await (await api.remoteFetch('/api/orders')).json()).code, 'timeout');

    state.handler = echoPc;
    assert.equal((await api.remoteFetch('/api/orders')).status, 200);
    assert.equal(api.problem(), null, 'al salir bien, el aviso se va');
  });

  it('una respuesta que no es auténtica no se muestra', async () => {
    const { api, state } = setup();
    state.handler = (url, body) => jsonResponse(200, pcSeal(body.n + 1, { status: 200, body: { results: ['falso'] } }));
    const reply = await api.remoteFetch('/api/orders');
    assert.equal(reply.status, 503);
    assert.equal((await reply.json()).code, 'bad');
  });

  it('pasa el estado y el cuerpo que contestó la PC, también los errores (403, 422, 202)', async () => {
    const { api, state } = setup();
    for (const [status, body] of [[403, { error: 'Pedir está apagado.', code: 'feature-off' }], [422, { error: 'Radarr lo rechazó.' }], [202, { queued: true }]]) {
      state.handler = (url, sent) => jsonResponse(200, pcSeal(sent.n, { status, body }));
      const reply = await api.remoteFetch('/api/orders', { method: 'POST', body: { type: 'movie', id: 901, profile: '1080-latino' } });
      assert.equal(reply.status, status);
      assert.deepEqual(await reply.json(), body);
    }
  });

  it('sin poder guardar el contador, no manda nada', async () => {
    const { api, calls, storage } = setup();
    const original = storage.set.bind(storage);
    storage.set = () => {
      throw new Error('sin lugar');
    };
    // La función de almacenamiento simulada usa storage.set: si falla, el pedido se corta antes de la red.
    const reply = await api.remoteFetch('/api/orders');
    assert.equal((await reply.json()).code, 'bad');
    assert.equal(calls.length, 0);
    storage.set = original;
  });

  it('activar y dejar de usar: solo guarda credenciales válidas y conserva el contador si la clave es la misma', () => {
    const { api, storage } = setup({ stored: null });
    assert.equal(api.ready(), false);
    assert.throws(() => api.activateRemote({ u: 'http://inseguro.ejemplo.com', h: HOUSE, d: DEVICE, k: creds().k }), /no se pueden usar/);
    assert.equal(storage.size, 0);
    api.activateRemote({ u: creds().u, h: HOUSE, d: DEVICE, k: creds().k });
    assert.equal(api.ready(), true);
    assert.deepEqual(JSON.parse(storage.get('lp-cine-vault-2:fuera')), creds());
    storage.set('lp-cine-vault-2:fuera', JSON.stringify(creds({ n: 40 })));
    api.activateRemote({ u: creds().u, h: HOUSE, d: DEVICE, k: creds().k });
    assert.equal(api.creds().n, 0, 'parte de lo que tiene en memoria, que es lo que se usa');
    api.deactivateRemote();
    assert.equal(api.ready(), false);
    assert.equal(storage.size, 0);
  });

  it('las credenciales no se mezclan con el emparejamiento ni se escriben en otro lado', () => {
    const source = read('remote.js');
    assert.match(source, /REMOTE_KEY = 'lp-cine-vault-2:fuera'/);
    assert.doesNotMatch(source, /console\.|notify\(/);
    assert.doesNotMatch(read('conn.js'), /lp-cine-vault-2:fuera/);
  });
});

describe('estructura: carga, CSP y sin HTML armado a mano', () => {
  const html = read('index.html');

  it('remote-logic.js va antes de conn.js, remote.js después, y main.js sigue último', () => {
    const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(scripts.indexOf('logic.js') < scripts.indexOf('remote-logic.js'));
    assert.ok(scripts.indexOf('remote-logic.js') < scripts.indexOf('conn.js'));
    assert.ok(scripts.indexOf('conn.js') < scripts.indexOf('remote.js'));
    assert.ok(scripts.indexOf('remote.js') < scripts.indexOf('state.js'));
    assert.equal(scripts.at(-1), 'main.js');
  });

  it('la CSP permite https: solo en connect-src y nada más suelto', () => {
    const csp = /Content-Security-Policy"\s+content="([^"]+)"/.exec(html)[1];
    assert.match(csp, /connect-src 'self' http: https:;/);
    assert.doesNotMatch(csp.replace(/connect-src[^;]+;/, ''), /\shttps:(\s|;|$)/, 'https: abierto solo para connect-src');
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
  });

  it('los archivos nuevos no arman HTML con datos', () => {
    for (const name of ['remote-logic.js', 'remote.js']) assert.doesNotMatch(read(name), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\.style\./, name);
  });

  it('no declara dos veces el mismo nombre global entre los scripts clásicos', () => {
    const files = [...html.matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
    const seen = new Map();
    for (const file of files) {
      for (const match of read(file).replace(/\r\n/g, '\n').matchAll(/^(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)) {
        assert.ok(!seen.has(match[1]), `${match[1]} está en ${seen.get(match[1])} y en ${file}`);
        seen.set(match[1], file);
      }
    }
  });
});

describe('Pedidos y Pedir fuera de casa', () => {
  const rows = new Function(`${read('logic.js')}; return { buildUnifiedRows, orderSearchProblem };`)();
  const item = (extra) => ({ key: 'a', kind: 'movie', title: 'Película de ejemplo', group: 'pend', state: 'Pendiente', note: 'Todavía no está en tus fuentes.', localId: 'o000000000001', createdAt: '2026-12-09T10:00:00Z', ...extra });

  it('un pedido hecho desde afuera lo dice', () => {
    const [row] = rows.buildUnifiedRows({ orders: { items: [item({ requestedBy: 'remoto' })] }, isMobile: true, remote: true });
    assert.match(row.meta, /Pedido desde afuera/);
  });

  it('fuera de casa solo se puede cancelar lo que espera: sin borrar ni opciones', () => {
    const orders = { items: [item({ requestedBy: 'remoto' }), item({ key: 'b', group: 'ready', deleteId: 'm1', arrivedAt: '2026-12-09T09:00:00Z' }), item({ key: 'c', group: 'bad', searchRef: { type: 'movie', tmdbId: 1 }, canChangeProfile: true, localId: null })] };
    const remote = rows.buildUnifiedRows({ orders, isMobile: true, remote: true });
    assert.deepEqual(remote.map((row) => row.actions.map((action) => action.type)), [['cancel-local'], [], []]);
    const home = rows.buildUnifiedRows({ orders, isMobile: true });
    assert.deepEqual(home.map((row) => row.actions.map((action) => action.type)), [['cancel-local'], ['delete'], ['options']]);
  });

  it('la búsqueda muestra el mensaje del relevo y no el genérico', () => {
    const problem = rows.orderSearchProblem({ error: 'La PC de casa está apagada o sin internet.', code: 'pc-offline', remote: true }, 503);
    assert.equal(problem.text, 'La PC de casa está apagada o sin internet.');
    assert.match(rows.orderSearchProblem({}, 503).text, /No se pudo buscar ahora/);
  });
});
