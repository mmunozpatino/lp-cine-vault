// Fuentes: lo que hace el servicio con Prowlarr simulado. Nada toca la red ni un programa real.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createProwlarrClient, createSources, describeFailure, guardProwlarr, summarizeSchemaEntry } from '../backend/sources.js';
import { fakeProwlarr, manySchema, SCHEMA, SECRET } from './sources-fakes.js';

const make = (options = {}, extra = {}) => {
  const fake = fakeProwlarr(options);
  const logs = [];
  const sources = createSources({ prowlarr: fake.prowlarr, log: (message) => logs.push(message), ...extra });
  return { fake, sources, logs };
};
const json = (reply) => JSON.stringify(reply);

describe('lista blanca de lo que se le escribe a Prowlarr', () => {
  const seen = [];
  const guarded = guardProwlarr(async (method, path) => seen.push(`${method} ${path}`));

  it('deja pasar las cuatro escrituras y las lecturas conocidas', async () => {
    for (const [method, path] of [['POST', '/indexer'], ['POST', '/indexer/test'], ['PUT', '/indexer/12?forceSave=true'], ['DELETE', '/indexer/12'], ['GET', '/indexer'], ['GET', '/indexer/schema'], ['GET', '/indexer/5'], ['GET', '/indexerstatus'], ['GET', '/indexerstats?startDate=2026-01-01T00%3A00%3A00.000Z'], ['GET', '/applications'], ['GET', '/appprofile']]) {
      await guarded(method, path);
    }
    assert.equal(seen.length, 11);
  });

  it('todo lo demás lanza y no llama a nadie', () => {
    seen.length = 0;
    for (const [method, path] of [
      ['POST', '/indexer?forceSave=true'],
      ['POST', '/indexer/test/otro'],
      ['PUT', '/indexer/12'],
      ['PUT', '/indexer/abc?forceSave=true'],
      ['PUT', '/indexer'],
      ['DELETE', '/indexer'],
      ['DELETE', '/indexer/12?x=1'],
      ['DELETE', '/indexer/12/otro'],
      ['POST', '/applications'],
      ['DELETE', '/applications/1'],
      ['POST', '/command'],
      ['PATCH', '/indexer/1'],
      ['GET', '/config/host'],
      ['GET', '/system/status'],
      ['POST', '/indexer/test?x=1'],
      ['post', '/api/v1/indexer'],
    ]) {
      assert.throws(() => guarded(method, path), (error) => error.code === 'blocked', `${method} ${path}`);
    }
    assert.deepEqual(seen, []);
  });
});

describe('cliente de Prowlarr', () => {
  it('usa la clave solo en la cabecera, sin seguir redirecciones, y no deja la dirección en los errores', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify([{ propertyName: 'baseUrl', errorMessage: 'Unable to connect to https://ejemplo.invalid/' }]), { status: 400 });
    };
    const client = createProwlarrClient({ config: { services: { prowlarr: { url: 'http://127.0.0.1:9696' } } }, readKey: async () => 'CLAVE-DE-PRUEBA', fetchImpl });
    await assert.rejects(client('POST', '/indexer', { name: 'x' }), (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'rejected');
      assert.equal(error.validation[0].propertyName, 'baseUrl');
      assert.equal(error.message.includes('ejemplo.invalid'), false);
      return true;
    });
    assert.equal(calls[0].url, 'http://127.0.0.1:9696/api/v1/indexer');
    assert.equal(calls[0].init.headers['X-Api-Key'], 'CLAVE-DE-PRUEBA');
    assert.equal(calls[0].init.redirect, 'manual');
    assert.equal(calls[0].url.includes('CLAVE'), false);
    assert.equal(String(calls[0].init.body).includes('CLAVE'), false);
  });

  it('distingue Prowlarr apagado, el tiempo agotado y un error de Prowlarr', async () => {
    const client = (fetchImpl) => createProwlarrClient({ config: { services: { prowlarr: { url: 'http://127.0.0.1:9696' } } }, readKey: async () => 'k', fetchImpl });
    await assert.rejects(client(async () => { throw new TypeError('fetch failed'); })('GET', '/indexer'), { code: 'down' });
    await assert.rejects(client(async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); })('GET', '/indexer'), { code: 'timeout' });
    await assert.rejects(client(async () => new Response('{}', { status: 500 }))('GET', '/indexer'), { code: 'error', status: 500 });
    await assert.rejects(createProwlarrClient({ config: { services: { prowlarr: { url: 'http://127.0.0.1:9696' } } }, readKey: async () => { throw new Error('sin archivo'); } })('GET', '/indexer'), { code: 'error' });
  });
});

