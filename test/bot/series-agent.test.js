import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_RELEASE_AFTER_MS, runOnce } from '../../backend/bot/agent/core.js';
import {
  LATINO_SERIES_PROFILE_NAME,
  SERIES_PROFILE_NAME,
  SERIES_ROOT_FOLDER,
  createSeriesPass,
  guardSonarr,
  librarySnapshot,
  runSeriesOnce,
} from '../../backend/bot/agent/series.js';

const NOW = Date.parse('2026-11-05T12:00:00Z');
const PAST = '2020-01-01T00:00:00Z';
const FUTURE = '2030-01-01T00:00:00Z';
const OLD_PATH = 'F:\\Series\\Twin Peaks (1990) Season 1-3 S01-S03 (1080p BluRay x265 HEVC 10bit AAC 7.1 Silence)';

const request = (seasons, extra = {}) => ({ id: 1, tmdb_id: 1920, tvdb_id: 70533, title: 'Twin Peaks', year: 1990, seasons, ...extra });

const episode = (id, seasonNumber, hasFile, airDateUtc = PAST) => ({ id, seasonNumber, hasFile, airDateUtc, monitored: false });

function importedSeries(seasons = [0, 1, 2]) {
  return {
    id: 50,
    title: 'Twin Peaks',
    tvdbId: 70533,
    path: OLD_PATH,
    qualityProfileId: 3,
    monitored: false,
    monitorNewItems: 'all',
    seasonFolder: true,
    seasons: seasons.map((seasonNumber) => ({ seasonNumber, monitored: false })),
  };
}

const LOOKUP = {
  title: 'Twin Peaks',
  year: 1990,
  tvdbId: 70533,
  titleSlug: 'twin-peaks',
  images: [],
  seriesType: 'standard',
  path: 'C:\\should-not-be-sent',
  seasons: [0, 1, 2, 3].map((seasonNumber) => ({ seasonNumber, monitored: true })),
};

function setup({ pending = [request('1')], series = [], episodes = [], lookup = [LOOKUP], profiles, sonarrDown = false, postError = null } = {}) {
  const calls = { sonarr: [], mailbox: [] };
  let clock = NOW;
  const library = [...series];
  const queue = [];
  const state = { watch: [], librarySignature: null };
  const eps = { list: episodes };
  const deps = {
    state,
    now: () => clock,
    saveState: () => {},
    mailbox: async (method, path, body) => {
      calls.mailbox.push({ method, path, body });
      if (path === '/api/series/pending') return { requests: pending.splice(0) };
      return { ok: true };
    },
    sonarr: async (method, path, body) => {
      calls.sonarr.push({ method, path, body });
      if (sonarrDown) throw new Error('ECONNREFUSED');
      if (method === 'GET' && path.startsWith('/series?tvdbId=')) {
        return library.filter((s) => s.tvdbId === Number(path.split('=')[1]));
      }
      if (method === 'GET' && path === '/series') return library;
      if (method === 'GET' && path.startsWith('/series/lookup')) return lookup;
      if (method === 'GET' && path === '/qualityprofile') {
        return profiles ?? [{ id: 1, name: 'Any' }, { id: 42, name: SERIES_PROFILE_NAME }];
      }
      if (method === 'GET' && path.startsWith('/episode?seriesId=')) return eps.list;
      if (method === 'GET' && path.startsWith('/queue')) return { records: queue };
      const one = path.match(/^\/series\/(\d+)(\?.*)?$/);
      if (method === 'GET' && one) {
        const found = library.find((s) => s.id === Number(one[1]));
        if (!found) throw Object.assign(new Error('gone'), { status: 404 });
        return found;
      }
      if (method === 'POST' && path === '/series') {
        if (postError) throw postError;
        const added = { ...body, id: 90 };
        library.push(added);
        return added;
      }
      if (method === 'PUT' && one) {
        library[library.findIndex((s) => s.id === Number(one[1]))] = body;
        return body;
      }
      if (method === 'POST' && path === '/command') return { id: 1 };
      throw new Error(`unexpected sonarr call ${method} ${path}`);
    },
  };
  return { deps, calls, library, queue, eps, state, advance: (ms) => (clock += ms) };
}

