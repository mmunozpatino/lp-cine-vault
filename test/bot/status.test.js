import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, test } from 'node:test';
import { collectStatus, createStatusPass } from '../../backend/bot/agent/status.js';
import worker from '../../backend/bot/worker/src/index.js';
import { MAX_SNAPSHOT_BYTES, STALE_AFTER_MS, parseSnapshot } from '../../backend/bot/worker/src/status.js';

const KEYS = { Radarr: 'radarr-secret', Sonarr: 'sonarr-secret', Prowlarr: 'prowlarr-secret' };

const QUEUE = {
  'http://127.0.0.1:7878/api/v3/queue?pageSize=500': {
    records: [
      { status: 'downloading', title: 'Secret.Movie.2021', outputPath: 'D:\\Media\\Descargas\\x', downloadId: 'A' },
      { status: 'completed', title: 'Done', downloadId: 'B' },
      { status: 'failed', title: 'Failed', downloadId: 'C' },
    ],
  },
  // A season pack shows up once per episode.
  'http://127.0.0.1:8989/api/v3/queue?pageSize=500': {
    records: [
      { status: 'downloading', downloadId: 'S' },
      { status: 'downloading', downloadId: 'S' },
      { status: 'queued', downloadId: 'T' },
    ],
  },
};
const HEALTH = {
  'http://127.0.0.1:7878/api/v3/health': [
    { type: 'warning', message: 'Cannot reach 192.168.77.20 at F:\\Movies' },
    { type: 'notice', message: 'just a notice' },
  ],
  'http://127.0.0.1:8989/api/v3/health': [],
  'http://127.0.0.1:9696/api/v1/health': [{ type: 'error', message: 'indexer failing' }, { type: 'warning' }],
};
const PROBES = {
  'http://127.0.0.1:8096/health': 200,
  'http://127.0.0.1:7878/ping': 200,
  'http://127.0.0.1:8989/ping': 200,
  'http://127.0.0.1:9696/ping': 200,
  'http://127.0.0.1:5055/api/v1/status': 200,
  'http://127.0.0.1:6767/': 200,
  'http://127.0.0.1:8080/api/v2/app/version': 403,
};

function agentDeps({ overrides = {}, down = [], missingKeys = [], missingDrives = [] } = {}) {
  const requests = [];
  return {
    requests,
    timeoutMs: 20,
    fetch: async (url, init) => {
      requests.push({ url, init });
      const override = overrides[url];
      if (override) return override(init);
      if (down.some((port) => url.includes(`:${port}/`))) throw new Error('ECONNREFUSED 127.0.0.1');
      if (url in PROBES) return new Response('some body', { status: PROBES[url] });
      const data = QUEUE[url] ?? HEALTH[url];
      if (data) return Response.json(data);
      throw new Error(`unexpected fetch ${url}`);
    },
    readFile: async (path) => {
      const program = Object.keys(KEYS).find((p) => path === `C:\\ProgramData\\${p}\\config.xml`);
      if (!program || missingKeys.includes(program)) throw new Error(`ENOENT ${path}`);
      return `<Config><ApiKey>${KEYS[program]}</ApiKey></Config>`;
    },
    statfs: async (path) => {
      if (missingDrives.some((d) => path === `${d}:\\`)) throw new Error('ENOENT');
      return { bavail: 3, bsize: 1024 ** 3 };
    },
  };
}

const ALL_UP = {
  services: {
    jellyfin: true,
    seerr: true,
    radarr: true,
    sonarr: true,
    prowlarr: true,
    bazarr: true,
    qbittorrent: true,
  },
  downloads: { radarr: 1, sonarr: 2 },
  warnings: { radarr: 1, sonarr: 0, prowlarr: 2 },
  freeGb: { D: 3, F: 3 },
};