describe('qué entra en el catálogo', () => {
  it('solo torrent, con categorías de películas o series, sin los genéricos', () => {
    const names = SCHEMA.map(summarizeSchemaEntry).filter(Boolean).map((entry) => entry.key).sort();
    assert.deepEqual(names, ['ejemplo-a', 'ejemplo-b', 'ejemplo-c', 'ejemplo-d', 'ejemplo-h', 'ejemplo-i', 'ejemplo-z']);
  });

  it('mira también las subcategorías', () => {
    const entry = summarizeSchemaEntry(SCHEMA.find((item) => item.definitionName === 'ejemplo-h'));
    assert.equal(entry.movies, true);
    assert.equal(entry.tv, false);
  });

  it('dice si es de películas, de series o de las dos', () => {
    const byKey = Object.fromEntries(SCHEMA.map(summarizeSchemaEntry).filter(Boolean).map((entry) => [entry.key, entry]));
    assert.deepEqual([byKey['ejemplo-a'].movies, byKey['ejemplo-a'].tv], [true, true]);
    assert.deepEqual([byKey['ejemplo-c'].movies, byKey['ejemplo-c'].tv], [true, false]);
    assert.deepEqual([byKey['ejemplo-z'].movies, byKey['ejemplo-z'].tv], [false, true]);
  });

  it('pide cuenta si no es pública o tiene datos de cuenta, y solo lista los campos de cuenta visibles', () => {
    const byKey = Object.fromEntries(SCHEMA.map(summarizeSchemaEntry).filter(Boolean).map((entry) => [entry.key, entry]));
    assert.equal(byKey['ejemplo-a'].account, false);
    assert.deepEqual(byKey['ejemplo-a'].fields, []);
    assert.equal(byKey['ejemplo-b'].account, true);
    assert.deepEqual(byKey['ejemplo-b'].fields, [
      { name: 'username', label: 'Usuario', secret: false, required: false },
      { name: 'password', label: 'Contraseña', secret: true, required: false },
    ]);
    // El label original para los que no se conocen, y en español para los conocidos.
    assert.deepEqual(byKey['ejemplo-c'].fields.map((item) => [item.name, item.label, item.secret]), [
      ['cookie', 'Cookie', true],
      ['2faCode', 'Código de verificación en dos pasos', true],
      ['extra', 'Dato raro', false],
    ]);
  });

  it('nunca ofrece direcciones, archivos de definición ni ajustes base', () => {
    for (const entry of SCHEMA.map(summarizeSchemaEntry).filter(Boolean)) {
      for (const item of entry.fields) assert.doesNotMatch(item.name, /^(baseUrl|definitionFile|sort|vipExpiration)$|^baseSettings\.|^torrentBaseSettings\./);
    }
  });

  it('marca el captcha y la nota de FlareSolverr', () => {
    const byKey = Object.fromEntries(SCHEMA.map(summarizeSchemaEntry).filter(Boolean).map((entry) => [entry.key, entry]));
    assert.equal(byKey['ejemplo-d'].blocked, 'captcha');
    assert.equal(byKey['ejemplo-a'].blocked, null);
    assert.equal(byKey['ejemplo-i'].note, 'flaresolverr');
    assert.equal(byKey['ejemplo-a'].note, null);
  });

  it('no lleva valores ni direcciones', () => {
    const text = JSON.stringify(SCHEMA.map(summarizeSchemaEntry).filter(Boolean));
    assert.equal(text.includes('ejemplo.invalid'), false);
    assert.equal(text.includes('"value"'), false);
  });
});

