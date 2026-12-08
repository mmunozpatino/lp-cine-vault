// The accounts. Jellyfin's administrator and the app use the user name and password the person chose. Radarr, Sonarr,
// Prowlarr, Bazarr and qBittorrent get a user name and password generated at random, which the person never sees: they
// are kept in <datos>\programs.json (only this Windows user can read it) and used by the app and by the connections
// between the programs. Passwords are sent to 127.0.0.1 and nowhere else, and never appear in a result, a log or an error.
//
// A program that was already on the PC (not in installedByUs) is never given a password or any other change: if that
// leaves something unconnected, the caller says so in `notes`.
import path from 'node:path';
import { APPS, AppError, appUrl, client, outcome, readApiKey, servarr } from './apps.js';
import { iniGet, iniSet, qbitCategories, qbitCategoriesPath, qbitConfig, qbitIniPath, qbitLogin, qbitPasswordHash, iniWebUiOn, webUiEntries } from './qbit.js';
import { portOf } from './ports.js';

export const USER_RULE = 'El usuario tiene que tener entre 3 y 40 letras, números o . _ - @, sin espacios.';
export const PASSWORD_RULE = 'La contraseña tiene que tener entre 8 y 128 caracteres.';
export const validUser = (u) => typeof u === 'string' && /^[A-Za-z0-9._@-]{3,40}$/.test(u);
export const validPassword = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 128 && !/[\0\r\n]/.test(p);

// Spanish for the server and for what Jellyfin looks up about each movie and series.
export const JELLYFIN_LANGUAGE = { UICulture: 'es-AR', MetadataCountryCode: 'AR', PreferredMetadataLanguage: 'es' };
const JELLYFIN_CLIENT = 'MediaBrowser Client="LP Cine Vault", Device="Instalador", DeviceId="lp-cine-vault-setup", Version="1"';

/** Jellyfin's API for this run (ctx: fetchImpl and ports), with a session token or without one. */
export const jellyfin = (ctx, token) => client(ctx.fetchImpl, appUrl('jellyfin', ctx), { Authorization: token ? `${JELLYFIN_CLIENT}, Token="${token}"` : JELLYFIN_CLIENT });

/** Logs in to Jellyfin. Returns { api, token, logout } or null if these user and password don't work. */
export async function jellyfinLogin(ctx, creds) {
  let auth;
  try {
    auth = await jellyfin(ctx)('POST', '/Users/AuthenticateByName', { Username: creds.username, Pw: creds.password });
  } catch (err) {
    if (err.status === 401 || err.status === 400) return null;
    throw err;
  }
  if (!auth?.AccessToken) return null;
  const api = jellyfin(ctx, auth.AccessToken);
  return { api, token: auth.AccessToken, user: auth.User, logout: () => api('POST', '/Sessions/Logout').catch(() => {}) };
}

const servarrSet = (host) => Boolean(host?.username) && !['none', '', null, undefined].includes(String(host?.authenticationMethod ?? '').toLowerCase());
const bazarrSet = (settings) => ['basic', 'form'].includes(String(settings?.auth?.type ?? '').toLowerCase()) && Boolean(settings?.auth?.username);

async function bazarrApi(ctx) {
  return client(ctx.fetchImpl, appUrl('bazarr', ctx), { 'X-API-KEY': await readApiKey('bazarr', ctx) });
}

/** Forms login on Radarr, Sonarr or Prowlarr, required also from this PC. The API key keeps working for the next steps. */
async function applyServarr(id, creds, ours, ctx) {
  const api = await servarr(id, ctx);
  const host = await api('GET', '/config/host');
  const name = APPS[id].name;
  if (!ours) return outcome(id, 'kept', `${name}: ya estaba instalado: no se le cambió el usuario ni la contraseña.`);
  if (servarrSet(host) && host.username === creds.username) return outcome(id, 'already', `${name}: ya tenía su usuario y contraseña.`);
  await api('PUT', `/config/host/${host.id ?? 1}`, {
    ...host,
    authenticationMethod: 'forms',
    authenticationRequired: 'enabled',
    username: creds.username,
    password: creds.password,
    passwordConfirmation: creds.password,
  });
  return outcome(id, 'done', `${name}: quedó con su usuario y contraseña propios, pedidos también desde esta PC.`);
}

async function applyBazarr(creds, ours, ctx) {
  const api = await bazarrApi(ctx);
  const settings = await api('GET', '/api/system/settings');
  if (!ours) return outcome('bazarr', 'kept', 'Bazarr: ya estaba instalado: no se le cambió el usuario ni la contraseña.');
  if (bazarrSet(settings) && settings.auth.username === creds.username) return outcome('bazarr', 'already', 'Bazarr: ya tenía su usuario y contraseña.');
  await api('POST', '/api/system/settings', undefined, { form: [['settings-auth-type', 'form'], ['settings-auth-username', creds.username], ['settings-auth-password', creds.password]] });
  return outcome('bazarr', 'done', 'Bazarr: quedó con su usuario y contraseña propios.');
}