describe('agent snapshot', () => {
  test('collects states, active downloads, warnings and free space', async () => {
    assert.deepEqual(await collectStatus(agentDeps()), ALL_UP);
  });

  test('only ever talks to localhost and never follows redirects', async () => {
    const deps = agentDeps();
    await collectStatus(deps);
    assert.ok(deps.requests.length > 0);
    for (const { url, init } of deps.requests) {
      assert.equal(new URL(url).hostname, '127.0.0.1');
      assert.equal(init.redirect, 'manual');
      assert.ok(init.signal);
    }
  });

  test('sends each key only to its own program, and never to qBittorrent', async () => {
    const deps = agentDeps();
    await collectStatus(deps);
    for (const { url, init } of deps.requests) {
      const key = init.headers?.['X-Api-Key'];
      if (url.includes(':7878/api')) assert.equal(key, KEYS.Radarr);
      else if (url.includes(':8989/api')) assert.equal(key, KEYS.Sonarr);
      else if (url.includes(':9696/api')) assert.equal(key, KEYS.Prowlarr);
      else assert.equal(key, undefined);
    }
  });

  test('never carries keys, IPs, paths, titles or error text', async () => {
    const text = JSON.stringify(await collectStatus(agentDeps()));
    for (const secret of [...Object.values(KEYS), '192.168', '127.0.0.1', 'Secret.Movie', 'Media', 'Movies', 'indexer']) {
      assert.ok(!text.includes(secret), secret);
    }
  });

  test('qBittorrent counts as up on 403 and down on other errors', async () => {
    const url = 'http://127.0.0.1:8080/api/v2/app/version';
    const status = async (code) =>
      (await collectStatus(agentDeps({ overrides: { [url]: () => new Response(null, { status: code }) } }))).services
        .qbittorrent;
    assert.equal(await status(403), true);
    assert.equal(await status(200), true);
    assert.equal(await status(500), false);
  });

  test('Bazarr counts as up when it asks for a login', async () => {
    const url = 'http://127.0.0.1:6767/';
    const snapshot = await collectStatus(agentDeps({ overrides: { [url]: () => new Response(null, { status: 302 }) } }));
    assert.equal(snapshot.services.bazarr, true);
  });

  test('a redirect or error does not count as up for the others', async () => {
    const url = 'http://127.0.0.1:8096/health';
    for (const code of [302, 503]) {
      const snapshot = await collectStatus(agentDeps({ overrides: { [url]: () => new Response(null, { status: code }) } }));
      assert.equal(snapshot.services.jellyfin, false);
    }
  });

  test('one service down does not affect the others', async () => {
    const snapshot = await collectStatus(agentDeps({ down: [7878] }));
    assert.equal(snapshot.services.radarr, false);
    assert.equal(snapshot.downloads.radarr, null);
    assert.equal(snapshot.warnings.radarr, null);
    assert.equal(snapshot.services.sonarr, true);
    assert.equal(snapshot.downloads.sonarr, 2);
    assert.equal(snapshot.warnings.prowlarr, 2);
  });

  test('a service that hangs times out and reports as down', async () => {
    const url = 'http://127.0.0.1:8096/health';
    const hang = (init) =>
      new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('timeout'))));
    // AbortSignal.timeout does not keep Node alive: on Linux, with nothing else pending, the test would end before the timeout.
    const keepAlive = setInterval(() => {}, 1000);
    let snapshot;
    try {
      snapshot = await collectStatus(agentDeps({ overrides: { [url]: hang } }));
    } finally {
      clearInterval(keepAlive);
    }
    assert.equal(snapshot.services.jellyfin, false);
    assert.equal(snapshot.services.radarr, true);
  });

  test('an unreadable key makes its values unknown without any API call', async () => {
    const deps = agentDeps({ missingKeys: ['Sonarr'] });
    const snapshot = await collectStatus(deps);
    assert.equal(snapshot.downloads.sonarr, null);
    assert.equal(snapshot.warnings.sonarr, null);
    assert.equal(snapshot.services.sonarr, true);
    assert.equal(snapshot.downloads.radarr, 1);
    assert.ok(!deps.requests.some((r) => r.url.includes(':8989/api')));
  });

  test('a rejected key or an odd response is unknown, not zero', async () => {
    const snapshot = await collectStatus(
      agentDeps({
        overrides: {
          'http://127.0.0.1:7878/api/v3/health': () => new Response('{}', { status: 401 }),
          'http://127.0.0.1:7878/api/v3/queue?pageSize=500': () => Response.json({ nope: true }),
          'http://127.0.0.1:9696/api/v1/health': () => new Response('<html>'),
        },
      }),
    );
    assert.equal(snapshot.warnings.radarr, null);
    assert.equal(snapshot.downloads.radarr, null);
    assert.equal(snapshot.warnings.prowlarr, null);
  });

  test('a missing drive is unknown and the other is still reported', async () => {
    const snapshot = await collectStatus(agentDeps({ missingDrives: ['F'] }));
    assert.deepEqual(snapshot.freeGb, { D: 3, F: null });
  });

  test('everything down still produces an acceptable snapshot', async () => {
    const snapshot = await collectStatus({
      fetch: async () => {
        throw new Error('down');
      },
      readFile: async () => {
        throw new Error('nope');
      },
      statfs: async () => {
        throw new Error('nope');
      },
    });
    assert.ok(Object.values(snapshot.services).every((up) => up === false));
    assert.ok(parseSnapshot(snapshot));
  });

  test('the upload goes to the mailbox and its failure never rejects', async () => {
    const uploads = [];
    const logs = [];
    let fail = true;
    const pass = createStatusPass({
      ...agentDeps(),
      log: (line) => logs.push(line),
      mailbox: async (method, path, body) => {
        if (fail) throw new Error('PUT /api/status -> 500');
        uploads.push({ method, path, body });
      },
    });
    await pass();
    await pass();
    assert.equal(logs.length, 1, 'a repeated error is logged once');
    fail = false;
    await pass();
    assert.deepEqual(uploads, [{ method: 'PUT', path: '/api/status', body: ALL_UP }]);
    assert.match(logs[1], /se recuperó/);
  });
});

