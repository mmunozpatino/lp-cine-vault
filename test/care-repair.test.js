// The care's check of the programs' settings, against an in-memory Radarr, Sonarr, Prowlarr, Bazarr and qBittorrent (invented data).
// What matters most: only the writes on the list get out, nothing deletes, no indexer is touched, the Latino minimum never goes down,
// qBittorrent's key is not rotated, Jellyfin is never called, and what was already right is not written again.
import assert from 'node:assert/strict';
import test from 'node:test';
import { REPAIR_IDS, createCareRepair, createRepairGate } from '../backend/care-repair.js';

const FOLDERS = { movies: 'D:\\Media\\Peliculas', series: 'D:\\Media\\Series', downloads: 'D:\\Media\\Descargas' };
const PORTS = { radarr: 7878, sonarr: 8989, prowlarr: 9696, bazarr: 6767, qbittorrent: 8080, jellyfin: 8096 };
const OWNER = { 7878: 'radarr', 8989: 'sonarr', 9696: 'prowlarr', 6767: 'bazarr', 8080: 'qbittorrent', 8096: 'jellyfin' };
const QUALITIES = ['SDTV', 'HDTV-1080p', 'WEB 1080p', 'Bluray-1080p', 'WEB 2160p'];
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

/** All the programs in one fetch. `log` has every request as "METHOD id /path"; `writes` the ones that are not reads. */
function fakePrograms({ latino = null, naming = null, down = [], rejectKey = [] } = {}) {
  let next = 100;
  const log = [];
  const writes = [];
  const arr = (kind) => ({
    roots: [],
    naming: naming ?? { renameMovies: false, renameEpisodes: false },
    clients: [],
    profiles: kind === 'radarr' && latino ? [{ id: 1, name: '1080 and up', upgradeAllowed: false, cutoff: 3, items: [], formatItems: [], minFormatScore: 0 }, { id: 2, ...latino }] : [],
    formats: kind === 'radarr' && latino ? [{ id: 50, name: 'Audio latino', specifications: [] }] : [],
    defs: ['WEBRip-1080p', 'WEBDL-1080p', 'Bluray-1080p', 'WEBRip-2160p', 'HDTV-720p'].map((name, i) => ({ id: i + 1, quality: { name }, minSize: 5, maxSize: 400, preferredSize: 300 })),
  });
  const db = { radarr: arr('radarr'), sonarr: arr('sonarr'), apps: [], bazarr: { general: {}, radarr: {}, sonarr: {}, profiles: [] }, categories: {}, rotated: 0 };
  const form = (init) => Object.fromEntries(new URLSearchParams(init.body ?? ''));
  const bodyOf = (init) => (typeof init.body === 'string' ? JSON.parse(init.body) : undefined);

  async function servarr(id, method, path, init) {
    const d = db[id];
    const body = bodyOf(init);
    if (path === '/rootfolder') return method === 'GET' ? json(d.roots) : (d.roots.push(body), json(body));
    if (path === '/config/naming') return method === 'GET' ? json(d.naming) : ((d.naming = body), json(body));
    if (path === '/downloadclient') return json(d.clients);
    if (path === '/downloadclient/schema') return json([{ implementation: 'QBittorrent', fields: ['host', 'port', 'username', 'password', 'movieCategory', 'tvCategory'].map((name) => ({ name, value: '' })) }]);
    if (path === '/downloadclient?forceSave=true') return d.clients.push(body), json(body);
    if (path === '/qualityprofile' && method === 'GET') return json(structuredClone(d.profiles));
    if (path === '/qualityprofile/schema') return json({ name: '', upgradeAllowed: true, cutoff: 1, items: QUALITIES.map((name, i) => ({ quality: { id: i + 1, name }, items: [], allowed: true })), formatItems: [], minFormatScore: 0 });
    if (path === '/qualityprofile' && method === 'POST') {
      const created = { ...structuredClone(body), id: ++next };
      d.profiles.push(created);
      return json(created);
    }
    const profile = /^\/qualityprofile\/(\d+)$/.exec(path);
    if (profile && method === 'GET') return json(structuredClone(d.profiles.find((p) => p.id === Number(profile[1]))));
    if (profile && method === 'PUT') {
      d.profiles = d.profiles.map((p) => (p.id === Number(profile[1]) ? { ...body, id: p.id } : p));
      return json(body);
    }
    if (path === '/language') return json([{ id: 1, name: 'English' }, { id: 20, name: 'Spanish (Latino)' }]);
    if (path === '/customformat' && method === 'GET') return json(structuredClone(d.formats));
    if (path === '/customformat/schema') {
      return json([{ implementation: 'LanguageSpecification', fields: [{ name: 'value', value: 0 }, { name: 'exceptLanguage', value: false }] }, { implementation: 'ReleaseTitleSpecification', fields: [{ name: 'value', value: '' }] }, { implementation: 'SizeSpecification', fields: [{ name: 'min', value: 0 }, { name: 'max', value: 0 }] }]);
    }
    if (path === '/customformat' && method === 'POST') {
      const created = { ...structuredClone(body), id: ++next };
      d.formats.push(created);
      return json(created);
    }
    if (path === '/qualitydefinition') return json(structuredClone(d.defs));
    const def = /^\/qualitydefinition\/(\d+)$/.exec(path);
    if (def && method === 'PUT') {
      d.defs = d.defs.map((x) => (x.id === Number(def[1]) ? structuredClone(body) : x));
      return json(body);
    }
    return json({ error: 'no previsto' }, 404);
  }

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const id = OWNER[u.port];
    const method = String(init.method ?? 'GET').toUpperCase();
    log.push(`${method} ${id} ${u.pathname}${u.search}`);
    if (method !== 'GET' && method !== 'HEAD') writes.push(`${method} ${id} ${u.pathname}`);
    if (down.includes(id)) throw new TypeError('fetch failed');
    if (rejectKey.includes(id)) return json({ message: 'Unauthorized' }, 401);
    if (id === 'radarr' || id === 'sonarr') return servarr(id, method, u.pathname.replace('/api/v3', '') + u.search, init);
    if (id === 'prowlarr') {
      const path = u.pathname.replace('/api/v1', '');
      const body = bodyOf(init);
      if (path === '/applications' && method === 'GET') return json(db.apps);
      if (path === '/applications/schema') return json(['Radarr', 'Sonarr'].map((implementation) => ({ implementation, fields: ['prowlarrUrl', 'baseUrl', 'apiKey'].map((name) => ({ name, value: '' })) })));
      if (path === '/applications' && method === 'POST') return db.apps.push(body), json(body);
    }
    if (id === 'bazarr') {
      if (u.pathname === '/api/system/settings' && method === 'GET') return json(db.bazarr);
      if (u.pathname === '/api/system/languages/profiles') return json(db.bazarr.profiles);
      if (u.pathname === '/api/system/settings' && method === 'POST') {
        const f = form(init);
        for (const name of ['radarr', 'sonarr']) if (f[`settings-general-use_${name}`]) (db.bazarr.general[`use_${name}`] = true), (db.bazarr[name] = { ip: f[`settings-${name}-ip`], port: Number(f[`settings-${name}-port`]) });
        if (f['languages-profiles']) db.bazarr.profiles = JSON.parse(f['languages-profiles']);
        return json({});
      }
    }
    if (id === 'qbittorrent') {
      if (u.pathname === '/api/v2/auth/login') return new Response('Ok.', { headers: { 'set-cookie': 'SID=abc; path=/' } });
      if (u.pathname === '/api/v2/auth/logout') return new Response('');
      if (u.pathname === '/api/v2/torrents/categories') return json(db.categories);
      if (u.pathname === '/api/v2/torrents/createCategory') return (db.categories[form(init).category] = { savePath: form(init).savePath }), new Response('');
      if (u.pathname === '/api/v2/app/preferences') return json({ bypass_local_auth: true });
      if (u.pathname === '/api/v2/app/rotateAPIKey') return (db.rotated += 1), new Response('qbt_ABCDEFGHIJ');
    }
    return json({ error: 'no previsto' }, 404);
  };
  return { fetchImpl, db, log, writes };
}

