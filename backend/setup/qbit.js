// qBittorrent: its WebUI session, and its own settings file (%APPDATA%\qBittorrent\qBittorrent.ini), which is the only way
// to give it a first password. That file is only written with qBittorrent closed: it rewrites it when it exits.
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import path from 'node:path';
import { AppError, client } from './apps.js';
import { DEFAULT_PORTS, TORRENT_PORT, localUrl } from './ports.js';

export const CATEGORIES = { radarr: 'radarr', sonarr: 'tv-sonarr' };

export const qbitIniPath = (appData) => path.win32.join(appData, 'qBittorrent', 'qBittorrent.ini');
export const qbitCategoriesPath = (appData) => path.win32.join(appData, 'qBittorrent', 'categories.json');

/** qBittorrent's PBKDF2 value: @ByteArray(salt:hash), SHA-512, 100000 rounds. */
export function qbitPasswordHash(password, salt = randomBytes(16)) {
  const hash = pbkdf2Sync(String(password), salt, 100_000, 64, 'sha512');
  return `@ByteArray(${salt.toString('base64')}:${hash.toString('base64')})`;
}

const iniValue = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
/** A folder as qBittorrent writes it: forward slashes, no trailing one. */
export const qbitFolder = (folder) => String(folder).replace(/\\/g, '/').replace(/\/+$/, '');

/**
 * The whole settings file of a qBittorrent that was never opened: downloads in their own folder, its own torrent
 * port, nothing shared after finishing, and the WebUI on 127.0.0.1 only, with this user and password. This PC gets in
 * without a password (the app pauses downloads that way); the address keeps everyone else out.
 */
export function qbitConfig({ downloads, passwordHash, username, port = DEFAULT_PORTS.qbittorrent }) {
  const down = qbitFolder(downloads);
  return [
    '[LegalNotice]',
    'Accepted=true',
    '',
    '[BitTorrent]',
    `Session\\DefaultSavePath=${iniValue(down)}`,
    'Session\\TempPathEnabled=true',
    `Session\\TempPath=${iniValue(`${down}/incompletas`)}`,
    `Session\\Port=${TORRENT_PORT}`,
    'Session\\GlobalMaxRatio=0',
    'Session\\GlobalMaxSeedingMinutes=0',
    'Session\\ShareLimitAction=Stop',
    '',
    '[Network]',
    'PortForwardingEnabled=false',
    '',
    '[Preferences]',
    'Connection\\UPnP=false',
    `Connection\\PortRangeMin=${TORRENT_PORT}`,
    `Downloads\\SavePath=${iniValue(`${down}/`)}`,
    'Downloads\\TempPathEnabled=true',
    `Downloads\\TempPath=${iniValue(`${down}/incompletas/`)}`,
    'Bittorrent\\MaxRatio=0',
    'Bittorrent\\MaxRatioAction=0',
    'WebUI\\Enabled=true',
    'WebUI\\Address=127.0.0.1',
    `WebUI\\Port=${port}`,
    'WebUI\\UPnP=false',
    'WebUI\\LocalHostAuth=false',
    'WebUI\\CSRFProtection=true',
    'WebUI\\ClickjackingProtection=true',
    `WebUI\\Username=${username}`,
    `WebUI\\Password_PBKDF2=${iniValue(passwordHash)}`,
    '',
  ].join('\r\n');
}

export function qbitCategories(downloads) {
  const down = qbitFolder(downloads);
  return `${JSON.stringify({ radarr: { save_path: `${down}/${CATEGORIES.radarr}` }, 'tv-sonarr': { save_path: `${down}/${CATEGORIES.sonarr}` } }, null, 2)}\n`;
}

/** Whether a settings text has the WebUI on. */
export const iniWebUiOn = (text) => webUiGet(text, 'Enabled') === 'true';

// qBittorrent 5.3 moved the WebUI keys from [Preferences] (WebUI\Port) to their own [WebUI] section (Port), the first time it opens
// an older file. Once moved, it ignores the old ones.
const webUiMoved = (text) => iniGet(text, 'WebUI', 'Port') !== null || iniGet(text, 'WebUI', 'Enabled') !== null || Number(iniGet(text, 'Meta', 'MigrationVersion')) >= 12;
/** One WebUI setting (Port, Username…), wherever this qBittorrent keeps it, or null. */
export const webUiGet = (text, key) => (webUiMoved(text) ? iniGet(text, 'WebUI', key) : iniGet(text, 'Preferences', 'WebUI\\' + key))?.trim() ?? null;
/** The settings text with the WebUI entries set where this qBittorrent reads them. */
export function webUiSet(text, entries) {
  if (!webUiMoved(text)) return iniSet(text, 'Preferences', entries);
  const own = entries.filter(([key]) => key !== 'WebUI\\UPnP').map(([key, ...rest]) => [key.slice('WebUI\\'.length), ...rest]);
  return iniSet(text, 'WebUI', own);
}

