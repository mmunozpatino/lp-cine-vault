// /cancel. A request the PC hasn't picked up is cancelled right here. Anything already in Radarr or
// Sonarr is queued for the home agent, which does the removal. Titles and ids come from the mailbox,
// never from the button payload, and nothing is removed without a second button.
import { STALE_AFTER_MS } from './status.js';
import { forgetWanted, wantedItems } from './wanted.js';

export const CANCEL_TTL_MS = 5 * 60 * 1000;
const MAX_BUTTONS = 40;
const APPS = { movie: 'Radarr', series: 'Sonarr' };
const WANTED_KINDS = { m: 'movie', s: 'series' };
const REQUEST_TABLES = { rm: 'requests', rs: 'series_requests' };

const FAILURES = {
  has_file: (name) => `ℹ️ No cancelé ${name}: ya terminó y está en tu biblioteca. No toqué nada.`,
  changed: (name) => `⚠️ No cancelé ${name}: cambió desde que abriste la lista. Probá /cancel de nuevo.`,
  qbittorrent_down: (name) => `⚠️ No cancelé ${name}: qBittorrent está apagado y no podría borrar la descarga. Prendelo con /services y probá de nuevo.`,
  down: (name, app) => `❌ No cancelé ${name}: ${app} no responde. Mirá /status.`,
};