const SETUP = { state: 'done', mode: 'install', installedByUs: ['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent'], folders: FOLDERS };
const PROGRAMS = { radarr: { username: 'u1', password: 'p1-inventada' }, qbittorrent: { username: 'q', password: 'qpass-inventada', apiKey: 'qbt_VIEJA12345' } };

function repairer(world, { setup = SETUP, programs = PROGRAMS, read = null } = {}) {
  return createCareRepair({
    dataDir: 'datos',
    ports: () => PORTS,
    fetchImpl: world.fetchImpl,
    read: read ?? (async (file) => (/yaml$/.test(file) ? 'auth:\n  apikey: clave-bazarr-inventada\n' : '<Config><ApiKey>clave-inventada</ApiKey></Config>')),
    readSetupFile: async () => setup,
    readProgramsFile: async () => programs,
  });
}

test('the first check connects what is missing (and says it changed); the second one writes nothing', async () => {
  const world = fakePrograms();
  const repair = repairer(world);
  const first = await repair({ ids: REPAIR_IDS });
  assert.deepEqual(first.results.map((r) => [r.id, r.status, r.changed]), REPAIR_IDS.map((id) => [id, 'done', true]));
  assert.equal(world.db.radarr.roots[0].path, FOLDERS.movies);
  assert.equal(world.db.sonarr.roots[0].path, FOLDERS.series);
  assert.equal(world.db.radarr.clients.length, 1);
  assert.equal(world.db.apps.length, 2);
  assert.ok(world.db.bazarr.general.use_radarr);
  assert.deepEqual(Object.keys(world.db.categories).sort(), ['radarr', 'tv-sonarr']);
  assert.ok(world.db.radarr.profiles.some((p) => p.name === '1080 Latino' && p.minFormatScore === 1000));
  const before = world.writes.length;
  const second = await repair({ ids: REPAIR_IDS });
  assert.deepEqual(second.results.map((r) => [r.id, r.status, r.changed]), REPAIR_IDS.map((id) => [id, 'done', false]));
  const extra = world.writes.slice(before).filter((w) => !/auth\/(login|logout)/.test(w));
  assert.deepEqual(extra, [], 'what was already right is not written again');
});

