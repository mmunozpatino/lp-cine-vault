import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, test } from 'node:test';
import { collectWanted, runWantedOnce } from '../../backend/bot/agent/wanted.js';
import worker from '../../backend/bot/worker/src/index.js';
import { MAX_ITEMS } from '../../backend/bot/worker/src/wanted.js';

const movie = (id, title, extra = {}) => ({ id, title, year: 2026, monitored: true, hasFile: false, isAvailable: true, ...extra });
const show = (id, title, files, total, extra = {}) => ({ id, title, year: 2005, monitored: true, statistics: { episodeFileCount: files, episodeCount: total }, ...extra });

describe('agent wanted list', () => {
  const collect = (over = {}) => collectWanted({ movies: [], movieQueue: [], series: [], seriesQueue: [], ...over });

  test('a movie waiting for its release shows the first known date', () => {
    const [item] = collect({
      movies: [movie(257, 'Wildwood', { isAvailable: false, digitalRelease: '2026-12-08T00:00:00Z', physicalRelease: '2027-01-01T00:00:00Z' })],
    });
    assert.deepEqual(item, { kind: 'movie', id: 257, files: 0, title: 'Wildwood', year: 2026, state: 'waiting', release: '2026-12-08' });
  });

  test('downloading, stalled and searching come from the queue', () => {
    const items = collect({
      movies: [movie(1, 'A'), movie(2, 'B'), movie(3, 'C')],
      movieQueue: [
        { movieId: 1, status: 'downloading', trackedDownloadStatus: 'ok' },
        { movieId: 2, status: 'warning', trackedDownloadStatus: 'warning', errorMessage: 'The download is stalled with no connections' },
      ],
    });
    assert.deepEqual(items.map((i) => i.state), ['downloading', 'stalled', 'searching']);
  });

  test('imported, unmonitored and complete items stay out', () => {
    const items = collect({
      movies: [movie(1, 'Imported', { monitored: false }), movie(2, 'Done', { hasFile: true })],
      series: [show(1, 'Friends', 236, 238, { monitored: false }), show(2, 'The Office', 6, 6)],
    });
    assert.deepEqual(items, []);
  });

  test('a monitored series with missing episodes is listed', () => {
    const [item] = collect({ series: [show(9, 'Severance', 9, 19)], seriesQueue: [{ seriesId: 9, status: 'downloading' }] });
    assert.equal(item.kind, 'series');
    assert.equal(item.state, 'downloading');
  });

  test('nothing internal leaves the PC', () => {
    const [item] = collect({ movies: [movie(1, 'A', { path: 'F:\\Movies\\_inbox\\A', tmdbId: 5 })] });
    assert.deepEqual(Object.keys(item).sort(), ['files', 'id', 'kind', 'release', 'state', 'title', 'year']);
  });

  function deps(sonarr = async () => ({ records: [] })) {
    const uploads = [];
    return {
      uploads,
      radarr: async (_, path) => (path === '/movie' ? [movie(1, 'A')] : { records: [] }),
      sonarr: async (method, path) => {
        const data = await sonarr(method, path);
        return path === '/series' ? [] : data;
      },
      mailbox: async (_, __, body) => uploads.push(body),
      state: {},
    };
  }

  test('uploads once until something changes', async () => {
    const d = deps();
    await runWantedOnce(d);
    await runWantedOnce(d);
    assert.equal(d.uploads.length, 1);
  });

  test('if Sonarr is down, nothing is uploaded', async () => {
    const d = deps(async () => {
      throw new Error('ECONNREFUSED');
    });
    await assert.rejects(runWantedOnce(d));
    assert.equal(d.uploads.length, 0);
  });
});

