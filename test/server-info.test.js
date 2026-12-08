// Lo que el servidor usa hoy (perfiles, topes, carpetas, subtítulos), leído de sus programas y solo para mostrar.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createServerInfo, episodeCapOf, movieCapOf } from '../backend/server-info.js';

const RADARR_PROFILES = [
  { id: 7, name: '1080 and up', minFormatScore: 0, formatItems: [{ name: 'Mas de 15 GB', score: -10000 }, { name: 'Mas de 25 GB', score: 0 }] },
  { id: 9, name: '1080 Latino', minFormatScore: 1000, formatItems: [] },
];
const SONARR_PROFILES = [{ id: 3, name: '1080 and up', minFormatScore: 0 }, { id: 4, name: '1080 Latino', minFormatScore: 1000 }];
const DEFINITIONS = [
  { title: 'HDTV-1080p', maxSize: 87.4 },
  { title: 'WEBDL-1080p', maxSize: 87.4 },
  { title: 'Bluray-2160p', maxSize: 400 },
];

function routes(over = {}) {
  const table = {
    'radarr /api/v3/qualityprofile': RADARR_PROFILES,
    'sonarr /api/v3/qualityprofile': SONARR_PROFILES,
    'sonarr /api/v3/qualitydefinition': DEFINITIONS,
    'radarr /api/v3/rootfolder': [{ path: 'X:\\Peliculas' }],
    'sonarr /api/v3/rootfolder': [{ path: 'X:\\Series' }],
    'qbittorrent /api/v2/app/preferences': { save_path: 'Y:\\Bajadas', web_ui_password: 'no-sale' },
    'bazarr /api/system/languages/profiles': [{ name: 'Español', items: [{ language: 'es' }] }],
    ...over,
  };
  return async (id, pathname) => {
    const value = table[`${id} ${pathname}`];
    if (value instanceof Error) throw value;
    if (value === undefined) throw new Error('404');
    return value;
  };
}

describe('topes de tamaño', () => {
  it('lee el tope de películas del formato "Mas de N GB" que de verdad rechaza', () => {
    assert.equal(movieCapOf(RADARR_PROFILES[0]), 15);
    assert.equal(movieCapOf(RADARR_PROFILES[1]), null);
    assert.equal(movieCapOf(null), null);
    assert.equal(movieCapOf({ formatItems: [{ name: 'Mas de 12,5 GB', score: -5000 }, { name: 'Mas de 30 GB', score: -10000 }] }), 12.5);
  });

  it('pasa los MB por minuto de 1080 a GB por capítulo de 45 minutos', () => {
    assert.equal(episodeCapOf(DEFINITIONS), 3.8);
    assert.equal(episodeCapOf([]), null);
    assert.equal(episodeCapOf([{ title: 'Bluray-2160p', maxSize: 400 }]), null);
  });
});

describe('qué usa el servidor hoy', () => {
  it('junta perfiles, topes, carpetas y subtítulos, y marca el perfil que viene elegido', async () => {
    const [status, info] = await createServerInfo({ get: routes() })();
    assert.equal(status, 200);
    assert.deepEqual(info.profiles.movies, [
      { name: '1080 and up', usedByDefault: true },
      { name: '1080 Latino', usedByDefault: false, minFormatScore: 1000 },
    ]);
    assert.equal(info.profiles.series[0].usedByDefault, true);
    assert.deepEqual(info.caps, { movieGb: 15, episodeGb: 3.8 });
    assert.deepEqual(info.folders, { movies: ['X:\\Peliculas'], series: ['X:\\Series'], downloads: 'Y:\\Bajadas' });
    assert.deepEqual(info.subtitles, [{ name: 'Español', languages: ['es'] }]);
    assert.deepEqual(info.errors, []);
    assert.doesNotMatch(JSON.stringify(info), /no-sale/, 'no copia lo que no se pidió');
  });

  it('si un programa no responde, lo dice y lo demás sigue', async () => {
    const [, info] = await createServerInfo({ get: routes({ 'radarr /api/v3/qualityprofile': new Error('x'), 'radarr /api/v3/rootfolder': new Error('x'), 'qbittorrent /api/v2/app/preferences': new Error('403') }) })();
    assert.equal(info.profiles.movies, null);
    assert.equal(info.caps.movieGb, null);
    assert.equal(info.folders.movies, null);
    assert.equal(info.folders.downloads, null);
    assert.equal(info.profiles.series.length, 2);
    assert.deepEqual([...new Set(info.errors)].sort(), ['qbittorrent', 'radarr']);
  });

  it('no consulta lo que la usuaria no eligió', async () => {
    const asked = [];
    const get = async (id, pathname) => (asked.push(id), routes()(id, pathname));
    const features = () => ({ enabled: { servers: { bazarr: false, qbittorrent: false } } });
    const [, info] = await createServerInfo({ get, features })();
    assert.equal(asked.includes('bazarr'), false);
    assert.equal(asked.includes('qbittorrent'), false);
    assert.equal(info.subtitles, null);
    assert.equal(info.folders.downloads, null);
    assert.deepEqual(info.errors, []);
  });
});