const writes = (calls) => calls.sonarr.filter((c) => c.method !== 'GET');
const puts = (calls) => calls.sonarr.filter((c) => c.method === 'PUT');
const commands = (calls) => calls.sonarr.filter((c) => c.path === '/command').map((c) => c.body);
const results = (calls) => calls.mailbox.filter((c) => c.path.endsWith('/result'));
const notices = (calls) => calls.mailbox.filter((c) => c.path.endsWith('/notify')).map((c) => c.body.text);

// Nothing the agent sent may be a rename, organize, move or file operation.
function assertNoLibraryWrites(calls) {
  for (const call of writes(calls)) {
    assert.doesNotMatch(call.path, /rename|organize|episodefile|manualimport|editor/i);
    assert.doesNotMatch(String(call.body?.name ?? ''), /rename|move|organize/i);
    if (call.method === 'PUT') assert.match(call.path, /moveFiles=false$/);
  }
}

test('new series with one season monitors only that season and searches it', async () => {
  const { deps, calls, state } = setup({ pending: [request('2')] });
  await runSeriesOnce(deps);
  const [post] = writes(calls);
  assert.equal(post.path, '/series');
  assert.equal(post.body.rootFolderPath, SERIES_ROOT_FOLDER);
  assert.equal(post.body.qualityProfileId, 42);
  assert.equal(post.body.seasonFolder, true);
  assert.equal(post.body.monitored, true);
  assert.equal(post.body.monitorNewItems, 'none');
  assert.equal(post.body.path, undefined);
  assert.equal(post.body.addOptions.monitor, undefined);
  assert.equal(post.body.addOptions.searchForMissingEpisodes, true);
  assert.deepEqual(post.body.seasons.filter((s) => s.monitored).map((s) => s.seasonNumber), [2]);
  assert.equal(results(calls)[0].body.status, 'added');
  assert.deepEqual(state.seriesWatch[0].seasons, [2]);
  assert.equal(state.seriesWatch[0].pendingResult, undefined);
});

test('"Todas" on a new series monitors every season but specials', async () => {
  const { deps, calls } = setup({ pending: [request('all')] });
  await runSeriesOnce(deps);
  const [post] = writes(calls);
  assert.deepEqual(post.body.seasons.filter((s) => s.monitored).map((s) => s.seasonNumber), [1, 2, 3]);
  assert.equal(post.body.seasons.find((s) => s.seasonNumber === 0).monitored, false);
});

test('the quality profile is found by name, and a missing one fails without adding', async () => {
  const { deps, calls } = setup({ profiles: [{ id: 7, name: 'Other' }] });
  await runSeriesOnce(deps);
  assert.equal(writes(calls).length, 0);
  assert.equal(results(calls)[0].body.status, 'failed');
  assert.match(results(calls)[0].body.text, /1080 and up/);
});

test('a season Sonarr does not know fails without adding the series', async () => {
  const { deps, calls } = setup({ pending: [request('9')] });
  await runSeriesOnce(deps);
  assert.equal(writes(calls).length, 0);
  assert.equal(results(calls)[0].body.status, 'failed');
});

test('existing unmonitored series: same path, only that season, only missing episodes', async () => {
  const original = importedSeries();
  const { deps, calls } = setup({
    series: [original],
    pending: [request('1')],
    episodes: [episode(1, 1, true), episode(2, 1, false), episode(3, 1, false), episode(4, 2, false), episode(5, 0, false)],
  });
  await runSeriesOnce(deps);

  assert.equal(puts(calls).length, 1);
  const [put] = puts(calls);
  assert.equal(put.path, '/series/50?moveFiles=false');
  assert.equal(put.body.path, OLD_PATH);
  assert.equal(put.body.qualityProfileId, original.qualityProfileId);
  assert.equal(put.body.seasonFolder, true);
  assert.equal(put.body.monitored, true);
  assert.deepEqual(put.body.seasons.map((s) => [s.seasonNumber, s.monitored]), [[0, false], [1, true], [2, false]]);

  assert.deepEqual(commands(calls), [{ name: 'EpisodeSearch', episodeIds: [2, 3] }]);
  assertNoLibraryWrites(calls);
  assert.equal(results(calls)[0].body.status, 'added');
  assert.match(results(calls)[0].body.text, /2 episodios/);
});

