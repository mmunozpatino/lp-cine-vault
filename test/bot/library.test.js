import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUALITY_PROFILE_ID, ROOT_FOLDER, runOnce } from '../../backend/bot/agent/core.js';
import { librarySettings } from '../../backend/bot/agent/library.js';
import { SERIES_PROFILE_NAME, SERIES_ROOT_FOLDER } from '../../backend/bot/agent/series.js';

test('without a library section the first PC keeps its folders and profiles', () => {
  for (const config of [{}, { library: null }, { library: [] }, null]) {
    assert.deepEqual(librarySettings(config), {
      moviesFolder: ROOT_FOLDER,
      seriesFolder: SERIES_ROOT_FOLDER,
      movieProfile: null,
      seriesProfile: SERIES_PROFILE_NAME,
    });
  }
});

test('another PC can name its own folders and profiles', () => {
  const lib = librarySettings({
    library: { moviesFolder: 'E:\\Peliculas', seriesFolder: 'E:\\Series', movieProfile: ' HD ', seriesProfile: 'HD' },
  });
  assert.deepEqual(lib, { moviesFolder: 'E:\\Peliculas', seriesFolder: 'E:\\Series', movieProfile: 'HD', seriesProfile: 'HD' });
});

test('folders that are not a full Windows path are ignored', () => {
  for (const bad of ['Peliculas', '\\\\server\\share', 'E:\\a|b', 'E:/x', 42, '']) {
    assert.equal(librarySettings({ library: { moviesFolder: bad } }).moviesFolder, ROOT_FOLDER);
  }
});

function movieDeps(library, profiles = [{ id: 3, name: 'HD' }]) {
  const posted = [];
  const reported = [];
  return {
    posted,
    reported,
    deps: {
      library,
      state: { watch: [], librarySignature: null },
      now: () => 0,
      saveState: () => {},
      mailbox: async (method, path, body) => {
        if (path === '/api/pending') return { requests: [{ id: 1, tmdb_id: 10, title: 'X', year: 2020 }] };
        if (path.endsWith('/result')) reported.push(body);
        return { ok: true };
      },
      radarr: async (method, path, body) => {
        if (path.startsWith('/movie?tmdbId=')) return [];
        if (path.startsWith('/movie/lookup/tmdb')) return { title: 'X', year: 2020, tmdbId: 10, titleSlug: 'x', images: [] };
        if (path === '/qualityprofile') return profiles;
        if (method === 'POST' && path === '/movie') {
          posted.push(body);
          return { ...body, id: 1, hasFile: false };
        }
        if (path === '/movie') return [];
        if (path.startsWith('/queue')) return { records: [] };
        return {};
      },
    },
  };
}

test('a movie goes to the folder and profile named in config.json', async () => {
  const { deps, posted } = movieDeps({ moviesFolder: 'E:\\Peliculas', movieProfile: 'HD' });
  await runOnce(deps);
  assert.equal(posted[0].rootFolderPath, 'E:\\Peliculas');
  assert.equal(posted[0].qualityProfileId, 3);
});

test('without a profile name a movie keeps the first PC profile id', async () => {
  const { deps, posted } = movieDeps({ moviesFolder: 'E:\\Peliculas', movieProfile: null });
  await runOnce(deps);
  assert.equal(posted[0].qualityProfileId, QUALITY_PROFILE_ID);
});

test('a missing named profile fails the request instead of guessing', async () => {
  const { deps, posted, reported } = movieDeps({ moviesFolder: 'E:\\Peliculas', movieProfile: 'Otro' });
  await runOnce(deps);
  assert.equal(posted.length, 0);
  assert.equal(reported[0].status, 'failed');
});