describe('GET catálogo', () => {
  it('sale en orden alfabético, sin acentos ni mayúsculas, y marca lo ya agregado', async () => {
    const { sources } = make({ indexers: [{ id: 1, name: 'Mi fuente', definitionName: 'ejemplo-c', enable: true, fields: [] }] });
    const [status, body] = await sources.catalog({});
    assert.equal(status, 200);
    assert.equal(body.total, 7);
    assert.deepEqual(body.items.map((item) => item.name), ['Fuente Ágil de ejemplo', 'Fuente de ejemplo A', 'Fuente de ejemplo B', 'Fuente de ejemplo C', 'Fuente de ejemplo D con captcha', 'Fuente de ejemplo H', 'Fuente de ejemplo I con FlareSolverr']);
    assert.deepEqual(body.items.filter((item) => item.added).map((item) => item.key), ['ejemplo-c']);
    assert.equal(body.nextOffset, null);
  });

  it('busca sin mayúsculas ni acentos y por varias palabras', async () => {
    const { sources } = make();
    const names = async (q) => (await sources.catalog({ q }))[1].items.map((item) => item.key);
    assert.deepEqual(await names('AGIL'), ['ejemplo-z']);
    assert.deepEqual(await names('ágil'), ['ejemplo-z']);
    assert.deepEqual(await names('ejemplo  captcha'), ['ejemplo-d']);
    assert.deepEqual(await names('no existe'), []);
  });

  it('filtra abiertas y las que piden cuenta', async () => {
    const { sources } = make();
    const keys = async (kind) => (await sources.catalog({ kind }))[1].items.map((item) => item.key);
    assert.deepEqual(await keys('account'), ['ejemplo-b', 'ejemplo-c']);
    assert.equal((await keys('open')).includes('ejemplo-b'), false);
    assert.equal((await keys('open')).length, 5);
  });

  it('valida lo que llega', async () => {
    const { sources, fake } = make();
    assert.equal((await sources.catalog({ q: 'x'.repeat(61) }))[0], 400);
    assert.equal((await sources.catalog({ q: 'x'.repeat(60) }))[0], 200);
    assert.equal((await sources.catalog({ kind: 'popular' }))[0], 400);
    assert.equal((await sources.catalog({ offset: '-1' }))[0], 400);
    assert.equal((await sources.catalog({ offset: 'abc' }))[0], 400);
    assert.equal(fake.writes().length, 0);
  });

  it('pagina de a 30 con el total', async () => {
    const { sources } = make({ schema: manySchema(65) });
    const [, first] = await sources.catalog({});
    assert.equal(first.items.length, 30);
    assert.equal(first.total, 65);
    assert.equal(first.nextOffset, 30);
    const [, last] = await sources.catalog({ offset: '60' });
    assert.equal(last.items.length, 5);
    assert.equal(last.nextOffset, null);
    const [, second] = await sources.catalog({ offset: '30' });
    assert.equal(second.items[0].name, 'Masiva 030');
  });

  it('guarda el catálogo una hora y consultas a la vez comparten una sola', async () => {
    let time = 1_000_000;
    const { sources, fake } = make({}, { now: () => time });
    await Promise.all([sources.catalog({}), sources.catalog({ q: 'a' }), sources.catalog({ kind: 'open' })]);
    assert.equal(fake.state.schemaCalls, 1);
    time += 59 * 60_000;
    await sources.catalog({});
    assert.equal(fake.state.schemaCalls, 1);
    time += 2 * 60_000;
    await sources.catalog({});
    assert.equal(fake.state.schemaCalls, 2);
  });

  it('un fallo no se guarda y, si ya había un catálogo viejo, se sigue con ese', async () => {
    let time = 1_000_000;
    const { sources, fake } = make({}, { now: () => time });
    fake.state.down = true;
    assert.equal((await sources.catalog({}))[0], 503);
    fake.state.down = false;
    assert.equal((await sources.catalog({}))[0], 200);
    time += 2 * 3600_000;
    fake.state.down = true;
    const [status, body] = await sources.catalog({});
    assert.equal(status, 200);
    assert.equal(body.total, 7);
  });

  it('no se guarda en memoria el schema crudo: solo el resumen', async () => {
    const { sources } = make();
    const [, body] = await sources.catalog({});
    assert.equal(json(body).includes('ejemplo.invalid'), false);
    assert.equal(Object.keys(body.items[0]).sort().join(), 'account,added,blocked,fields,key,language,movies,name,note,tv');
  });
});

