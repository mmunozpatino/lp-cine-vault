// Doubles for the bot's tests: a fake Telegram, TMDB, Radarr, Sonarr and qBittorrent behind a single fetch, a fake place
// for the API keys, and fake service controllers. Nothing here reaches the network or a real program; every token, key
// and id is made up. `node --test` runs this file too (it is inside test/): it holds no tests and passes.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const TOKEN = `123456789:${'T'.repeat(35)}`;
export const OTHER_TOKEN = `987654321:${'U'.repeat(35)}`;
export const TMDB_KEY = 'tmdbkey0123456789abcdef0123456789';
export const PERSON = 7_000_001;
export const STRANGER = 7_000_002;

/** Makes a temporary folder, and a function that removes it. */
export function tempDir(prefix = 'cv-bot-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Makes any real fetch a failure, so a test that forgets a double never touches the network. */
export function blockRealNetwork() {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    throw new Error(`real network blocked in tests: ${new URL(String(url)).host}`);
  };
  return () => {
    globalThis.fetch = original;
  };
}

export const abortError = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });

const DUNE = { id: 438631, title: 'Duna', release_date: '2021-09-15', overview: 'Una historia', poster_path: null };
const DARK = {
  id: 70523,
  name: 'Dark',
  first_air_date: '2017-12-01',
  overview: 'Un pueblo',
  poster_path: null,
  external_ids: { tvdb_id: 334824 },
  seasons: [
    { season_number: 1, episode_count: 10 },
    { season_number: 2, episode_count: 8 },
  ],
};

const json = (data, status = 200) => Response.json(data, { status });

