// Small things every part of the setup engine shares: the error type, PowerShell quoting, the output lines and the
// redaction of anything secret before it can reach a line of output, a log or an error detail.
import os from 'node:os';

/** An error the person can read: `code` is for the screens, `title` and `text` are Spanish, `detail` is technical. */
export class SetupError extends Error {
  constructor(code, title, text, { step = null, detail = '' } = {}) {
    super(text);
    this.code = code;
    this.title = title;
    this.step = step;
    this.detail = detail;
  }
}

/** A PowerShell single-quoted string literal. */
export const ps = (value) => `'${String(value).replace(/'/g, "''")}'`;

/** A PowerShell array literal of strings. */
export const psList = (values) => `@(${values.map(ps).join(', ')})`;

const secretValues = new Set();

/** Registers a value that must never be printed (a password, a token, an API key). Short ones are ignored. */
export function registerSecret(value) {
  if (typeof value === 'string' && value.length >= 4) secretValues.add(value);
}

export const forgetSecrets = () => secretValues.clear();

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Text that is safe to show or copy: registered secrets, the Windows user name and the home folder are replaced.
 * `extra` are more values to hide for this call only.
 */
export function redact(text, extra = []) {
  let out = String(text ?? '');
  const hide = [...secretValues, ...extra.filter((v) => typeof v === 'string' && v.length >= 4)].sort((a, b) => b.length - a.length);
  for (const secret of hide) out = out.split(secret).join('***');
  const home = os.homedir();
  if (home && home.length > 3) out = out.split(home).join('%USERPROFILE%');
  const user = process.env.USERNAME || process.env.USER || '';
  if (user.length >= 3) out = out.replace(new RegExp(`\\b${escapeRegExp(user)}\\b`, 'gi'), '<usuario>');
  // Anything that looks like a Telegram token or a long key goes too.
  out = out.replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, '***').replace(/\b(api[_-]?key|token|password|passwd|secret)(["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi, '$1$2***');
  return out;
}

/** The output of the engine: one JSON line per event, on `write` (stdout in real life). */
export function createEmitter(write) {
  const line = (value) => write(`${JSON.stringify(value)}\n`);
  return {
    step: (id, status, text, percent = null) => line({ type: 'step', id, status, text, percent }),
    admin: () => line({ type: 'admin' }),
    ok: (data) => line({ type: 'result', ok: true, data }),
    fail: (error) =>
      line({
        type: 'result',
        ok: false,
        error: { code: error.code ?? 'unexpected', title: redact(error.title ?? 'Algo salió mal'), text: redact(error.message), step: error.step ?? null, detail: redact(error.detail ?? '') },
      }),
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