describe('GET lista de fuentes', () => {
  it('muestra el estado de cada una, en orden alfabético, con lo de la semana', async () => {
    const at = Date.parse('2026-12-08T12:00:00Z');
    const { sources } = make(
      {
        statuses: [{ indexerId: 2, initialFailure: '2026-12-07T10:00:00Z', mostRecentFailure: '2026-12-08T09:00:00Z', disabledTill: '2026-12-08T13:00:00Z' }],
        stats: { indexers: [{ indexerId: 1, numberOfGrabs: 3 }] },
      },
      { now: () => at },
    );
    const [status, body] = await sources.list();
    assert.equal(status, 200);
    assert.deepEqual(body.sources.map((item) => [item.name, item.state, item.grabsWeek]), [
      ['Fuente existente Dos', 'failing', 0],
      ['Fuente existente Tres', 'paused', 0],
      ['Fuente existente Uno', 'ok', 3],
    ]);
    const failing = body.sources[0];
    assert.equal(failing.since, '2026-12-07T10:00:00.000Z');
    assert.equal(failing.retryAt, '2026-12-08T13:00:00.000Z');
    assert.equal(body.sources[2].lastTest, null);
    assert.deepEqual(body.warnings, []);
  });

  it('si fallan las estadísticas o las aplicaciones, la lista sigue', async () => {
    const { sources, fake } = make();
    fake.state.failStats = true;
    fake.state.failApplications = true;
    const [status, body] = await sources.list();
    assert.equal(status, 200);
    assert.equal(body.sources.length, 3);
    assert.equal(body.sources[0].grabsWeek, null);
    assert.deepEqual(body.warnings, []);
  });

  it('avisa si Prowlarr no está conectado con Radarr o Sonarr, respetando los programas elegidos', async () => {
    const fake = fakeProwlarr({ applications: [{ implementation: 'Radarr', syncLevel: 'fullSync' }, { implementation: 'Sonarr', syncLevel: 'disabled' }] });
    const warn = async (servers) => (await createSources({ prowlarr: fake.prowlarr, features: () => ({ enabled: { servers } }) }).list())[1].warnings.map((item) => item.code);
    assert.deepEqual(await warn({}), ['no-sonarr']);
    assert.deepEqual(await warn({ sonarr: false }), []);
    fake.state.applications = [];
    assert.deepEqual(await warn({}), ['no-radarr', 'no-sonarr']);
    assert.deepEqual(await warn({ radarr: false, sonarr: false }), []);
    const [, body] = await createSources({ prowlarr: fake.prowlarr }).list();
    assert.match(body.warnings[0].message, /no se usaría/);
  });

  it('una fuente con falla que se probó bien después deja de verse con falla', async () => {
    const at = Date.parse('2026-12-08T12:00:00Z');
    const { sources } = make({ statuses: [{ indexerId: 1, initialFailure: '2026-12-08T08:00:00Z', mostRecentFailure: '2026-12-08T09:00:00Z' }] }, { now: () => at });
    assert.equal((await sources.list())[1].sources.find((item) => item.id === 1).state, 'failing');
    assert.equal((await sources.test(1))[0], 200);
    const after = (await sources.list())[1].sources.find((item) => item.id === 1);
    assert.equal(after.state, 'ok');
    assert.deepEqual(after.lastTest, { at: new Date(at).toISOString(), ok: true });
  });

  it('Prowlarr apagado es 503 down, y todo frenado también pero con su texto', async () => {
    const { sources, fake } = make();
    fake.state.down = true;
    const [status, body] = await sources.list();
    assert.equal(status, 503);
    assert.equal(body.code, 'down');
    const stoppedFake = fakeProwlarr();
    const stopped = createSources({ prowlarr: stoppedFake.prowlarr, isFrozen: () => true });
    for (const reply of [await stopped.list(), await stopped.catalog({}), await stopped.add({ key: 'ejemplo-a' }, { local: true }), await stopped.test(1), await stopped.pause(1), await stopped.remove(1)]) {
      assert.equal(reply[0], 503);
      assert.equal(reply[1].code, 'down');
      assert.match(reply[1].error, /frenado/);
    }
    assert.equal(stoppedFake.calls().length, 0);
  });
});

