// A fake Prowlarr for the Fuentes tests: the same `prowlarr(method, path, body, options)` the server uses, with its state in memory
// and every call recorded. Every name, address and credential here is invented. Nothing touches the network or any real program.

export const SECRET = 'SECRETO-DE-PRUEBA-123';

const err = (status, extra = {}) => Object.assign(new Error(`HTTP ${status}`), { status, code: status >= 500 ? 'error' : 'rejected', ...extra });

const field = (name, type, extra = {}) => ({ order: 0, name, label: name, type, value: type === 'checkbox' ? false : '', advanced: false, hidden: false, privacy: type === 'password' ? 'password' : 'normal', ...extra });
const common = () => [field('definitionFile', 'textbox', { value: 'ejemplo' }), field('baseUrl', 'select', { value: 'https://ejemplo.invalid/' }), field('baseSettings.queryLimit', 'number'), field('torrentBaseSettings.seedRatio', 'number'), field('sort', 'select'), field('vipExpiration', 'textbox'), field('freeleechOnly', 'checkbox')];
const categories = (...ids) => ids.map((id) => ({ id, name: `Categoría ${id}`, subCategories: [] }));

function entry(definitionName, name, extra = {}) {
  return {
    id: 0,
    name,
    sortName: name.toLowerCase(),
    definitionName,
    description: 'Una fuente inventada.',
    language: 'es-AR',
    protocol: 'torrent',
    privacy: 'public',
    implementation: 'Cardigann',
    indexerUrls: ['https://ejemplo.invalid/'],
    capabilities: { categories: categories(2000, 5000) },
    enable: false,
    priority: 25,
    appProfileId: 0,
    tags: [],
    fields: common(),
    ...extra,
  };
}

export const SCHEMA = [
  entry('ejemplo-a', 'Fuente de ejemplo A'),
  entry('ejemplo-b', 'Fuente de ejemplo B', { privacy: 'private', fields: [...common(), field('username', 'textbox'), field('password', 'password'), field('hiddenOne', 'textbox', { hidden: 'hidden' }), field('advancedOne', 'textbox', { advanced: true }), field('info_note', 'info')] }),
  entry('ejemplo-c', 'Fuente de ejemplo C', { privacy: 'semiPrivate', capabilities: { categories: categories(2000) }, fields: [...common(), field('cookie', 'textbox', { label: 'Cookie de sesión' }), field('2faCode', 'textbox'), field('extra', 'textbox', { label: 'Dato raro' })] }),
  entry('ejemplo-d', 'Fuente de ejemplo D con captcha', { fields: [...common(), field('captchaField', 'cardigannCaptcha')] }),
  entry('ejemplo-e', 'Fuente de ejemplo E', { protocol: 'usenet' }),
  entry('ejemplo-f', 'Fuente de ejemplo F de música', { capabilities: { categories: categories(3000, 3010) } }),
  entry('Torznab', 'Genérica de ejemplo Torznab', { implementation: 'Torznab' }),
  entry('Newznab', 'Genérica de ejemplo Newznab', { implementation: 'Newznab', protocol: 'usenet' }),
  entry('TorrentRssIndexer', 'Genérica de ejemplo RSS', { implementation: 'TorrentRssIndexer' }),
  entry('TorrentPotato', 'Genérica de ejemplo Potato', { implementation: 'TorrentPotato' }),
  entry('ejemplo-h', 'Fuente de ejemplo H', { capabilities: { categories: [{ id: 8000, name: 'Otras', subCategories: [{ id: 2040, name: 'Película HD' }] }] } }),
  entry('ejemplo-i', 'Fuente de ejemplo I con FlareSolverr', { fields: [...common(), field('info_flaresolverr', 'info')] }),
  entry('ejemplo-z', 'Fuente Ágil de ejemplo', { capabilities: { categories: categories(5000, 5030) } }),
];
// Dos genéricos más con el mismo definitionName (en Prowlarr se repite).
SCHEMA.push(entry('Torznab', 'Otra genérica de ejemplo', { implementation: 'Torznab' }));

/** Muchas fuentes de ejemplo, para probar las páginas de 30. */
export const manySchema = (count) => Array.from({ length: count }, (_, index) => entry(`masiva-${String(index).padStart(3, '0')}`, `Masiva ${String(index).padStart(3, '0')}`));

