// TV series side of the mailbox. Series live in their own table: TMDB movie and TV ids
// are separate namespaces, and the movie queue's unique index would mix them up.
// Agents that predate series never call /api/series/*, so their movie flow is untouched.
import { isOffOnPurpose } from './services.js';
import { logError } from './log.js';

const POSTER = 'https://image.tmdb.org/t/p/w342';
const RESULTS = 5;
const AGENT_ONLINE_MS = 3 * 60 * 1000;
const OVERVIEW_CHARS = 300;
const FINAL_STATUSES = new Set(['added', 'exists', 'failed']);
// Telegram allows 100 buttons per keyboard; one is "Todas".
const MAX_SEASON_BUTTONS = 99;

const yearOf = (show) => {
  const y = parseInt(String(show.first_air_date ?? '').slice(0, 4), 10);
  return Number.isNaN(y) ? null : y;
};

const titleOf = (show) => show.name ?? show.original_name ?? 'Sin título';

// Specials are ignored, and so are announced seasons with nothing to request yet.
const seasonsOf = (details) =>
  (details.seasons ?? [])
    .filter((s) => s.season_number > 0 && s.episode_count > 0)
    .sort((a, b) => a.season_number - b.season_number);

const seasonsText = (seasons) => (seasons === 'all' ? 'todas las temporadas' : `temporada ${seasons}`);

const isIntList = (value) => Array.isArray(value) && value.every((n) => Number.isInteger(n));

