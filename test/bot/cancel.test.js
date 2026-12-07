import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, test } from 'node:test';
import { guardCancel, runCancelOnce } from '../../backend/bot/agent/cancel.js';
import { CANCEL_TTL_MS } from '../../backend/bot/worker/src/cancel.js';
import worker from '../../backend/bot/worker/src/index.js';

const notFound = () => Object.assign(new Error('404'), { status: 404 });

// A fake Radarr or Sonarr that records every write.
function fakeApi(items, records = []) {
  const writes = [];
  const api = async (method, path, body) => {
    if (method === 'GET' && path.startsWith('/queue')) return { records };
    if (method === 'GET') {
      const id = Number(path.split('/').pop());
      if (!Object.hasOwn(items, id)) throw notFound();
      return items[id];
    }
    writes.push({ method, path, body });
    return null;
  };
  return { api, writes };
}

function setup({ radarr = fakeApi({}), sonarr = fakeApi({}), commands = [], up = true, state = { watch: [], seriesWatch: [] } } = {}) {
  const results = [];
  const deps = {
    radarr: radarr.api,
    sonarr: sonarr.api,
    state,
    saveState: () => {},
    isUp: async () => up,
    mailbox: async (method, path, body) => {
      if (method === 'GET') return { commands };
      results.push({ path, body });
      return { ok: true };
    },
  };
  return { deps, results, radarr, sonarr, state };
}

const command = (kind, targetId, title) => ({ id: 1, kind, targetId, title });

describe('agent cancel', () => {
  test('a downloading movie loses its torrent and leaves Radarr, keeping any file', async () => {
    const radarr = fakeApi({ 5: { id: 5, title: 'A', hasFile: false } }, [
      { id: 90, movieId: 5, downloadId: 'x' },
      { id: 91, movieId: 6, downloadId: 'other' },
    ]);
    const { deps, results, state } = setup({ radarr, commands: [command('movie', 5, 'A')], state: { watch: [{ movieId: 5 }, { movieId: 6 }] } });
    await runCancelOnce(deps);
    assert.deepEqual(radarr.writes.map((w) => `${w.method} ${w.path}`), [
      'DELETE /queue/90?removeFromClient=true&blocklist=false',
      'DELETE /movie/5?deleteFiles=false&addImportExclusion=false',
    ]);
    assert.deepEqual(results[0].body, { ok: true, action: 'removed', torrents: 1, files: 0 });
    assert.deepEqual(state.watch, [{ movieId: 6 }]);
  });

  test('a movie that finished in the meantime is left alone', async () => {
    const radarr = fakeApi({ 5: { id: 5, title: 'A', hasFile: true } }, [{ id: 90, movieId: 5, downloadId: 'x' }]);
    const { deps, results } = setup({ radarr, commands: [command('movie', 5, 'A')] });
    await runCancelOnce(deps);
    assert.deepEqual(radarr.writes, []);
    assert.deepEqual(results[0].body, { ok: false, reason: 'has_file' });
  });

  test('a series with episodes on disk stays in Sonarr, unmonitored', async () => {
    const series = { id: 7, title: 'The Office', monitored: true, statistics: { episodeFileCount: 180 }, seasons: [{ seasonNumber: 1, monitored: true }] };
    const sonarr = fakeApi({ 7: series }, [{ id: 40, seriesId: 7, downloadId: 'pack' }]);
    const { deps, results, state } = setup({ sonarr, commands: [command('series', 7, 'The Office')], state: { watch: [], seriesWatch: [{ seriesId: 7 }] } });
    await runCancelOnce(deps);
    assert.equal(sonarr.writes[0].path, '/series/7?moveFiles=false');
    assert.equal(sonarr.writes[0].body.monitored, false);
    assert.equal(sonarr.writes[0].body.seasons[0].monitored, false);
    assert.equal(sonarr.writes[1].path, '/queue/40?removeFromClient=true&blocklist=false');
    assert.equal(sonarr.writes.length, 2);
    assert.ok(!sonarr.writes.some((w) => w.path.startsWith('/series/') && w.method === 'DELETE'));
    assert.deepEqual(results[0].body, { ok: true, action: 'unmonitored', torrents: 1, files: 180 });
    assert.deepEqual(state.seriesWatch, []);
  });

  test('unknown episode counts count as files on disk', async () => {
    const sonarr = fakeApi({ 7: { id: 7, title: 'S', seasons: [] } });
    const { deps, results } = setup({ sonarr, commands: [command('series', 7, 'S')] });
    await runCancelOnce(deps);
    assert.equal(results[0].body.action, 'unmonitored');
    assert.ok(!sonarr.writes.some((w) => w.method === 'DELETE'));
  });

  test('a series with nothing on disk leaves Sonarr, and a season pack is removed once', async () => {
    const sonarr = fakeApi({ 7: { id: 7, title: 'S', statistics: { episodeFileCount: 0 } } }, [
      { id: 40, seriesId: 7, downloadId: 'pack' },
      { id: 41, seriesId: 7, downloadId: 'pack' },
      { id: 42, seriesId: 7, downloadId: 'other' },
    ]);
    const { deps, results } = setup({ sonarr, commands: [command('series', 7, 'S')] });
    await runCancelOnce(deps);
    assert.deepEqual(sonarr.writes.map((w) => w.path), [
      '/queue/40?removeFromClient=true&blocklist=false',
      '/queue/42?removeFromClient=true&blocklist=false',
      '/series/7?deleteFiles=false&addImportListExclusion=false',
    ]);
    assert.equal(results[0].body.torrents, 2);
  });

  test('nothing changes if the title no longer matches or qBittorrent is closed', async () => {
    const changed = setup({ radarr: fakeApi({ 5: { id: 5, title: 'Other', hasFile: false } }), commands: [command('movie', 5, 'A')] });
    await runCancelOnce(changed.deps);
    assert.deepEqual(changed.radarr.writes, []);
    assert.equal(changed.results[0].body.reason, 'changed');

    const closed = setup({ radarr: fakeApi({ 5: { id: 5, title: 'A', hasFile: false } }), commands: [command('movie', 5, 'A')], up: false });
    await runCancelOnce(closed.deps);
    assert.deepEqual(closed.radarr.writes, []);
    assert.equal(closed.results[0].body.reason, 'qbittorrent_down');
  });

  test('already gone is fine, and errors only report a fixed word', async () => {
    const missing = setup({ commands: [command('movie', 5, 'A')] });
    await runCancelOnce(missing.deps);
    assert.equal(missing.results[0].body.action, 'gone');

    const broken = setup({ commands: [command('movie', 5, 'A')] });
    broken.deps.radarr = async () => {
      throw new Error('secret detail F:\\Movies');
    };
    await runCancelOnce(broken.deps);
    assert.deepEqual(broken.results[0].body, { ok: false, reason: 'down' });
  });

  test('the guard refuses anything that could delete files', () => {
    const call = guardCancel(async () => null);
    for (const [method, path] of [
      ['DELETE', '/movie/5?deleteFiles=true&addImportExclusion=false'],
      ['DELETE', '/movie/5'],
      ['DELETE', '/series/5?deleteFiles=true&addImportListExclusion=false'],
      ['DELETE', '/moviefile/5'],
      ['DELETE', '/episodefile/5'],
      ['PUT', '/series/5?moveFiles=true'],
      ['POST', '/command'],
    ]) {
      assert.throws(() => call(method, path), /Blocked/, `${method} ${path}`);
    }
  });
});

