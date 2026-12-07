import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, test } from 'node:test';
import { createQbit, runDownloadsOnce } from '../../backend/bot/agent/downloads.js';
import worker from '../../backend/bot/worker/src/index.js';

const torrent = (hash, state, progress = 0.5) => ({ hash, state, progress });

function setup({ paused = true, pendingAck = true, torrents = [], pausedHashes, noKey = false, fail } = {}) {
  const calls = [];
  const reports = [];
  const state = pausedHashes ? { pausedHashes } : {};
  const qbit = async (method, path, form) => {
    calls.push({ method, path, form });
    if (fail) throw fail;
    return path === '/torrents/info' ? torrents : null;
  };
  const deps = {
    state,
    saveState: () => {},
    getQbit: () => (noKey ? null : qbit),
    mailbox: async (method, path, body) => {
      if (method === 'GET') return { paused, pendingAck };
      reports.push(body);
      return { ok: true };
    },
  };
  return { deps, calls, reports, state };
}

describe('agent pause and resume', () => {
  test('stops only what is downloading, and remembers it', async () => {
    const { deps, calls, reports, state } = setup({
      torrents: [torrent('a', 'downloading'), torrent('b', 'stalledDL'), torrent('c', 'stoppedDL'), torrent('d', 'uploading', 1), torrent('e', 'error')],
    });
    await runDownloadsOnce(deps);
    assert.deepEqual(calls.at(-1), { method: 'POST', path: '/torrents/stop', form: { hashes: 'a|b' } });
    assert.deepEqual(state.pausedHashes, ['a', 'b']);
    assert.deepEqual(reports, [{ paused: true, ok: true, count: 2 }]);
  });

  test('a torrent added during the pause is stopped too, without another message', async () => {
    const { deps, calls, reports, state } = setup({ pendingAck: false, pausedHashes: ['a'], torrents: [torrent('a', 'stoppedDL'), torrent('new', 'metaDL', 0)] });
    await runDownloadsOnce(deps);
    assert.equal(calls.at(-1).form.hashes, 'new');
    assert.deepEqual(state.pausedHashes, ['a', 'new']);
    assert.deepEqual(reports, []);
  });

  test('resumes only what it paused', async () => {
    const { deps, calls, reports, state } = setup({ paused: false, pausedHashes: ['a', 'b'] });
    await runDownloadsOnce(deps);
    assert.deepEqual(calls, [{ method: 'POST', path: '/torrents/start', form: { hashes: 'a|b' } }]);
    assert.deepEqual(state.pausedHashes, []);
    assert.deepEqual(reports, [{ paused: false, ok: true, count: 2 }]);
  });

  test('with nothing to do it leaves qBittorrent alone', async () => {
    const { deps, calls } = setup({ paused: false, pendingAck: false });
    await runDownloadsOnce(deps);
    assert.deepEqual(calls, []);
  });

  test('without a key it says so, and running normally does not need one', async () => {
    const missing = setup({ noKey: true });
    await runDownloadsOnce(missing.deps);
    assert.deepEqual(missing.reports, [{ paused: true, ok: false, reason: 'no_key' }]);
    const idle = setup({ noKey: true, paused: false, pendingAck: false });
    await runDownloadsOnce(idle.deps);
    assert.deepEqual(idle.reports, []);
  });

  test('a failure keeps the list, and only a fixed reason is reported', async () => {
    const { deps, reports, state } = setup({
      paused: false,
      pausedHashes: ['a'],
      fail: Object.assign(new Error('secret detail F:\\Movies'), { reason: 'down' }),
    });
    await assert.rejects(runDownloadsOnce(deps));
    assert.deepEqual(state.pausedHashes, ['a']);
    assert.deepEqual(reports, [{ paused: false, ok: false, reason: 'down' }]);
  });

  test('the API client sends the key to localhost and maps errors', async () => {
    assert.equal(createQbit(() => undefined), null);
    let seen;
    const ok = createQbit(() => 'k', async (url, init) => {
      seen = { url, init };
      return new Response('[]');
    });
    assert.deepEqual(await ok('GET', '/torrents/info'), []);
    assert.equal(seen.url, 'http://127.0.0.1:8080/api/v2/torrents/info');
    assert.equal(seen.init.headers.authorization, 'Bearer k');
    const rejected = createQbit(() => 'k', async () => new Response('', { status: 403 }));
    await assert.rejects(rejected('GET', '/x'), (err) => err.reason === 'no_key' && !err.message.includes('k '));
    const down = createQbit(() => 'k', async () => {
      throw new Error('ECONNREFUSED');
    });
    await assert.rejects(down('GET', '/x'), (err) => err.reason === 'down');
  });
});

