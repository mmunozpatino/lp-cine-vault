// The quality profiles the engine creates in Radarr and Sonarr, against an in-memory Radarr/Sonarr (invented data).
// The rule that matters most: the Latino minimum of 1000 is raised when it is lower and NEVER lowered.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EPISODE_MAX_GB, LATINO_FORMAT, LATINO_MIN_SCORE, LATINO_PROFILE, PROFILE, capEpisodes, capMovies, ensureLatino, findOrCreateBase, perMinute, shapeProfile } from '../backend/setup/quality.js';

const QUALITIES = ['SDTV', 'HDTV-1080p', 'WEB 1080p', 'Bluray-1080p', 'WEB 2160p', 'Remux-1080p'];

function fakeServarr({ kind = 'radarr', profiles = [], formats = [] } = {}) {
  let next = 100;
  const db = {
    profiles: profiles.map((p, i) => ({ id: i + 1, ...p })),
    formats: formats.map((f, i) => ({ id: 50 + i, ...f })),
    definitions: ['WEBRip-1080p', 'WEBDL-1080p', 'Bluray-1080p', 'WEBRip-2160p', 'HDTV-720p'].map((name, i) => ({ id: i + 1, quality: { name }, minSize: 5, maxSize: 400, preferredSize: 300 })),
    calls: [],
  };
  const api = async (method, path, body) => {
    db.calls.push(`${method} ${path}`);
    if (method === 'GET' && path === '/qualityprofile') return structuredClone(db.profiles);
    if (method === 'GET' && path === '/qualityprofile/schema') return { name: '', upgradeAllowed: true, cutoff: 1, items: QUALITIES.map((name, i) => ({ quality: { id: i + 1, name }, items: [], allowed: true })), formatItems: [], minFormatScore: 0 };
    if (method === 'GET' && path.startsWith('/qualityprofile/')) return structuredClone(db.profiles.find((p) => p.id === Number(path.split('/')[2])));
    if (method === 'POST' && path === '/qualityprofile') {
      const created = { ...structuredClone(body), id: ++next };
      db.profiles.push(created);
      return structuredClone(created);
    }
    if (method === 'PUT' && path.startsWith('/qualityprofile/')) {
      const id = Number(path.split('/')[2]);
      db.profiles = db.profiles.map((p) => (p.id === id ? { ...structuredClone(body), id } : p));
      return body;
    }
    if (method === 'GET' && path === '/language') return kind === 'radarr' || kind === 'sonarr' ? [{ id: 1, name: 'English' }, { id: 20, name: 'Spanish (Latino)' }] : [];
    if (method === 'GET' && path === '/customformat') return structuredClone(db.formats);
    if (method === 'GET' && path === '/customformat/schema') {
      return [
        { implementation: 'LanguageSpecification', fields: [{ name: 'value', value: 0 }, { name: 'exceptLanguage', value: false }] },
        { implementation: 'ReleaseTitleSpecification', fields: [{ name: 'value', value: '' }] },
        { implementation: 'SizeSpecification', fields: [{ name: 'min', value: 0 }, { name: 'max', value: 0 }] },
      ];
    }
    if (method === 'POST' && path === '/customformat') {
      const created = { ...structuredClone(body), id: ++next };
      db.formats.push(created);
      return structuredClone(created);
    }
    if (method === 'GET' && path === '/qualitydefinition') return structuredClone(db.definitions);
    if (method === 'PUT' && path.startsWith('/qualitydefinition/')) {
      const id = Number(path.split('/')[2]);
      db.definitions = db.definitions.map((d) => (d.id === id ? structuredClone(body) : d));
      return body;
    }
    throw new Error(`ruta no prevista ${method} ${path}`);
  };
  return { api, db };
}

const base = { name: PROFILE, upgradeAllowed: false, cutoff: 3, items: [], formatItems: [], minFormatScore: 0, language: { id: -1, name: 'Any' } };

test('the base profile keeps only WEB and Bluray in 1080p, with upgrades off, and exists once', async () => {
  const { api, db } = fakeServarr();
  const first = await findOrCreateBase(api);
  assert.equal(first.created, true);
  const allowed = first.profile.items.filter((i) => i.allowed).map((i) => i.quality.name);
  assert.deepEqual(allowed, ['WEB 1080p', 'Bluray-1080p']);
  assert.equal(first.profile.upgradeAllowed, false);
  const again = await findOrCreateBase(api);
  assert.equal(again.created, false);
  assert.equal(db.profiles.length, 1);
  assert.deepEqual(shapeProfile({ ...first.profile, cutoff: 999 }).cutoff, first.profile.items.find((i) => i.quality.name === 'WEB 1080p').quality.id);
});