describe('agregar una fuente', () => {
  it('busca la definición fresca, la crea activa con el primer perfil y prioridad 25, y no devuelve campos', async () => {
    const { sources, fake, logs } = make();
    const [status, body] = await sources.add({ key: 'ejemplo-a' }, { local: false });
    assert.equal(status, 201);
    assert.equal(body.ok, true);
    assert.equal(body.name, 'Fuente de ejemplo A');
    assert.equal(fake.state.schemaCalls, 1);
    const [post] = fake.writes();
    assert.equal(post.method, 'POST');
    assert.equal(post.path, '/indexer');
    assert.equal(post.options.timeoutMs, 60_000);
    assert.equal(post.body.enable, true);
    assert.equal(post.body.appProfileId, 1);
    assert.equal(post.body.priority, 25);
    assert.equal(post.body.definitionName, 'ejemplo-a');
    assert.equal(post.body.fields.find((item) => item.name === 'baseUrl').value, 'https://ejemplo.invalid/');
    assert.equal(logs.join('\n').includes('Fuente de ejemplo'), false);
    // Queda en la lista, y el catálogo dice que ya está.
    assert.ok((await sources.list())[1].sources.some((item) => item.name === 'Fuente de ejemplo A'));
    assert.equal((await sources.catalog({ q: 'ejemplo' }))[1].items.find((item) => item.key === 'ejemplo-a').added, true);
  });

  it('manda solo los campos de cuenta que esa fuente pide, desde la PC', async () => {
    const { sources, fake } = make();
    const [status] = await sources.add({ key: 'ejemplo-b', fields: { username: 'persona', password: 'clave-de-prueba' } }, { local: true });
    assert.equal(status, 201);
    const sent = fake.writes()[0].body.fields;
    assert.equal(sent.find((item) => item.name === 'username').value, 'persona');
    assert.equal(sent.find((item) => item.name === 'password').value, 'clave-de-prueba');
    assert.equal(sent.find((item) => item.name === 'baseUrl').value, 'https://ejemplo.invalid/');
  });

  it('rechaza campos que no son de cuenta de esa entrada, aunque existan en Prowlarr', async () => {
    const { sources, fake } = make();
    for (const fields of [{ baseUrl: 'https://otro.invalid/' }, { definitionFile: 'x' }, { 'baseSettings.queryLimit': '1' }, { hiddenOne: 'x' }, { advancedOne: 'x' }, { nada: 'x' }, { username: 'a', cookie: 'b' }, { __proto__x: 'y', ['__proto__']: 'y' }]) {
      const [status, body] = await sources.add({ key: 'ejemplo-b', fields }, { local: true });
      assert.equal(status, 400, JSON.stringify(fields));
      assert.equal(body.code, 'bad-field');
    }
    assert.equal(fake.writes().length, 0);
  });

  it('rechaza valores que no son texto o pasan de 4000 letras', async () => {
    const { sources, fake } = make();
    for (const fields of [{ username: 5 }, { username: null }, { username: { a: 1 } }, { username: ['a'] }, { username: 'x'.repeat(4001) }, 'texto', ['a']]) {
      assert.equal((await sources.add({ key: 'ejemplo-b', fields }, { local: true }))[0], 400, JSON.stringify(fields).slice(0, 40));
    }
    assert.equal((await sources.add({ key: 'ejemplo-b', fields: { username: 'x'.repeat(4000) } }, { local: true }))[0], 201);
    assert.equal(fake.writes().length, 1);
  });

  it('una clave que no es del catálogo o no es texto no agrega nada', async () => {
    const { sources, fake } = make();
    for (const key of ['no-existe', 'ejemplo-e', 'ejemplo-f', 'Torznab', 'Newznab', 'TorrentRssIndexer', 'TorrentPotato']) {
      assert.equal((await sources.add({ key }, { local: true }))[0], 404, key);
    }
    for (const body of [{}, { key: 5 }, { key: '' }, { key: 'x'.repeat(121) }, null]) assert.equal((await sources.add(body, { local: true }))[0], 400);
    assert.equal(fake.writes().length, 0);
  });

  it('una fuente con captcha no se agrega desde la app y lo explica', async () => {
    const { sources, fake } = make();
    const [status, body] = await sources.add({ key: 'ejemplo-d' }, { local: true });
    assert.equal(status, 422);
    assert.equal(body.code, 'captcha');
    assert.match(body.error, /Prowlarr, en Ajustes avanzados/);
    assert.equal(fake.writes().length, 0);
  });

  it('las que piden cuenta solo se agregan desde la PC, aunque el celular mande los campos vacíos', async () => {
    const { sources, fake } = make();
    for (const body of [{ key: 'ejemplo-b' }, { key: 'ejemplo-b', fields: {} }, { key: 'ejemplo-b', fields: { username: '', password: '' } }, { key: 'ejemplo-c', fields: { cookie: 'x' } }]) {
      const [status, reply] = await sources.add(body, { local: false });
      assert.equal(status, 403);
      assert.equal(reply.code, 'pc-only');
    }
    assert.equal(fake.writes().length, 0);
    assert.equal((await sources.add({ key: 'ejemplo-a' }, { local: false }))[0], 201);
  });

  it('una ya agregada es 409, y no vuelve a escribir', async () => {
    const { sources, fake } = make();
    assert.equal((await sources.add({ key: 'ejemplo-a' }, { local: true }))[0], 201);
    const [status, body] = await sources.add({ key: 'ejemplo-a' }, { local: true });
    assert.equal(status, 409);
    assert.equal(body.code, 'already-added');
    assert.equal(fake.writes().length, 1);
  });

  it('dos iguales a la vez crean una sola', async () => {
    const { sources, fake } = make();
    fake.state.addDelayMs = 20;
    const replies = await Promise.all([sources.add({ key: 'ejemplo-a' }, { local: true }), sources.add({ key: 'ejemplo-a' }, { local: true }), sources.add({ key: 'ejemplo-a' }, { local: true })]);
    assert.deepEqual(replies.map((reply) => reply[0]).sort(), [201, 409, 409]);
    assert.equal(fake.writes().filter((call) => call.method === 'POST').length, 1);
  });

  it('si Prowlarr dice que la prueba falló, 422 con un texto fijo en español y sin datos', async () => {
    const cases = [
      [[{ propertyName: '', errorMessage: 'Unable to connect to indexer, check the log: https://ejemplo.invalid/x?apikey=SECRETO' }], /no responde/],
      [[{ propertyName: '', errorMessage: 'Blocked by CloudFlare Protection, use FlareSolverr' }], /Cloudflare o pide un captcha/],
      [[{ propertyName: 'password', errorMessage: 'Invalid username or password' }], /datos de la cuenta/],
      [[{ propertyName: '', errorMessage: 'Algo raro' }], /No se pudo probar la fuente/],
    ];
    for (const [validation, expected] of cases) {
      const { sources, fake } = make();
      fake.state.rejectAdd = validation;
      const [status, body] = await sources.add({ key: 'ejemplo-b', fields: { username: 'persona', password: 'clave-de-prueba' } }, { local: true });
      assert.equal(status, 422);
      assert.equal(body.code, 'test-failed');
      assert.match(body.error, expected);
      const text = json(body);
      for (const leak of ['persona', 'clave-de-prueba', 'ejemplo.invalid', 'SECRETO', 'apikey']) assert.equal(text.includes(leak), false, leak);
      assert.equal(fake.state.indexers.length, 3);
    }
  });

  it('si se corta por tiempo, antes de decir que falló mira si quedó agregada', async () => {
    const saved = make();
    saved.fake.state.timeoutOnAdd = 'saved';
    const [okStatus, okBody] = await saved.sources.add({ key: 'ejemplo-a' }, { local: true });
    assert.equal(okStatus, 201);
    assert.equal(okBody.recovered, true);
    assert.equal(saved.fake.state.indexers.filter((item) => item.definitionName === 'ejemplo-a').length, 1);

    const lost = make();
    lost.fake.state.timeoutOnAdd = 'lost';
    const [status, body] = await lost.sources.add({ key: 'ejemplo-a' }, { local: true });
    assert.equal(status, 504);
    assert.equal(body.code, 'timeout');
    assert.ok(lost.fake.calls().some((call) => call.method === 'GET' && call.path === '/indexer' && call.options?.timeoutMs === undefined));
  });

  it('Prowlarr apagado al agregar es 503, y sin perfil de aplicaciones se explica', async () => {
    const down = make();
    down.fake.state.down = true;
    assert.equal((await down.sources.add({ key: 'ejemplo-a' }, { local: true }))[0], 503);
    const empty = make({ profiles: [] });
    const [status, body] = await empty.sources.add({ key: 'ejemplo-a' }, { local: true });
    assert.equal(status, 422);
    assert.equal(body.code, 'no-profile');
    assert.equal(empty.fake.writes().length, 0);
  });

  it('el catálogo no pierde el aviso de "Ya la tenés" aunque se pida de nuevo', async () => {
    const { sources } = make();
    await sources.add({ key: 'ejemplo-z' }, { local: true });
    const [, body] = await sources.catalog({ q: 'agil' });
    assert.equal(body.items[0].added, true);
  });
});

