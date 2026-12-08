// Downloads a pinned installer: to a ".part" file while hashing, refusing anything bigger than expected or with another
// SHA-256, and trying three times when the connection drops. A file already there with the right hash is not downloaded again
// (that is how a cut run continues where it stopped).
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { maxBytes } from './recipes.js';
import { sleep as realSleep } from './util.js';

export const ATTEMPTS = 3;

/** The SHA-256 of a file on disk (hex, lower case). */
export function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Whether `file` is already there with this hash. */
export async function alreadyDownloaded(file, sha256, hasher = hashFile) {
  try {
    await stat(file);
    return (await hasher(file)) === sha256;
  } catch {
    return false;
  }
}

/** One attempt. `onBytes(n)` gets the bytes of this attempt so far. Throws with a short reason. */
async function attempt({ recipe, file, fetchImpl, onBytes }) {
  const part = `${file}.part`;
  await rm(part, { force: true });
  let res;
  try {
    res = await fetchImpl(recipe.url, { redirect: 'follow' });
  } catch {
    throw new Error('no se pudo conectar');
  }
  if (!res.ok || !res.body) throw new Error(`la descarga respondió ${res.status}`);
  const limit = maxBytes(recipe);
  const hash = createHash('sha256');
  let size = 0;
  const source = Readable.fromWeb(res.body);
  source.on('data', (chunk) => {
    size += chunk.length;
    if (size > limit) source.destroy(new Error('la descarga es más grande de lo esperado'));
    hash.update(chunk);
    onBytes(size);
  });
  try {
    await pipeline(source, createWriteStream(part));
  } catch (err) {
    await rm(part, { force: true });
    throw new Error(err.message.includes('más grande') ? err.message : 'se cortó la descarga');
  }
  if (hash.digest('hex') !== recipe.sha256) {
    await rm(part, { force: true });
    throw new Error('el archivo bajado no coincide con el oficial');
  }
  await rename(part, file);
}

/**
 * Makes sure `file` is the official installer of `recipe`. Up to 3 attempts with a growing pause. `onBytes(n)` is told the
 * bytes of the current attempt (0 when starting again). Returns 'cached' or 'downloaded'; throws the last reason.
 */
export async function downloadRecipe({ recipe, file, fetchImpl = fetch, onBytes = () => {}, sleep = realSleep, hasher = hashFile }) {
  if (await alreadyDownloaded(file, recipe.sha256, hasher)) {
    onBytes(recipe.size);
    return 'cached';
  }
  let last = null;
  for (let i = 1; i <= ATTEMPTS; i++) {
    try {
      onBytes(0);
      await attempt({ recipe, file, fetchImpl, onBytes });
      return 'downloaded';
    } catch (err) {
      last = err;
      // A wrong hash will be wrong again: no point in repeating.
      if (/no coincide/.test(err.message)) break;
      if (i < ATTEMPTS) await sleep(i * 2000);
    }
  }
  throw last;
}
