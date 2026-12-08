// Telegram for the engine: checking a token and saving it, with the code the service itself uses (backend/bot/control.js).
// Nothing is saved before it is checked, a bot that already has a webhook is refused (never taken over), and the token
// never appears in an answer or an error. Without the TMDB key the bot is saved and stays off.
import { createBot } from '../bot/control.js';
import { registerSecret } from './util.js';

const TOKEN_MISSING = 'Falta el token del bot.';

/** { valid, botName, text } for a token (and a TMDB key if given). Never throws for a bad token: `valid` says it. */
export async function checkTelegram({ token, tmdbKey } = {}, { dataDir, fetchImpl = fetch, makeBot = createBot } = {}) {
  registerSecret(token);
  registerSecret(tmdbKey);
  if (typeof token !== 'string' || !token.trim()) return { valid: false, botName: null, text: TOKEN_MISSING };
  const { control } = makeBot({ dataDir, fetchImpl });
  const [status, body] = await control.checkToken({ token, tmdbKey });
  if (status === 200) return { valid: true, botName: body.botName ?? null, text: body.botName ? `Listo: es el bot @${body.botName}.` : 'Listo: el token es válido.' };
  return { valid: false, botName: null, text: body.error ?? 'No pude comprobar el token.' };
}

/** Saves the bot in <datos>\bot.json. Returns { saved, enabled, botName, note } (note: what is left to do, if anything). */
export async function saveTelegram({ token, tmdbKey } = {}, { dataDir, fetchImpl = fetch, makeBot = createBot } = {}) {
  registerSecret(token);
  registerSecret(tmdbKey);
  const { control } = makeBot({ dataDir, fetchImpl });
  const [status, body] = await control.saveForSetup({ token, tmdbKey });
  if (status !== 200) return { saved: false, enabled: false, botName: null, note: `El bot de Telegram no se guardó: ${body.error ?? 'no pude comprobarlo'}` };
  return {
    saved: true,
    enabled: body.enabled,
    botName: body.botName ?? null,
    note: body.enabled ? null : 'El bot de Telegram quedó guardado pero apagado: le falta la clave de TMDB. Cargala en Ajustes → Telegram y se prende.',
  };
}
