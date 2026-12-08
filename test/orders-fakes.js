// A fake Radarr and Sonarr for the order tests: the same `arr(source, method, path, body)` the server uses, with their state
// in memory and every call recorded. Titles and ids are invented. Nothing here touches the network or any real program.

const err = (status, detail) => Object.assign(new Error(`HTTP ${status}`), { status, detail, code: status >= 500 ? 'down' : 'rejected' });

export const POSTER = 'https://image.tmdb.org/t/p/original/poster1.jpg';
export const TVDB_POSTER = 'https://artworks.thetvdb.com/banners/posters/1-1.jpg';

export const MOVIE_LOOKUP = [
  { tmdbId: 101, title: 'La Isla Falsa', year: 2020, overview: 'Una historia inventada.', runtime: 110, images: [{ coverType: 'poster', remoteUrl: POSTER }], id: 0, titleSlug: 'isla-falsa-101' },
  { tmdbId: 102, title: 'Isla Vieja', year: 1999, overview: 'Otra.', runtime: 95, images: [{ coverType: 'poster', remoteUrl: 'https://evil.example/p.jpg' }], id: 0, titleSlug: 'isla-vieja-102' },
  { tmdbId: 103, title: 'Isla en la Biblioteca', year: 2010, overview: 'Ya está.', runtime: 100, images: [], id: 7, hasFile: true, titleSlug: 'x-103' },
];

export const SERIES_LOOKUP = [
  {
    tvdbId: 201,
    tmdbId: 9201,
    title: 'Serie Isla',
    year: 2021,
    overview: 'Una serie inventada.',
    runtime: 45,
    images: [{ coverType: 'poster', remoteUrl: TVDB_POSTER }],
    seasons: [{ seasonNumber: 0, monitored: false }, { seasonNumber: 1, monitored: false, statistics: { totalEpisodeCount: 10 } }, { seasonNumber: 2, monitored: false }],
    id: 0,
    titleSlug: 'serie-isla',
    seriesType: 'standard',
  },
];

export function fakeArr({ profiles, movieLookup = MOVIE_LOOKUP, seriesLookup = SERIES_LOOKUP } = {}) {
  const state = {
    down: { radarr: false, sonarr: false },
    calls: [],
    movies: [],
    series: [],
    episodes: [],
    tags: [{ id: 5, label: 'sin-subs' }],
    queue: { radarr: [], sonarr: [] },
    reject: { radarr: null, sonarr: null },
    profiles: profiles ?? {
      radarr: [{ id: 7, name: '1080 and up' }, { id: 9, name: '1080 Latino', minFormatScore: 1000 }],
      sonarr: [{ id: 3, name: '1080 and up' }, { id: 4, name: '1080 Latino', minFormatScore: 1000 }],
    },
    nextId: 50,
  };
  const find = (list, query, field) => list.filter((item) => item[field] === Number(query.get(field)));

  async function arr(source, method, pathWithQuery, body) {
    state.calls.push({ source, method, path: pathWithQuery, body });
    if (state.down[source]) throw Object.assign(new Error('no responde'), { code: 'down' });
    const [path, queryText = ''] = pathWithQuery.split('?');
    const query = new URLSearchParams(queryText);
    const term = (query.get('term') ?? '').toLowerCase();
    if (method === 'GET' && path === '/qualityprofile') return state.profiles[source];
    if (method === 'GET' && path === '/tag') return state.tags;
    if (method === 'POST' && path === '/tag') {
      const tag = { id: state.nextId++, label: body.label };
      state.tags.push(tag);
      return tag;
    }
    if (method === 'GET' && path === '/queue') return { records: state.queue[source] };
    if (method === 'POST' && path === '/command') return { id: 1, name: body.name };
    if (source === 'radarr') {
      if (path === '/movie/lookup') return movieLookup.filter((movie) => movie.title.toLowerCase().includes(term)).map((movie) => ({ ...movie, ...(state.movies.find((m) => m.tmdbId === movie.tmdbId) ?? {}) }));
      if (path === '/movie/lookup/tmdb') {
        const found = movieLookup.find((movie) => movie.tmdbId === Number(query.get('tmdbId')));
        if (!found) throw err(404, 'no existe');
        return { ...found, ...(state.movies.find((movie) => movie.tmdbId === found.tmdbId) ?? {}) };
      }
      if (method === 'GET' && path === '/movie') return query.has('tmdbId') ? find(state.movies, query, 'tmdbId') : state.movies;
      const one = /^\/movie\/(\d+)$/.exec(path);
      if (method === 'GET' && one) return state.movies.find((movie) => movie.id === Number(one[1])) ?? (() => { throw err(404); })();
      if (method === 'POST' && path === '/movie') {
        if (state.reject.radarr) throw err(state.reject.radarr, 'This movie has already been added');
        const movie = { ...body, id: state.nextId++, hasFile: false, monitored: true, path: `F:\\Movies\\_inbox\\${body.title} (${body.year})` };
        state.movies.push(movie);
        return movie;
      }
      if (method === 'PUT' && one) {
        const index = state.movies.findIndex((movie) => movie.id === Number(one[1]));
        state.movies[index] = body;
        return body;
      }
    } else {
      if (path === '/series/lookup') {
        const wanted = term.startsWith('tvdb:') ? Number(term.slice(5)) : null;
        return seriesLookup
          .filter((show) => (wanted ? show.tvdbId === wanted : show.title.toLowerCase().includes(term)))
          .map((show) => ({ ...show, ...(state.series.find((s) => s.tvdbId === show.tvdbId) ?? {}) }));
      }
      if (method === 'GET' && path === '/series') return query.has('tvdbId') ? find(state.series, query, 'tvdbId') : state.series;
      const one = /^\/series\/(\d+)$/.exec(path);
      if (method === 'GET' && one) return state.series.find((show) => show.id === Number(one[1])) ?? (() => { throw err(404); })();
      if (method === 'GET' && path === '/episode') return state.episodes.filter((episode) => episode.seriesId === Number(query.get('seriesId')));
      if (method === 'POST' && path === '/series') {
        if (state.reject.sonarr) throw err(state.reject.sonarr, 'Series already exists');
        const show = { ...body, id: state.nextId++, monitored: true, path: `F:\\Series\\${body.title}`, statistics: { episodeFileCount: 0, episodeCount: 10 } };
        state.series.push(show);
        return show;
      }
      if (method === 'PUT' && one) {
        const index = state.series.findIndex((show) => show.id === Number(one[1]));
        state.series[index] = body;
        return body;
      }
    }
    throw err(404, `sin ruta ${method} ${path}`);
  }
  return { arr, state, writes: () => state.calls.filter((call) => call.method !== 'GET') };
}