describe('probar, pausar, reanudar y quitar', () => {
  it('probar guarda cuándo y cómo salió, solo en memoria', async () => {
    let time = Date.parse('2026-12-08T12:00:00Z');
    const { sources, fake } = make({}, { now: () => time });
    const [status, body] = await sources.test(1);
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(fake.writes().map((call) => `${call.method} ${call.path}`), ['POST /indexer/test']);
    assert.equal(fake.writes()[0].options.timeoutMs, 60_000);
    assert.deepEqual((await sources.list())[1].sources.find((item) => item.id === 1).lastTest, { at: '2026-12-08T12:00:00.000Z', ok: true });

    fake.state.rejectTest = [{ propertyName: '', errorMessage: 'Unable to connect to ejemplo.invalid' }];
    time += 60_000;
    const failed = await sources.test(1);
    assert.equal(failed[0], 422);
    assert.equal(failed[1].code, 'test-failed');
    assert.deepEqual((await sources.list())[1].sources.find((item) => item.id === 1).lastTest.ok, false);
  });

  it('pausar y reanudar cambian solo "enable" y guardan sin probar', async () => {
    const { sources, fake } = make();
    const before = structuredClone(fake.state.indexers[0]);
    assert.equal((await sources.pause(1))[0], 200);
    let [put] = fake.writes();
    assert.equal(put.method, 'PUT');
    assert.equal(put.path, '/indexer/1?forceSave=true');
    assert.deepEqual({ ...put.body, enable: true }, before);
    assert.equal(put.body.enable, false);
    assert.equal((await sources.list())[1].sources.find((item) => item.id === 1).state, 'paused');

    assert.equal((await sources.resume(1))[0], 200);
    put = fake.writes()[1];
    assert.equal(put.body.enable, true);
    assert.deepEqual(fake.state.indexers[0], before);
  });

  it('pausar una que ya está en pausa no escribe', async () => {
    const { sources, fake } = make();
    assert.equal((await sources.pause(3))[0], 200);
    assert.equal(fake.writes().length, 0);
  });

  it('quitar borra solo esa fuente de Prowlarr', async () => {
    const { sources, fake } = make();
    const [status, body] = await sources.remove(2);
    assert.equal(status, 200);
    assert.match(body.message, /descargas ni de tu biblioteca/);
    assert.deepEqual(fake.writes().map((call) => `${call.method} ${call.path}`), ['DELETE /indexer/2']);
    assert.deepEqual(fake.state.indexers.map((item) => item.id), [1, 3]);
  });

  it('una fuente que ya no existe es 404 y no escribe', async () => {
    const { sources, fake } = make();
    for (const action of ['test', 'pause', 'resume', 'remove']) assert.equal((await sources[action](99))[0], 404, action);
    assert.equal(fake.writes().length, 0);
  });

  it('dos acciones a la vez sobre la misma fuente no se pisan', async () => {
    const { sources, fake } = make();
    const replies = await Promise.all([sources.remove(1), sources.pause(1), sources.test(1)]);
    assert.deepEqual(replies.map((reply) => reply[0]), [200, 409, 409]);
    assert.equal(fake.writes().length, 1);
  });

  it('con Prowlarr apagado, 503', async () => {
    const { sources, fake } = make();
    fake.state.down = true;
    for (const action of ['test', 'pause', 'resume', 'remove']) assert.equal((await sources[action](1))[0], 503, action);
  });
});