test('it never rotates the qBittorrent key, never deletes, never touches an indexer, and never calls Jellyfin', async () => {
  const world = fakePrograms();
  await repairer(world)({ ids: [...REPAIR_IDS, 'jellyfin'] });
  assert.equal(world.db.rotated, 0);
  assert.ok(!world.log.some((line) => /rotateAPIKey|DELETE|indexer|setPreferences|jellyfin/i.test(line)), world.log.join('\n'));
  assert.ok(world.writes.every((w) => /^(POST|PUT) /.test(w)));
});

test('only what the app installed is looked at, and only with mode install and setup done', async () => {
  const world = fakePrograms();
  const mine = await repairer(world, { setup: { ...SETUP, installedByUs: ['radarr'] } })({ ids: ['radarr', 'sonarr', 'prowlarr'] });
  assert.deepEqual(mine.results.map((r) => r.id), ['radarr']);
  assert.ok(!world.log.some((line) => / (sonarr|prowlarr) /.test(line)), 'Sonarr and Prowlarr were not there');
  for (const setup of [null, { ...SETUP, mode: 'existing' }, { ...SETUP, state: 'started' }, { ...SETUP, folders: {} }]) {
    const other = fakePrograms();
    const out = await repairer(other, { setup })({ ids: REPAIR_IDS });
    assert.deepEqual(out.results, []);
    assert.equal(other.log.length, 0);
  }
});

test('what is different and somebody\'s choice is "kept", not a problem and not written', async () => {
  const world = fakePrograms({ naming: { renameMovies: true, renameEpisodes: true, standardMovieFormat: 'otro', movieFolderFormat: 'otro' } });
  const out = await repairer(world)({ ids: ['radarr'] });
  assert.notEqual(out.results[0].status, 'failed', 'what is kept is not a problem');
  assert.ok(!world.writes.some((w) => /config\/naming/.test(w)));
  assert.equal(world.db.radarr.naming.standardMovieFormat, 'otro');
});

