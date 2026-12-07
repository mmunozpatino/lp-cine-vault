import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_RELEASE_AFTER_MS, QUALITY_PROFILE_ID, ROOT_FOLDER, runOnce } from '../../backend/bot/agent/core.js';

const REQUEST = { id: 1, tmdb_id: 438631, title: 'Duna', year: 2021 };

function setup({ pending = [REQUEST], movies = [], postError = null } = {}) {
  const calls = { radarr: [], mailbox: [] };
  let clock = 1000;
  const library = [...movies];
  const queue = [];
  const deps = {
    state: { watch: [], librarySignature: null },
    now: () => clock,
    saveState: () => {},
    mailbox: async (method, path, body) => {
      calls.mailbox.push({ method, path, body });
      if (path === '/api/pending') return { requests: pending.splice(0) };
      return { ok: true };
    },
    radarr: async (method, path, body) => {
      calls.radarr.push({ method, path, body });
      if (method === 'GET' && path.startsWith('/movie?tmdbId=')) {
        const id = Number(path.split('=')[1]);
        return library.filter((m) => m.tmdbId === id);
      }
      if (method === 'GET' && path.startsWith('/movie/lookup/tmdb')) {
        return { title: 'Dune', year: 2021, tmdbId: 438631, titleSlug: 'dune-438631', images: [] };
      }
      if (method === 'POST' && path === '/movie') {
        if (postError) throw postError;
        const added = { ...body, id: 77, hasFile: false };
        library.push(added);
        return added;
      }
      if (method === 'GET' && path === '/movie') return library;
      if (method === 'GET' && path.startsWith('/queue')) return { records: queue };
      const one = path.match(/^\/movie\/(\d+)$/);
      if (method === 'GET' && one) {
        const movie = library.find((m) => m.id === Number(one[1]));
        if (!movie) throw Object.assign(new Error('gone'), { status: 404 });
        return movie;
      }
      throw new Error(`unexpected radarr call ${method} ${path}`);
    },
  };
  return { deps, calls, library, queue, advance: (ms) => (clock += ms) };
}

const posts = (calls) => calls.radarr.filter((c) => c.method !== 'GET');
const results = (calls) => calls.mailbox.filter((c) => c.path.endsWith('/result'));
const notices = (calls) => calls.mailbox.filter((c) => c.path.endsWith('/notify')).map((c) => c.body.text);

test('adds a new movie with the agreed profile, folder and search', async () => {
  const { deps, calls } = setup();
  await runOnce(deps);
  const [post] = posts(calls);
  assert.equal(post.path, '/movie');
  assert.equal(post.body.qualityProfileId, QUALITY_PROFILE_ID);
  assert.equal(post.body.rootFolderPath, ROOT_FOLDER);
  assert.equal(post.body.monitored, true);
  assert.equal(post.body.addOptions.searchForMovie, true);
  assert.equal(results(calls)[0].body.status, 'added');
});

test('never touches a movie already in Radarr', async () => {
  const existing = { id: 5, tmdbId: 438631, monitored: false, hasFile: true };
  const { deps, calls, library } = setup({ movies: [existing] });
  await runOnce(deps);
  assert.equal(posts(calls).length, 0);
  assert.equal(results(calls)[0].body.status, 'exists');
  assert.equal(library[0].monitored, false);
});

test('a Radarr rejection is reported as final', async () => {
  const err = Object.assign(new Error('bad'), { status: 400, detail: 'path conflict' });
  const { deps, calls } = setup({ postError: err });
  await runOnce(deps);
  assert.equal(results(calls)[0].body.status, 'failed');
  assert.match(results(calls)[0].body.text, /path conflict/);
});

test('an outage leaves the request unanswered so it is retried', async () => {
  const err = Object.assign(new Error('down'), { status: 503 });
  const { deps, calls } = setup({ postError: err });
  await assert.rejects(runOnce(deps));
  assert.equal(results(calls).length, 0);
});

test('network errors without a status are retried too', async () => {
  const { deps, calls } = setup({ postError: new Error('ECONNREFUSED') });
  await assert.rejects(runOnce(deps));
  assert.equal(results(calls).length, 0);
});