test('monitoring an imported series does not arm automatic downloads of future seasons', async () => {
  const { deps, calls } = setup({ series: [importedSeries()], episodes: [episode(2, 1, false)] });
  await runSeriesOnce(deps);
  assert.equal(puts(calls)[0].body.monitorNewItems, 'none');
});

test('an existing season with no files gets a season search, so packs qualify', async () => {
  const { deps, calls } = setup({
    series: [importedSeries()],
    pending: [request('2')],
    episodes: [episode(1, 1, true), episode(4, 2, false), episode(5, 2, false)],
  });
  await runSeriesOnce(deps);
  assert.deepEqual(commands(calls), [{ name: 'SeasonSearch', seriesId: 50, seasonNumber: 2 }]);
  assertNoLibraryWrites(calls);
});

test('"Todas" on an existing series leaves complete seasons and specials as they are', async () => {
  const { deps, calls } = setup({
    series: [importedSeries()],
    pending: [request('all')],
    episodes: [episode(1, 1, true), episode(2, 2, true), episode(3, 2, false), episode(5, 0, false)],
  });
  await runSeriesOnce(deps);
  assert.deepEqual(puts(calls)[0].body.seasons.map((s) => s.monitored), [false, false, true]);
  assert.deepEqual(commands(calls), [{ name: 'EpisodeSearch', episodeIds: [3] }]);
});

test('existing series with everything present: "ya la tenés" and nothing changes', async () => {
  const original = importedSeries();
  const { deps, calls, library } = setup({
    series: [original],
    pending: [request('all')],
    episodes: [episode(1, 1, true), episode(2, 2, true), episode(5, 0, false)],
  });
  await runSeriesOnce(deps);
  assert.equal(writes(calls).length, 0);
  assert.equal(results(calls)[0].body.status, 'exists');
  assert.match(results(calls)[0].body.text, /Ya la tenés/);
  assert.equal(library[0].monitored, false);
  assert.equal(deps.state.seriesWatch.length, 0);
});

test('a season with no known episodes is never treated as complete', async () => {
  const { deps, calls } = setup({ series: [importedSeries()], episodes: [] });
  await runSeriesOnce(deps);
  assert.equal(writes(calls).length, 0);
  assert.equal(results(calls)[0].body.status, 'failed');
  assert.doesNotMatch(results(calls)[0].body.text, /Ya la tenés/);
});

test('only future episodes missing: monitored for later, nothing searched or watched', async () => {
  const { deps, calls } = setup({
    series: [importedSeries()],
    episodes: [episode(1, 1, true), episode(2, 1, false, FUTURE), episode(3, 1, false, null)],
  });
  await runSeriesOnce(deps);
  assert.equal(puts(calls).length, 1);
  assert.deepEqual(commands(calls), []);
  assert.equal(results(calls)[0].body.status, 'added');
  assert.equal(deps.state.seriesWatch.length, 0);
});

test('a season that is already monitored needs no PUT', async () => {
  const series = importedSeries();
  series.monitored = true;
  series.monitorNewItems = 'all';
  series.seasons[1].monitored = true;
  const { deps, calls } = setup({ series: [series], episodes: [episode(1, 1, true), episode(2, 1, false)] });
  await runSeriesOnce(deps);
  assert.equal(puts(calls).length, 0);
  assert.deepEqual(commands(calls), [{ name: 'EpisodeSearch', episodeIds: [2] }]);
});