export function createWorld({ token = TOKEN, tmdbKey = TMDB_KEY } = {}) {
  const calls = { telegram: [], tmdb: [], radarr: [], sonarr: [], other: [], wrongToken: [] };
  let updateId = 1000;
  let updates = [];
  let wake = [];
  const world = {
    token,
    tmdbKey,
    calls,
    /** 'ok' | '409' | 'webhook-409' | '401' | 'offline': what getUpdates answers. */
    telegramMode: 'ok',
    /** What getWebhookInfo says (empty: no webhook). */
    webhookUrl: '',
    /** Telegram says the token is wrong for everything. */
    rejectToken: false,
    tmdbStatus: 200,
    concurrentPolls: 0,
    maxConcurrentPolls: 0,
    totalPolls: 0,
    radarrDown: false,
    radarrPort: 7878,
    sonarrDown: false,
    /** Messages the bot sent, as { method, body }. */
    sent: () => calls.telegram.filter((c) => !['getUpdates', 'getMe', 'getWebhookInfo', 'setMyCommands'].includes(c.method)),
    pushUpdate(update) {
      updates.push({ update_id: ++updateId, ...update });
      const waiting = wake;
      wake = [];
      for (const resolve of waiting) resolve();
    },
    say: (text, from = PERSON, name = 'Persona') => ({ message: { message_id: 1, text, from: { id: from, first_name: name }, chat: { id: from, type: 'private' } } }),
    press: (data, from = PERSON) => ({ callback_query: { id: 'q1', data, from: { id: from, first_name: 'Persona' }, message: { message_id: 9, chat: { id: from, type: 'private' } } } }),
    async waitFor(predicate, { timeoutMs = 4000, everyMs = 10 } = {}) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const value = await predicate();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, everyMs));
      }
      throw new Error('waitFor: timed out');
    },
  };

  async function telegram(method, body, signal) {
    calls.telegram.push({ method, body });
    if (world.rejectToken) return json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
    if (method === 'getMe') return json({ ok: true, result: { id: 123456789, is_bot: true, username: 'example_bot' } });
    if (method === 'getWebhookInfo') return json({ ok: true, result: { url: world.webhookUrl } });
    if (method !== 'getUpdates') return json({ ok: true, result: {} });
    world.totalPolls += 1;
    if (world.telegramMode === 'offline') throw new TypeError('fetch failed');
    if (world.telegramMode === '409') return json({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }, 409);
    if (world.telegramMode === 'webhook-409') {
      return json({ ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active" }, 409);
    }
    if (world.telegramMode === '401') return json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
    world.concurrentPolls += 1;
    world.maxConcurrentPolls = Math.max(world.maxConcurrentPolls, world.concurrentPolls);
    try {
      // Confirmed updates (below the offset) are gone, as in Telegram.
      updates = updates.filter((update) => update.update_id >= (body?.offset ?? 0));
      if (!updates.length && body?.timeout) {
        // A long poll: it waits for an update, and ends only when aborted.
        await new Promise((resolve, reject) => {
          wake.push(resolve);
          if (signal?.aborted) reject(abortError());
          signal?.addEventListener('abort', () => reject(abortError()), { once: true });
        });
        updates = updates.filter((update) => update.update_id >= (body?.offset ?? 0));
      }
      return json({ ok: true, result: updates });
    } finally {
      world.concurrentPolls -= 1;
    }
  }

  function tmdbCall(url, init) {
    const key = url.searchParams.get('api_key') ?? String(init?.headers?.authorization ?? '').replace('Bearer ', '');
    calls.tmdb.push({ path: url.pathname, authorized: key === world.tmdbKey });
    if (world.tmdbStatus !== 200) return json({ status_message: 'x' }, world.tmdbStatus);
    if (key !== world.tmdbKey) return json({ status_message: 'Invalid API key' }, 401);
    const path = url.pathname.replace('/3', '');
    if (path === '/configuration') return json({ images: {} });
    if (path === '/search/movie') return json({ results: [DUNE] });
    if (path === '/movie/438631') return json(DUNE);
    if (path === '/search/tv') return json({ results: [DARK] });
    if (path === '/tv/70523') return json(DARK);
    return json({ results: [] });
  }

  function arrCall(kind, url, init) {
    const path = url.pathname.replace('/api/v3', '') + url.search;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls[kind].push({ method, path, body });
    if (kind === 'radarr' && world.radarrDown) throw new TypeError('fetch failed');
    if (kind === 'sonarr' && world.sonarrDown) throw new TypeError('fetch failed');
    if (path.startsWith('/queue')) return json({ records: [] });
    if (path === '/tag') return method === 'GET' ? json([]) : json({ id: 1, label: body?.label });
    if (kind === 'radarr') {
      if (path.startsWith('/movie/lookup/tmdb')) return json({ title: 'Duna', year: 2021, tmdbId: 438631, titleSlug: 'duna-438631', images: [] });
      if (method === 'GET' && path.startsWith('/movie?tmdbId=')) return json([]);
      if (method === 'POST' && path === '/movie') return json({ id: 501, ...body });
      if (method === 'GET' && path === '/movie') return json([]);
      if (path === '/movie/501') return json({ id: 501, hasFile: false });
      if (path === '/qualityprofile') return json([{ id: 7, name: '1080 and up' }, { id: 8, name: '1080 Latino' }]);
    } else {
      if (path.startsWith('/series/lookup')) {
        return json([{ tvdbId: 334824, title: 'Dark', year: 2017, titleSlug: 'dark', images: [], seriesType: 'standard', seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }] }]);
      }
      if (path === '/qualityprofile') return json([{ id: 3, name: '1080 and up' }, { id: 4, name: '1080 Latino' }]);
      if (method === 'GET' && path.startsWith('/series?tvdbId=')) return json([]);
      if (method === 'POST' && path === '/series') return json({ id: 77, ...body });
      if (method === 'GET' && path === '/series') return json([]);
      if (path === '/series/77') return json({ id: 77, monitored: true, statistics: { episodeFileCount: 0, episodeCount: 10 } });
      if (path.startsWith('/episode')) return json([]);
    }
    return json([]);
  }

  world.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (init.signal?.aborted) throw abortError();
    if (url.host === 'api.telegram.org') {
      const [, bot, method] = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname) ?? [];
      if (bot !== world.token) {
        calls.wrongToken.push(method);
        return json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
      }
      return telegram(method, init.body ? JSON.parse(init.body) : {}, init.signal);
    }
    if (url.host === 'api.themoviedb.org') return tmdbCall(url, init);
    if (url.host === `127.0.0.1:${world.radarrPort}`) return arrCall('radarr', url, init);
    if (url.host === '127.0.0.1:8989') return arrCall('sonarr', url, init);
    // Jellyfin, Seerr, Prowlarr, Bazarr and qBittorrent: up (qBittorrent answers 403 without a login, which means up).
    if (url.hostname === '127.0.0.1') {
      calls.other.push({ host: url.host, path: url.pathname });
      return url.port === '8080' ? new Response('', { status: 403 }) : json([]);
    }
    throw new Error(`unexpected fetch to ${url.host}`);
  };

  // The API keys of Radarr and Sonarr are read from files this double answers.
  world.readText = (file) => {
    if (/config\.xml$/i.test(file)) return '<Config><ApiKey>arrkey-for-tests-0000</ApiKey></Config>';
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };

  // Service controllers that never touch a real program.
  const controllerCalls = [];
  world.controllerCalls = controllerCalls;
  world.controllers = Object.fromEntries(
    ['jellyfin', 'seerr', 'radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent'].map((name) => [
      name,
      {
        isUp: async () => true,
        stop: async () => controllerCalls.push([name, 'stop']),
        start: async () => controllerCalls.push([name, 'start']),
      },
    ]),
  );
  world.tailscaleExec = async () => {
    throw new Error('tailscale is not installed here');
  };
  world.statfs = async () => ({ bavail: 100_000_000, bsize: 4096 });
  return world;
}

/** The dependencies that put a runtime fully on the doubles of a world. */
export function runtimeDeps(world, overrides = {}) {
  return {
    fetchImpl: world.fetch,
    readText: world.readText,
    controllers: world.controllers,
    tailscaleExec: world.tailscaleExec,
    interfaces: {},
    statusDeps: { statfs: world.statfs },
    sharedConfig: () => ({}),
    // Short waits that end at once when the run is stopped.
    timing: { pollMs: 60, serviceMs: 40, stopWaitMs: 2000, requestTimeoutMs: 2000 },
    ...overrides,
  };
}
