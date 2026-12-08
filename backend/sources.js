// Fuentes: ver, probar, pausar, quitar y agregar las fuentes (indexadores) de Prowlarr sin abrirlo. La app no recomienda ninguna,
// no preselecciona y no ordena por popularidad: el catálogo sale en orden alfabético y la persona elige.
//
// Todo llega por `prowlarr(method, path, body, { timeoutMs })`, que el servidor arma con la clave de Prowlarr (la clave nunca entra
// acá, solo va en la cabecera) y que los tests reemplazan por uno simulado. Lo que se escribe pasa por `guardProwlarr`, una lista
// blanca: crear (POST /indexer), probar (POST /indexer/test), guardar (PUT /indexer/<n>?forceSave=true) y quitar (DELETE
// /indexer/<n>). Cualquier otra cosa lanza. Las respuestas nunca llevan valores de campos (usuarios, claves, cookies) ni
// direcciones, y el registro tampoco lleva nombres de fuentes.

export const PAGE_SIZE = 30;
export const CATALOG_TTL_MS = 60 * 60_000;
export const MAX_QUERY = 60;
export const MAX_FIELD_VALUE = 4000;
export const LONG_MS = 60_000; // probar una fuente y agregarla puede tardar
const SCHEMA_MS = 30_000;
const READ_MS = 8_000;
const MAX_FIELDS = 12;
const DEFAULT_PRIORITY = 25;
const WEEK_MS = 7 * 24 * 60 * 60_000;

// Los genéricos de "dirección libre": se configuran con una URL a mano, no son una fuente del catálogo.
const GENERIC = new Set(['torznab', 'newznab', 'torrentrssindexer', 'torrentpotato']);

const list = (value) => (Array.isArray(value) ? value : []);
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const positive = (value) => (Number.isInteger(value) && value > 0 ? value : null);
const isoOf = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null);
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// --- Lista blanca de lo que se le pide a Prowlarr ---

const WRITE_RULES = [
  ['POST', /^\/indexer$/],
  ['POST', /^\/indexer\/test$/],
  ['PUT', /^\/indexer\/\d{1,9}\?forceSave=true$/],
  ['DELETE', /^\/indexer\/\d{1,9}$/],
];
const READ_RULES = [/^\/indexer$/, /^\/indexer\/\d{1,9}$/, /^\/indexer\/schema$/, /^\/indexerstatus$/, /^\/indexerstats\?startDate=[\w%.:-]{1,60}$/, /^\/applications$/, /^\/appprofile$/];

/** Envuelve `prowlarr`: solo deja pasar las lecturas y las cuatro escrituras de arriba. Lo demás lanza, sin llamar a nada. */
export function guardProwlarr(prowlarr) {
  return function guarded(method, path, body, options) {
    const verb = String(method).toUpperCase();
    const target = String(path);
    const allowed = verb === 'GET' ? READ_RULES.some((rule) => rule.test(target)) : WRITE_RULES.some(([name, rule]) => name === verb && rule.test(target));
    if (!allowed) throw Object.assign(new Error('Pedido a Prowlarr no permitido'), { code: 'blocked' });
    return prowlarr(verb, target, body, options);
  };
}