test('the guard blocks rename, organize and path-moving calls', async () => {
  let reached = 0;
  const sonarr = guardSonarr(async () => {
    reached += 1;
  });
  await assert.rejects(sonarr('POST', '/command', { name: 'RenameFiles', seriesId: 1, files: [1] }));
  await assert.rejects(sonarr('POST', '/command', { name: 'RenameSeries', seriesIds: [1] }));
  await assert.rejects(sonarr('POST', '/command', { name: 'MoveSeries' }));
  await assert.rejects(sonarr('PUT', '/series/1?moveFiles=true', {}));
  await assert.rejects(sonarr('PUT', '/series/1', {}));
  await assert.rejects(sonarr('PUT', '/series/editor', {}));
  await assert.rejects(sonarr('GET', '/rename?seriesId=1'));
  await assert.rejects(sonarr('DELETE', '/series/1'));
  assert.equal(reached, 0);
  await sonarr('GET', '/series');
  await sonarr('PUT', '/series/1?moveFiles=false', {});
  await sonarr('POST', '/command', { name: 'EpisodeSearch', episodeIds: [1] });
  assert.equal(reached, 3);
});

test('a request without a TVDB id fails and never reaches Sonarr', async () => {
  const { deps, calls } = setup({ pending: [request('1', { tvdb_id: null })] });
  await runSeriesOnce(deps);
  assert.equal(calls.sonarr.filter((c) => c.path.includes('tvdb')).length, 0);
  assert.equal(writes(calls).length, 0);
  assert.equal(results(calls)[0].body.status, 'failed');
  assert.match(results(calls)[0].body.text, /no se puede pedir automáticamente/);
});

test('Sonarr down keeps the request pending', async () => {
  const { deps, calls } = setup({ sonarrDown: true });
  await assert.rejects(runSeriesOnce(deps));
  assert.equal(results(calls).length, 0);
  assert.equal(deps.state.seriesWatch.length, 0);
});

test('a 5xx on the add keeps the request pending; a 400 is final', async () => {
  const outage = setup({ postError: Object.assign(new Error('down'), { status: 503 }) });
  await assert.rejects(runSeriesOnce(outage.deps));
  assert.equal(results(outage.calls).length, 0);

  const rejected = setup({ postError: Object.assign(new Error('bad'), { status: 400, detail: 'path conflict' }) });
  await runSeriesOnce(rejected.deps);
  assert.equal(results(rejected.calls)[0].body.status, 'failed');
  assert.match(results(rejected.calls)[0].body.text, /path conflict/);
});

test('a failed series does not stop the next one', async () => {
  const { deps, calls } = setup({
    series: [importedSeries()],
    pending: [request('1', { id: 1, tvdb_id: 70533 }), request('1', { id: 2, tvdb_id: 111 })],
    episodes: [episode(1, 1, true)],
  });
  const sonarr = deps.sonarr;
  deps.sonarr = async (method, path, body) => {
    if (path.includes('tvdbId=70533')) throw Object.assign(new Error('boom'), { status: 500 });
    return sonarr(method, path, body);
  };
  await assert.rejects(runSeriesOnce(deps));
  assert.deepEqual(results(calls).map((r) => r.path), ['/api/series/requests/2/result']);
});

test('a lost report is resent without touching Sonarr again', async () => {
  const pending = [request('1')];
  const { deps, calls } = setup({ pending });
  const mailbox = deps.mailbox;
  let fail = true;
  deps.mailbox = async (method, path, body) => {
    if (path.endsWith('/result') && fail) {
      fail = false;
      throw new Error('offline');
    }
    return mailbox(method, path, body);
  };
  await assert.rejects(runSeriesOnce(deps));
  pending.push(request('1'));
  await runSeriesOnce(deps);
  assert.equal(calls.sonarr.filter((c) => c.method === 'POST' && c.path === '/series').length, 1);
  assert.equal(results(calls).length, 1);
  assert.equal(results(calls)[0].body.status, 'added');
  assert.equal(deps.state.seriesWatch[0].pendingResult, undefined);
});

