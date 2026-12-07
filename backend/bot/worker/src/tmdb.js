// How the bot talks to TMDB: one place, shared by the mailbox code and by the check of the key in the app. TMDB hands
// out both a short v3 key (sent as the api_key parameter) and a long v4 read token (a JWT, which starts with "eyJ" and
// goes as a Bearer header). The key goes in the address only for v3, so a failed call must never be reported with its
// URL.

export const TMDB = 'https://api.themoviedb.org/3';

/** True for the long v4 read token. */
export const isTmdbToken = (key) => String(key ?? '').startsWith('eyJ');

/** { url, headers } for a TMDB call: Spanish (Argentina) text, and the key the way its kind needs it. */
export function tmdbRequest(key, path, params = {}) {
  const url = new URL(`${TMDB}${path}`);
  url.searchParams.set('language', 'es-AR');
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const headers = {};
  if (isTmdbToken(key)) headers.authorization = `Bearer ${key}`;
  else url.searchParams.set('api_key', key);
  return { url, headers };
}