function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../backend/bot/worker/schema.sql', import.meta.url), 'utf8'));
  return {
    raw: db,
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

describe('worker status', () => {
  const USER = 111;
  let env;
  let sent;

  beforeEach(() => {
    sent = [];
    env = {
      DB: fakeD1(),
      TELEGRAM_TOKEN: 'tok',
      TMDB_KEY: 'key',
      WEBHOOK_SECRET: 'hook',
      MAILBOX_KEY: 'box',
      ALLOWED_USER_IDS: String(USER),
    };
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://api.telegram.org/')) {
        sent.push({ method: url.split('/').pop(), body: JSON.parse(init.body) });
        return Response.json({ ok: true, result: {} });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
  });

  const put = (body, key = 'box') =>
    worker.fetch(
      new Request('https://x.test/api/status', {
        method: 'PUT',
        headers: { authorization: `Bearer ${key}` },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      env,
    );

  const say = (text, from = USER, type = 'private') =>
    worker.fetch(
      new Request('https://x.test/telegram/webhook', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'hook' },
        body: JSON.stringify({ message: { text, from: { id: from }, chat: { id: from, type } } }),
      }),
      env,
    );

  const age = (ms) =>
    env.DB.raw
      .prepare('UPDATE status_snapshot SET received_at = ?')
      .run(new Date(Date.now() - ms).toISOString());

  const rows = () => env.DB.raw.prepare('SELECT * FROM status_snapshot').all();

  const reply = async (text = '/status') => {
    await say(text);
    assert.equal(sent.length, 1);
    return sent[0].body.text;
  };

  test('rejects uploads without the key', async () => {
    assert.equal((await put(ALL_UP, 'wrong')).status, 401);
    assert.equal(rows().length, 0);
  });

  test('keeps only the latest snapshot', async () => {
    assert.equal((await put(ALL_UP)).status, 200);
    const next = { ...ALL_UP, downloads: { radarr: 9, sonarr: 8 } };
    assert.equal((await put(next)).status, 200);
    assert.equal(rows().length, 1);
    assert.deepEqual(JSON.parse(rows()[0].data).downloads, { radarr: 9, sonarr: 8 });
  });

  test('rejects anything that could carry text or unexpected data', async () => {
    const bad = [
      'not json',
      'null',
      '[]',
      {},
      { ...ALL_UP, extra: 1 },
      { ...ALL_UP, services: { ...ALL_UP.services, radarr: 'http://192.168.77.20' } },
      { ...ALL_UP, services: { ...ALL_UP.services, extra: true } },
      { ...ALL_UP, services: { jellyfin: true, plex: true } },
      { ...ALL_UP, downloads: { radarr: 'Secret.Movie', sonarr: 0 } },
      { ...ALL_UP, downloads: { radarr: -1, sonarr: 0 } },
      { ...ALL_UP, downloads: { radarr: 1.5, sonarr: 0 } },
      { ...ALL_UP, warnings: { radarr: 1e9, sonarr: 0, prowlarr: 0 } },
      { ...ALL_UP, freeGb: { D: 1, 'C:': 1 } },
      { ...ALL_UP, freeGb: { d: 1 } },
      { ...ALL_UP, freeGb: Object.fromEntries('ABCDEFGHI'.split('').map((l) => [l, 1])) },
      { ...ALL_UP, freeGb: ['1', '2'] },
    ];
    for (const body of bad) assert.equal((await put(body)).status, 400, JSON.stringify(body));
    assert.equal(rows().length, 0);
  });

  test('rejects oversized bodies, even without a usable length header', async () => {
    const big = JSON.stringify({ ...ALL_UP, padding: 'x'.repeat(MAX_SNAPSHOT_BYTES) });
    assert.equal((await put(big)).status, 413);
    const stream = new Request('https://x.test/api/status', {
      method: 'PUT',
      headers: { authorization: 'Bearer box' },
      duplex: 'half',
      body: new Blob([big]).stream(),
    });
    assert.equal(stream.headers.get('content-length'), null);
    assert.equal((await worker.fetch(stream, env)).status, 413);
    assert.equal(rows().length, 0);
  });

  test('a real snapshot fits the size limit', () => {
    assert.ok(JSON.stringify(ALL_UP).length < MAX_SNAPSHOT_BYTES / 2);
  });

  test('says so when no snapshot ever arrived', async () => {
    assert.match(await reply(), /Todavía no recibí/);
  });

  test('shows a fresh snapshot as current', async () => {
    await put({ ...ALL_UP, services: { ...ALL_UP.services, sonarr: false } });
    const text = await reply();
    assert.match(text, /✅ Jellyfin/);
    assert.match(text, /❌ Sonarr/);
    assert.match(text, /Descargas: Radarr 1, Sonarr 2/);
    assert.match(text, /Avisos: Radarr 1, Sonarr 0, Prowlarr 2/);
    assert.match(text, /Libre: D: 3 GB, F: 3 GB/);
    assert.match(text, /Actualizado hace \d+ s/);
    assert.doesNotMatch(text, /apagada|conocido/);
  });

  test('labels unknown values instead of showing zero', async () => {
    await put({
      ...ALL_UP,
      downloads: { radarr: null, sonarr: 0 },
      warnings: { radarr: 0, sonarr: null, prowlarr: 0 },
      freeGb: { D: 3, F: null },
    });
    const text = await reply();
    assert.match(text, /Descargas: Radarr sin datos, Sonarr 0/);
    assert.match(text, /Sonarr sin datos/);
    assert.match(text, /F: sin datos/);
  });

  test('just inside the limit is still current', async () => {
    await put(ALL_UP);
    age(STALE_AFTER_MS - 10 * 1000);
    assert.match(await reply(), /Actualizado hace 2 min/);
  });

  test('never presents an old snapshot as current', async () => {
    await put(ALL_UP);
    age(2 * 60 * 60 * 1000 + 5 * 60 * 1000);
    const text = await reply();
    assert.match(text, /parece apagada o el programa se detuvo/);
    assert.match(text, /Último contacto: hace 2 h 5 min/);
    assert.match(text, /Último estado conocido/);
    assert.match(text, /Jellyfin: andaba/);
    assert.doesNotMatch(text, /✅|❌|Actualizado/);
  });

  test('a stale snapshot says which services were already down', async () => {
    await put({ ...ALL_UP, services: { ...ALL_UP.services, bazarr: false } });
    age(STALE_AFTER_MS + 1000);
    assert.match(await reply(), /Bazarr: no andaba/);
  });

  test('a new upload makes the status current again', async () => {
    await put(ALL_UP);
    age(60 * 60 * 1000);
    await put(ALL_UP);
    assert.doesNotMatch(await reply(), /apagada/);
  });

  test('old contact shows days', async () => {
    await put(ALL_UP);
    age(3 * 24 * 60 * 60 * 1000);
    assert.match(await reply(), /hace 3 días/);
  });

  test('the message fits one screen', async () => {
    await put(ALL_UP);
    age(STALE_AFTER_MS * 2);
    const text = await reply();
    assert.ok(text.split('\n').length <= 18);
    assert.ok(text.length < 600);
  });

  test('accepts the command with the bot name', async () => {
    assert.match(await reply('/status@example_bot'), /Todavía no recibí/);
  });

  test('only allowlisted users in private chats can ask', async () => {
    await put(ALL_UP);
    await say('/status', 222);
    await say('/status', USER, 'group');
    assert.equal(sent.length, 0);
  });

  test('the help mentions the command', async () => {
    assert.match(await reply('/help'), /\/status/);
  });

  test('what the agent collects is accepted by the Worker, field by field', async () => {
    const snapshot = await collectStatus(agentDeps());
    assert.deepEqual(parseSnapshot(snapshot), snapshot);
    assert.equal((await put(snapshot)).status, 200);
  });
});