test('reports downloading once, then ready, then stops watching', async () => {
  const { deps, calls, queue, eps, state } = setup();
  await runSeriesOnce(deps);
  // A new series has no episodes until Sonarr refreshes it: that is not ready.
  await runSeriesOnce(deps);
  assert.equal(notices(calls).length, 0);

  eps.list = [episode(1, 1, false), episode(2, 1, false), episode(9, 2, true)];
  queue.push({ seriesId: 90, seasonNumber: 1 });
  await runSeriesOnce(deps);
  await runSeriesOnce(deps);
  assert.equal(notices(calls).filter((t) => t.includes('Bajando')).length, 1);

  eps.list = [episode(1, 1, true), episode(2, 1, false), episode(9, 2, true)];
  queue.length = 0;
  await runSeriesOnce(deps);
  assert.ok(!notices(calls).some((t) => t.includes('lista')), 'one episode is still missing');

  eps.list = [episode(1, 1, true), episode(2, 1, true), episode(9, 2, true)];
  await runSeriesOnce(deps);
  assert.ok(notices(calls).some((t) => t.includes('ya está lista')));
  assert.equal(state.seriesWatch.length, 0);
});

test('ready with future episodes left says so', async () => {
  const { deps, calls, eps } = setup();
  await runSeriesOnce(deps);
  eps.list = [episode(1, 1, true), episode(2, 1, false, FUTURE)];
  await runSeriesOnce(deps);
  assert.ok(notices(calls).some((t) => t.includes('todo lo emitido')));
});

test('warns once when no release shows up, and keeps watching', async () => {
  const { deps, calls, advance, eps } = setup();
  await runSeriesOnce(deps);
  eps.list = [episode(1, 1, false)];
  await runSeriesOnce(deps);
  assert.equal(notices(calls).length, 0);
  advance(NO_RELEASE_AFTER_MS + 1);
  await runSeriesOnce(deps);
  await runSeriesOnce(deps);
  assert.equal(notices(calls).filter((t) => t.includes('Todavía no hay')).length, 1);
  assert.equal(deps.state.seriesWatch.length, 1);
});

test('a queue item from another season does not count as downloading', async () => {
  const { deps, calls, queue, eps } = setup();
  await runSeriesOnce(deps);
  eps.list = [episode(1, 1, false)];
  queue.push({ seriesId: 90, seasonNumber: 5 });
  await runSeriesOnce(deps);
  assert.equal(notices(calls).length, 0);
});

test('stops watching a series removed from Sonarr', async () => {
  const { deps, library } = setup();
  await runSeriesOnce(deps);
  library.length = 0;
  await runSeriesOnce(deps);
  assert.equal(deps.state.seriesWatch.length, 0);
});

test('a state file from before series does not break the pass', async () => {
  const { deps } = setup({ pending: [] });
  assert.equal(deps.state.seriesWatch, undefined);
  await runSeriesOnce(deps);
  assert.deepEqual(deps.state.seriesWatch, []);
});

test('the library snapshot uses totals, skips specials and uploads only on change', async () => {
  const series = {
    id: 1,
    tvdbId: 9,
    seasons: [
      { seasonNumber: 0, statistics: { episodeFileCount: 3, totalEpisodeCount: 3 } },
      { seasonNumber: 1, statistics: { episodeFileCount: 10, episodeCount: 10, totalEpisodeCount: 10 } },
      // Sonarr reports episodeCount = files on an unmonitored season.
      { seasonNumber: 2, statistics: { episodeFileCount: 3, episodeCount: 3, totalEpisodeCount: 12 } },
      { seasonNumber: 3, statistics: { episodeFileCount: 0, episodeCount: 0, totalEpisodeCount: 8 } },
    ],
  };
  assert.deepEqual(librarySnapshot([series]), [{ tvdbId: 9, full: [1], partial: [2] }]);

  const { deps, calls } = setup({ pending: [], series: [series] });
  await runSeriesOnce(deps);
  await runSeriesOnce(deps);
  const uploads = calls.mailbox.filter((c) => c.path === '/api/series/library');
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].body.series, [{ tvdbId: 9, full: [1], partial: [2] }]);
  // Movie ids and series ids stay in separate uploads.
  assert.equal(calls.mailbox.filter((c) => c.path === '/api/library').length, 0);
});