/** Logs in to the WebUI at `base`. Returns a session ({ call, logout }), or null if these user and password don't work. */
export async function qbitLogin(fetchImpl, creds, base = localUrl('qbittorrent')) {
  const api = client(fetchImpl, base);
  const res = await api('POST', '/api/v2/auth/login', undefined, { form: { username: creds?.username ?? '', password: creds?.password ?? '' }, headers: { Referer: base }, raw: true });
  const text = (await res.text()).trim();
  if (res.status === 403) throw new AppError('bloqueó a esta PC por demasiados intentos fallidos: esperá un rato y probá de nuevo', 403);
  if (!res.ok || text !== 'Ok.') return null;
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  const sid = cookies.map((c) => /^(SID|QBT_SID_\d+)=[^;]*/.exec(c)?.[0]).find(Boolean);
  const authed = client(fetchImpl, base, { Referer: base, ...(sid ? { Cookie: sid } : {}) });
  return {
    call: (method, urlPath, form) => authed(method, urlPath, undefined, form ? { form } : {}),
    logout: () => authed('POST', '/api/v2/auth/logout').catch(() => {}),
  };
}

/** Whether this PC gets in without logging in (qBittorrent's local bypass): the version answers without a session. */
export async function qbitOpenLocally(fetchImpl, base) {
  try {
    const res = await fetchImpl(`${base}/api/v2/app/version`, { redirect: 'manual', headers: { Referer: base }, signal: AbortSignal.timeout(8000) });
    await res.text();
    return res.ok;
  } catch {
    return false;
  }
}

// ---------- Its .ini: "[Section]" lines and "key=value" lines; QSettings writes keys like WebUI\Port ----------

function findSection(lines, section) {
  const start = lines.findIndex((l) => l.trim() === `[${section}]`);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[.+\]\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}

const keyOf = (line) => {
  const i = line.indexOf('=');
  return i > 0 ? line.slice(0, i).trim() : null;
};

/** A raw value from an .ini text, or null. */
export function iniGet(text, section, key) {
  const lines = String(text ?? '').split(/\r?\n/);
  const s = findSection(lines, section);
  if (!s) return null;
  const line = lines.slice(s.start + 1, s.end).find((l) => keyOf(l) === key);
  return line === undefined ? null : line.slice(line.indexOf('=') + 1);
}

/** Sets keys in a section, keeping everything else (line endings too). entries: [key, rawValue, onlyIfMissing]. */
export function iniSet(text, section, entries) {
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const lines = String(text).split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  let s = findSection(lines, section);
  if (!s) {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(`[${section}]`);
    s = { start: lines.length - 1, end: lines.length };
  }
  const added = [];
  for (const [key, value, onlyIfMissing] of entries) {
    const at = lines.slice(s.start + 1, s.end).findIndex((l) => keyOf(l) === key);
    if (at >= 0) {
      if (!onlyIfMissing) lines[s.start + 1 + at] = `${key}=${value}`;
    } else added.push(`${key}=${value}`);
  }
  let insert = s.end;
  while (insert > s.start + 1 && lines[insert - 1].trim() === '') insert--;
  lines.splice(insert, 0, ...added);
  return `${lines.join(eol)}${eol}`;
}

/** The WebUI entries for a settings file that already exists: on, local only, with this user and password. */
export function webUiEntries(username, passwordHash, port = DEFAULT_PORTS.qbittorrent) {
  return [
    ['WebUI\\Enabled', 'true'],
    ['WebUI\\Address', '127.0.0.1'],
    ['WebUI\\Port', String(port)],
    ['WebUI\\UPnP', 'false'],
    ['WebUI\\LocalHostAuth', 'false'],
    ['WebUI\\CSRFProtection', 'true', true],
    ['WebUI\\ClickjackingProtection', 'true', true],
    ['WebUI\\Username', username],
    ['WebUI\\Password_PBKDF2', iniValue(passwordHash)],
  ];
}