describe('nada se filtra', () => {
  it('ninguna respuesta lleva valores de campos, claves ni direcciones; el registro tampoco lleva nombres', async () => {
    const { sources, fake, logs } = make();
    fake.state.rejectAdd = [{ propertyName: 'username', errorMessage: `login failed for ${SECRET}` }];
    const replies = [
      await sources.list(),
      await sources.catalog({}),
      await sources.add({ key: 'ejemplo-b', fields: { username: SECRET, password: SECRET } }, { local: true }),
      await sources.add({ key: 'ejemplo-b', fields: { username: SECRET } }, { local: false }),
      await sources.test(1),
      await sources.pause(2),
      await sources.resume(2),
      await sources.remove(3),
    ];
    for (const reply of replies) {
      const text = json(reply);
      assert.equal(text.includes(SECRET), false);
      assert.equal(text.includes('ejemplo.invalid'), false);
      assert.equal(/apikey|X-Api-Key/i.test(text), false);
    }
    for (const line of logs) {
      assert.equal(line.includes(SECRET), false);
      assert.doesNotMatch(line, /Fuente (existente|de ejemplo)/);
    }
  });

  it('todas las escrituras que llegan a Prowlarr están en la lista blanca', async () => {
    const { sources, fake } = make();
    await sources.add({ key: 'ejemplo-a' }, { local: true });
    await sources.pause(1);
    await sources.resume(1);
    await sources.test(2);
    await sources.remove(3);
    const allowed = [/^POST \/indexer$/, /^POST \/indexer\/test$/, /^PUT \/indexer\/\d+\?forceSave=true$/, /^DELETE \/indexer\/\d+$/];
    assert.equal(fake.writes().length, 5);
    for (const call of fake.writes()) assert.ok(allowed.some((rule) => rule.test(`${call.method} ${call.path}`)), call.path);
  });
});

