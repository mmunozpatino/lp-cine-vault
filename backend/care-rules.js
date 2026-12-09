// The pure part of the care (Autocuidado, stage 5): what to do with each program given what was seen, how many times it was
// tried and what time it is. No clock, no files, no network: everything comes in as arguments, so the tests can run the whole
// ladder in microseconds. backend/care.js does the doing; this file only decides.
//
// Contract: diseno-cine-vault/contrato-autocuidado.md. In short, per program:
//   - "down" counts only after 2 passes in a row; then it is started at 0, 1, 5 and 15 minutes (gaps of 0, 1, 4 and 10 minutes
//     after the previous attempt), then it is `gave-up` and tried again once an hour;
//   - 10 minutes in a row working brings the count back to zero;
//   - a program whose Windows service is running but does not answer for 5 minutes is stopped and started again, but only
//     Radarr, Sonarr, Prowlarr and Bazarr: qBittorrent and Jellyfin are never forced on their own.

/** The only programs the care looks after. Never Seerr, Tailscale, the installed bot or anything else. */
export const CARED_IDS = ['jellyfin', 'radarr', 'sonarr', 'prowlarr', 'qbittorrent', 'bazarr'];

/** The ones that may be stopped and started again when they are "on but not answering". */
export const FORCEABLE_IDS = ['radarr', 'sonarr', 'prowlarr', 'bazarr'];

export const CARE_NAMES = { jellyfin: 'Jellyfin', radarr: 'Radarr', sonarr: 'Sonarr', prowlarr: 'Prowlarr', qbittorrent: 'qBittorrent', bazarr: 'Bazarr' };

const MINUTE = 60_000;
export const TIMING = Object.freeze({
  passEveryMs: 30_000,
  graceMs: 3 * MINUTE,
  confirmPasses: 2,
  /** Wait before attempt number n (0 based), counted from the previous attempt: 0, 1, 5 and 15 minutes in all. */
  gapsMs: Object.freeze([0, 1 * MINUTE, 4 * MINUTE, 10 * MINUTE]),
  gaveUpEveryMs: 60 * MINUTE,
  stableMs: 10 * MINUTE,
  unresponsiveMs: 5 * MINUTE,
  foldersEveryMs: 60_000,
  configEveryMs: 6 * 60 * MINUTE,
  configRetryMs: 5 * MINUTE,
  configProblemRetryMs: 30 * MINUTE,
});
export const MAX_ATTEMPTS = TIMING.gapsMs.length;

/** A program the care has not seen yet. */
export const newRecord = () => ({
  ok: null, // null: not seen, true: answers, false: confirmed down
  since: null,
  downPasses: 0,
  unresponsiveSince: null,
  upSince: null,
  attempts: 0,
  lastAttemptAt: null,
  reason: null,
  loggedGaveUp: false,
  loggedPermission: false,
});

/** Stopped on purpose ("Frenar todo" or one by one): control.json `all` or `parts`. */
export function stoppedOnPurpose(controlState, id) {
  return Boolean(controlState?.all) || Boolean(controlState?.parts && Object.hasOwn(controlState.parts, id));
}

/**
 * Takes in what one look at a program says: `{ responding, running }` where `running` is true (its Windows service is running),
 * false (stopped), 'transition' (starting or stopping: do not judge) or null (no service, or unknown).
 * Returns the new record; the old one is not changed.
 */
export function observe(record, { responding, running = null }, now) {
  const next = { ...record };
  if (responding) {
    if (next.ok !== true) {
      next.ok = true;
      next.since = now;
      next.upSince = now;
    }
    next.downPasses = 0;
    next.unresponsiveSince = null;
    next.reason = null;
    // Ten minutes in a row working: the count of attempts goes back to zero.
    if (next.upSince !== null && now - next.upSince >= TIMING.stableMs) {
      next.attempts = 0;
      next.lastAttemptAt = null;
      next.loggedGaveUp = false;
      next.loggedPermission = false;
    }
    return next;
  }
  // A program that is starting or stopping by itself is not judged: neither counted nor forced.
  if (running === 'transition') return next;
  next.downPasses += 1;
  next.upSince = null;
  next.unresponsiveSince = running === true ? (next.unresponsiveSince ?? now) : null;
  if (next.downPasses >= TIMING.confirmPasses && next.ok !== false) {
    next.ok = false;
    next.since = now;
  }
  if (next.ok === false && running === true) next.reason = 'not-responding';
  return next;
}

/** When the next attempt is due (ms), or null if the program is not confirmed down. */
export function nextAttemptAt(record, now) {
  if (record.ok !== false) return null;
  if (record.lastAttemptAt === null) return now;
  const gap = record.attempts >= MAX_ATTEMPTS ? TIMING.gaveUpEveryMs : TIMING.gapsMs[record.attempts];
  return record.lastAttemptAt + gap;
}

/**
 * What to do now with one program: `{ action: 'none' | 'start' | 'restart' }`.
 * `running` is what the last look said about its Windows service. `graceUntil` is the end of the grace after the service started.
 * `restart` (stop and start again) only for the forceable programs, and only after 5 minutes of "on but not answering".
 */
export function decide(record, { id, running = null, now, graceUntil = 0 }) {
  if (record.ok !== false) return { action: 'none' };
  if (now < graceUntil) return { action: 'none' };
  if (now < nextAttemptAt(record, now)) return { action: 'none' };
  if (running === 'transition') return { action: 'none' };
  if (running === true) {
    if (!FORCEABLE_IDS.includes(id)) return { action: 'none' };
    if (record.unresponsiveSince === null || now - record.unresponsiveSince < TIMING.unresponsiveMs) return { action: 'none' };
    return { action: 'restart' };
  }
  return { action: 'start' };
}

/** What a finished act says, in the care's own words: 'ok', 'busy', 'aborted', 'permission', 'not-responding' or 'failed'. */
export function classifyAct(result) {
  if (!result) return 'failed';
  if (result.status === 409 || result.code === 'busy') return 'busy';
  if (result.code === 'aborted') return 'aborted';
  if (result.ok) return 'ok';
  if (result.code === 'permission') return 'permission';
  if (result.code === 'already-running' || result.code === 'not-responding') return 'not-responding';
  return 'failed';
}

/** The record after an attempt that was not "busy" or "aborted". */
export function afterAttempt(record, outcome, now) {
  const next = { ...record, attempts: record.attempts + 1, lastAttemptAt: now };
  if (outcome === 'ok') {
    next.ok = true;
    next.since = now;
    next.upSince = now;
    next.downPasses = 0;
    next.unresponsiveSince = null;
    next.reason = null;
  } else {
    next.reason = outcome === 'permission' ? 'permission' : outcome === 'not-responding' ? 'not-responding' : 'failed';
    // Nothing said that its service was running, but "already running" does say it: the 5 minutes start counting.
    if (outcome === 'not-responding') next.unresponsiveSince ??= now;
  }
  return next;
}

/** What GET /api/care shows for one program. */
export function publicState(record, { stopped = false, restarting = false } = {}) {
  if (stopped) return 'stopped';
  if (restarting) return 'restarting';
  if (record.ok === null) return 'unknown';
  if (record.ok === true) return 'ok';
  return record.attempts >= MAX_ATTEMPTS ? 'gave-up' : 'down';
}