describe('worker commands and /pending', () => {
  const USER = 111;
  let env;
  let sent;

  function fakeD1() {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync(new URL('../../backend/bot/worker/schema.sql', import.meta.url), 'utf8'));
    return {
      prepare(sql) {
        let args = [];
        const stmt = {
          bind: (...a) => ((args = a), stmt),
          first: async () => db.prepare(sql).get(...args) ?? null,
          all: async () => ({ results: db.prepare(sql).all(...args) }),
          run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
        };
        return stmt;
      },
    };
  }

  beforeEach(() => {
    sent = [];
    env = { DB: fakeD1(), TELEGRAM_TOKEN: 'tok', TMDB_KEY: 'key', WEBHOOK_SECRET: 'hook', MAILBOX_KEY: 'box', ALLOWED_USER_IDS: String(USER) };
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://api.telegram.org/')) {
        sent.push({ method: url.split('/').pop(), body: JSON.parse(init.body) });
        return Response.json({ ok: true, result: {} });
      }
      return Response.json({ results: [] });
    };
  });

  const hook = (text, from = USER) =>
    worker.fetch(
      new Request('https://x.test/telegram/webhook', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'hook' },
        body: JSON.stringify({ message: { text, from: { id: from }, chat: { id: from, type: 'private' } } }),
      }),
      env,
    );
  const put = (path, body, key = 'box') =>
    worker.fetch(new Request(`https://x.test${path}`, { method: 'PUT', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) }), env);
  const reportStatus = () =>
    put('/api/status', {
      services: { jellyfin: true, seerr: true, radarr: true, sonarr: true, prowlarr: true, bazarr: true, qbittorrent: true },
      downloads: { radarr: 0, sonarr: 0 },
      warnings: { radarr: 0, sonarr: 0, prowlarr: 0 },
      freeGb: { D: 1, F: 1 },
    });
  const item = (over = {}) => ({ kind: 'movie', title: 'Wildwood', year: 2026, state: 'waiting', release: '2026-12-08', ...over });

  test('commands work in English, and the old Spanish ones are unknown', async () => {
    await hook('/help');
    assert.match(sent[0].body.text, /\/movie nombre/);
    for (const command of ['/movie', '/series', '/pending', '/status', '/services']) {
      assert.ok(sent[0].body.text.includes(command), command);
    }
    for (const old of ['/peli x', '/serie x', '/pendientes', '/estado', '/servicios', '/ayuda']) {
      sent = [];
      await hook(old);
      assert.match(sent[0].body.text, /No conozco/, old);
    }
  });

  test('/pending lists Wildwood with its date, in order', async () => {
    await reportStatus();
    await put('/api/wanted', { items: [item(), item({ title: 'Bad Apples', state: 'downloading', release: null })] });
    await hook('/pending');
    const { text } = sent[0].body;
    assert.match(text, /En Radarr y Sonarr:/);
    assert.match(text, /⏳ Wildwood \(2026\): esperando el lanzamiento \(08\/12\/2026\)/);
    assert.ok(text.indexOf('Bad Apples') < text.indexOf('Wildwood'));
  });

  test('/pending says when the list may be old, and when nothing is pending', async () => {
    await hook('/pending');
    assert.match(sent[0].body.text, /No hay nada pendiente/);
    await put('/api/wanted', { items: [item()] });
    sent = [];
    await hook('/pending');
    assert.match(sent[0].body.text, /último dato, la PC parece apagada/);
  });

  test('the wanted list needs the key and valid data', async () => {
    assert.equal((await put('/api/wanted', { items: [] }, 'wrong')).status, 401);
    for (const bad of [
      { items: 'x' },
      { items: [item({ state: 'other' })] },
      { items: [item({ title: 'x'.repeat(201) })] },
      { items: [item({ release: 'mañana' })] },
      { items: Array.from({ length: MAX_ITEMS + 1 }, () => item()) },
    ]) {
      assert.equal((await put('/api/wanted', bad)).status, 400);
    }
  });

  test('extra fields are never stored', async () => {
    await reportStatus();
    await put('/api/wanted', { items: [item({ path: 'F:\\Movies\\secreto' })] });
    await hook('/pending');
    assert.doesNotMatch(sent[0].body.text, /secreto/);
  });
});

test('a torrent paused from /pause shows as paused, not stalled', () => {
  const [item] = collectWanted({
    movies: [movie(1, 'True Lies')],
    movieQueue: [{ movieId: 1, status: 'paused', trackedDownloadStatus: 'ok' }],
    series: [],
    seriesQueue: [],
  });
  assert.equal(item.state, 'paused');
});