describe('describeFailure', () => {
  it('elige un texto fijo según lo que dijo Prowlarr', () => {
    assert.match(describeFailure([{ errorMessage: 'cloudflare' }]), /Cloudflare/);
    assert.match(describeFailure([{ errorMessage: 'request timed out' }]), /no responde/);
    assert.match(describeFailure([{ errorMessage: 'wrong password' }], { account: true }), /cuenta/);
    // Una fuente abierta no tiene "datos de cuenta mal".
    assert.doesNotMatch(describeFailure([{ errorMessage: 'wrong password' }], { account: false }), /cuenta/);
    assert.match(describeFailure(undefined), /No se pudo probar/);
  });

  it('una contraseña mal no se confunde con que la fuente no responde', () => {
    const said = 'Unable to connect to indexer, check the log for more details. Login failed: wrong password';
    assert.match(describeFailure([{ errorMessage: said }], { account: true }), /cuenta/);
    assert.match(describeFailure([{ errorMessage: 'Unable to connect to indexer. Connection refused' }], { account: true }), /no responde/);
  });

  it('una fuente abierta con filtros opcionales sigue siendo abierta', () => {
    const names = ['uploader', 'audio_lang', 'group_id', 'apiurl', 'api-url'];
    const entry = summarizeSchemaEntry({ definitionName: 'ejemplo', name: 'Fuente de ejemplo', protocol: 'torrent', privacy: 'public', capabilities: { categories: [{ id: 2000 }] }, fields: names.map((name) => ({ name, label: name, type: 'textbox' })) });
    assert.equal(entry.account, false);
    assert.deepEqual(entry.fields, []);
  });
});