export function createCancel({ telegram, json, label }) {
  async function pcOnline(env) {
    const row = await env.DB.prepare('SELECT received_at FROM status_snapshot WHERE id = 1').first();
    return Boolean(row) && Date.now() - Date.parse(row.received_at) <= STALE_AFTER_MS;
  }

  const seasonsText = (seasons) => (seasons === 'all' ? 'todas las temporadas' : `temporada ${seasons}`);

  async function waitingRequests(env) {
    const movies = await env.DB.prepare("SELECT id, title, year FROM requests WHERE status = 'pending' ORDER BY id").all();
    const shows = await env.DB.prepare("SELECT id, title, year, seasons FROM series_requests WHERE status = 'pending' ORDER BY id").all();
    return [
      ...movies.results.map((r) => ({ code: 'rm', id: r.id, text: `📝 ${label(r.title, r.year)}` })),
      ...shows.results.map((r) => ({ code: 'rs', id: r.id, text: `📝 ${label(r.title, r.year)}, ${seasonsText(r.seasons)}` })),
    ];
  }

  async function menu(env, chatId) {
    const online = await pcOnline(env);
    const wanted = online ? await wantedItems(env) : [];
    const choices = [
      ...(await waitingRequests(env)),
      ...wanted
        .filter((item) => Number.isInteger(item.id))
        .map((item) => ({
          code: item.kind === 'movie' ? 'm' : 's',
          id: item.id,
          text: `${item.kind === 'movie' ? '🎬' : '📺'} ${label(item.title, item.year)}`,
        })),
    ];
    if (!choices.length) {
      const text = online ? 'No hay nada para cancelar.' : '🔴 La PC parece apagada: no puedo cancelar lo que ya está en Radarr o Sonarr.';
      await telegram(env, 'sendMessage', { chat_id: chatId, text });
      return;
    }
    const notes = [
      ...(online ? [] : ['🔴 La PC parece apagada: solo puedo cancelar lo que todavía no tomó.']),
      ...(choices.length > MAX_BUTTONS ? [`Muestro los primeros ${MAX_BUTTONS}.`] : []),
    ];
    await telegram(env, 'sendMessage', {
      chat_id: chatId,
      text: ['¿Qué querés cancelar? Antes de borrar te pido confirmación.', ...notes].join('\n'),
      reply_markup: {
        inline_keyboard: [
          ...choices.slice(0, MAX_BUTTONS).map((c) => [{ text: c.text.slice(0, 60), callback_data: `cx:${c.code}:${c.id}` }]),
          [{ text: 'No cancelar nada', callback_data: 'cx:no' }],
        ],
      },
    });
  }

  const isCallback = (data) => /^cx:/.test(String(data ?? ''));

  function wantedQuestion(item) {
    const app = APPS[item.kind];
    const name = label(item.title, item.year);
    if (item.kind === 'series' && item.files !== 0) {
      const kept = Number.isInteger(item.files) ? `Los ${item.files} episodios que ya están en tu biblioteca` : 'Los episodios que ya están en tu biblioteca';
      return `¿Cancelar ${name}?\n\nSonarr deja de seguirla y se borra lo que esté bajando. ${kept} no se borran.`;
    }
    return `¿Cancelar ${name}?\n\nSe saca de ${app} y, si empezó a bajar, se borra lo descargado. Tu biblioteca no se toca.`;
  }

  async function handleCallback(env, query) {
    const chatId = query.message.chat.id;
    const answer = (text) => telegram(env, 'answerCallbackQuery', { callback_query_id: query.id, ...(text ? { text } : {}) });
    const say = (text, extra = {}) => telegram(env, 'sendMessage', { chat_id: chatId, text, ...extra });
    const clearButtons = () =>
      telegram(env, 'editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: query.message.message_id,
        reply_markup: { inline_keyboard: [] },
      }).catch(() => {});
    const confirmButtons = (data) => ({
      reply_markup: {
        inline_keyboard: [
          [{ text: '🗑 Sí, cancelar', callback_data: `${data}:yes` }],
          [{ text: 'No', callback_data: 'cx:no' }],
        ],
      },
    });

    if (query.data === 'cx:no') {
      await clearButtons();
      await answer('No cancelé nada');
      return;
    }
    const match = query.data.match(/^cx:(m|s|rm|rs):([1-9]\d*)(:yes)?$/);
    if (!match) {
      await answer('Pedido inválido');
      return;
    }
    const [data, code, rawId, confirmed] = match;
    const id = parseInt(rawId, 10);
    await clearButtons();

    if (Object.hasOwn(REQUEST_TABLES, code)) {
      const table = REQUEST_TABLES[code];
      const row = await env.DB.prepare(`SELECT title, year FROM ${table} WHERE id = ? AND status = 'pending'`).bind(id).first();
      if (!row) {
        await answer('Ya no está pendiente');
        await say('La PC ya tomó ese pedido. Probá /cancel de nuevo en un minuto.');
        return;
      }
      const name = label(row.title, row.year);
      if (!confirmed) {
        await answer();
        await say(`¿Cancelar ${name}?\n\nTodavía no llegó a la PC, así que no hay nada para borrar.`, confirmButtons(data));
        return;
      }
      const update = await env.DB.prepare(`UPDATE ${table} SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'`)
        .bind(new Date().toISOString(), id)
        .run();
      await answer(update.meta.changes ? 'Cancelado' : 'Ya no está pendiente');
      await say(update.meta.changes ? `🗑 Cancelé ${name}.` : 'La PC ya tomó ese pedido. Probá /cancel de nuevo en un minuto.');
      return;
    }

    const kind = WANTED_KINDS[code];
    const item = (await wantedItems(env)).find((i) => i.kind === kind && i.id === id);
    if (!item) {
      await answer('Ya no está en la lista');
      await say('Eso ya no está en la lista. Probá /cancel de nuevo.');
      return;
    }
    if (!(await pcOnline(env))) {
      await answer('La PC parece apagada');
      await say('🔴 La PC parece apagada: no anoté la cancelación.');
      return;
    }
    if (!confirmed) {
      await answer();
      await say(wantedQuestion(item), confirmButtons(data));
      return;
    }
    const name = label(item.title, item.year);
    const waiting = await env.DB.prepare("SELECT id FROM cancel_commands WHERE kind = ? AND target_id = ? AND status = 'pending'").bind(kind, id).first();
    if (!waiting) {
      await env.DB.prepare("INSERT INTO cancel_commands (kind, target_id, title, year, chat_id, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
        .bind(kind, id, item.title, item.year, chatId, new Date().toISOString())
        .run();
    }
    await answer('Anotado');
    await say(`⏳ Cancelando ${name}. Te aviso cuando termine.`);
  }

  function resultText(row, body) {
    const name = label(row.title, row.year);
    const app = APPS[row.kind];
    if (!body.ok) {
      const failure = typeof body.reason === 'string' && Object.hasOwn(FAILURES, body.reason) ? FAILURES[body.reason] : null;
      return failure ? failure(name, app) : `❌ No pude cancelar ${name}. Revisá la PC.`;
    }
    const torrents = Number.isInteger(body.torrents) && body.torrents > 0;
    if (body.action === 'gone') return `ℹ️ ${name} ya no estaba en ${app}.`;
    if (body.action === 'unmonitored') {
      const kept = Number.isInteger(body.files) ? `${body.files} episodios` : 'Los episodios';
      return `🗑 Cancelé ${name}: Sonarr dejó de seguirla${torrents ? ' y borré lo que estaba bajando' : ''}. ${kept} de tu biblioteca quedan como estaban.`;
    }
    return `🗑 Cancelé ${name}: la saqué de ${app}${torrents ? ' y borré lo que había bajado' : ''}.`;
  }

  // Returns a Response for /api/cancel-commands* and the app cancels, and null for anything else. Auth is the caller's.
  async function handleApi(request, env, url) {
    const path = url.pathname;
    if (request.method === 'GET' && path === '/api/cancel-commands') {
      const { results } = await env.DB.prepare("SELECT id, kind, target_id, title, created_at FROM cancel_commands WHERE status = 'pending' ORDER BY id").all();
      const commands = [];
      for (const row of results) {
        // A removal must not run hours later, when the PC comes back.
        if (Date.now() - Date.parse(row.created_at) > CANCEL_TTL_MS) {
          await env.DB.prepare("UPDATE cancel_commands SET status = 'expired' WHERE id = ?").bind(row.id).run();
        } else {
          commands.push({ id: row.id, kind: row.kind, targetId: row.target_id, title: row.title });
        }
      }
      return json({ commands });
    }
    const match = path.match(/^\/api\/cancel-commands\/(\d+)\/result$/);
    if (request.method === 'POST' && match) {
      const id = parseInt(match[1], 10);
      const body = await request.json().catch(() => null);
      if (typeof body?.ok !== 'boolean') return json({ error: 'bad body' }, 400);
      const row = await env.DB.prepare('SELECT kind, target_id, title, year, chat_id, status FROM cancel_commands WHERE id = ?').bind(id).first();
      if (!row) return json({ error: 'not found' }, 404);
      if (row.status !== 'pending') return json({ ok: true, duplicate: true });
      await env.DB.prepare('UPDATE cancel_commands SET status = ? WHERE id = ?').bind(body.ok ? 'done' : 'failed', id).run();
      if (body.ok) await forgetWanted(env, row.kind, row.target_id);
      await telegram(env, 'sendMessage', { chat_id: row.chat_id, text: resultText(row, body) });
      return json({ ok: true });
    }
    // LP Media Center lists what is still waiting here. Read-only: unlike /api/pending and /api/series/pending,
    // it does not count as the home agent being alive.
    if (request.method === 'GET' && path === '/api/waiting') {
      const movies = await env.DB.prepare("SELECT id, tmdb_id, title, year FROM requests WHERE status = 'pending' ORDER BY id").all();
      const shows = await env.DB.prepare("SELECT id, tmdb_id, tvdb_id, title, year, seasons FROM series_requests WHERE status = 'pending' ORDER BY id").all();
      return json({
        movies: movies.results.map((r) => ({ id: r.id, tmdbId: r.tmdb_id, title: r.title, year: r.year })),
        series: shows.results.map((r) => ({ id: r.id, tmdbId: r.tmdb_id, tvdbId: r.tvdb_id, title: r.title, year: r.year, seasons: r.seasons })),
      });
    }
    // LP Media Center, on the PC, cancels a request that is still waiting here. Whatever already reached
    // Radarr or Sonarr is removed by the app itself, not through this mailbox.
    const appCancel = path.match(/^\/api\/(requests|series\/requests)\/(\d+)\/cancel$/);
    if (request.method === 'POST' && appCancel) {
      const table = appCancel[1] === 'requests' ? 'requests' : 'series_requests';
      const id = parseInt(appCancel[2], 10);
      const row = await env.DB.prepare(`SELECT title, year, chat_id, status FROM ${table} WHERE id = ?`).bind(id).first();
      if (!row) return json({ error: 'not found' }, 404);
      const update = await env.DB.prepare(`UPDATE ${table} SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'`)
        .bind(new Date().toISOString(), id)
        .run();
      // Already taken by the PC, or cancelled before: nothing changes here and nobody is told twice.
      if (!update.meta.changes) return json({ ok: true, cancelled: false, status: row.status });
      await telegram(env, 'sendMessage', { chat_id: row.chat_id, text: `🗑 Cancelé ${label(row.title, row.year)} desde LP Media Center.` });
      return json({ ok: true, cancelled: true });
    }
    return null;
  }

  return { menu, isCallback, handleCallback, handleApi };
}