test('the series pass logs failures once and never throws', async () => {
  const lines = [];
  const { deps } = setup({ sonarrDown: true });
  const pass = createSeriesPass(deps, (l) => lines.push(l));
  await pass();
  await pass();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /series: error/);
});

test('movies unaffected: Sonarr down, the movie is still added', async () => {
  const series = setup({ sonarrDown: true });
  const radarrCalls = [];
  const movieMail = [];
  const deps = {
    ...series.deps,
    mailbox: async (method, path, body) => {
      if (path === '/api/pending') return { requests: [{ id: 7, tmdb_id: 438631, title: 'Duna', year: 2021 }] };
      movieMail.push({ path, body });
      return series.deps.mailbox(method, path, body);
    },
    radarr: async (method, path, body) => {
      radarrCalls.push({ method, path });
      if (method === 'GET' && path.startsWith('/movie?')) return [];
      if (method === 'GET' && path.startsWith('/movie/lookup')) return { title: 'Dune', tmdbId: 438631, images: [] };
      if (method === 'POST' && path === '/movie') return { ...body, id: 77 };
      if (method === 'GET' && path === '/movie') return [];
      if (method === 'GET' && path.startsWith('/queue')) return { records: [] };
      if (method === 'GET') return { id: 77, hasFile: false };
      throw new Error(`unexpected radarr call ${method} ${path}`);
    },
  };
  const pass = createSeriesPass(deps, () => {});
  await runOnce(deps);
  await pass();
  assert.ok(radarrCalls.some((c) => c.method === 'POST' && c.path === '/movie'));
  assert.deepEqual(movieMail.filter((m) => m.path.endsWith('/result')).map((m) => m.path), ['/api/requests/7/result']);
  assert.equal(results(series.calls).filter((r) => r.path.includes('/series/')).length, 0);
});

test('movies unaffected: Radarr down, series are still processed', async () => {
  const { deps, calls } = setup();
  const full = {
    ...deps,
    mailbox: async (method, path, body) => (path === '/api/pending' ? { requests: [] } : deps.mailbox(method, path, body)),
    radarr: async () => {
      throw new Error('ECONNREFUSED');
    },
  };
  await assert.rejects(runOnce(full));
  await createSeriesPass(full, () => {})();
  assert.equal(results(calls)[0].body.status, 'added');
});

test('an old mailbox without series endpoints only produces a log line', async () => {
  const lines = [];
  const { deps } = setup();
  const pass = createSeriesPass(
    {
      ...deps,
      mailbox: async () => {
        throw Object.assign(new Error('GET /api/series/pending -> 404'), { status: 404 });
      },
    },
    (l) => lines.push(l),
  );
  await pass();
  assert.equal(lines.length, 1);
});

function withTags(deps, calls, existing = []) {
  const sonarr = deps.sonarr;
  deps.sonarr = async (method, path, body) => {
    if (path === '/tag') {
      calls.sonarr.push({ method, path, body });
      return method === 'GET' ? existing : { id: 9, label: body.label };
    }
    return sonarr(method, path, body);
  };
}

test('a new series requested without subtitles gets the tag', async () => {
  const { deps, calls } = setup({ pending: [request('1', { subtitles: false })] });
  withTags(deps, calls);
  await runSeriesOnce(deps);
  assert.deepEqual(calls.sonarr.find((c) => c.method === 'POST' && c.path === '/series').body.tags, [9]);
});

test('an existing series gets the tag without changing its path', async () => {
  const series = importedSeries();
  const { deps, calls } = setup({ pending: [request('1', { subtitles: false })], series: [series], episodes: [episode(1, 1, false)] });
  withTags(deps, calls);
  await runSeriesOnce(deps);
  const put = calls.sonarr.find((c) => c.method === 'PUT');
  assert.deepEqual(put.body.tags, [9]);
  assert.equal(put.body.path, OLD_PATH);
  assert.match(put.path, /moveFiles=false$/);
});