test('the Latino profile is created demanding the format at 1000 and a minimum of 1000', async () => {
  const { api, db } = fakeServarr({ profiles: [base] });
  assert.equal(await ensureLatino('radarr', api), 'created');
  const latino = db.profiles.find((p) => p.name === LATINO_PROFILE);
  assert.equal(latino.minFormatScore, LATINO_MIN_SCORE);
  const format = db.formats.find((f) => f.name === LATINO_FORMAT);
  assert.equal(latino.formatItems.find((fi) => fi.format === format.id).score, LATINO_MIN_SCORE);
  assert.equal(await ensureLatino('radarr', api), 'already');
});

test('a Latino profile with a low minimum is raised to 1000, and a higher one is never lowered', async () => {
  const format = { name: LATINO_FORMAT, specifications: [] };
  const low = fakeServarr({ profiles: [base, { ...base, name: LATINO_PROFILE, minFormatScore: 0, formatItems: [] }], formats: [format] });
  assert.equal(await ensureLatino('radarr', low.api), 'fixed');
  assert.equal(low.db.profiles.find((p) => p.name === LATINO_PROFILE).minFormatScore, 1000);
  const fid = low.db.formats[0].id;
  const high = fakeServarr({ profiles: [base, { ...base, name: LATINO_PROFILE, minFormatScore: 2500, formatItems: [{ format: 50, name: LATINO_FORMAT, score: 500 }] }], formats: [format] });
  assert.equal(await ensureLatino('radarr', high.api), 'fixed');
  assert.ok(high.db.profiles.find((p) => p.name === LATINO_PROFILE).minFormatScore >= 2500);
  void fid;
  // Never a PUT that sets a lower minimum, whatever the starting point.
  for (const start of [0, 999, 1000, 1500, 9000]) {
    const t = fakeServarr({ profiles: [base, { ...base, name: LATINO_PROFILE, minFormatScore: start, formatItems: [] }], formats: [format] });
    await ensureLatino('radarr', t.api);
    assert.ok(t.db.profiles.find((p) => p.name === LATINO_PROFILE).minFormatScore >= Math.max(start, 1000), `desde ${start}`);
  }
});

test('the movie cap is a format scored far below the minimum, and capping never lowers the minimum', async () => {
  const { api, db } = fakeServarr({ profiles: [{ ...base, minFormatScore: 1200 }] });
  await capMovies(api, db.profiles[0]);
  const cap = db.formats.find((f) => f.name === 'Mas de 15 GB');
  assert.ok(cap);
  assert.equal(db.profiles[0].formatItems.find((fi) => fi.format === cap.id).score, -10000);
  assert.equal(db.profiles[0].minFormatScore, 1200);
  const size = cap.specifications[0].fields.find((f) => f.name === 'min');
  assert.equal(size.value, 15);
  // Again: still one format, still one entry.
  await capMovies(api, db.profiles[0]);
  assert.equal(db.formats.filter((f) => f.name === 'Mas de 15 GB').length, 1);
  assert.equal(db.profiles[0].formatItems.filter((fi) => fi.format === cap.id).length, 1);
});

test('the episode cap is 4 GB per 45 minutes, in the sizes Sonarr uses per minute, and only for the sized qualities', async () => {
  assert.equal(EPISODE_MAX_GB, 4);
  assert.equal(perMinute(4), 91);
  const { api, db } = fakeServarr({ kind: 'sonarr' });
  await capEpisodes(api);
  const sized = db.definitions.filter((d) => d.maxSize === 91);
  assert.equal(sized.length, 4);
  assert.ok(sized.every((d) => d.preferredSize <= 90));
  assert.equal(db.definitions.find((d) => d.quality.name === 'HDTV-720p').maxSize, 400);
});

test('no 4K profile is created: the app would offer it as soon as it exists', async () => {
  const { api, db } = fakeServarr({ profiles: [base] });
  await ensureLatino('radarr', api);
  assert.ok(!db.profiles.some((p) => /4K/i.test(p.name)));
});
