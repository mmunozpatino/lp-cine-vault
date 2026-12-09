// Cloud mailbox for the movie bot. Telegram talks to this Worker; the home PC
// polls /api/* with MAILBOX_KEY. Radarr and its API key never reach this code.
import { putStatus, statusMessage } from './status.js';
import { createSeries } from './series.js';
import { createServices, isOffOnPurpose, waitingNotes } from './services.js';
import { putWanted, wantedLines } from './wanted.js';
import { createDownloads } from './downloads.js';
import { createCancel } from './cancel.js';
import { createPcInfo } from './pcinfo.js';
import { createAgentInfo } from './agent.js';
import { tmdbRequest } from './tmdb.js';
import { logError } from './log.js';

const POSTER = 'https://image.tmdb.org/t/p/w342';
const LOGO =
  'https://www.themoviedb.org/assets/v4/logos/v2/blue_square_2-d537fb228cf3ded904ef09b136fe3fec72548ebc1fea3fbbd1ad9e36364db38b.svg';
const RESULTS = 5;
const AGENT_ONLINE_MS = 3 * 60 * 1000;
const FINAL_STATUSES = new Set(['added', 'exists', 'failed']);

// This code runs inside LP Cine Vault 2.0's service (env.BOT_MODE = 'simple'), which reads Telegram itself
// (agent/simple.js), with no mailbox on the internet. What is said about a PC that is off reflects that.
const isSimple = (env) => env.BOT_MODE === 'simple';
const SIMPLE_NOTE =
  '📡 El bot corre dentro de LP Cine Vault 2.0, en la PC. Con la PC apagada no contesta, pero al prenderla atiende lo que le mandaste en las últimas 24 horas.';

const helpText = (env) =>
  HELP.replace(
    'Si la PC está apagada, queda anotada para cuando se prenda.',
    isSimple(env) ? 'Con la PC apagada no te contesto, pero Telegram guarda tus mensajes un día y los atiendo al prenderla.' : 'Si la PC está apagada, queda anotada para cuando se prenda.',
  );

const HELP = [
  'Mandame el nombre de una película, o usá /movie nombre.',
  'Te muestro las opciones y elegís con o sin subtítulos. Si la PC está apagada, queda anotada para cuando se prenda.',
  '',
  '/series nombre: pedir una serie, por temporada o entera',
  '/pending: lo que espera a la PC, a Radarr y a Sonarr',
  '/cancel: cancelar un pedido y borrar lo que había bajado. Tu biblioteca no se toca',
  '/status: cómo están los servicios de la PC',
  '/services: apagar o prender los servicios de la PC. Si la reiniciás, todos vuelven a prenderse',
  '/pause: pausar las descargas para liberar internet',
  '/info: la IP local y la de Tailscale de la PC',
  '/tailscale: conectar o desconectar Tailscale',
  '/resume: reanudar las descargas',
  '/help: este mensaje',
  '',
  'Este bot usa TMDB y las API de TMDB, pero no está respaldado, certificado ni aprobado por TMDB.',
  `Logo de TMDB: ${LOGO}`,
].join('\n');

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const escapeHtml = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const yearOf = (movie) => {
  const y = parseInt(String(movie.release_date ?? '').slice(0, 4), 10);
  return Number.isNaN(y) ? null : y;
};

const label = (title, year) => (year ? `${title} (${year})` : title);

function allowedIds(env) {
  return String(env.ALLOWED_USER_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function telegram(env, method, body) {
  const res = await (env.FETCH ?? fetch)(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ ok: false }));
  // The URL holds the token, so only the method name is ever reported.
  if (!data.ok) {
    // Only the little notice on a button: a late press (in simple mode, one made while the PC was off) is too old
    // for it, and that must not stop the request itself.
    if (method === 'answerCallbackQuery') {
      logError(env, `Telegram ${method} failed: ${data.description ?? res.status}`);
      return null;
    }
    throw new Error(`Telegram ${method} failed: ${data.description ?? res.status}`);
  }
  return data.result;
}