test('asking for subtitles removes only the opt-out tag', async () => {
  const series = { ...importedSeries(), tags: [3, 9] };
  const { deps, calls } = setup({ pending: [request('1', { subtitles: true })], series: [series], episodes: [episode(1, 1, false)] });
  withTags(deps, calls, [{ id: 9, label: 'sin-subs' }, { id: 3, label: 'otra' }]);
  await runSeriesOnce(deps);
  assert.deepEqual(calls.sonarr.find((c) => c.method === 'PUT').body.tags, [3]);
});

test('a complete series changes nothing, even when asked for no subtitles', async () => {
  const { deps, calls } = setup({ pending: [request('1', { subtitles: false })], series: [importedSeries()], episodes: [episode(1, 1, true)] });
  withTags(deps, calls);
  await runSeriesOnce(deps);
  assert.equal(calls.sonarr.some((c) => c.method !== 'GET'), false);
});

test('a paused season is not announced as downloading or as having no version', async () => {
  const { deps, calls, queue, eps, state, advance } = setup();
  eps.list = [episode(1, 1, false)];
  state.seriesWatch = [{ requestId: 7, label: 'Twin Peaks, temporada 1', seriesId: 90, seasons: [1], addedAt: NOW }];
  deps.sonarr = ((sonarr) => async (method, path, body) => (path === '/series/90' ? { id: 90 } : sonarr(method, path, body)))(deps.sonarr);
  queue.push({ seriesId: 90, seasonNumber: 1, status: 'paused' });
  advance(NO_RELEASE_AFTER_MS + 1);
  await runSeriesOnce(deps);
  assert.equal(calls.mailbox.some((c) => c.path.endsWith('/notify')), false);
});

test('with qBittorrent closed, series wait; once back, missing episodes are searched again', async () => {
  const { deps, calls, queue, eps, state } = setup();
  const qbit = { up: false };
  deps.qbitUp = async () => qbit.up;
  await runSeriesOnce(deps);
  assert.ok(calls.mailbox.some((c) => c.path === '/api/series/pending'), 'still polled');
  assert.equal(writes(calls).length, 0);
  assert.equal(results(calls).length, 0);
  assert.equal(state.searchAgainSeries, true);

  // The real mailbox would hand the request over again.
  qbit.up = true;
  state.searchAgainSeries = false;
  const again = setup();
  Object.assign(deps, { mailbox: again.deps.mailbox });
  await runSeriesOnce(deps);
  assert.equal(writes(calls)[0].path, '/series');

  const monitored = (e) => ({ ...e, monitored: true });
  eps.list = [monitored(episode(1, 1, false)), monitored(episode(2, 1, false)), monitored(episode(3, 1, true)),
    monitored(episode(4, 1, false, FUTURE)), episode(5, 1, false), monitored(episode(6, 2, false))];
  queue.push({ seriesId: 90, seasonNumber: 1, episodeId: 2 });
  qbit.up = false;
  await runSeriesOnce(deps);
  const before = commands(calls).length;
  qbit.up = true;
  await runSeriesOnce(deps);
  await runSeriesOnce(deps);
  // Only aired, monitored, requested-season episodes with no file and nothing queued.
  assert.deepEqual(commands(calls).slice(before), [{ name: 'EpisodeSearch', episodeIds: [1] }]);
  assertNoLibraryWrites(calls);
});

const LATINO_PROFILES = [{ id: 42, name: SERIES_PROFILE_NAME }, { id: 77, name: LATINO_SERIES_PROFILE_NAME }];
const latinoRequest = (seasons) => request(seasons, { latino: true, subtitles: false });

