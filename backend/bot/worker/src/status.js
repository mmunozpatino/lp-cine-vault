// Stores the latest status snapshot sent by the home PC and renders it for /status.
// The Worker can never reach the PC, so an old snapshot means it stopped reporting.

import { clearOffMarks, intentionallyOff } from './services.js';
import { downloadsPaused } from './downloads.js';

export const STALE_AFTER_MS = 3 * 60 * 1000;
export const MAX_SNAPSHOT_BYTES = 1024;

const MAX_COUNT = 1_000_000;
const MAX_FREE_GB = 100_000_000;

const SERVICES = [
  ['jellyfin', 'Jellyfin'],
  ['seerr', 'Seerr'],
  ['radarr', 'Radarr'],
  ['sonarr', 'Sonarr'],
  ['prowlarr', 'Prowlarr'],
  ['bazarr', 'Bazarr'],
  ['qbittorrent', 'qBittorrent'],
];
const DOWNLOADS = [
  ['radarr', 'Radarr'],
  ['sonarr', 'Sonarr'],
];
const WARNINGS = [
  ['radarr', 'Radarr'],
  ['sonarr', 'Sonarr'],
  ['prowlarr', 'Prowlarr'],
];
// Drive letters chosen on the PC, in LP Cine Vault 2.0 (Settings, Telegram).
const DRIVE_LETTER = /^[A-Z]$/;
const MAX_DRIVES = 8;

const keysOf = (pairs) => pairs.map(([key]) => key);
const isBoolean = (v) => typeof v === 'boolean';
const isBoundedOrNull = (max) => (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= max);

// Copies only allowed keys, so nothing unexpected can get stored. A key may be missing: the PC
// leaves out whatever the user chose not to watch.
function pick(value, isKey, isValid, maxKeys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length > maxKeys) return null;
  const out = {};
  for (const key of keys) {
    if (!isKey(key) || !isValid(value[key])) return null;
    out[key] = value[key];
  }
  return out;
}
const oneOf = (pairs) => (key) => keysOf(pairs).includes(key);

export function parseSnapshot(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  if (Object.keys(body).length !== 4) return null;
  const snapshot = {
    services: pick(body.services, oneOf(SERVICES), isBoolean, SERVICES.length),
    downloads: pick(body.downloads, oneOf(DOWNLOADS), isBoundedOrNull(MAX_COUNT), DOWNLOADS.length),
    warnings: pick(body.warnings, oneOf(WARNINGS), isBoundedOrNull(MAX_COUNT), WARNINGS.length),
    freeGb: pick(body.freeGb, (key) => DRIVE_LETTER.test(key), isBoundedOrNull(MAX_FREE_GB), MAX_DRIVES),
  };
  return Object.values(snapshot).includes(null) ? null : snapshot;
}

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

// The caller has already checked MAILBOX_KEY.
export async function putStatus(request, env) {
  const tooLarge = () => jsonResponse({ error: 'too large' }, 413);
  if (Number(request.headers.get('content-length')) > MAX_SNAPSHOT_BYTES) return tooLarge();
  // The header can be missing or wrong, so the real size is checked too.
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_SNAPSHOT_BYTES) return tooLarge();

  let body = null;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    // Reported as a bad body below.
  }
  const snapshot = parseSnapshot(body);
  if (!snapshot) return jsonResponse({ error: 'bad body' }, 400);

  // The Worker's clock decides freshness: a wrong clock on the PC can't make old data look current.
  await env.DB.prepare(
    `INSERT INTO status_snapshot (id, data, received_at) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET data = excluded.data, received_at = excluded.received_at`,
  )
    .bind(JSON.stringify(snapshot), new Date().toISOString())
    .run();
  await clearOffMarks(env, snapshot.services);
  return jsonResponse({ ok: true });
}

function formatAge(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)} días`;
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

const valueOrUnknown = (value, unit = '') => (value === null ? 'sin datos' : `${value}${unit}`);

// Only what the PC sent: a service or drive it doesn't watch is left out, not shown as missing.
const present = (pairs, group) => pairs.filter(([key]) => Object.hasOwn(group, key));

function detailLines(snapshot) {
  const list = (pairs, group) => present(pairs, group).map(([key, name]) => `${name} ${valueOrUnknown(group[key])}`).join(', ');
  const drives = Object.keys(snapshot.freeGb).sort();
  const free = drives.map((drive) => `${drive}: ${valueOrUnknown(snapshot.freeGb[drive], ' GB')}`).join(', ');
  return [
    present(DOWNLOADS, snapshot.downloads).length ? `⬇️ Descargas: ${list(DOWNLOADS, snapshot.downloads)}` : null,
    present(WARNINGS, snapshot.warnings).length ? `⚠️ Avisos: ${list(WARNINGS, snapshot.warnings)}` : null,
    drives.length ? `💾 Libre: ${free}` : null,
  ].filter(Boolean);
}

const NOTHING_WATCHED = 'ℹ️ La PC no vigila ningún servicio. Se elige en Ajustes → Telegram en LP Cine Vault 2.0.';

export function renderStatus(row, now, off = new Set()) {
  if (!row) {
    return '🔴 Todavía no recibí ningún estado de la PC. Puede estar apagada, o el programa detenido.';
  }
  const snapshot = JSON.parse(row.data);
  const age = now - Date.parse(row.received_at);

  if (age > STALE_AFTER_MS) {
    return [
      '🔴 La PC parece apagada o el programa se detuvo.',
      `Último contacto: hace ${formatAge(age)}.`,
      '',
      'Último estado conocido, puede haber cambiado:',
      ...present(SERVICES, snapshot.services).map(([key, name]) => `⚪ ${name}: ${snapshot.services[key] ? 'andaba' : 'no andaba'}`),
      '',
      ...detailLines(snapshot),
    ].join('\n');
  }
  const shown = present(SERVICES, snapshot.services);
  return [
    ...(shown.length ? [] : [NOTHING_WATCHED]),
    ...shown.map(([key, name]) => {
      if (snapshot.services[key]) return `✅ ${name}`;
      return off.has(key) ? `⏸ ${name}: apagado a propósito` : `❌ ${name}`;
    }),
    '',
    ...detailLines(snapshot),
    `🕒 Actualizado hace ${formatAge(age)}`,
  ].join('\n');
}

export async function statusMessage(env, now = Date.now()) {
  const row = await env.DB.prepare('SELECT data, received_at FROM status_snapshot WHERE id = 1').first();
  const text = renderStatus(row, now, await intentionallyOff(env));
  return (await downloadsPaused(env)) ? `${text}\n⏸ Descargas en pausa: /resume las reanuda.` : text;
}
