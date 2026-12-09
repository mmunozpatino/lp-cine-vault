// The Telegram side of the bot, inside LP Cine Vault 2.0's service (no mailbox on the internet, no Cloudflare):
// - The same mailbox code as before (worker/src/index.js), with a local database (localdb.js). Commands, buttons, TMDB
//   searches, /status, series, Latin audio: all of it is that one code, never a copy.
// - A Telegram reader (long polling with getUpdates) that hands each update to that code as if it were the webhook.
//   No webhook is ever set or deleted here: a bot that has one belongs to somebody else's mailbox and is refused.
// Telegram answers 409 when another program reads the same bot: that is "another PC has this bot on". It goes to the log,
// to the state the app shows, and, if it lasts, once to the allowed people by Telegram.
// The token is only in the address of the calls to Telegram, which are never logged: no error text is ever passed on.
import { readFileSync } from 'node:fs';

// The address the rest of the program uses for the in-process mailbox. Never resolved: no request leaves the process.
export const IN_PROCESS_BASE = 'http://mailbox.invalid';
export const POLL_SECONDS = 50;
export const CONFLICT_NOTICE_AFTER_MS = 2 * 60 * 1000;
export const CONFLICT_NOTICE_EVERY_MS = 6 * 60 * 60 * 1000;
export const CONFLICT_TEXT =
  '⚠️ Otra PC tiene este bot prendido, y Telegram no deja que lo atiendan dos a la vez. Dejalo prendido en una sola: en la otra, apagá el bot (en LP Cine Vault 2.0: Ajustes → Telegram) o apagá esa PC.';
// How long to wait after each 409 in a row, growing so a second reader is never pressed: 10 s, 20 s, 40 s, 80 s, 2 min.
const CONFLICT_WAITS_MS = [10_000, 20_000, 40_000, 80_000, 120_000];

/** The mailbox's tables, read from the repo files (unpacked next to this code in the installed app). */
export function loadSchema() {
  return readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8');
}

// A sleep that ends early when `signal` aborts, so stopping never waits for it.
export function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Reads Telegram and hands each update to `deliver`. `report(state)` hears each change: 'ok', 'other-pc' (409 from
 * another reader), 'webhook' (the bot still has a webhook, so it belongs to a mailbox), 'token' (Telegram rejects the
 * token) or 'offline'. Returns { stop }, which aborts the read in course (it lasts up to 50 s) and the wait, and
 * resolves once the loop is over. `offset`/`onOffset` let the caller remember what was already handled.
 */
export function startTelegramPoller({
  token,
  deliver,
  report = () => {},
  onLongConflict = () => {},
  onOffset = () => {},
  offset: startOffset = 0,
  log = () => {},
  fetchImpl = (...a) => fetch(...a),
  sleep = abortableSleep,
  now = () => Date.now(),
  pollSeconds = POLL_SECONDS,
}) {
  const controller = new AbortController();
  let offset = startOffset;
  let stopped = false;
  let state = null;
  let conflictSince = null;
  let conflicts = 0;
  let noticeAt = -Infinity;
  // The first read doesn't wait: right after starting, the app wants to know at once that it works.
  let first = true;

  const setState = (next, line) => {
    if (stopped || next === state) return;
    state = next;
    if (line) log(line);
    report(next);
  };

  async function once() {
    const timeout = first ? 0 : pollSeconds;
    first = false;
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/getUpdates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ offset, timeout, allowed_updates: ['message', 'callback_query'] }),
      signal: AbortSignal.any([AbortSignal.timeout((pollSeconds + 20) * 1000), controller.signal]),
    });
    const data = await res.json().catch(() => ({ ok: false }));
    if (stopped) return 0;
    if (data.ok && Array.isArray(data.result)) {
      conflictSince = null;
      conflicts = 0;
      setState('ok', state ? 'Telegram: se vuelve a leer' : 'Telegram: el bot ya lee los mensajes');
      for (const update of data.result) {
        if (stopped) break;
        // Confirmed with the next call: an update that breaks the code is not read again forever.
        offset = Math.max(offset, Number(update.update_id) + 1);
        try {
          await deliver(update);
        } catch {
          log('Telegram: no se pudo atender un mensaje');
        }
        onOffset(offset);
      }
      return 0;
    }
    const code = data.error_code ?? res.status;
    const description = String(data.description ?? '');
    if (code === 409) {
      if (/webhook/i.test(description)) {
        conflictSince = null;
        setState('webhook', 'Telegram: ese bot tiene un buzón (webhook) y no se puede usar acá');
        return 60_000;
      }
      conflictSince ??= now();
      setState('other-pc', 'Telegram: otra PC está leyendo este bot (409)');
      if (now() - conflictSince >= CONFLICT_NOTICE_AFTER_MS && now() - noticeAt >= CONFLICT_NOTICE_EVERY_MS) {
        noticeAt = now();
        onLongConflict();
      }
      return CONFLICT_WAITS_MS[Math.min(conflicts++, CONFLICT_WAITS_MS.length - 1)];
    }
    if (code === 401 || code === 404) {
      setState('token', 'Telegram: no acepta el token del bot');
      return 5 * 60_000;
    }
    if (code === 429) return Math.min(Math.max(Number(data.parameters?.retry_after) || 5, 1), 300) * 1000;
    return 5000;
  }

  const done = (async () => {
    while (!stopped) {
      let wait;
      try {
        wait = await once();
      } catch {
        // Never the error itself: for a fetch it could name the address, which holds the token.
        setState('offline', 'Telegram: no se pudo conectar, ¿hay internet?');
        wait = 5000;
      }
      // Also after a normal read (0 ms): a reply that came back at once never makes a busy loop.
      if (!stopped) await sleep(wait, controller.signal);
    }
  })();
  return {
    // Cuts the read in course and the wait, and resolves once the loop is over.
    stop: () => {
      stopped = true;
      controller.abort();
      return done;
    },
  };
}