async function tmdb(env, path, params = {}) {
  const { url, headers } = tmdbRequest(env.TMDB_KEY, path, params);
  const res = await (env.FETCH ?? fetch)(url, { headers });
  if (!res.ok) throw new Error(`TMDB ${path} failed: ${res.status}`);
  return res.json();
}

async function getMeta(env, key) {
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

async function setMeta(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
    .bind(key, value)
    .run();
}

async function libraryIds(env) {
  const raw = await getMeta(env, 'library');
  return new Set(raw ? JSON.parse(raw) : []);
}

async function search(env, chatId, query) {
  const data = await tmdb(env, '/search/movie', { query: query.slice(0, 100), include_adult: 'false' });
  const movies = (data.results ?? []).slice(0, RESULTS);
  if (!movies.length) {
    await telegram(env, 'sendMessage', { chat_id: chatId, text: `No encontré nada para "${query}".` });
    return;
  }
  const library = await libraryIds(env);
  const { results: pendingRows } = await env.DB.prepare(
    "SELECT tmdb_id FROM requests WHERE status = 'pending'",
  ).all();
  const pending = new Set(pendingRows.map((r) => r.tmdb_id));

  for (const movie of movies) {
    const year = yearOf(movie);
    let state = '';
    let markup;
    if (library.has(movie.id)) state = '\n\n✅ Ya está en Radarr';
    else if (pending.has(movie.id)) state = '\n\n📝 Ya está anotada';
    else {
      markup = {
        inline_keyboard: [
          [{ text: '➕ Con subtítulos', callback_data: `add:${movie.id}` }],
          [{ text: '➕ Sin subtítulos', callback_data: `add:${movie.id}:0` }],
          [{ text: '🇦🇷 Español latino', callback_data: `add:${movie.id}:la` }],
        ],
      };
    }

    const head = `<b>${escapeHtml(label(movie.title, year))}</b>`;
    const overview = String(movie.overview ?? '').slice(0, 700);
    const text = `${head}${overview ? `\n\n${escapeHtml(overview)}` : ''}${state}`;
    const extra = { parse_mode: 'HTML', ...(markup ? { reply_markup: markup } : {}) };

    let sent = false;
    if (movie.poster_path) {
      try {
        await telegram(env, 'sendPhoto', {
          chat_id: chatId,
          photo: `${POSTER}${movie.poster_path}`,
          caption: text,
          ...extra,
        });
        sent = true;
      } catch {
        // Telegram sometimes rejects a poster; the text and button still go out below.
      }
    }
    if (!sent) await telegram(env, 'sendMessage', { chat_id: chatId, text, ...extra });
  }
}

async function markNoSubtitles(env, select, ...args) {
  await env.DB.prepare(`INSERT OR IGNORE INTO no_subtitles (kind, request_id) ${select}`).bind(...args).run();
}

// A mailbox whose migration hasn't run yet has no opt-outs to report.
async function withSubtitleChoice(env, kind, requests) {
  let optOuts = new Set();
  try {
    const { results } = await env.DB.prepare('SELECT request_id FROM no_subtitles WHERE kind = ?').bind(kind).all();
    optOuts = new Set(results.map((r) => r.request_id));
  } catch (err) {
    logError(env, err.message);
  }
  return requests.map((r) => ({ ...r, subtitles: !optOuts.has(r.id) }));
}

// Like the subtitle choice: a mailbox whose migration hasn't run yet has none to report.
// Movies use latino_audio and series series_latino_audio; the table name never comes from a request.
async function withLatinoChoice(env, requests, table = 'latino_audio') {
  let latino = new Set();
  try {
    const { results } = await env.DB.prepare(`SELECT request_id FROM ${table}`).all();
    latino = new Set(results.map((r) => r.request_id));
  } catch (err) {
    logError(env, err.message);
  }
  return requests.map((r) => ({ ...r, latino: latino.has(r.id) }));
}

async function addRequest(env, query) {
  const chatId = query.message.chat.id;
  const pick = query.data.match(/^add:([1-9]\d*)(:0|:la)?$/);
  const tmdbId = pick ? parseInt(pick[1], 10) : 0;
  // Latino audio comes without automatic subtitles: the audio is already in Spanish.
  const latino = pick?.[2] === ':la';
  const noSubtitles = Boolean(pick?.[2]);
  if (!pick) {
    await telegram(env, 'answerCallbackQuery', { callback_query_id: query.id, text: 'Pedido inválido' });
    return;
  }
  // The title comes from TMDB, never from the button payload.
  const movie = await tmdb(env, `/movie/${tmdbId}`);
  const year = yearOf(movie);
  const now = new Date().toISOString();
  const insert = await env.DB.prepare(
    `INSERT OR IGNORE INTO requests (tmdb_id, title, year, chat_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
  )
    .bind(tmdbId, movie.title, year, chatId, now, now)
    .run();

  const name = label(movie.title, year);
  let text;
  if (!insert.meta.changes) {
    text = `📝 ${name} ya estaba anotada.`;
  } else {
    if (noSubtitles) {
      await markNoSubtitles(env, "SELECT 'movie', id FROM requests WHERE tmdb_id = ? AND status = 'pending'", tmdbId);
    }
    if (latino) {
      await env.DB.prepare("INSERT OR IGNORE INTO latino_audio (request_id) SELECT id FROM requests WHERE tmdb_id = ? AND status = 'pending'")
        .bind(tmdbId)
        .run();
    }
    const seen = Date.parse((await getMeta(env, 'agent_seen')) ?? '') || 0;
    text =
      isSimple(env) || Date.now() - seen < AGENT_ONLINE_MS
        ? `📝 Anotada: ${name}. La PC la toma en un minuto.`
        : `📝 Anotada: ${name}. La agrego cuando se prenda la PC.`;
    if (await isOffOnPurpose(env, 'radarr')) {
      text = `📝 Anotada: ${name}. Radarr está apagado a propósito: queda pendiente y la agrego cuando lo prendas.`;
    }
    if (latino) text += ' Con audio en español latino: espera hasta encontrar una versión así. Sin subtítulos automáticos.';
    else if (noSubtitles) text += ' Sin subtítulos automáticos.';
  }
  await telegram(env, 'answerCallbackQuery', { callback_query_id: query.id, text: 'Anotada' });
  await telegram(env, 'editMessageReplyMarkup', {
    chat_id: chatId,
    message_id: query.message.message_id,
    reply_markup: { inline_keyboard: [] },
  }).catch(() => {});
  await telegram(env, 'sendMessage', { chat_id: chatId, text });
}

async function listPending(env, chatId) {
  const { results } = await env.DB.prepare(
    "SELECT title, year FROM requests WHERE status = 'pending' ORDER BY id",
  ).all();
  const lines = [...results.map((r) => `• ${label(r.title, r.year)}`), ...(await series.pendingLines(env))];
  const notes = lines.length ? await waitingNotes(env) : [];
  const waiting = lines.length ? ['Esperando a la PC:', ...lines, ...(notes.length ? ['', ...notes] : [])] : [];
  const wanted = await wantedLines(env);
  const text = [...waiting, ...(waiting.length && wanted.length ? [''] : []), ...wanted].join('\n') || 'No hay nada pendiente.';
  await telegram(env, 'sendMessage', { chat_id: chatId, text });
}

const services = createServices({ telegram, setMeta, json });
const downloads = createDownloads({ telegram, setMeta, json });
const cancel = createCancel({ telegram, json, label });
const pcInfo = createPcInfo({ telegram, setMeta, json });
const agentInfo = createAgentInfo({ getMeta, setMeta });
const series = createSeries({
  telegram,
  tmdb,
  getMeta,
  setMeta,
  json,
  escapeHtml,
  label,
  markNoSubtitles,
  withSubtitleChoice,
  withLatinoChoice,
});

async function handleUpdate(env, update) {
  const allowed = allowedIds(env);
  const from = update.message?.from ?? update.callback_query?.from;
  if (!from) return;

  // Someone who is not allowed (an empty list allows nobody) gets no answer. LP Cine Vault 2.0 hears who it was through
  // env.onStranger, to offer the owner to allow them (it keeps it in memory only).
  if (!allowed.includes(String(from.id))) {
    if (update.message && update.message.chat?.type === 'private' && !from.is_bot) env.onStranger?.(from);
    return;
  }

  if (update.callback_query) {
    const query = update.callback_query;
    if (query.data?.startsWith('add:') && query.message) await addRequest(env, query);
    else if (series.isCallback(query.data) && query.message) await series.handleCallback(env, query);
    else if (services.isCallback(query.data) && query.message) await services.handleCallback(env, query);
    else if (cancel.isCallback(query.data) && query.message) await cancel.handleCallback(env, query);
    else if (pcInfo.isCallback(query.data) && query.message) await pcInfo.handleCallback(env, query);
    return;
  }

  const message = update.message;
  // Group chats could leak results to people who aren't authorized.
  if (message.chat.type !== 'private') return;
  const text = String(message.text ?? '').trim();
  if (!text) return;
  const chatId = message.chat.id;

  if (/^\/(start|help)\b/i.test(text)) {
    await telegram(env, 'sendMessage', { chat_id: chatId, text: helpText(env), link_preview_options: { is_disabled: true } });
  } else if (/^\/pending\b/i.test(text)) {
    await listPending(env, chatId);
  } else if (/^\/info\b/i.test(text)) {
    await pcInfo.info(env, chatId);
  } else if (/^\/tailscale\b/i.test(text)) {
    await pcInfo.menu(env, chatId);
  } else if (/^\/cancel\b/i.test(text)) {
    await cancel.menu(env, chatId);
  } else if (/^\/status\b/i.test(text)) {
    const version = await agentInfo.versionLine(env);
    const status = await statusMessage(env);
    const extra = [version, isSimple(env) ? SIMPLE_NOTE : null].filter(Boolean);
    await telegram(env, 'sendMessage', { chat_id: chatId, text: [status, ...extra].join('\n') });
  } else if (/^\/pause\b/i.test(text)) {
    await downloads.request(env, chatId, true);
  } else if (/^\/resume\b/i.test(text)) {
    await downloads.request(env, chatId, false);
  } else if (/^\/services\b/i.test(text)) {
    await services.menu(env, chatId);
  } else if (/^\/movie\b/i.test(text)) {
    const query = text.replace(/^\/movie(@\w+)?/i, '').trim();
    if (query) await search(env, chatId, query);
    else await telegram(env, 'sendMessage', { chat_id: chatId, text: 'Escribí el nombre: /movie Dune' });
  } else if (/^\/series(@\w+)?(\s|$)/i.test(text)) {
    const query = text.replace(/^\/series(@\w+)?/i, '').trim();
    if (query) await series.search(env, chatId, query);
    else await telegram(env, 'sendMessage', { chat_id: chatId, text: 'Escribí el nombre: /series Dark' });
  } else if (text.startsWith('/')) {
    await telegram(env, 'sendMessage', { chat_id: chatId, text: 'No conozco ese comando. Probá /help.' });
  } else {
    await search(env, chatId, text);
  }
}

async function handleWebhook(request, env) {
  if (!safeEqual(request.headers.get('x-telegram-bot-api-secret-token'), env.WEBHOOK_SECRET)) {
    return new Response('forbidden', { status: 403 });
  }
  const update = await request.json().catch(() => null);
  if (!update) return new Response('ok');
  try {
    await handleUpdate(env, update);
  } catch (err) {
    logError(env, err.message);
    const chatId = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
    if (chatId && allowedIds(env).includes(String(update.message?.from?.id ?? update.callback_query?.from?.id))) {
      await telegram(env, 'sendMessage', {
        chat_id: chatId,
        text: '⚠️ Algo falló. Probá de nuevo en un rato.',
      }).catch(() => {});
    }
  }
  // Always 200: otherwise Telegram keeps retrying the same update.
  return new Response('ok');
}

async function handleApi(request, env, url) {
  const auth = request.headers.get('authorization') ?? '';
  if (!safeEqual(auth, `Bearer ${env.MAILBOX_KEY}`)) return json({ error: 'unauthorized' }, 401);

  const path = url.pathname;
  const method = request.method;

  const seriesResponse = await series.handleApi(request, env, url);
  if (seriesResponse) return seriesResponse;
  const servicesResponse = await services.handleApi(request, env, url);
  if (servicesResponse) return servicesResponse;
  const downloadsResponse = await downloads.handleApi(request, env, url);
  if (downloadsResponse) return downloadsResponse;
  const cancelResponse = await cancel.handleApi(request, env, url);
  if (cancelResponse) return cancelResponse;
  const pcInfoResponse = await pcInfo.handleApi(request, env, url);
  if (pcInfoResponse) return pcInfoResponse;

  if (method === 'GET' && path === '/api/pending') {
    await setMeta(env, 'agent_seen', new Date().toISOString());
    await agentInfo.record(env, request);
    const { results } = await env.DB.prepare(
      "SELECT id, tmdb_id, title, year FROM requests WHERE status = 'pending' ORDER BY id",
    ).all();
    return json({ requests: await withLatinoChoice(env, await withSubtitleChoice(env, 'movie', results)) });
  }

  if (method === 'PUT' && path === '/api/library') {
    const body = await request.json().catch(() => null);
    const ids = body?.tmdbIds;
    if (!Array.isArray(ids) || !ids.every((n) => Number.isInteger(n))) return json({ error: 'bad body' }, 400);
    await setMeta(env, 'library', JSON.stringify(ids));
    return json({ ok: true, count: ids.length });
  }

  if (method === 'PUT' && path === '/api/status') return putStatus(request, env);
  if (method === 'PUT' && path === '/api/wanted') return putWanted(request, env);

  const match = path.match(/^\/api\/requests\/(\d+)\/(result|notify)$/);
  if (method === 'POST' && match) {
    const id = parseInt(match[1], 10);
    const body = await request.json().catch(() => null);
    const text = typeof body?.text === 'string' ? body.text.slice(0, 1000) : '';
    if (!text) return json({ error: 'text required' }, 400);
    const row = await env.DB.prepare('SELECT chat_id, title, status FROM requests WHERE id = ?').bind(id).first();
    if (!row) return json({ error: 'not found' }, 404);

    if (match[2] === 'result') {
      if (!FINAL_STATUSES.has(body.status)) return json({ error: 'bad status' }, 400);
      const update = await env.DB.prepare(
        "UPDATE requests SET status = ?, detail = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'cancelled')",
      )
        .bind(body.status, text, new Date().toISOString(), id)
        .run();
      // A repeated result must not message the user twice.
      if (!update.meta.changes) return json({ ok: true, duplicate: true });
      // Cancelled while the PC was already adding it: the user must not believe it is gone.
      if (row.status === 'cancelled') {
        if (body.status === 'added') {
          await telegram(env, 'sendMessage', { chat_id: row.chat_id, text: `⚠️ ${row.title} llegó a agregarse antes de cancelar. Usá /cancel de nuevo para sacarla de Radarr.` });
        }
        return json({ ok: true });
      }
    }
    await telegram(env, 'sendMessage', { chat_id: row.chat_id, text });
    return json({ ok: true });
  }

  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/telegram/webhook' && request.method === 'POST') return await handleWebhook(request, env);
      if (url.pathname.startsWith('/api/')) return await handleApi(request, env, url);
    } catch (err) {
      logError(env, err.message);
      return json({ error: 'internal' }, 500);
    }
    return new Response('not found', { status: 404 });
  },
};
