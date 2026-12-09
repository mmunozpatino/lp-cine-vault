// Lets the user turn a home service on or off from Telegram. The Worker can't reach the
// PC, so it queues a command that the agent picks up. Only names in CONTROLLABLE exist:
// nothing from a button or a request is ever passed on as a program or command.
import { STALE_AFTER_MS } from './status.js';
import { logError } from './log.js';

export const CONTROLLABLE = {
  jellyfin: 'Jellyfin',
  seerr: 'Seerr',
  radarr: 'Radarr',
  sonarr: 'Sonarr',
  prowlarr: 'Prowlarr',
  bazarr: 'Bazarr',
  qbittorrent: 'qBittorrent',
};
export const COMMAND_TTL_MS = 5 * 60 * 1000;

const OFF_PREFIX = 'service_off_';
const OFF_KEY = (service) => `${OFF_PREFIX}${service}`;
const VERBS = { stop: 'Apagando', start: 'Prendiendo' };
const BUTTONS_PER_ROW = 2;

// Stopping these takes something else down, so it needs a second button.
const STOP_WARNINGS = {
  jellyfin: 'Si apagás Jellyfin, no se pueden ver películas ni series.',
  radarr: 'Si apagás Radarr, el bot y Seerr no pueden hacer pedidos de películas.',
  sonarr: 'Si apagás Sonarr, el bot y Seerr no pueden hacer pedidos de series.',
  prowlarr: 'Si apagás Prowlarr, no se encuentran versiones nuevas.',
  bazarr: 'Si apagás Bazarr, no bajan subtítulos.',
  qbittorrent: 'Si apagás qBittorrent, se frenan las descargas.',
};

const WAITING_REQUESTS = { radarr: 'Los pedidos de películas', sonarr: 'Los pedidos de series' };

// The agent only sends one of these words, never an error text.
const FAILURE_REASONS = {
  permission: (verb, name) =>
    `🔒 No pude ${verb} ${name}: Windows no da permiso para controlarlo desde LP Cine Vault 2.0. Hay que darle a la cuenta de la PC permiso para iniciar y detener ese servicio de Windows.`,
  needs_confirmation: (verb, name) =>
    `⚠️ No pude ${verb} ${name}. Si está bajando algo, puede estar pidiendo confirmación en la pantalla de la PC. No lo cierro a la fuerza para no dañar las descargas.`,
};

async function latestSnapshot(env) {
  const row = await env.DB.prepare('SELECT data, received_at FROM status_snapshot WHERE id = 1').first();
  if (!row || Date.now() - Date.parse(row.received_at) > STALE_AFTER_MS) return null;
  return JSON.parse(row.data);
}

// Services the user turned off on purpose, so /status doesn't report them as a failure.
export async function intentionallyOff(env) {
  const { results } = await env.DB.prepare('SELECT key FROM meta WHERE key LIKE ?').bind(`${OFF_PREFIX}%`).all();
  const services = results.map((row) => row.key.slice(OFF_PREFIX.length));
  return new Set(services.filter((service) => Object.hasOwn(CONTROLLABLE, service)));
}

// A service seen running is no longer off on purpose, for example after a reboot. Without this,
// a real failure later on would be reported as "apagado a propósito".
export async function clearOffMarks(env, services) {
  const running = Object.keys(CONTROLLABLE).filter((service) => services[service] === true);
  if (!running.length) return;
  await env.DB.prepare(`DELETE FROM meta WHERE key IN (${running.map(() => '?').join(', ')})`)
    .bind(...running.map(OFF_KEY))
    .run();
}

// True only while the PC reports in and the service is really down. This only adds a note to a
// request, so a mailbox whose migration hasn't run yet must not make the request itself fail.
export async function isOffOnPurpose(env, service) {
  try {
    const snapshot = await latestSnapshot(env);
    // Not in the snapshot: the PC doesn't watch it, so it can't be off on purpose either.
    if (!snapshot || snapshot.services[service] !== false) return false;
    return (await intentionallyOff(env)).has(service);
  } catch (err) {
    logError(env, err.message);
    return false;
  }
}