export function createSeries({ telegram, tmdb, getMeta, setMeta, json, escapeHtml, label, markNoSubtitles, withSubtitleChoice, withLatinoChoice }) {
  const details = (env, id) => tmdb(env, `/tv/${id}`, { append_to_response: 'external_ids' });
  const tvdbIdOf = (show) => show?.external_ids?.tvdb_id ?? null;

  async function library(env) {
    const raw = await getMeta(env, 'series_library');
    let entries = [];
    try {
      entries = raw ? JSON.parse(raw) : [];
    } catch {
      entries = [];
    }
    return new Map(entries.map((e) => [e.tvdbId, e]));
  }

  function libraryNote(entry) {
    if (!entry) return '';
    return entry.full.length
      ? `\n\n✅ Ya está en Sonarr. Temporadas completas: ${entry.full.join(', ')}.`
      : '\n\n✅ Ya está en Sonarr, sin temporadas completas.';
  }

  async function search(env, chatId, query) {
    const data = await tmdb(env, '/search/tv', { query: query.slice(0, 100), include_adult: 'false' });
    const shows = (data.results ?? []).slice(0, RESULTS);
    if (!shows.length) {
      await telegram(env, 'sendMessage', { chat_id: chatId, text: `No encontré ninguna serie para "${query}".` });
      return;
    }
    const known = await library(env);
    // A failed lookup only loses the library note: the season step checks the id again.
    const allDetails = await Promise.all(shows.map((show) => details(env, show.id).catch(() => null)));

    for (const [i, show] of shows.entries()) {
      const fetched = allDetails[i];
      const tvdbId = tvdbIdOf(fetched);
      let note = tvdbId ? libraryNote(known.get(tvdbId)) : '';
      let markup = {
        inline_keyboard: [
          [{ text: '📺 Con subtítulos', callback_data: `sr:${show.id}` }],
          [{ text: '📺 Sin subtítulos', callback_data: `sr:${show.id}:0` }],
          [{ text: '🇦🇷 Español latino', callback_data: `sr:${show.id}:la` }],
        ],
      };
      if (fetched && !tvdbId) {
        note = '\n\n⚠️ No tiene ID de TVDB: no se puede pedir automáticamente.';
        markup = undefined;
      }

      const head = `<b>${escapeHtml(label(titleOf(show), yearOf(show)))}</b>`;
      const overview = String(show.overview ?? '').slice(0, OVERVIEW_CHARS);
      const text = `${head}${overview ? `\n\n${escapeHtml(overview)}` : ''}${note}`;
      const extra = { parse_mode: 'HTML', ...(markup ? { reply_markup: markup } : {}) };

      let sent = false;
      if (show.poster_path) {
        try {
          await telegram(env, 'sendPhoto', { chat_id: chatId, photo: `${POSTER}${show.poster_path}`, caption: text, ...extra });
          sent = true;
        } catch {
          // Telegram sometimes rejects a poster; the text and buttons still go out below.
        }
      }
      if (!sent) await telegram(env, 'sendMessage', { chat_id: chatId, text, ...extra });
    }
  }

  const answer = (env, query, text) =>
    telegram(env, 'answerCallbackQuery', { callback_query_id: query.id, ...(text ? { text } : {}) });

  const clearButtons = (env, query) =>
    telegram(env, 'editMessageReplyMarkup', {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => {});

  const noTvdbText = (show) =>
    `⚠️ ${label(titleOf(show), yearOf(show))} no tiene ID de TVDB, así que no se puede pedir automáticamente.`;

  // The choice made on the search result rides along on each season button:
  // ':0' is without subtitles, ':la' is Latino audio (which also means without subtitles).
  async function askSeasons(env, query, tmdbId, choice) {
    const latino = choice === ':la';
    const noSubtitles = Boolean(choice);
    const chatId = query.message.chat.id;
    const show = await details(env, tmdbId);
    await answer(env, query);
    await clearButtons(env, query);
    const tvdbId = tvdbIdOf(show);
    if (!tvdbId) {
      await telegram(env, 'sendMessage', { chat_id: chatId, text: noTvdbText(show) });
      return;
    }
    const seasons = seasonsOf(show).slice(0, MAX_SEASON_BUTTONS);
    if (!seasons.length) {
      await telegram(env, 'sendMessage', {
        chat_id: chatId,
        text: `${label(titleOf(show), yearOf(show))} todavía no tiene temporadas para pedir.`,
      });
      return;
    }

    const entry = (await library(env)).get(tvdbId);
    const { results: pending } = await env.DB.prepare(
      "SELECT seasons FROM series_requests WHERE tmdb_id = ? AND status = 'pending'",
    )
      .bind(tmdbId)
      .all();
    const waiting = new Set(pending.map((r) => r.seasons));
    const mark = (n) => {
      if (waiting.has(String(n))) return '📝 ';
      if (entry?.full.includes(n)) return '✅ ';
      if (entry?.partial.includes(n)) return '🟡 ';
      return '';
    };

    const suffix = choice ?? '';
    let choiceText = '';
    if (latino) choiceText = '\nCon audio en español latino, sin subtítulos automáticos.';
    else if (noSubtitles) choiceText = '\nSin subtítulos automáticos.';
    const buttons = seasons.map((s) => ({
      text: `${mark(s.season_number)}Temporada ${s.season_number}`,
      callback_data: `ss:${tmdbId}:${s.season_number}${suffix}`,
    }));
    const rows = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    rows.push([{ text: `${waiting.has('all') ? '📝 ' : ''}Todas`, callback_data: `ss:${tmdbId}:all${suffix}` }]);

    const legend = entry || waiting.size ? '\n✅ la tenés entera, 🟡 tenés una parte, 📝 ya anotada' : '';
    await telegram(env, 'sendMessage', {
      chat_id: chatId,
      text: `${label(titleOf(show), yearOf(show))}: ¿qué querés pedir?\n⚠️ Una serie completa puede pesar mucho.${choiceText}${legend}`,
      reply_markup: { inline_keyboard: rows },
    });
  }

  async function addRequest(env, query, tmdbId, seasons, choice) {
    const chatId = query.message.chat.id;
    // Latino audio comes without automatic subtitles: the audio is already in Spanish.
    const latino = choice === ':la';
    const noSubtitles = Boolean(choice);
    // Title, TVDB id and season validity come from TMDB, never from the button payload.
    const show = await details(env, tmdbId);
    const tvdbId = tvdbIdOf(show);
    if (!tvdbId) {
      await answer(env, query);
      await clearButtons(env, query);
      await telegram(env, 'sendMessage', { chat_id: chatId, text: noTvdbText(show) });
      return;
    }
    if (seasons !== 'all' && !seasonsOf(show).some((s) => String(s.season_number) === seasons)) {
      await answer(env, query, 'Pedido inválido');
      return;
    }
    const year = yearOf(show);
    const title = titleOf(show);
    const now = new Date().toISOString();
    const insert = await env.DB.prepare(
      `INSERT OR IGNORE INTO series_requests (tmdb_id, tvdb_id, title, year, seasons, chat_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
      .bind(tmdbId, tvdbId, title, year, seasons, chatId, now, now)
      .run();

    const name = `${label(title, year)}, ${seasonsText(seasons)}`;
    let text;
    if (!insert.meta.changes) {
      text = `📝 ${name}: ya estaba anotado.`;
    } else {
      const seen = Date.parse((await getMeta(env, 'series_agent_seen')) ?? '') || 0;
      text =
        env.BOT_MODE === 'simple' || Date.now() - seen < AGENT_ONLINE_MS
          ? `📝 Anotado: ${name}. La PC lo toma en un minuto.`
          : `📝 Anotado: ${name}. Lo agrego cuando se prenda la PC.`;
      if (await isOffOnPurpose(env, 'sonarr')) {
        text = `📝 Anotado: ${name}. Sonarr está apagado a propósito: queda pendiente y lo agrego cuando lo prendas.`;
      }
      if (noSubtitles) {
        await markNoSubtitles(
          env,
          "SELECT 'series', id FROM series_requests WHERE tmdb_id = ? AND seasons = ? AND status = 'pending'",
          tmdbId,
          seasons,
        );
      }
      if (latino) {
        await env.DB.prepare(
          "INSERT OR IGNORE INTO series_latino_audio (request_id) SELECT id FROM series_requests WHERE tmdb_id = ? AND seasons = ? AND status = 'pending'",
        )
          .bind(tmdbId, seasons)
          .run();
        text += ' Con audio en español latino: espera hasta encontrar una versión así. Sin subtítulos automáticos para esta serie.';
      } else if (noSubtitles) {
        text += ' Sin subtítulos automáticos para esta serie.';
      }
    }
    await answer(env, query, 'Anotado');
    await clearButtons(env, query);
    await telegram(env, 'sendMessage', { chat_id: chatId, text });
  }

  const isCallback = (data) => /^(sr|ss):/.test(String(data ?? ''));

  async function handleCallback(env, query) {
    const pick = query.data.match(/^sr:([1-9]\d*)(:0|:la)?$/);
    if (pick) return askSeasons(env, query, parseInt(pick[1], 10), pick[2]);
    const season = query.data.match(/^ss:([1-9]\d*):([1-9]\d*|all)(:0|:la)?$/);
    if (season) return addRequest(env, query, parseInt(season[1], 10), season[2], season[3]);
    return answer(env, query, 'Pedido inválido');
  }

  // Lines for /pending. A mailbox whose migration hasn't run yet still lists its movies.
  async function pendingLines(env) {
    let results;
    try {
      ({ results } = await env.DB.prepare(
        "SELECT tvdb_id, title, year, seasons FROM series_requests WHERE status = 'pending' ORDER BY id",
      ).all());
    } catch (err) {
      logError(env, err.message);
      return [];
    }
    const known = await library(env);
    return results.map((r) => {
      const entry = known.get(r.tvdb_id);
      let note = '';
      if (entry) note = entry.full.includes(Number(r.seasons)) ? ' (ya la tenés)' : ' (ya está en Sonarr)';
      return `• ${label(r.title, r.year)}: ${seasonsText(r.seasons)}${note}`;
    });
  }

  // Returns a Response for /api/series/* and null for anything else. Auth is the caller's.
  async function handleApi(request, env, url) {
    const path = url.pathname;
    const method = request.method;

    if (method === 'GET' && path === '/api/series/pending') {
      await setMeta(env, 'series_agent_seen', new Date().toISOString());
      const { results } = await env.DB.prepare(
        "SELECT id, tmdb_id, tvdb_id, title, year, seasons FROM series_requests WHERE status = 'pending' ORDER BY id",
      ).all();
      return json({
        requests: await withLatinoChoice(env, await withSubtitleChoice(env, 'series', results), 'series_latino_audio'),
      });
    }

    if (method === 'PUT' && path === '/api/series/library') {
      const body = await request.json().catch(() => null);
      const series = body?.series;
      const valid =
        Array.isArray(series) &&
        series.every((s) => Number.isInteger(s?.tvdbId) && isIntList(s.full) && isIntList(s.partial));
      if (!valid) return json({ error: 'bad body' }, 400);
      await setMeta(env, 'series_library', JSON.stringify(series));
      return json({ ok: true, count: series.length });
    }

    const match = path.match(/^\/api\/series\/requests\/(\d+)\/(result|notify)$/);
    if (method === 'POST' && match) {
      const id = parseInt(match[1], 10);
      const body = await request.json().catch(() => null);
      const text = typeof body?.text === 'string' ? body.text.slice(0, 1000) : '';
      if (!text) return json({ error: 'text required' }, 400);
      const row = await env.DB.prepare('SELECT chat_id, title, status FROM series_requests WHERE id = ?').bind(id).first();
      if (!row) return json({ error: 'not found' }, 404);

      if (match[2] === 'result') {
        if (!FINAL_STATUSES.has(body.status)) return json({ error: 'bad status' }, 400);
        const update = await env.DB.prepare(
          "UPDATE series_requests SET status = ?, detail = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'cancelled')",
        )
          .bind(body.status, text, new Date().toISOString(), id)
          .run();
        // A repeated result must not message the user twice.
        if (!update.meta.changes) return json({ ok: true, duplicate: true });
        // Cancelled while the PC was already adding it: the user must not believe it is gone.
        if (row.status === 'cancelled') {
          if (body.status === 'added') {
            await telegram(env, 'sendMessage', { chat_id: row.chat_id, text: `⚠️ ${row.title} llegó a agregarse antes de cancelar. Usá /cancel de nuevo para sacarla de Sonarr.` });
          }
          return json({ ok: true });
        }
      }
      await telegram(env, 'sendMessage', { chat_id: row.chat_id, text });
      return json({ ok: true });
    }

    return null;
  }

  return { search, isCallback, handleCallback, pendingLines, handleApi };
}