test('reports downloading once, then ready, then stops watching', async () => {
  const { deps, calls, library, queue } = setup();
  await runOnce(deps);
  queue.push({ movieId: 77 });
  await runOnce(deps);
  await runOnce(deps);
  assert.equal(notices(calls).filter((t) => t.includes('Bajando')).length, 1);
  library.find((m) => m.id === 77).hasFile = true;
  await runOnce(deps);
  assert.ok(notices(calls).some((t) => t.includes('ya está lista')));
  assert.equal(deps.state.watch.length, 0);
});

test('warns once when no release shows up, and keeps watching', async () => {
  const { deps, calls, advance } = setup();
  await runOnce(deps);
  await runOnce(deps);
  assert.equal(notices(calls).length, 0);
  advance(NO_RELEASE_AFTER_MS + 1);
  await runOnce(deps);
  await runOnce(deps);
  assert.equal(notices(calls).filter((t) => t.includes('Todavía no hay')).length, 1);
  assert.equal(deps.state.watch.length, 1);
});

test('stops watching a movie removed from Radarr', async () => {
  const { deps, library } = setup();
  await runOnce(deps);
  library.length = 0;
  await runOnce(deps);
  assert.equal(deps.state.watch.length, 0);
});

test('uploads the library only when it changes', async () => {
  const { deps, calls } = setup({ pending: [], movies: [{ id: 1, tmdbId: 9 }] });
  await runOnce(deps);
  await runOnce(deps);
  const uploads = calls.mailbox.filter((c) => c.path === '/api/library');
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].body.tmdbIds, [9]);
});

test('a movie requested without subtitles gets the tag; a normal one gets none', async () => {
  const { deps, calls } = setup({ pending: [{ ...REQUEST, subtitles: false }] });
  const radarr = deps.radarr;
  deps.radarr = async (method, path, body) => {
    if (path === '/tag') {
      calls.radarr.push({ method, path, body });
      return method === 'GET' ? [] : { id: 9, label: body.label };
    }
    return radarr(method, path, body);
  };
  await runOnce(deps);
  assert.deepEqual(calls.radarr.find((c) => c.path === '/movie' && c.method === 'POST').body.tags, [9]);
  assert.deepEqual(calls.radarr.find((c) => c.path === '/tag' && c.method === 'POST').body, { label: 'sin-subs' });
  assert.match(calls.mailbox.find((c) => c.path.endsWith('/result')).body.text, /Sin subtítulos/);

  const normal = setup({ pending: [{ ...REQUEST, subtitles: true }] });
  await runOnce(normal.deps);
  assert.deepEqual(normal.calls.radarr.find((c) => c.path === '/movie' && c.method === 'POST').body.tags, []);
  assert.equal(normal.calls.radarr.some((c) => c.path === '/tag'), false);
});

test('a Latino request uses the Latino profile, found by name', async () => {
  const { deps, calls } = setup({ pending: [{ ...REQUEST, subtitles: false, latino: true }] });
  const radarr = deps.radarr;
  deps.radarr = async (method, path, body) => {
    if (path === '/qualityprofile') return [{ id: 7, name: '1080 and up' }, { id: 10, name: '1080 Latino' }];
    if (path === '/tag') return method === 'GET' ? [{ id: 9, label: 'sin-subs' }] : null;
    return radarr(method, path, body);
  };
  await runOnce(deps);
  const post = calls.radarr.find((c) => c.path === '/movie' && c.method === 'POST');
  assert.equal(post.body.qualityProfileId, 10);
  assert.deepEqual(post.body.tags, [9]);
  assert.match(results(calls)[0].body.text, /español latino/);
});

test('without the Latino profile nothing is added', async () => {
  const { deps, calls } = setup({ pending: [{ ...REQUEST, latino: true }] });
  const radarr = deps.radarr;
  deps.radarr = async (method, path, body) => (path === '/qualityprofile' ? [{ id: 7, name: '1080 and up' }] : radarr(method, path, body));
  await runOnce(deps);
  assert.equal(calls.radarr.some((c) => c.path === '/movie' && c.method === 'POST'), false);
  assert.equal(results(calls)[0].body.status, 'failed');
  assert.match(results(calls)[0].body.text, /radarr-latino\.ps1/);
});