export function fakeProwlarr({ schema = SCHEMA, indexers, statuses = [], stats = { indexers: [] }, applications, profiles } = {}) {
  const state = {
    down: false,
    calls: [],
    schemaCalls: 0,
    indexers: indexers ?? [
      { id: 1, name: 'Fuente existente Uno', definitionName: 'existente-1', enable: true, privacy: 'public', protocol: 'torrent', priority: 25, appProfileId: 1, fields: [field('username', 'textbox', { value: SECRET }), field('password', 'password', { value: SECRET })] },
      { id: 2, name: 'Fuente existente Dos', definitionName: 'existente-2', enable: true, privacy: 'private', protocol: 'torrent', priority: 25, appProfileId: 1, fields: [field('apikey', 'password', { value: SECRET })] },
      { id: 3, name: 'Fuente existente Tres', definitionName: 'existente-3', enable: false, privacy: 'public', protocol: 'torrent', priority: 25, appProfileId: 1, fields: [] },
    ],
    statuses,
    stats,
    failStats: false,
    failApplications: false,
    applications: applications ?? [{ id: 1, implementation: 'Radarr', syncLevel: 'fullSync' }, { id: 2, implementation: 'Sonarr', syncLevel: 'fullSync' }],
    profiles: profiles ?? [{ id: 1, name: 'Estándar' }],
    rejectAdd: null, // [{ propertyName, errorMessage }] -> 400
    rejectTest: null,
    addDelayMs: 0,
    timeoutOnAdd: null, // 'saved' o 'lost'
    nextId: 10,
    schema,
  };
  const calls = () => state.calls;
  const writes = () => state.calls.filter((call) => call.method !== 'GET');

  async function prowlarr(method, pathWithQuery, body, options = {}) {
    state.calls.push({ method, path: pathWithQuery, body, options });
    if (state.down) throw Object.assign(new Error('no responde'), { code: 'down' });
    const [path, queryText = ''] = pathWithQuery.split('?');
    const one = /^\/indexer\/(\d+)$/.exec(path);
    if (method === 'GET' && path === '/indexer/schema') {
      state.schemaCalls += 1;
      return structuredClone(state.schema);
    }
    if (method === 'GET' && path === '/indexer') return structuredClone(state.indexers);
    if (method === 'GET' && one) {
      const found = state.indexers.find((item) => item.id === Number(one[1]));
      if (!found) throw err(404);
      return structuredClone(found);
    }
    if (method === 'GET' && path === '/indexerstatus') {
      if (state.failStats) throw err(500);
      return state.statuses;
    }
    if (method === 'GET' && path === '/indexerstats') {
      if (state.failStats) throw err(500);
      return state.stats;
    }
    if (method === 'GET' && path === '/applications') {
      if (state.failApplications) throw err(500);
      return state.applications;
    }
    if (method === 'GET' && path === '/appprofile') return state.profiles;
    if (method === 'POST' && path === '/indexer') {
      if (state.addDelayMs) await new Promise((resolve) => setTimeout(resolve, state.addDelayMs));
      if (state.timeoutOnAdd) {
        if (state.timeoutOnAdd === 'saved') state.indexers.push({ ...structuredClone(body), id: state.nextId++ });
        throw Object.assign(new Error('Prowlarr tardó demasiado'), { code: 'timeout' });
      }
      if (state.rejectAdd) throw err(400, { validation: state.rejectAdd });
      const created = { ...structuredClone(body), id: state.nextId++ };
      state.indexers.push(created);
      return created;
    }
    if (method === 'POST' && path === '/indexer/test') {
      if (state.rejectTest) throw err(400, { validation: state.rejectTest });
      return {};
    }
    if (method === 'PUT' && one) {
      if (queryText !== 'forceSave=true') throw err(400);
      const at = state.indexers.findIndex((item) => item.id === Number(one[1]));
      if (at < 0) throw err(404);
      state.indexers[at] = structuredClone(body);
      return state.indexers[at];
    }
    if (method === 'DELETE' && one) {
      const before = state.indexers.length;
      state.indexers = state.indexers.filter((item) => item.id !== Number(one[1]));
      if (state.indexers.length === before) throw err(404);
      return {};
    }
    throw err(404);
  }

  return { prowlarr, state, calls, writes };
}
