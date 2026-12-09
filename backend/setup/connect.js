// "Conectar los programas entre sí", all through their APIs on 127.0.0.1, safe to run again: what is already the same is
// left ("ya estaba"), what is there but different is reported and not touched ("kept"), with one exception that is
// raised and never lowered (the Latino profile's minimum, in quality.js).
//   - Radarr and Sonarr: root folder (the folder the person chose), qBittorrent as the download client with its own
//     category (finished and failed downloads removed) and Jellyfin-friendly names: Título (Año).
//   - qBittorrent: the categories "radarr" and "tv-sonarr" inside the downloads folder.
//   - Prowlarr: Radarr and Sonarr as applications with full sync. INDEXERS ARE NEVER ADDED: the person does that.
//   - Bazarr: Radarr and Sonarr, monitored items only, "sin-subs" excluded. Its subtitle sources are the person's.
//   - Jellyfin: libraries "Películas" and "Series" with the chosen folders, in Spanish, and the API key the app uses.
// Nothing here moves, renames or deletes anything in the chosen folders.
import { APPS, AppError, appUrl, client, fieldValue, isLocal, isLocalUrl, outcome, readApiKey, samePath, servarr, withFields } from './apps.js';
import { JELLYFIN_LANGUAGE, jellyfinLogin } from './accounts.js';
import { portOf } from './ports.js';
import { CATEGORIES, qbitLogin, qbitOpenLocally } from './qbit.js';

export const NAMING = {
  radarr: {
    flag: 'renameMovies',
    wanted: { standardMovieFormat: '{Movie Title} ({Release Year})', movieFolderFormat: '{Movie Title} ({Release Year})' },
    extra: { replaceIllegalCharacters: true, colonReplacementFormat: 'dash' },
  },
  sonarr: {
    flag: 'renameEpisodes',
    wanted: {
      standardEpisodeFormat: '{Series TitleYear} - S{season:00}E{episode:00} - {Episode CleanTitle}',
      dailyEpisodeFormat: '{Series TitleYear} - {Air-Date} - {Episode CleanTitle}',
      animeEpisodeFormat: '{Series TitleYear} - S{season:00}E{episode:00} - {Episode CleanTitle}',
      seriesFolderFormat: '{Series TitleYear}',
      seasonFolderFormat: 'Season {season:00}',
    },
    extra: { replaceIllegalCharacters: true },
  },
};
const CATEGORY_FIELD = { radarr: 'movieCategory', sonarr: 'tvCategory' };
const failText = (err) => (err instanceof AppError ? err.message : 'algo falló');

// ---------- Radarr and Sonarr ----------

async function rootFolder(api, folder) {
  const roots = await api('GET', '/rootfolder');
  if (roots.some((r) => samePath(r.path, folder))) return `carpeta ${folder} (ya estaba)`;
  await api('POST', '/rootfolder', { path: folder });
  return `carpeta ${folder}`;
}

async function naming(id, api) {
  const n = NAMING[id];
  const current = await api('GET', '/config/naming');
  const same = Object.entries(n.wanted).every(([k, v]) => current[k] === v);
  if (current[n.flag] && same) return { text: 'nombres Título (Año) (ya estaban)' };
  // Renaming off is how it comes: never chosen, so it is set. Turned on with other names is somebody's choice.
  if (current[n.flag] && !same) return { text: 'tiene otros formatos de nombres y no se cambiaron', kept: true };
  await api('PUT', '/config/naming', { ...current, ...n.extra, ...n.wanted, [n.flag]: true });
  return { text: 'nombres Título (Año)' };
}

async function downloadClient(id, api, qbitCreds, ctx) {
  const port = portOf('qbittorrent', ctx.ports);
  const category = CATEGORIES[id];
  const field = CATEGORY_FIELD[id];
  const clients = await api('GET', '/downloadclient');
  const found = clients.find((c) => c.implementation === 'QBittorrent');
  if (found) {
    const same = isLocal(fieldValue(found, 'host')) && Number(fieldValue(found, 'port')) === port && fieldValue(found, field) === category;
    return same ? { text: `qBittorrent con categoría ${category} (ya estaba)` } : { text: `ya tiene qBittorrent como cliente con otra configuración y no se cambió`, kept: true };
  }
  // A qBittorrent that was already there and lets this PC in without a password needs no login.
  if (!qbitCreds && !(await qbitOpenLocally(ctx.fetchImpl, appUrl('qbittorrent', ctx)))) {
    return { text: 'no pude conectarlo con qBittorrent: ya estaba instalado y pide usuario y contraseña, que este instalador no conoce. Cargalo vos en Settings → Download Clients', kept: true };
  }
  const schema = (await api('GET', '/downloadclient/schema')).find((s) => s.implementation === 'QBittorrent');
  if (!schema) throw new AppError('no tiene qBittorrent entre sus clientes');
  const body = withFields({ ...schema, name: 'qBittorrent', enable: true, priority: 1, removeCompletedDownloads: true, removeFailedDownloads: true }, {
    host: '127.0.0.1',
    port,
    username: qbitCreds?.username ?? '',
    password: qbitCreds?.password ?? '',
    [field]: category,
  });
  // Saved even if qBittorrent is closed now: it is checked again on each download.
  await api('POST', '/downloadclient?forceSave=true', body);
  return { text: `qBittorrent con categoría ${category}, quitando descargas completadas y fallidas` };
}