describe('worker /cancel', () => {
  const USER = 111;
  let env;
  let sent;
  let db;

  function fakeD1() {
    db = new DatabaseSync(':memory:');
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
      sent.push({ method: String(input).split('/').pop(), body: JSON.parse(init.body) });
      return Response.json({ ok: true, result: {} });
    };
  });

  const update = (payload) =>
    worker.fetch(
      new Request('https://x.test/telegram/webhook', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'hook' },
        body: JSON.stringify(payload),
      }),
      env,
    );
  const hook = (text, from = USER) => update({ message: { text, from: { id: from }, chat: { id: from, type: 'private' } } });
  const tap = (data, from = USER) => update({ callback_query: { id: 'q', data, from: { id: from }, message: { message_id: 1, chat: { id: from } } } });
  const api = (method, path, body, key = 'box') =>
    worker.fetch(new Request(`https://x.test${path}`, { method, headers: { authorization: `Bearer ${key}` }, body: body ? JSON.stringify(body) : undefined }), env);
  const reportStatus = () =>
    api('PUT', '/api/status', {
      services: { jellyfin: true, seerr: true, radarr: true, sonarr: true, prowlarr: true, bazarr: true, qbittorrent: true },
      downloads: { radarr: 0, sonarr: 0 },
      warnings: { radarr: 0, sonarr: 0, prowlarr: 0 },
      freeGb: { D: 1, F: 1 },
    });
  const wanted = (over = {}) => ({ kind: 'movie', id: 257, files: 0, title: 'Wildwood', year: 2026, state: 'waiting', release: null, ...over });
  const messages = () => sent.filter((s) => s.method === 'sendMessage').map((s) => s.body.text);
  const commands = async () => (await (await api('GET', '/api/cancel-commands')).json()).commands;

  test('choosing shows a question; only the second button queues the removal', async () => {
    await reportStatus();
    await api('PUT', '/api/wanted', { items: [wanted()] });
    await hook('/cancel');
    const buttons = sent[0].body.reply_markup.inline_keyboard.flat();
    assert.equal(buttons[0].callback_data, 'cx:m:257');
    assert.match(buttons[0].text, /Wildwood \(2026\)/);

    await tap('cx:m:257');
    assert.deepEqual(await commands(), []);
    assert.ok(messages().some((m) => /¿Cancelar Wildwood \(2026\)\?/.test(m) && /biblioteca no se toca/.test(m)));

    await tap('cx:m:257:yes');
    assert.deepEqual(await commands(), [{ id: 1, kind: 'movie', targetId: 257, title: 'Wildwood' }]);
    await tap('cx:m:257:yes');
    assert.equal((await commands()).length, 1);
  });

  test('a series with episodes says they are kept', async () => {
    await reportStatus();
    await api('PUT', '/api/wanted', { items: [wanted({ kind: 'series', id: 7, title: 'The Office', year: 2005, files: 180 })] });
    await tap('cx:s:7');
    assert.ok(messages().some((m) => /Los 180 episodios/.test(m) && /no se borran/.test(m)));
  });

  test('the result reaches the user once and the item leaves the list', async () => {
    await reportStatus();
    await api('PUT', '/api/wanted', { items: [wanted()] });
    await tap('cx:m:257:yes');
    sent = [];
    await api('POST', '/api/cancel-commands/1/result', { ok: true, action: 'removed', torrents: 1, files: 0 });
    await api('POST', '/api/cancel-commands/1/result', { ok: true, action: 'removed', torrents: 1, files: 0 });
    assert.equal(messages().length, 1);
    assert.match(messages()[0], /saqué de Radarr y borré lo que había bajado/);
    sent = [];
    await hook('/cancel');
    assert.match(messages()[0], /No hay nada para cancelar/);
  });

  test('failures keep it listed, and unknown reasons stay generic', async () => {
    await reportStatus();
    await api('PUT', '/api/wanted', { items: [wanted()] });
    await tap('cx:m:257:yes');
    sent = [];
    await api('POST', '/api/cancel-commands/1/result', { ok: false, reason: 'qbittorrent_down' });
    assert.match(messages()[0], /qBittorrent está apagado/);
    await tap('cx:m:257:yes');
    sent = [];
    await api('POST', '/api/cancel-commands/2/result', { ok: false, reason: '<b>algo</b>' });
    assert.doesNotMatch(messages()[0], /algo/);
  });

  test('an old command expires instead of running when the PC comes back', async () => {
    await reportStatus();
    await api('PUT', '/api/wanted', { items: [wanted()] });
    await tap('cx:m:257:yes');
    db.prepare('UPDATE cancel_commands SET created_at = ?').run(new Date(Date.now() - CANCEL_TTL_MS - 1000).toISOString());
    assert.deepEqual(await commands(), []);
  });

  test('a request still in the mailbox is cancelled with the PC off', async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO requests (tmdb_id, title, year, chat_id, status, created_at, updated_at) VALUES (1, 'Dune', 2021, ?, 'pending', ?, ?)").run(USER, now, now);
    await hook('/cancel');
    assert.match(sent[0].body.text, /PC parece apagada/);
    assert.equal(sent[0].body.reply_markup.inline_keyboard[0][0].callback_data, 'cx:rm:1');
    await tap('cx:rm:1');
    assert.equal(db.prepare('SELECT status FROM requests').get().status, 'pending');
    await tap('cx:rm:1:yes');
    assert.equal(db.prepare('SELECT status FROM requests').get().status, 'cancelled');
    assert.deepEqual((await (await api('GET', '/api/pending')).json()).requests, []);
  });

  test('if the PC had already started adding it, the user finds out', async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO requests (tmdb_id, title, year, chat_id, status, created_at, updated_at) VALUES (1, 'Dune', 2021, ?, 'cancelled', ?, ?)").run(USER, now, now);
    await api('POST', '/api/requests/1/result', { status: 'added', text: '✅ Agregada' });
    assert.match(messages()[0], /Dune llegó a agregarse antes de cancelar/);
    assert.doesNotMatch(messages()[0], /✅ Agregada/);
  });

  test('LP Media Center cancels a waiting movie or series once, and the user is told', async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO requests (tmdb_id, title, year, chat_id, status, created_at, updated_at) VALUES (1, 'Dune', 2021, ?, 'pending', ?, ?)").run(USER, now, now);
    db.prepare("INSERT INTO series_requests (tmdb_id, tvdb_id, title, year, seasons, chat_id, status, created_at, updated_at) VALUES (1, 9, 'The Office', 2005, 'all', ?, 'pending', ?, ?)").run(USER, now, now);
    assert.deepEqual(await (await api('POST', '/api/requests/1/cancel')).json(), { ok: true, cancelled: true });
    assert.deepEqual(await (await api('POST', '/api/series/requests/1/cancel')).json(), { ok: true, cancelled: true });
    assert.deepEqual(messages(), ['🗑 Cancelé Dune (2021) desde LP Media Center.', '🗑 Cancelé The Office (2005) desde LP Media Center.']);
    assert.deepEqual((await (await api('GET', '/api/pending')).json()).requests, []);
    assert.deepEqual((await (await api('GET', '/api/series/pending')).json()).requests, []);
    assert.deepEqual(await (await api('POST', '/api/requests/1/cancel')).json(), { ok: true, cancelled: false, status: 'cancelled' });
    assert.equal(messages().length, 2);
  });

  test('LP Media Center lists what is waiting without counting as the PC being alive', async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO requests (tmdb_id, title, year, chat_id, status, created_at, updated_at) VALUES (7, 'Dune', 2021, ?, 'pending', ?, ?)").run(USER, now, now);
    db.prepare("INSERT INTO requests (tmdb_id, title, year, chat_id, status, created_at, updated_at) VALUES (8, 'Vieja', 1999, ?, 'added', ?, ?)").run(USER, now, now);
    db.prepare("INSERT INTO series_requests (tmdb_id, tvdb_id, title, year, seasons, chat_id, status, created_at, updated_at) VALUES (3, 9, 'The Office', 2005, '1', ?, 'pending', ?, ?)").run(USER, now, now);
    const res = await api('GET', '/api/waiting');
    assert.deepEqual(await res.json(), {
      movies: [{ id: 1, tmdbId: 7, title: 'Dune', year: 2021 }],
      series: [{ id: 1, tmdbId: 3, tvdbId: 9, title: 'The Office', year: 2005, seasons: '1' }],
    });
    assert.deepEqual(db.prepare("SELECT key FROM meta WHERE key IN ('agent_seen', 'series_agent_seen')").all(), []);
    assert.equal((await api('GET', '/api/waiting', null, 'wrong')).status, 401);
    assert.equal(sent.length, 0);
  });

  test('LP Media Center cannot cancel what the PC already took, a missing id, or without the key', async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO requests (tmdb_id, title, year, chat_id, status, created_at, updated_at) VALUES (1, 'Dune', 2021, ?, 'added', ?, ?)").run(USER, now, now);
    assert.deepEqual(await (await api('POST', '/api/requests/1/cancel')).json(), { ok: true, cancelled: false, status: 'added' });
    assert.equal(db.prepare('SELECT status FROM requests').get().status, 'added');
    assert.equal((await api('POST', '/api/requests/2/cancel')).status, 404);
    assert.equal((await api('POST', '/api/series/requests/2/cancel')).status, 404);
    assert.equal((await api('POST', '/api/requests/1/cancel', null, 'wrong')).status, 401);
    assert.equal((await api('GET', '/api/requests/1/cancel')).status, 404);
    assert.equal(sent.length, 0);
  });

  test('with the PC off nothing is queued; strangers and bad buttons get nothing', async () => {
    await api('PUT', '/api/wanted', { items: [wanted()] });
    await tap('cx:m:257:yes');
    assert.ok(messages().some((m) => /parece apagada/.test(m)));
    assert.deepEqual(await commands(), []);
    await reportStatus();
    sent = [];
    await tap('cx:m:257:yes', 222);
    await hook('/cancel', 222);
    assert.equal(sent.length, 0);
    await tap('cx:m:999:yes');
    await tap('cx:m:abc:yes');
    assert.deepEqual(await commands(), []);
  });

  test('the mailbox key is required', async () => {
    assert.equal((await api('GET', '/api/cancel-commands', null, 'wrong')).status, 401);
    assert.equal((await api('POST', '/api/cancel-commands/1/result', { ok: true }, 'wrong')).status, 401);
    assert.equal((await api('POST', '/api/cancel-commands/1/result', { ok: 'x' })).status, 400);
  });
});