test('the Latino minimum is only raised: a profile with a higher one keeps it, and a lower PUT is refused by the gate', async () => {
  const profile = { name: '1080 Latino', upgradeAllowed: false, cutoff: 3, items: [], formatItems: [{ format: 50, name: 'Audio latino', score: 300 }], minFormatScore: 2500 };
  const world = fakePrograms({ latino: profile });
  await repairer(world)({ ids: ['radarr'] });
  assert.ok(world.db.radarr.profiles.find((p) => p.name === '1080 Latino').minFormatScore >= 2500);
  const low = fakePrograms({ latino: { ...profile, minFormatScore: 0, formatItems: [] } });
  await repairer(low)({ ids: ['radarr'] });
  assert.equal(low.db.radarr.profiles.find((p) => p.name === '1080 Latino').minFormatScore, 1000);

  const gate = createRepairGate({ fetchImpl: world.fetchImpl, ports: PORTS, folders: FOLDERS });
  await gate.fetch('http://127.0.0.1:7878/api/v3/qualityprofile');
  const put = (min, id = 2) => gate.fetch(`http://127.0.0.1:7878/api/v3/qualityprofile/${id}`, { method: 'PUT', body: JSON.stringify({ id, minFormatScore: min }) });
  await assert.rejects(put(999), { code: 'blocked' });
  await assert.rejects(put(undefined), { code: 'blocked' });
  await assert.rejects(put(2500, 77), { code: 'blocked' }, 'a profile it has not seen');
  assert.equal((await put(2500)).status, 200);
  assert.equal((await put(3000)).status, 200);
});