async function connectArr(id, ctx) {
  const api = await servarr(id, ctx);
  const parts = [];
  let kept = false;
  parts.push(await rootFolder(api, id === 'radarr' ? ctx.folders.movies : ctx.folders.series));
  const names = await naming(id, api);
  kept ||= Boolean(names.kept);
  parts.push(names.text);
  if (ctx.available.includes('qbittorrent')) {
    const dc = await downloadClient(id, api, ctx.qbitCreds, ctx);
    kept ||= Boolean(dc.kept);
    parts.push(dc.text);
  }
  return outcome(id, kept ? 'kept' : 'done', `${APPS[id].name}: ${parts.join('; ')}.`);
}

// ---------- Prowlarr ----------

async function connectProwlarr(ctx) {
  const api = await servarr('prowlarr', ctx);
  const apps = await api('GET', '/applications');
  const parts = [];
  let kept = false;
  for (const id of ['radarr', 'sonarr'].filter((i) => ctx.available.includes(i))) {
    const name = APPS[id].name;
    const found = apps.find((a) => a.implementation === name);
    if (found) {
      if (isLocalUrl(fieldValue(found, 'baseUrl'), portOf(id, ctx.ports))) parts.push(`${name} (ya estaba)`);
      else {
        kept = true;
        parts.push(`${name} ya estaba conectado a otra dirección y no se cambió`);
      }
      continue;
    }
    const schema = (await api('GET', '/applications/schema')).find((s) => s.implementation === name);
    if (!schema) throw new AppError(`no tiene ${name} entre sus aplicaciones`);
    await api('POST', '/applications', withFields({ ...schema, name, syncLevel: 'fullSync' }, {
      prowlarrUrl: appUrl('prowlarr', ctx),
      baseUrl: appUrl(id, ctx),
      apiKey: await readApiKey(id, ctx),
    }));
    parts.push(`${name} (sincronización completa)`);
  }
  if (!parts.length) return outcome('prowlarr', 'kept', 'Prowlarr: no hay Radarr ni Sonarr para conectar.');
  return outcome('prowlarr', kept ? 'kept' : 'done', `Prowlarr: conectado a ${parts.join(' y ')}.`);
}

// ---------- Bazarr ----------

const SUBTITLE_PROFILE = (() => {
  const item = (id, language) => ({ id, language, audio_exclude: 'False', audio_only_include: 'False', hi: 'False', forced: 'False' });
  return { profileId: 1, name: 'Spanish then English', cutoff: 1, items: [item(1, 'es'), item(2, 'en')], mustContain: [], mustNotContain: [], originalFormat: 0, tag: null };
})();