test('a new series requested in Latino uses the Latino profile, without subtitles', async () => {
  const { deps, calls } = setup({ pending: [latinoRequest('1')], profiles: LATINO_PROFILES });
  withTags(deps, calls);
  await runSeriesOnce(deps);
  const post = calls.sonarr.find((c) => c.method === 'POST' && c.path === '/series');
  assert.equal(post.body.qualityProfileId, 77);
  assert.deepEqual(post.body.tags, [9]);
  assert.equal(results(calls)[0].body.status, 'added');
  assert.match(results(calls)[0].body.text, /español latino/);
});

test('a Latino request wins over the profile named in config.json', async () => {
  const { deps, calls } = setup({ pending: [latinoRequest('1')], profiles: [...LATINO_PROFILES, { id: 5, name: 'Mío' }] });
  withTags(deps, calls);
  deps.library = { seriesProfile: 'Mío', seriesFolder: 'D:\Series' };
  await runSeriesOnce(deps);
  assert.equal(calls.sonarr.find((c) => c.method === 'POST' && c.path === '/series').body.qualityProfileId, 77);
});

test('without the Latino profile in Sonarr, nothing is added and the script is named', async () => {
  const { deps, calls } = setup({ pending: [latinoRequest('1')] });
  await runSeriesOnce(deps);
  assert.equal(writes(calls).length, 0);
  assert.equal(results(calls)[0].body.status, 'failed');
  assert.match(results(calls)[0].body.text, /1080 Latino/);
  assert.match(results(calls)[0].body.text, /sonarr-latino\.ps1/);
});

test('a plain request still uses the normal profile when the Latino one exists', async () => {
  const { deps, calls } = setup({ pending: [request('1')], profiles: LATINO_PROFILES });
  await runSeriesOnce(deps);
  assert.equal(writes(calls)[0].body.qualityProfileId, 42);
  assert.doesNotMatch(results(calls)[0].body.text, /latino/);
});

test('an existing series with no files switches to the Latino profile, same path', async () => {
  const { deps, calls } = setup({
    pending: [latinoRequest('1')],
    profiles: LATINO_PROFILES,
    series: [importedSeries()],
    episodes: [episode(1, 1, false), episode(2, 2, false)],
  });
  withTags(deps, calls);
  await runSeriesOnce(deps);
  const [put] = puts(calls);
  assert.equal(put.body.qualityProfileId, 77);
  assert.equal(put.body.path, OLD_PATH);
  assert.equal(results(calls)[0].body.status, 'added');
  assertNoLibraryWrites(calls);
});

test('an existing series with files on another profile is not switched to Latino', async () => {
  const { deps, calls } = setup({
    pending: [latinoRequest('2')],
    profiles: LATINO_PROFILES,
    series: [importedSeries()],
    episodes: [episode(1, 1, true), episode(2, 2, false)],
  });
  withTags(deps, calls);
  await runSeriesOnce(deps);
  assert.equal(calls.sonarr.some((c) => c.method !== 'GET'), false);
  assert.equal(results(calls)[0].body.status, 'failed');
  assert.match(results(calls)[0].body.text, /otro perfil/);
});

test('an existing series already on the Latino profile just gets its missing episodes', async () => {
  const series = { ...importedSeries(), qualityProfileId: 77 };
  const { deps, calls } = setup({
    pending: [latinoRequest('2')],
    profiles: LATINO_PROFILES,
    series: [series],
    episodes: [episode(1, 1, true), episode(2, 2, false)],
  });
  withTags(deps, calls);
  await runSeriesOnce(deps);
  assert.equal(puts(calls)[0].body.qualityProfileId, 77);
  assert.deepEqual(commands(calls), [{ name: 'SeasonSearch', seriesId: 50, seasonNumber: 2 }]);
  assert.match(results(calls)[0].body.text, /español latino/);
});

test('a later plain request does not take an existing series off the Latino profile', async () => {
  const series = { ...importedSeries(), qualityProfileId: 77 };
  const { deps, calls } = setup({ pending: [request('2')], profiles: LATINO_PROFILES, series: [series], episodes: [episode(2, 2, false)] });
  await runSeriesOnce(deps);
  assert.equal(puts(calls)[0].body.qualityProfileId, 77);
});
