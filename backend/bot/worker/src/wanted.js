// What Radarr and Sonarr are still waiting for, as last reported by the home PC, for /pending.
import { STALE_AFTER_MS } from './status.js';

const META_KEY = 'wanted';
export const MAX_ITEMS = 100;
export const MAX_BYTES = 64 * 1024;
const MAX_LINES = 40;

const STATES = {
  downloading: ['⬇️', 'bajando'],
  paused: ['⏸', 'en pausa'],
  stalled: ['⚠️', 'trabada, sin conexiones'],
  searching: ['🔎', 'buscando una versión'],
  waiting: ['⏳', 'esperando el lanzamiento'],
};

function isItem(item) {
  return (
    item !== null &&
    typeof item === 'object' &&
    (item.kind === 'movie' || item.kind === 'series') &&
    typeof item.title === 'string' &&
    item.title.length > 0 &&
    item.title.length <= 200 &&
    (item.id === undefined || (Number.isInteger(item.id) && item.id > 0)) &&
    (item.files === undefined || item.files === null || (Number.isInteger(item.files) && item.files >= 0)) &&
    (item.year === null || (Number.isInteger(item.year) && item.year > 0 && item.year < 10000)) &&
    Object.hasOwn(STATES, item.state) &&
    (item.release === null || (typeof item.release === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.release)))
  );
}

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

// The caller has already checked MAILBOX_KEY.
export async function putWanted(request, env) {
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_BYTES) return jsonResponse({ error: 'too large' }, 413);
  let body = null;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    // Reported as a bad body below.
  }
  const items = body?.items;
  if (!Array.isArray(items) || items.length > MAX_ITEMS || !items.every(isItem)) return jsonResponse({ error: 'bad body' }, 400);
  const clean = items.map(({ kind, id, files, title, year, state, release }) => ({ kind, id: id ?? null, files: files ?? null, title, year, state, release }));
  await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(META_KEY, JSON.stringify(clean))
    .run();
  return jsonResponse({ ok: true, count: clean.length });
}

const formatDate = (date) => {
  const [year, month, day] = date.split('-');
  return `${day}/${month}/${year}`;
};

// The title line stays plain text: it is sent without any parse mode.
function itemLine(item) {
  const [icon, text] = STATES[item.state];
  const name = item.year ? `${item.title} (${item.year})` : item.title;
  const when = item.state === 'waiting' && item.release ? ` (${formatDate(item.release)})` : '';
  const what = item.state === 'stalled' && item.kind === 'series' ? 'trabada, sin conexiones' : text;
  return `${icon} ${name}: ${what}${when}`;
}

const ORDER = ['downloading', 'paused', 'stalled', 'searching', 'waiting'];

export async function wantedItems(env) {
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(META_KEY).first();
  if (!row) return [];
  try {
    return JSON.parse(row.value);
  } catch {
    return [];
  }
}

// So /pending and /cancel are right as soon as the user reads that it was cancelled.
export async function forgetWanted(env, kind, id) {
  const items = (await wantedItems(env)).filter((item) => !(item.kind === kind && item.id === id));
  await env.DB.prepare('UPDATE meta SET value = ? WHERE key = ?').bind(JSON.stringify(items), META_KEY).run();
}

// Lines for /pending, with a heading. An old list says so: the PC may be off.
export async function wantedLines(env, now = Date.now()) {
  const items = await wantedItems(env);
  if (!items.length) return [];
  const status = await env.DB.prepare('SELECT received_at FROM status_snapshot WHERE id = 1').first();
  const stale = !status || now - Date.parse(status.received_at) > STALE_AFTER_MS;
  const sorted = [...items].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state));
  const shown = sorted.slice(0, MAX_LINES).map(itemLine);
  if (sorted.length > MAX_LINES) shown.push(`… y ${sorted.length - MAX_LINES} más`);
  return [stale ? 'En Radarr y Sonarr (último dato, la PC parece apagada):' : 'En Radarr y Sonarr:', ...shown];
}