async function connectBazarr(ctx) {
  const api = client(ctx.fetchImpl, appUrl('bazarr', ctx), { 'X-API-KEY': await readApiKey('bazarr', ctx) });
  const settings = await api('GET', '/api/system/settings');
  const form = [];
  const parts = [];
  let kept = false;
  for (const id of ['radarr', 'sonarr'].filter((i) => ctx.available.includes(i))) {
    const s = settings?.[id] ?? {};
    const name = APPS[id].name;
    if (settings?.general?.[`use_${id}`]) {
      if (isLocal(s.ip) && Number(s.port) === portOf(id, ctx.ports)) parts.push(`${name} (ya estaba)`);
      else {
        kept = true;
        parts.push(`${name} ya estaba conectado a otra dirección y no se cambió`);
      }
      continue;
    }
    form.push(
      [`settings-general-use_${id}`, 'true'],
      [`settings-${id}-ip`, '127.0.0.1'],
      [`settings-${id}-port`, String(portOf(id, ctx.ports))],
      [`settings-${id}-apikey`, await readApiKey(id, ctx)],
      // Only what is monitored: an imported library is left out.
      [`settings-${id}-only_monitored`, 'true'],
      ...(id === 'radarr' ? [['settings-radarr-sync_only_monitored_movies', 'true']] : [['settings-sonarr-sync_only_monitored_series', 'true'], ['settings-sonarr-sync_only_monitored_episodes', 'true']]),
    );
    // Requests made without subtitles are tagged: Bazarr leaves them out.
    const tags = new Set([...(Array.isArray(s.excluded_tags) ? s.excluded_tags : []), 'sin-subs']);
    for (const t of tags) form.push([`settings-${id}-excluded_tags`, t]);
    parts.push(`${name} (solo lo monitoreado)`);
  }
  const profiles = await api('GET', '/api/system/languages/profiles').catch(() => null);
  if (Array.isArray(profiles) && profiles.length === 0) {
    form.push(
      ['languages-enabled', 'es'],
      ['languages-enabled', 'en'],
      ['languages-profiles', JSON.stringify([SUBTITLE_PROFILE])],
      ['settings-general-serie_default_enabled', 'true'],
      ['settings-general-serie_default_profile', '1'],
      ['settings-general-movie_default_enabled', 'true'],
      ['settings-general-movie_default_profile', '1'],
    );
    parts.push('perfil de idiomas "Spanish then English" (español y, si no hay, inglés)');
  } else if (Array.isArray(profiles)) parts.push('perfiles de idiomas (ya tenía)');
  if (form.length) await api('POST', '/api/system/settings', undefined, { form });
  if (!parts.length) return outcome('bazarr', 'kept', 'Bazarr: no hay Radarr ni Sonarr para conectar.');
  return outcome('bazarr', kept ? 'kept' : 'done', `Bazarr: ${parts.join('; ')}. Las fuentes de subtítulos las cargás vos en Bazarr → Settings → Providers.`);
}

// ---------- qBittorrent ----------

/** The API key qBittorrent gives for the Telegram bot (it uses it to pause downloads), or null if this version has none. */
async function rotateApiKey(session) {
  try {
    const out = await session.call('POST', '/api/v2/app/rotateAPIKey');
    const text = typeof out === 'string' ? out : JSON.stringify(out ?? '');
    return /qbt_[A-Za-z0-9]{8,}/.exec(text)?.[0] ?? null;
  } catch {
    return null;
  }
}

async function connectQbit(ctx) {
  const base = appUrl('qbittorrent', ctx);
  let session = null;
  try {
    session = await qbitLogin(ctx.fetchImpl, ctx.qbitCreds ?? { username: '', password: '' }, base);
  } catch (err) {
    return { result: outcome('qbittorrent', 'failed', `qBittorrent: ${err.status ? err.message : 'no está abierto: abrilo y volvé a intentar'}.`) };
  }
  // With the local bypass, any login works; without it, only this engine's own.
  if (!session && !(await qbitOpenLocally(ctx.fetchImpl, base))) {
    return { result: outcome('qbittorrent', ctx.qbitCreds ? 'failed' : 'kept', ctx.qbitCreds ? 'qBittorrent: no me dejó entrar con su usuario y contraseña.' : 'qBittorrent: ya estaba instalado y pide usuario y contraseña, que este instalador no conoce: no se le crearon las categorías.') };
  }
  const authed = session ?? { call: (method, urlPath, form) => client(ctx.fetchImpl, base, { Referer: base })(method, urlPath, undefined, form ? { form } : {}), logout: async () => {} };
  try {
    const have = (await authed.call('GET', '/api/v2/torrents/categories')) ?? {};
    const parts = [];
    for (const cat of [CATEGORIES.radarr, CATEGORIES.sonarr]) {
      if (have[cat]) {
        parts.push(`${cat} (ya estaba)`);
        continue;
      }
      await authed.call('POST', '/api/v2/torrents/createCategory', { category: cat, savePath: `${ctx.folders.downloads.replace(/[\\/]+$/, '')}\\${cat}` });
      parts.push(cat);
    }
    const prefs = (await authed.call('GET', '/api/v2/app/preferences')) ?? {};
    // `ctx.rotateKey === false` (the care's check): the key the bot uses is never changed behind its back.
    const apiKey = ctx.qbitCreds && session && ctx.rotateKey !== false ? await rotateApiKey(session) : null;
    const note = prefs.bypass_local_auth === false ? ' Pide contraseña también desde esta PC: la app no va a poder pausar descargas.' : '';
    return { result: outcome('qbittorrent', note ? 'kept' : 'done', `qBittorrent: categorías ${parts.join(' y ')}, dentro de las descargas.${note}`), apiKey };
  } finally {
    await authed.logout();
  }
}

