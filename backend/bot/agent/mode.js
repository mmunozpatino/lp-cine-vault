// What the bot needs from its own settings (<data folder>\bot.json), and how each piece is checked. Pure helpers.
// The bot always runs "simple": no mailbox on the internet. LP Cine Vault 2.0's service reads Telegram itself (long polling)
// and runs the same mailbox code inside (agent/simple.js), with a local database. With the PC off nobody answers, but
// Telegram keeps the messages for 24 hours and the bot handles them once it is back. None of the keys is ever logged.

export const SIMPLE = 'simple';
export const MAX_PEOPLE = 20;
export const MAX_NAME = 64;

const TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;

/** A Telegram bot token as BotFather gives it ("123456789:AA..."). */
export const isTelegramToken = (value) => typeof value === 'string' && TOKEN.test(value.trim());

/** A TMDB key: the short v3 key or the long v4 read token. One word, no spaces. */
export const isTmdbKey = (value) => typeof value === 'string' && value.trim().length >= 8 && value.trim().length <= 1000 && !/\s/.test(value.trim());

/** The key the mailbox API of the bot is protected with: long enough and one word. */
export const isMailboxKey = (value) => typeof value === 'string' && value.length >= 16 && value.length <= 200 && !/\s/.test(value);

/** A Telegram user id: a positive safe integer. */
export const isPersonId = (value) => Number.isSafeInteger(value) && value > 0;

/** A name to show: no control characters or markup, at most MAX_NAME characters. */
export function cleanName(value) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME);
  return text || 'Sin nombre';
}

/** The people of a settings object: [{ id, name }], valid, with no repeats, at most MAX_PEOPLE. */
export function peopleOf(value) {
  const seen = new Set();
  const people = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const id = Number(entry?.id);
    if (!isPersonId(id) || seen.has(id)) continue;
    seen.add(id);
    people.push({ id, name: cleanName(entry?.name) });
    if (people.length >= MAX_PEOPLE) break;
  }
  return people;
}

/**
 * What the bot needs to run from bot.json: { token, tmdbKey, key, people }, or null when something is missing or does not
 * look right (then the bot stays at rest, "not configured").
 */
export function botSettings(config) {
  if (!config || typeof config !== 'object') return null;
  const token = typeof config.telegramToken === 'string' ? config.telegramToken.trim() : '';
  const tmdbKey = typeof config.tmdbKey === 'string' ? config.tmdbKey.trim() : '';
  const key = typeof config.mailboxKey === 'string' ? config.mailboxKey.trim() : '';
  if (!isTelegramToken(token) || !isTmdbKey(tmdbKey) || !isMailboxKey(key)) return null;
  return { token, tmdbKey, key, people: peopleOf(config.people) };
}