test('the gate lets through only the listed writes', async () => {
  const world = fakePrograms();
  const gate = createRepairGate({ fetchImpl: world.fetchImpl, ports: PORTS, folders: FOLDERS });
  const go = (method, url, body, form = false) => gate.fetch(url, { method, body: body === undefined ? undefined : form ? new URLSearchParams(body).toString() : JSON.stringify(body) });
  const refused = [
    ['DELETE', 'http://127.0.0.1:7878/api/v3/rootfolder/1'],
    ['DELETE', 'http://127.0.0.1:9696/api/v1/indexer/3'],
    ['POST', 'http://127.0.0.1:9696/api/v1/indexer', { name: 'x' }],
    ['PUT', 'http://127.0.0.1:9696/api/v1/indexer/3?forceSave=true', { name: 'x' }],
    ['GET', 'http://127.0.0.1:9696/api/v1/indexer'],
    ['POST', 'http://127.0.0.1:7878/api/v3/rootfolder', { path: 'D:\\Otra' }],
    ['POST', 'http://127.0.0.1:7878/api/v3/command', { name: 'MoviesSearch' }],
    ['POST', 'http://127.0.0.1:7878/api/v3/movie', { title: 'x' }],
    ['PATCH', 'http://127.0.0.1:7878/api/v3/config/naming', {}],
    ['POST', 'http://127.0.0.1:7878/api/v3/downloadclient', { implementation: 'QBittorrent' }],
    ['POST', 'http://127.0.0.1:7878/api/v3/downloadclient?forceSave=true', { implementation: 'Otro', fields: [] }],
    ['POST', 'http://127.0.0.1:7878/api/v3/downloadclient?forceSave=true', { implementation: 'QBittorrent', fields: [{ name: 'host', value: '192.0.2.5' }] }],
    ['POST', 'http://127.0.0.1:9696/api/v1/applications', { implementation: 'Otra' }],
    ['PUT', 'http://127.0.0.1:8989/api/v3/series/1', {}],
    ['PUT', 'http://127.0.0.1:7878/api/v3/qualitydefinition/1', {}],
    ['POST', 'http://127.0.0.1:6767/api/system/settings', { 'settings-general-base_url': '/x' }, true],
    ['POST', 'http://127.0.0.1:6767/api/providers', {}],
    ['POST', 'http://127.0.0.1:8080/api/v2/app/rotateAPIKey'],
    ['POST', 'http://127.0.0.1:8080/api/v2/app/setPreferences', { json: '{}' }, true],
    ['POST', 'http://127.0.0.1:8080/api/v2/torrents/delete', { hashes: 'all', deleteFiles: 'true' }, true],
    ['POST', 'http://127.0.0.1:8080/api/v2/torrents/createCategory', { category: 'radarr', savePath: 'C:\\Windows' }, true],
    ['POST', 'http://127.0.0.1:8080/api/v2/torrents/createCategory', { category: 'otra', savePath: 'D:\\Media\\Descargas\\otra' }, true],
    ['GET', 'http://127.0.0.1:8096/System/Info'],
    ['POST', 'http://127.0.0.1:8096/Library/VirtualFolders', {}],
    ['GET', 'http://192.0.2.10:7878/api/v3/system/status'],
    ['GET', 'http://127.0.0.1:5055/api/v1/status'],
  ];
  for (const [method, url, body, form] of refused) await assert.rejects(go(method, url, body, form), { code: 'blocked' }, `${method} ${url}`);
  assert.equal(world.log.length, 0, 'nothing refused reached any program');
  assert.equal(gate.blocked.length, refused.length);
  const allowed = [
    ['POST', 'http://127.0.0.1:7878/api/v3/rootfolder', { path: 'd:\\media\\peliculas\\' }],
    ['PUT', 'http://127.0.0.1:8989/api/v3/config/naming', {}],
    ['POST', 'http://127.0.0.1:8989/api/v3/rootfolder', { path: FOLDERS.series }],
    ['POST', 'http://127.0.0.1:9696/api/v1/applications', { implementation: 'Radarr' }],
    ['POST', 'http://127.0.0.1:6767/api/system/settings', { 'settings-general-use_radarr': 'true', 'settings-radarr-port': '7878' }, true],
    ['POST', 'http://127.0.0.1:8080/api/v2/torrents/createCategory', { category: 'tv-sonarr', savePath: 'D:\\Media\\Descargas\\tv-sonarr' }, true],
  ];
  for (const [method, url, body, form] of allowed) assert.equal((await go(method, url, body, form)).status < 500, true, `${method} ${url}`);
});

test('a program that rejects its key or does not answer is a failure; and without qBittorrent\'s own user it is left out', async () => {
  const world = fakePrograms({ rejectKey: ['sonarr'], down: ['bazarr'] });
  const out = await repairer(world)({ ids: ['radarr', 'sonarr', 'bazarr'] });
  const by = Object.fromEntries(out.results.map((r) => [r.id, r.status]));
  assert.deepEqual(by, { radarr: 'done', sonarr: 'failed', bazarr: 'failed' });
  assert.ok(!JSON.stringify(out).includes('clave-inventada'), 'no key in the answer');

  const lone = fakePrograms();
  const result = await repairer(lone, { programs: {} })({ ids: ['radarr', 'qbittorrent'] });
  assert.deepEqual(result.results.map((r) => [r.id, r.status]), [['radarr', 'done'], ['qbittorrent', 'skipped']]);
  assert.equal(lone.db.radarr.clients.length, 0, 'no download client without the qBittorrent login');
  assert.ok(!lone.log.some((line) => /qbittorrent/.test(line)));
});

test('a signal that was aborted stops the check: no further request goes out', async () => {
  const world = fakePrograms();
  const controller = new AbortController();
  controller.abort();
  const out = await repairer(world)({ ids: ['radarr', 'sonarr'], signal: controller.signal });
  assert.equal(world.log.length, 0);
  assert.ok(out.results.every((r) => r.status === 'failed'));
});

test('a missing settings file of a program is a failure that says nothing secret', async () => {
  const world = fakePrograms();
  const out = await repairer(world, { read: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } })({ ids: ['radarr'] });
  assert.equal(out.results[0].status, 'failed');
  assert.equal(world.log.length, 0);
});