// Lines for /pending about why requests are waiting even though the PC is on.
export async function waitingNotes(env) {
  const notes = [];
  for (const [service, requests] of Object.entries(WAITING_REQUESTS)) {
    if (await isOffOnPurpose(env, service)) {
      notes.push(`⏸ ${CONTROLLABLE[service]} está apagado a propósito. ${requests} esperan hasta que lo prendas.`);
    }
  }
  return notes;
}

export function createServices({ telegram, setMeta, json }) {
  async function menu(env, chatId) {
    const snapshot = await latestSnapshot(env);
    if (!snapshot) {
      // Not queued on purpose: a command shouldn't run hours later, when the PC comes back.
      await telegram(env, 'sendMessage', { chat_id: chatId, text: '🔴 La PC parece apagada: ahora no puedo cambiar servicios.' });
      return;
    }
    // Only what the PC watches: it ignores commands for anything else.
    const watched = Object.entries(CONTROLLABLE).filter(([service]) => Object.hasOwn(snapshot.services, service));
    if (!watched.length) {
      await telegram(env, 'sendMessage', { chat_id: chatId, text: 'ℹ️ La PC no vigila ningún servicio, así que no hay nada para prender o apagar. Se elige en Ajustes → Telegram en LP Cine Vault 2.0.' });
      return;
    }
    const off = await intentionallyOff(env);
    const lines = [];
    const buttons = [];
    for (const [service, name] of watched) {
      const up = snapshot.services[service];
      if (up) lines.push(`✅ ${name}: prendido`);
      else lines.push(off.has(service) ? `⏸ ${name}: apagado a propósito` : `❌ ${name}: apagado`);
      buttons.push(
        up
          ? { text: `⏸ ${name}`, callback_data: `svc:${service}:stop` }
          : { text: `▶️ ${name}`, callback_data: `svc:${service}:start` },
      );
    }
    const rows = [];
    for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) rows.push(buttons.slice(i, i + BUTTONS_PER_ROW));
    await telegram(env, 'sendMessage', {
      chat_id: chatId,
      text: `${lines.join('\n')}\n\nTocá un botón: ⏸ apaga y ▶️ prende.`,
      reply_markup: { inline_keyboard: rows },
    });
  }

  const isCallback = (data) => /^svc:/.test(String(data ?? ''));

  async function handleCallback(env, query) {
    const answer = (text) => telegram(env, 'answerCallbackQuery', { callback_query_id: query.id, text });
    const chatId = query.message.chat.id;
    const clearButtons = () =>
      telegram(env, 'editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: query.message.message_id,
        reply_markup: { inline_keyboard: [] },
      }).catch(() => {});

    if (query.data === 'svc:cancel') {
      await clearButtons();
      await answer('Cancelado');
      await menu(env, chatId);
      return;
    }

    const match = query.data.match(/^svc:([a-z]+):(stop|start)(:yes)?$/);
    if (!match || !Object.hasOwn(CONTROLLABLE, match[1]) || (match[3] && match[2] !== 'stop')) return answer('Pedido inválido');
    const [, service, action, confirmed] = match;
    const name = CONTROLLABLE[service];

    await clearButtons();

    const snapshot = await latestSnapshot(env);
    if (!snapshot) {
      await answer('La PC parece apagada');
      await telegram(env, 'sendMessage', { chat_id: chatId, text: '🔴 La PC parece apagada: no anoté el cambio.' });
      return;
    }
    if (!Object.hasOwn(snapshot.services, service)) {
      await answer('No se vigila');
      await telegram(env, 'sendMessage', { chat_id: chatId, text: `ℹ️ La PC no vigila ${name}, así que no lo puedo prender ni apagar. Se elige en Ajustes → Telegram en LP Cine Vault 2.0.` });
      return;
    }

    if (action === 'stop' && !confirmed && Object.hasOwn(STOP_WARNINGS, service)) {
      await answer('Falta confirmar');
      await telegram(env, 'sendMessage', {
        chat_id: chatId,
        text: `⚠️ ${STOP_WARNINGS[service]}\n¿Lo apago igual?`,
        reply_markup: {
          inline_keyboard: [
            [{ text: `⏸ Sí, apagar ${name}`, callback_data: `svc:${service}:stop:yes` }],
            [{ text: 'Cancelar', callback_data: 'svc:cancel' }],
          ],
        },
      });
      return;
    }

    await env.DB.prepare("UPDATE service_commands SET status = 'replaced' WHERE service = ? AND status = 'pending'").bind(service).run();
    await env.DB.prepare(
      "INSERT INTO service_commands (service, action, chat_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)",
    )
      .bind(service, action, chatId, new Date().toISOString())
      .run();
    await answer('Anotado');
    await telegram(env, 'sendMessage', {
      chat_id: chatId,
      text: `⏳ ${VERBS[action]} ${name}. Te aviso cuando termine.`,
    });
  }

  function resultText(row, ok, reason) {
    const name = CONTROLLABLE[row.service] ?? row.service;
    const stopping = row.action === 'stop';
    if (ok) {
      const text = `${stopping ? '⏸' : '✅'} ${name} ${stopping ? 'apagado' : 'prendido'}.`;
      const waiting = stopping && Object.hasOwn(WAITING_REQUESTS, row.service) ? WAITING_REQUESTS[row.service] : null;
      return waiting ? `${text} ${waiting} quedan pendientes, no se pierden: se agregan cuando lo prendas.` : text;
    }
    const verb = stopping ? 'apagar' : 'prender';
    if (typeof reason === 'string' && Object.hasOwn(FAILURE_REASONS, reason)) return FAILURE_REASONS[reason](verb, name);
    return `❌ No pude ${verb} ${name}. Revisá la PC.`;
  }

  // Returns a Response for /api/service-commands* and null for anything else. Auth is the caller's.
  async function handleApi(request, env, url) {
    const path = url.pathname;
    const method = request.method;

    if (method === 'GET' && path === '/api/service-commands') {
      const { results } = await env.DB.prepare(
        "SELECT id, service, action, created_at FROM service_commands WHERE status = 'pending' ORDER BY id",
      ).all();
      const now = Date.now();
      const commands = [];
      for (const row of results) {
        if (now - Date.parse(row.created_at) > COMMAND_TTL_MS) {
          await env.DB.prepare("UPDATE service_commands SET status = 'expired' WHERE id = ?").bind(row.id).run();
        } else if (Object.hasOwn(CONTROLLABLE, row.service)) {
          commands.push({ id: row.id, service: row.service, action: row.action });
        }
      }
      return json({ commands });
    }

    const match = path.match(/^\/api\/service-commands\/(\d+)\/result$/);
    if (method === 'POST' && match) {
      const id = parseInt(match[1], 10);
      const body = await request.json().catch(() => null);
      const ok = body?.ok === true;
      if (typeof body?.ok !== 'boolean') return json({ error: 'bad body' }, 400);
      const row = await env.DB.prepare('SELECT service, action, chat_id, status FROM service_commands WHERE id = ?').bind(id).first();
      if (!row) return json({ error: 'not found' }, 404);
      if (row.status !== 'pending') return json({ ok: true });

      await env.DB.prepare('UPDATE service_commands SET status = ? WHERE id = ?').bind(ok ? 'done' : 'failed', id).run();
      if (ok && row.action === 'stop') await setMeta(env, OFF_KEY(row.service), '1');
      if (ok && row.action === 'start') {
        await env.DB.prepare('DELETE FROM meta WHERE key = ?').bind(OFF_KEY(row.service)).run();
      }
      await telegram(env, 'sendMessage', { chat_id: row.chat_id, text: resultText(row, ok, body.reason) });
      return json({ ok: true });
    }
    return null;
  }

  return { menu, isCallback, handleCallback, handleApi };
}