describe('worker /pause and /resume', () => {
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
      sent.push({ method: String(input).split('/').pop(), body: JSON.parse(init.body) });
      return Response.json({ ok: true, result: {} });
    };
  });

  const hook = (text, from = USER, type = 'private') =>
    worker.fetch(
      new Request('https://x.test/telegram/webhook', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'hook' },
        body: JSON.stringify({ message: { text, from: { id: from }, chat: { id: from, type } } }),
      }),
      env,
    );
  const api = (method, path, body, key = 'box') =>
    worker.fetch(new Request(`https://x.test${path}`, { method, headers: { authorization: `Bearer ${key}` }, body: body ? JSON.stringify(body) : undefined }), env);
  const reportStatus = () =>
    api('PUT', '/api/status', {
      services: { jellyfin: true, seerr: true, radarr: true, sonarr: true, prowlarr: true, bazarr: true, qbittorrent: true },
      downloads: { radarr: 0, sonarr: 0 },
      warnings: { radarr: 0, sonarr: 0, prowlarr: 0 },
      freeGb: { D: 1, F: 1 },
    });
  const wanted = async () => (await api('GET', '/api/downloads')).json();

  test('pause and resume reach the agent, and the result reaches the user once', async () => {
    await reportStatus();
    await hook('/pause');
    assert.deepEqual(await wanted(), { paused: true, pendingAck: true });
    sent = [];
    await api('POST', '/api/downloads/result', { paused: true, ok: true, count: 2 });
    assert.match(sent[0].body.text, /Descargas en pausa: 2/);
    assert.deepEqual(await wanted(), { paused: true, pendingAck: false });

    sent = [];
    await hook('/status');
    assert.match(sent[0].body.text, /⏸ Descargas en pausa/);

    await hook('/resume');
    assert.deepEqual(await wanted(), { paused: false, pendingAck: true });
    sent = [];
    await api('POST', '/api/downloads/result', { paused: false, ok: true, count: 1 });
    assert.match(sent[0].body.text, /Reanudé 1 descarga\./);
  });

  test('an answer about an older request is ignored', async () => {
    await reportStatus();
    await hook('/pause');
    await hook('/resume');
    sent = [];
    await api('POST', '/api/downloads/result', { paused: true, ok: true, count: 1 });
    assert.equal(sent.length, 0);
    assert.equal((await wanted()).pendingAck, true);
  });

  test('a missing key gets a useful message, unknown reasons a generic one', async () => {
    await reportStatus();
    await hook('/pause');
    sent = [];
    await api('POST', '/api/downloads/result', { paused: true, ok: false, reason: 'no_key' });
    assert.match(sent[0].body.text, /set-qbit-key/);
    await hook('/pause');
    sent = [];
    await api('POST', '/api/downloads/result', { paused: true, ok: false, reason: '<b>algo</b>' });
    assert.doesNotMatch(sent[0].body.text, /algo/);
  });

  test('with the PC off nothing is recorded; strangers and groups get nothing', async () => {
    await hook('/pause');
    assert.match(sent[0].body.text, /parece apagada/);
    assert.deepEqual(await wanted(), { paused: false, pendingAck: false });
    await reportStatus();
    sent = [];
    await hook('/pause', 222);
    await hook('/pause', USER, 'group');
    assert.equal(sent.length, 0);
    assert.deepEqual(await wanted(), { paused: false, pendingAck: false });
  });

  test('the mailbox key is required', async () => {
    assert.equal((await api('GET', '/api/downloads', null, 'wrong')).status, 401);
    assert.equal((await api('POST', '/api/downloads/result', { paused: true, ok: true }, 'wrong')).status, 401);
    assert.equal((await api('POST', '/api/downloads/result', { ok: 'x' })).status, 400);
  });
});
