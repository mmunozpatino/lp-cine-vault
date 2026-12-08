// Radarr's and Sonarr's own health check ("System → Status"), asked for again at the end so what is left shows up right away,
// in Spanish. Only what they say: nothing is changed here.
import { APPS, servarr } from './apps.js';

const DONE = ['completed', 'failed', 'aborted', 'cancelled'];

// Their messages, in English, as they write them. What isn't here is shown as it comes.
const TRANSLATIONS = [
  [/places downloads in (.+?) but \w+ cannot see this directory/i, (m, app) => `qBittorrent guarda las descargas en ${m[1]}, pero ${app} no puede ver esa carpeta.`],
  [/places downloads in (.+?) but this directory does not appear to exist/i, (m, app) => `qBittorrent guarda las descargas en ${m[1]}, pero para ${app} esa carpeta no existe.`],
  [/Unable to communicate with (.+?)\.(\s|$)/i, (m) => `no puede comunicarse con ${m[1]}.`],
  [/All download clients are unavailable/i, () => 'ningún cliente de descargas responde.'],
  [/No download client is available/i, () => 'no tiene un cliente de descargas.'],
  [/Missing root folders?: (.+)/i, (m) => `falta la carpeta ${m[1].replace(/\.$/, '')}.`],
  [/New update is available/i, () => 'hay una versión nueva.'],
];

export function translateHealth(item, appName) {
  const message = String(item?.message ?? '');
  for (const [pattern, say] of TRANSLATIONS) {
    const m = pattern.exec(message);
    if (m) return say(m, appName);
  }
  return `(en inglés) ${message}`;
}

/** Asks `id` (radarr or sonarr) to run its health check, waits for it (up to ~30 s) and returns its warnings: [{ type, text }]. Indexer ones are left out. */
export async function arrHealth(id, ctx) {
  const api = await servarr(id, ctx);
  const command = await api('POST', '/command', { name: 'CheckHealth' });
  const wait = ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let i = 0; command?.id !== undefined && i < 30; i++) {
    const now = await api('GET', `/command/${command.id}`);
    if (DONE.includes(String(now?.status).toLowerCase())) break;
    await wait(1000);
  }
  const items = (await api('GET', '/health')) ?? [];
  return items
    .filter((h) => ['warning', 'error'].includes(String(h.type).toLowerCase()))
    .filter((h) => !/^Indexer/i.test(String(h.source ?? '')))
    .map((h) => ({ type: String(h.type).toLowerCase(), text: translateHealth(h, APPS[id].name) }));
}