/** Cliente de Prowlarr (API v1). La clave sale solo en la cabecera. Un error lleva `code` y, si fue 400, `validation`. */
export function createProwlarrClient({ config, readKey, fetchImpl = fetch }) {
  return async function prowlarr(method, path, body, { timeoutMs = READ_MS } = {}) {
    let key;
    try {
      key = await readKey('prowlarr');
    } catch {
      throw Object.assign(new Error('No se pudo leer la clave de Prowlarr'), { code: 'error' });
    }
    let response;
    try {
      response = await fetchImpl(`${config.services.prowlarr.url}/api/v1${path}`, {
        method,
        redirect: 'manual',
        headers: { 'X-Api-Key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw Object.assign(new Error(timedOut ? 'Prowlarr tardó demasiado' : 'Prowlarr no responde'), { code: timedOut ? 'timeout' : 'down' });
    }
    let data = null;
    try {
      const raw = await response.text();
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const error = new Error(`${method} ${path.split('?')[0].replace(/\d+/g, '#')} -> ${response.status}`);
      error.status = response.status;
      error.code = response.status === 401 || response.status === 403 ? 'error' : response.status >= 500 ? 'error' : 'rejected';
      if (response.status === 400 && Array.isArray(data)) {
        error.validation = data.map((entry) => ({ propertyName: text(entry?.propertyName, 80), errorMessage: text(entry?.errorMessage, 400) }));
      }
      throw error;
    }
    return data;
  };
}

// --- Qué entra en el catálogo ---

const categoryIds = (categories) => list(categories).flatMap((category) => [category?.id, ...list(category?.subCategories).map((sub) => sub?.id)]).filter((id) => Number.isInteger(id));

// Datos de la fuente que no son de la cuenta: nunca se piden ni se mandan.
const NOT_ACCOUNT = /^(baseurl|definitionfile|sort|vipexpiration|basesettings\..*|torrentbasesettings\..*|filter.*|.*filter|uploader|.*_lang|group_id|thankyou|api-?url)$/i;

const LABELS = {
  username: 'Usuario',
  password: 'Contraseña',
  apikey: 'Clave de API',
  passkey: 'Passkey',
  cookie: 'Cookie',
  '2facode': 'Código de verificación en dos pasos',
  pid: 'PID',
  rsskey: 'Clave RSS',
  useragent: 'User-Agent',
  email: 'Correo electrónico',
  uid: 'UID',
  user: 'Usuario',
  pass: 'Contraseña',
  pin: 'PIN',
  twofactorauthcode: 'Código de verificación en dos pasos',
};
const SECRET_NAMES = new Set(['password', 'apikey', 'passkey', 'cookie', '2facode', 'pid', 'rsskey', 'torrentpass', 'token', 'secret']);
const normalizedName = (name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, '');

function accountField(raw) {
  if (!raw || typeof raw.name !== 'string' || !['textbox', 'password'].includes(raw.type)) return null;
  if (raw.advanced === true || (raw.hidden && raw.hidden !== 'visible') || NOT_ACCOUNT.test(raw.name)) return null;
  const key = normalizedName(raw.name);
  return {
    name: text(raw.name, 80),
    label: LABELS[key] ?? (text(raw.label, 80) || text(raw.name, 80)),
    secret: raw.type === 'password' || ['password', 'apiKey'].includes(raw.privacy) || SECRET_NAMES.has(key) || /pass|token|pin$|2fa|twofactor|key$/.test(key),
    required: false,
  };
}

/** Lo que la app muestra de una definición del schema de Prowlarr, o null si no entra en el catálogo. Sin valores ni URLs. */
export function summarizeSchemaEntry(raw) {
  if (!plain(raw)) return null;
  const key = text(raw.definitionName, 120);
  const name = text(raw.name, 120);
  if (!key || !name || raw.protocol !== 'torrent') return null;
  if (GENERIC.has(key.toLowerCase()) || GENERIC.has(String(raw.implementation ?? '').toLowerCase())) return null;
  const ids = categoryIds(raw.capabilities?.categories);
  const movies = ids.some((id) => id >= 2000 && id <= 2999);
  const tv = ids.some((id) => id >= 5000 && id <= 5999);
  if (!movies && !tv) return null;
  const rawFields = list(raw.fields);
  const seen = new Set();
  const fields = [];
  for (const field of rawFields) {
    const item = accountField(field);
    if (!item || seen.has(item.name) || fields.length >= MAX_FIELDS) continue;
    seen.add(item.name);
    fields.push(item);
  }
  return {
    key,
    name,
    language: text(raw.language, 20),
    movies,
    tv,
    account: ['private', 'semiPrivate'].includes(raw.privacy) || fields.length > 0,
    added: false,
    blocked: rawFields.some((field) => field?.type === 'cardigannCaptcha') ? 'captcha' : null,
    note: rawFields.some((field) => field?.name === 'info_flaresolverr') ? 'flaresolverr' : null,
    fields,
  };
}

const searchable = (value) => String(value).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

// --- Qué se le dice a la persona cuando Prowlarr no la prueba (nunca el texto crudo: puede traer direcciones o datos) ---

const MESSAGES = {
  cloudflare: 'La fuente está bloqueada por Cloudflare o pide un captcha. Se agrega desde Prowlarr, en Ajustes avanzados.',
  connection: 'La fuente no responde ahora. Probá de nuevo más tarde.',
  account: 'La fuente no aceptó los datos de la cuenta. Revisalos y probá de nuevo.',
  generic: 'No se pudo probar la fuente. Probá de nuevo más tarde.',
  genericAccount: 'No se pudo probar la fuente. Revisá los datos de la cuenta y probá de nuevo.',
};

/** Elige uno de los mensajes de arriba según lo que dijo Prowlarr. Devuelve solo el texto fijo. */
export function describeFailure(validation, { account = false } = {}) {
  const said = list(validation).map((entry) => `${entry?.propertyName ?? ''} ${entry?.errorMessage ?? ''}`).join(' ').toLowerCase();
  // Prowlarr starts almost every failure with "Unable to connect to indexer", wrong passwords included: alone it says nothing.
  const detail = said.replace(/https?:\/\/\S+/g, ' ').replace(/unable to connect to indexer[^.]*\.?/g, ' ');
  if (/cloudflare|captcha|ddos|just a moment|challenge|flaresolverr|cf-ray|anti-?bot/.test(said)) return MESSAGES.cloudflare;
  if (account && /login|log in|username|password|credential|invalid(?!.*certificate)|incorrect|wrong|cookie|apikey|api key|passkey|unauthori[sz]ed|authenticat|forbidden|denied|\b40[13]\b|2fa|two.?factor/.test(detail)) return MESSAGES.account;
  if (/unable to connect|connect|timed? ?out|time-out|name or service|resolve|dns|refused|unreachable|no response|offline|unavailable|http 5\d\d|50\d|bad gateway|ssl|certificate/.test(said)) return MESSAGES.connection;
  return account ? MESSAGES.genericAccount : MESSAGES.generic;
}

const FROZEN_TEXT = 'Todo está frenado a propósito. Prendé todo de nuevo para ver las fuentes.';
const DOWN_TEXT = 'Prowlarr está apagado o no responde.';

export function createSources({ prowlarr, features = () => ({ enabled: { servers: {} } }), now = Date.now, log = () => {}, isFrozen = () => false, catalogTtlMs = CATALOG_TTL_MS }) {
  const api = guardProwlarr(prowlarr);
  const lastTest = new Map(); // id -> { at, ok }, solo en memoria
  const adding = new Set();
  const working = new Set();
  let catalog = null; // { at, items: [{ entry, search }] }, ya resumido
  let catalogLoading = null;

  const frozen = () => [503, { error: FROZEN_TEXT, code: 'down', stopped: true }];
  const down = () => [503, { error: DOWN_TEXT, code: 'down' }];

  /** De un error de Prowlarr a la respuesta, sin ningún dato de la fuente. */
  function failure(error) {
    if (error?.code === 'down') return down();
    if (error?.code === 'timeout') return [504, { error: 'Prowlarr tardó demasiado en responder. Probá de nuevo.', code: 'timeout' }];
    log(`Fuentes: Prowlarr respondió con un error (${error?.status ?? error?.code ?? 'desconocido'})`);
    return [502, { error: 'Prowlarr respondió con un error. Probá de nuevo en un momento.', code: 'error' }];
  }

  const optional = async (path) => {
    try {
      return await api('GET', path);
    } catch {
      return null;
    }
  };

  // --- Lista de "Tus fuentes" ---

  function sourceView(indexer, status, stats, at) {
    const id = indexer.id;
    const tested = lastTest.get(id) ?? null;
    let state = 'ok';
    let since = null;
    let retryAt = null;
    if (indexer.enable === false) state = 'paused';
    else if (status) {
      const failedAt = Date.parse(status.mostRecentFailure ?? status.initialFailure ?? '') || 0;
      if (!(tested?.ok && Date.parse(tested.at) > failedAt)) {
        state = 'failing';
        since = isoOf(status.initialFailure) ?? isoOf(status.mostRecentFailure);
        const till = Date.parse(status.disabledTill ?? '');
        retryAt = till > at ? new Date(till).toISOString() : null;
      }
    }
    return { id, name: text(indexer.name, 120), state, since, retryAt, grabsWeek: stats ? stats.get(id) ?? 0 : null, lastTest: tested };
  }

  function connectionWarnings(applications) {
    if (!applications) return [];
    const connected = new Set(applications.filter((app) => app?.syncLevel !== 'disabled').map((app) => String(app?.implementation ?? '').toLowerCase()));
    const warnings = [];
    const on = (id) => features().enabled.servers[id] !== false;
    if (on('radarr') && !connected.has('radarr')) warnings.push({ code: 'no-radarr', message: 'Prowlarr no está conectado con Radarr: lo que agregues no se usaría para las películas.' });
    if (on('sonarr') && !connected.has('sonarr')) warnings.push({ code: 'no-sonarr', message: 'Prowlarr no está conectado con Sonarr: lo que agregues no se usaría para las series.' });
    return warnings;
  }

  async function listSources() {
    if (isFrozen()) return frozen();
    let indexers;
    try {
      indexers = list(await api('GET', '/indexer'));
    } catch (error) {
      return failure(error);
    }
    const at = now();
    const startDate = encodeURIComponent(new Date(at - WEEK_MS).toISOString());
    const [statuses, stats, applications] = await Promise.all([optional('/indexerstatus'), optional(`/indexerstats?startDate=${startDate}`), optional('/applications')]);
    const statusOf = new Map(list(statuses).filter((entry) => positive(entry?.indexerId)).map((entry) => [entry.indexerId, entry]));
    const grabs = stats ? new Map(list(stats.indexers).filter((entry) => positive(entry?.indexerId)).map((entry) => [entry.indexerId, Number.isInteger(entry.numberOfGrabs) ? entry.numberOfGrabs : 0])) : null;
    const valid = indexers.filter((indexer) => positive(indexer?.id) && typeof indexer.name === 'string');
    const ids = new Set(valid.map((indexer) => indexer.id));
    for (const id of lastTest.keys()) if (!ids.has(id)) lastTest.delete(id);
    const sources = valid.map((indexer) => sourceView(indexer, statusOf.get(indexer.id), grabs, at)).sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
    return [200, { sources, warnings: connectionWarnings(Array.isArray(applications) ? applications : null) }];
  }

  // --- Catálogo ---

  async function fetchCatalog() {
    const schema = await api('GET', '/indexer/schema', undefined, { timeoutMs: SCHEMA_MS });
    const seen = new Set();
    const items = [];
    for (const raw of list(schema)) {
      const entry = summarizeSchemaEntry(raw);
      if (!entry || seen.has(entry.key)) continue;
      seen.add(entry.key);
      items.push({ entry, search: searchable(entry.name) });
    }
    items.sort((a, b) => a.entry.name.localeCompare(b.entry.name, 'es', { sensitivity: 'base' }));
    return items;
  }

  /** Una hora en memoria, resumido (no los 6,5 MB). Consultas a la vez comparten una sola. Un fallo no se guarda. */
  function loadCatalog() {
    if (catalog && now() - catalog.at < catalogTtlMs) return Promise.resolve(catalog.items);
    catalogLoading ??= fetchCatalog()
      .then((items) => {
        catalog = { at: now(), items };
        return items;
      })
      .catch((error) => {
        if (catalog) return catalog.items; // si ya había uno viejo, se sigue con ese
        throw error;
      })
      .finally(() => {
        catalogLoading = null;
      });
    return catalogLoading;
  }

  async function catalogPage({ q = '', kind = 'all', offset = '' } = {}) {
    const term = typeof q === 'string' ? q.trim().replace(/\s+/g, ' ') : '';
    if ([...term].length > MAX_QUERY) return [400, { error: `Escribí hasta ${MAX_QUERY} letras para buscar.`, code: 'bad-query' }];
    if (!['all', 'open', 'account'].includes(kind)) return [400, { error: 'Filtro inválido.', code: 'bad-kind' }];
    const start = offset === '' || offset === undefined || offset === null ? 0 : /^\d{1,6}$/.test(String(offset)) ? Number(offset) : -1;
    if (start < 0) return [400, { error: 'Posición inválida.', code: 'bad-offset' }];
    if (isFrozen()) return frozen();
    let items;
    try {
      items = await loadCatalog();
    } catch (error) {
      return failure(error);
    }
    const existing = await optional('/indexer');
    const added = new Set(list(existing).map((indexer) => indexer?.definitionName));
    const words = searchable(term).split(' ').filter(Boolean);
    const found = items.filter(({ entry, search }) => (kind === 'all' || (kind === 'account') === entry.account) && words.every((word) => search.includes(word)));
    const page = found.slice(start, start + PAGE_SIZE).map(({ entry }) => ({ ...entry, added: added.has(entry.key), fields: entry.fields.map((field) => ({ ...field })) }));
    const next = start + page.length;
    return [200, { items: page, total: found.length, offset: start, nextOffset: next < found.length ? next : null }];
  }

  // --- Agregar ---

  function cleanFields(fields) {
    if (fields === undefined || fields === null) return {};
    if (!plain(fields) || Object.keys(fields).length > MAX_FIELDS) return null;
    const clean = {};
    for (const [name, value] of Object.entries(fields)) {
      if (typeof value !== 'string' || value.length > MAX_FIELD_VALUE) return null;
      clean[name] = value;
    }
    return clean;
  }

  async function addSource(body, { local = false } = {}) {
    const key = typeof body?.key === 'string' ? body.key.trim() : '';
    if (!key || key.length > 120) return [400, { error: 'Elegí una fuente del catálogo.', code: 'bad-key' }];
    const provided = cleanFields(body.fields);
    if (!provided) return [400, { error: 'Los datos de la fuente no son válidos.', code: 'bad-field' }];
    if (adding.has(key)) return [409, { error: 'Esa fuente ya se está agregando.', code: 'in-progress' }];
    adding.add(key);
    try {
      return await doAdd(key, provided, local);
    } finally {
      adding.delete(key);
    }
  }

  async function doAdd(key, provided, local) {
    if (isFrozen()) return frozen();
    let raw;
    try {
      // Siempre la definición fresca de Prowlarr: nada de lo que dice el cliente decide qué se crea.
      raw = list(await api('GET', '/indexer/schema', undefined, { timeoutMs: SCHEMA_MS })).find((item) => item?.definitionName === key && summarizeSchemaEntry(item));
    } catch (error) {
      return failure(error);
    }
    const entry = raw ? summarizeSchemaEntry(raw) : null;
    if (!entry) return [404, { error: 'Esa fuente no está en el catálogo.', code: 'not-found' }];
    if (entry.blocked === 'captcha') return [422, { error: 'Esa fuente pide un captcha: se agrega desde Prowlarr, en Ajustes avanzados.', code: 'captcha' }];
    // Una contraseña por HTTP viajaría sin cifrar desde el celular: las fuentes con cuenta solo se agregan desde la PC.
    if (entry.account && !local) return [403, { error: 'Esa fuente pide una cuenta: se agrega desde la app de la PC, para que la clave no viaje sin cifrar por la red.', code: 'pc-only' }];
    const allowed = new Set(entry.fields.map((field) => field.name));
    for (const name of Object.keys(provided)) if (!allowed.has(name)) return [400, { error: 'Esa fuente no pide ese dato.', code: 'bad-field' }];

    let existing;
    let profiles;
    try {
      existing = list(await api('GET', '/indexer'));
      profiles = list(await api('GET', '/appprofile'));
    } catch (error) {
      return failure(error);
    }
    if (existing.some((indexer) => indexer?.definitionName === key)) return [409, { error: 'Esa fuente ya está agregada.', code: 'already-added' }];
    const profileId = positive(profiles.find((profile) => positive(profile?.id))?.id);
    if (!profileId) return [422, { error: 'Prowlarr todavía no tiene un perfil de aplicaciones. Abrilo una vez para que lo cree.', code: 'no-profile' }];

    const indexer = {
      ...structuredClone(raw),
      enable: true,
      appProfileId: profileId,
      priority: DEFAULT_PRIORITY,
      fields: list(raw.fields).map((field) => (Object.hasOwn(provided, field?.name) && provided[field.name] !== '' ? { ...field, value: provided[field.name] } : field)),
    };
    const done = (created, recovered) => {
      const id = positive(created?.id);
      if (id) lastTest.set(id, { at: new Date(now()).toISOString(), ok: true });
      log('Fuentes: se agregó una fuente');
      return [201, { ok: true, id, name: text(created?.name, 120) || entry.name, ...(recovered ? { recovered: true } : {}) }];
    };
    try {
      return done(await api('POST', '/indexer', indexer, { timeoutMs: LONG_MS }), false);
    } catch (error) {
      if (error?.status === 400 && error.validation) {
        log('Fuentes: no se pudo agregar, la prueba falló');
        return [422, { error: describeFailure(error.validation, { account: entry.account }), code: 'test-failed' }];
      }
      if (error?.code === 'timeout') {
        // Se cortó por tiempo: antes de decir que falló, se mira si quedó agregada.
        try {
          const found = list(await api('GET', '/indexer')).find((item) => item?.definitionName === key);
          if (found) return done(found, true);
        } catch {
          return [504, { error: 'La fuente tardó demasiado y no se pudo confirmar si quedó agregada. Mirá la lista de tus fuentes.', code: 'timeout' }];
        }
        log('Fuentes: no se pudo agregar, tardó demasiado');
        return [504, { error: 'La fuente tardó demasiado en responder y no se agregó. Probá de nuevo más tarde.', code: 'timeout' }];
      }
      return failure(error);
    }
  }

  // --- Probar, pausar, reanudar y quitar ---

  const NOT_THERE = [404, { error: 'Esa fuente ya no está en Prowlarr.', code: 'not-found' }];

  /** Una acción a la vez por fuente: un doble toque o dos dispositivos no se pisan. */
  async function onSource(id, action) {
    if (isFrozen()) return frozen();
    if (working.has(id)) return [409, { error: 'Ya se está haciendo algo con esa fuente.', code: 'busy' }];
    working.add(id);
    try {
      let indexer;
      try {
        indexer = await api('GET', `/indexer/${id}`);
      } catch (error) {
        return error?.status === 404 ? NOT_THERE : failure(error);
      }
      if (!plain(indexer) || indexer.id !== id) return NOT_THERE;
      return await action(indexer);
    } finally {
      working.delete(id);
    }
  }

  const testSource = (id) =>
    onSource(id, async (indexer) => {
      try {
        await api('POST', '/indexer/test', indexer, { timeoutMs: LONG_MS });
      } catch (error) {
        if (error?.status === 400 && error.validation) {
          lastTest.set(id, { at: new Date(now()).toISOString(), ok: false });
          return [422, { error: describeFailure(error.validation, { account: ['private', 'semiPrivate'].includes(indexer.privacy) }), code: 'test-failed' }];
        }
        if (error?.code === 'timeout') lastTest.set(id, { at: new Date(now()).toISOString(), ok: false });
        return failure(error);
      }
      lastTest.set(id, { at: new Date(now()).toISOString(), ok: true });
      return [200, { ok: true, id, message: 'La fuente responde bien.', lastTest: lastTest.get(id) }];
    });

  const setEnabled = (id, enable) =>
    onSource(id, async (indexer) => {
      if ((indexer.enable !== false) === enable) return [200, { ok: true, id, message: enable ? 'La fuente ya estaba activa.' : 'La fuente ya estaba en pausa.' }];
      try {
        await api('PUT', `/indexer/${id}?forceSave=true`, { ...indexer, enable }, { timeoutMs: LONG_MS });
      } catch (error) {
        return failure(error);
      }
      log(enable ? 'Fuentes: se reanudó una fuente' : 'Fuentes: se pausó una fuente');
      return [200, { ok: true, id, message: enable ? 'La fuente se reanudó.' : 'La fuente quedó en pausa.' }];
    });

  const removeSource = (id) =>
    onSource(id, async () => {
      try {
        await api('DELETE', `/indexer/${id}`, undefined, { timeoutMs: LONG_MS });
      } catch (error) {
        return error?.status === 404 ? NOT_THERE : failure(error);
      }
      lastTest.delete(id);
      log('Fuentes: se quitó una fuente');
      return [200, { ok: true, id, message: 'Se quitó la fuente. No se tocó nada de tus descargas ni de tu biblioteca.' }];
    });

  return {
    /** GET /api/sources. [status, body]. */
    list: listSources,
    /** GET /api/sources/catalog?q=&kind=&offset=. */
    catalog: catalogPage,
    /** POST /api/sources { key, fields? }. `local`: viene de la app de esta PC. */
    add: addSource,
    test: testSource,
    pause: (id) => setEnabled(id, false),
    resume: (id) => setEnabled(id, true),
    remove: removeSource,
  };
}
