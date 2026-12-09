// Log of the background service: %USERPROFILE%\.lp-cine-vault-2\service.log, with a size cap (when it is full, the old
// one becomes service.log.1 and a new one starts, so it never takes more than about twice the cap) and with secrets
// removed before anything is written. Only native Node modules; the file system comes in as a parameter for the tests.

import fs from 'node:fs';
import path from 'node:path';

export const LOG_NAME = 'service.log';
export const MAX_LOG_BYTES = 512 * 1024;
const MAX_LINE = 2000;

/** Takes keys, tokens, passwords and long hex or base64 strings out of a text that is about to be logged. */
export function redact(text) {
  return String(text ?? '')
    .replace(/(Bearer|Basic|MediaBrowser Token=)\s*"?[A-Za-z0-9._~+/=-]{6,}"?/gi, '$1 [oculto]')
    .replace(/\b(api[_-]?key|apikey|token|password|contraseña|secret|key)(["']?\s*[:=]\s*)(["']?)[^\s"',;&]+/gi, '$1$2$3[oculto]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[oculto]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[oculto]');
}

/**
 * A logger that appends lines to `file`. `write(level, message)` never throws: a log that cannot be written must not
 * take the service down.
 */
export function createLogger({ file, maxBytes = MAX_LOG_BYTES, fsImpl = fs, now = () => new Date() }) {
  let dirReady = false;
  function rotateIfFull() {
    try {
      if (fsImpl.statSync(file).size >= maxBytes) fsImpl.renameSync(file, `${file}.1`);
    } catch {
      // No file yet, or it could not be moved: keep writing.
    }
  }
  function write(level, message) {
    try {
      if (!dirReady) {
        fsImpl.mkdirSync(path.dirname(file), { recursive: true });
        dirReady = true;
      }
      const text = redact(message).replace(/\s*\r?\n\s*/g, ' | ').slice(0, MAX_LINE);
      rotateIfFull();
      fsImpl.appendFileSync(file, `${now().toISOString()} ${level.toUpperCase().padEnd(5)} ${text}\n`);
    } catch {
      // Nothing else to do.
    }
  }
  return { info: (message) => write('info', message), warn: (message) => write('warn', message), error: (message) => write('error', message) };
}