// ---------- Jellyfin ----------

const LIBRARIES = [
  { role: 'movies', name: 'Películas', type: 'movies' },
  { role: 'series', name: 'Series', type: 'tvshows' },
];

/** Jellyfin's libraries and the API key of the app (jellyfin.key). Returns { result, key }. */
async function connectJellyfin(ctx) {
  const session = await jellyfinLogin(ctx, ctx.admin);
  if (!session) return { result: outcome('jellyfin', 'kept', 'Jellyfin: ya tenía otro administrador, así que no pude crear las bibliotecas ni la clave de la app. Entrá a Jellyfin, creá las bibliotecas Películas y Series, y cargá una clave de API en Ajustes de la app.') };
  try {
    const libraries = await session.api('GET', '/Library/VirtualFolders');
    const parts = [];
    let kept = false;
    for (const lib of LIBRARIES) {
      const folder = ctx.folders[lib.role];
      if (libraries.some((l) => (l.Locations ?? []).some((loc) => samePath(loc, folder)))) {
        parts.push(`${lib.name} (ya estaba)`);
        continue;
      }
      if (libraries.some((l) => l.Name === lib.name)) {
        kept = true;
        parts.push(`ya hay una biblioteca "${lib.name}" con otras carpetas y no se cambió`);
        continue;
      }
      const query = new URLSearchParams({ name: lib.name, collectionType: lib.type, paths: folder, refreshLibrary: 'true' });
      await session.api('POST', `/Library/VirtualFolders?${query}`, { LibraryOptions: { PreferredMetadataLanguage: JELLYFIN_LANGUAGE.PreferredMetadataLanguage, MetadataCountryCode: JELLYFIN_LANGUAGE.MetadataCountryCode, EnableRealtimeMonitor: true } });
      parts.push(`${lib.name} en ${folder}`);
    }
    const key = await ensureJellyfinKey(session, ctx);
    return { result: outcome('jellyfin', kept ? 'kept' : 'done', `Jellyfin: bibliotecas ${parts.join(' y ')}, en español.`), key };
  } finally {
    await session.logout();
  }
}

/** The key the app uses to see who is watching: made by API, kept in jellyfin.key. One that already works is kept. */
async function ensureJellyfinKey(session, ctx) {
  const current = await ctx.readKey?.();
  if (current) {
    const ok = await client(ctx.fetchImpl, appUrl('jellyfin', ctx), { Authorization: `MediaBrowser Token="${current}"` })('GET', '/Devices').then(() => true, () => false);
    if (ok) return null;
  }
  await session.api('POST', `/Auth/Keys?${new URLSearchParams({ app: 'LP Cine Vault' })}`);
  const keys = await session.api('GET', '/Auth/Keys');
  const mine = (keys?.Items ?? []).filter((k) => k.AppName === 'LP Cine Vault').at(-1);
  return typeof mine?.AccessToken === 'string' && /^[A-Za-z0-9]{16,128}$/.test(mine.AccessToken) ? mine.AccessToken : null;
}

// ---------- All of it ----------

/**
 * Connects what is `ctx.available`. ctx: fetchImpl, read, ports, folders, available, qbitCreds ({ username, password } or
 * null), admin (the Jellyfin administrator), readKey, rotateKey (false: never rotate qBittorrent's API key). Returns { results: one line per program, jellyfinKey, qbitApiKey }.
 */
export async function applyConnect(ctx) {
  const results = [];
  let jellyfinKey = null;
  let qbitApiKey = null;
  const step = async (id, task) => {
    try {
      const r = await task();
      if (r) results.push(r);
    } catch (err) {
      results.push(outcome(id, 'failed', `${APPS[id]?.name ?? id}: ${failText(err)}.`));
    }
  };
  if (ctx.available.includes('qbittorrent')) {
    await step('qbittorrent', async () => {
      const out = await connectQbit(ctx);
      qbitApiKey = out.apiKey ?? null;
      return out.result;
    });
  }
  for (const id of ['radarr', 'sonarr']) if (ctx.available.includes(id)) await step(id, () => connectArr(id, ctx));
  if (ctx.available.includes('prowlarr')) await step('prowlarr', () => connectProwlarr(ctx));
  if (ctx.available.includes('bazarr')) await step('bazarr', () => connectBazarr(ctx));
  if (ctx.available.includes('jellyfin')) {
    await step('jellyfin', async () => {
      const out = await connectJellyfin(ctx);
      jellyfinKey = out.key ?? null;
      return out.result;
    });
  }
  return { results, jellyfinKey, qbitApiKey };
}