test('a paused movie is not announced as downloading or as having no version', async () => {
  const { deps, calls, queue, advance } = setup();
  await runOnce(deps);
  queue.push({ movieId: 77, status: 'paused' });
  advance(NO_RELEASE_AFTER_MS + 1);
  await runOnce(deps);
  assert.equal(calls.mailbox.some((c) => c.path.endsWith('/notify')), false);
  queue[0].status = 'downloading';
  await runOnce(deps);
  assert.match(calls.mailbox.find((c) => c.path.endsWith('/notify')).body.text, /Bajando/);
});

// After a reboot Radarr is up before qBittorrent, and a grab that finds it closed is lost.
function withQbit(deps, calls) {
  const qbit = { up: false };
  const radarr = deps.radarr;
  deps.qbitUp = async () => qbit.up;
  deps.radarr = async (method, path, body) => {
    if (method === 'POST' && path === '/command') {
      calls.radarr.push({ method, path, body });
      return { id: 1 };
    }
    return radarr(method, path, body);
  };
  return qbit;
}

test('with qBittorrent closed, requests wait in the mailbox and nothing reaches Radarr', async () => {
  const pending = [REQUEST];
  const { deps, calls } = setup({ pending });
  const keep = deps.mailbox;
  // The real mailbox keeps a request until it gets a result.
  deps.mailbox = async (method, path, body) => {
    if (path !== '/api/pending') return keep(method, path, body);
    calls.mailbox.push({ method, path, body });
    return { requests: [...pending] };
  };
  const qbit = withQbit(deps, calls);
  await runOnce(deps);
  assert.ok(calls.mailbox.some((c) => c.path === '/api/pending'), 'still polled, so the bot knows the PC is on');
  assert.equal(posts(calls).length, 0);
  assert.equal(results(calls).length, 0);
  qbit.up = true;
  await runOnce(deps);
  assert.equal(posts(calls)[0].path, '/movie');
  assert.equal(results(calls)[0].body.status, 'added');
});

test('when qBittorrent comes back, missing bot movies are searched again once', async () => {
  const { deps, calls, library, queue } = setup({
    pending: [REQUEST, { id: 2, tmdb_id: 2, title: 'Otra', year: 2020 }, { id: 3, tmdb_id: 3, title: 'Lista', year: 2020 }],
  });
  const lookup = deps.radarr;
  let nextId = 77;
  deps.radarr = async (method, path, body) => {
    if (method === 'GET' && path.startsWith('/movie/lookup/tmdb')) return { tmdbId: Number(path.split('=')[1]), title: 'x' };
    const added = await lookup(method, path, body);
    if (method === 'POST' && path === '/movie') added.id = nextId++;
    return added;
  };
  const qbit = withQbit(deps, calls);
  qbit.up = true;
  await runOnce(deps); // adds 77, 78 and 79
  queue.push({ movieId: 78 });
  library.find((m) => m.id === 79).hasFile = true;

  qbit.up = false;
  await runOnce(deps);
  assert.equal(calls.radarr.filter((c) => c.path === '/command').length, 0);
  qbit.up = true;
  await runOnce(deps);
  await runOnce(deps);
  const searches = calls.radarr.filter((c) => c.path === '/command').map((c) => c.body);
  assert.deepEqual(searches, [{ name: 'MoviesSearch', movieIds: [77] }]);
});

test('a failed search-again is retried on the next pass', async () => {
  const { deps, calls } = setup();
  const qbit = withQbit(deps, calls);
  qbit.up = true;
  await runOnce(deps);
  deps.state.searchAgainMovies = true;
  const radarr = deps.radarr;
  let fail = true;
  deps.radarr = async (method, path, body) => {
    if (fail && path.startsWith('/queue')) throw new Error('ECONNREFUSED');
    return radarr(method, path, body);
  };
  await assert.rejects(runOnce(deps));
  assert.equal(deps.state.searchAgainMovies, true);
  fail = false;
  await runOnce(deps);
  assert.equal(deps.state.searchAgainMovies, false);
  assert.equal(calls.radarr.filter((c) => c.path === '/command').length, 1);
});