/** Jellyfin's first-run wizard, the same calls its own page makes. If it was done before, only checks the login. */
async function applyJellyfin(creds, ctx) {
  const api = jellyfin(ctx);
  const info = await api('GET', '/System/Info/Public');
  if (info?.StartupWizardCompleted) {
    const session = await jellyfinLogin(ctx, creds);
    if (session) {
      await session.logout();
      return outcome('jellyfin', 'already', 'Jellyfin: ya tenía este administrador.');
    }
    return outcome('jellyfin', 'kept', 'Jellyfin: ya tenía otro administrador, y no se le cambió la contraseña. Entrá con ese administrador desde Jellyfin si querés usar este usuario.');
  }
  await api('POST', '/Startup/Configuration', JELLYFIN_LANGUAGE);
  await api('GET', '/Startup/User');
  await api('POST', '/Startup/User', { Name: creds.username, Password: creds.password });
  // Remote access stays on so Tailscale works; the firewall keeps it to this PC, the local network and Tailscale.
  // Never UPnP: no ports are opened in the router.
  await api('POST', '/Startup/RemoteAccess', { EnableRemoteAccess: true, EnableAutomaticPortMapping: false });
  await api('POST', '/Startup/Complete');
  return outcome('jellyfin', 'done', 'Jellyfin: quedó su administrador, en español.');
}

// ---------- qBittorrent: its own settings file, written only while it is closed ----------

async function readIni(ctx) {
  try {
    return await ctx.read(qbitIniPath(ctx.appData), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new AppError('no pude leer su configuración');
  }
}

/**
 * Gives a qBittorrent this engine installed its settings and its generated user and password. Needs it closed (it rewrites
 * its file when it exits). Returns { status, text }; 'done' and 'already' are fine. Never touches one that was already there.
 */
export async function configureQbit({ creds, ctx, ours }) {
  if (!ours) return outcome('qbittorrent', 'kept', 'qBittorrent: ya estaba instalado: no se le cambió el usuario ni la contraseña.');
  const file = qbitIniPath(ctx.appData);
  const ini = await readIni(ctx);
  if (ini !== null && iniGet(ini, 'Preferences', 'WebUI\\Username') === creds.username && iniWebUiOn(ini) && iniGet(ini, 'Preferences', 'WebUI\\Address') === '127.0.0.1') {
    return outcome('qbittorrent', 'already', 'qBittorrent: ya tenía su usuario y contraseña.');
  }
  if (await ctx.isRunning('qbittorrent.exe')) {
    return outcome('qbittorrent', 'failed', 'qBittorrent: está abierto y su contraseña solo se puede poner con el programa cerrado. Cerralo (también desde su ícono al lado del reloj: Salir) y volvé a intentar.');
  }
  const hash = qbitPasswordHash(creds.password);
  const port = portOf('qbittorrent', ctx.ports);
  await ctx.mkdir(path.win32.dirname(file), { recursive: true });
  if (ini === null) {
    await ctx.writeFile(file, qbitConfig({ downloads: ctx.folders.downloads, passwordHash: hash, username: creds.username, port }), 'utf8');
    await ctx.writeFile(qbitCategoriesPath(ctx.appData), qbitCategories(ctx.folders.downloads), { encoding: 'utf8', flag: 'wx' }).catch(() => {});
  } else {
    await ctx.writeFile(file, iniSet(ini, 'Preferences', webUiEntries(creds.username, hash, port)), 'utf8');
  }
  return outcome('qbittorrent', 'done', 'qBittorrent: quedó con su usuario y contraseña propios, escuchando solo en esta PC.');
}

/**
 * Sets the accounts of the programs that are `available`. `ours`: ids of the programs this engine installed; `generated`:
 * { id: { username, password } } for them; `admin`: the user and password the person chose (Jellyfin). Returns one line
 * per program. qBittorrent is not here: its file is written by configureQbit, before it is opened.
 */
export async function applyAccounts({ available, ours, generated, admin }, ctx) {
  const results = [];
  const run = async (id, task) => {
    try {
      results.push(await task());
    } catch (err) {
      results.push(outcome(id, 'failed', `${APPS[id].name}: ${err instanceof AppError ? err.message : 'algo falló'}.`));
    }
  };
  for (const id of ['radarr', 'sonarr', 'prowlarr']) if (available.includes(id)) await run(id, () => applyServarr(id, generated[id], ours.includes(id), ctx));
  if (available.includes('bazarr')) await run('bazarr', () => applyBazarr(generated.bazarr, ours.includes('bazarr'), ctx));
  if (available.includes('jellyfin')) await run('jellyfin', () => applyJellyfin(admin, ctx));
  return results;
}

/** The qBittorrent session for the connections: this engine's generated login, or none at all if it lets this PC in. */
export async function qbitSession(ctx, creds) {
  if (creds) return qbitLogin(ctx.fetchImpl, creds, appUrl('qbittorrent', ctx));
  return null;
}
