// The lock that keeps a single background service, and the request to stop it. CommonJS because Electron (the updater)
// and the backend (the supervisor, ESM) both use it, like ports.cjs and paths.cjs.
//
// Files in the data folder: service.lock (the supervisor's pid, refreshed every few seconds) and service.stop (a request
// to close the service for good: the supervisor sees it, closes the service and does not start it again). The
// installer and the uninstaller (build/installer.nsh) write and wait for the same two files.

const fs = require('node:fs');
const path = require('node:path');

const LOCK_NAME = 'service.lock';
const STOP_NAME = 'service.stop';
const LOCK_STALE_MS = 20 * 1000;

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Held = the file exists, its heartbeat is recent and its pid is alive. */
function createLock({ dir, fsImpl = fs, pid = process.pid, now = Date.now, isAlive = pidIsAlive, staleMs = LOCK_STALE_MS }) {
  const file = path.join(dir, LOCK_NAME);
  const stopFile = path.join(dir, STOP_NAME);

  function isHeld() {
    let modified;
    try {
      modified = fsImpl.statSync(file).mtimeMs;
    } catch {
      return false;
    }
    // Nobody refreshed it for a while: its owner is gone or stuck.
    if (now() - modified >= staleMs) return false;
    try {
      const owner = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      return Number.isInteger(owner?.pid) && isAlive(owner.pid);
    } catch {
      // Recent but unreadable: someone is writing it right now. Better held than stolen.
      return true;
    }
  }

  return {
    file,
    stopFile,
    isHeld,
    /** True if this process got the lock. A lock left by a dead or stuck process is taken over. */
    acquire() {
      fsImpl.mkdirSync(dir, { recursive: true });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          fsImpl.writeFileSync(file, JSON.stringify({ pid, startedAt: new Date(now()).toISOString() }), { flag: 'wx' });
          // A stop request left by a service that died is not for this one.
          fsImpl.rmSync(stopFile, { force: true });
          return true;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
        if (isHeld()) return false;
        fsImpl.rmSync(file, { force: true });
      }
      return false;
    },
    heartbeat() {
      try {
        const time = new Date(now());
        fsImpl.utimesSync(file, time, time);
      } catch {
        // If the lock file vanished, the next acquire will see it.
      }
    },
    release() {
      try {
        if (JSON.parse(fsImpl.readFileSync(file, 'utf8')).pid === pid) fsImpl.rmSync(file, { force: true });
      } catch {
        // Already gone.
      }
      fsImpl.rmSync(stopFile, { force: true });
    },
  };
}

/**
 * Asks the running service to stop and waits for its supervisor to be gone. The supervisor does not start it again.
 * Returns true if nothing is running anymore, false if it did not end in `waitMs` (the request stays in place).
 */
async function requestStop({ dir, waitMs = 15000, intervalMs = 200, fsImpl = fs, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), isAlive = pidIsAlive } = {}) {
  const lock = createLock({ dir, fsImpl, now, isAlive });
  if (!lock.isHeld()) return true;
  fsImpl.writeFileSync(lock.stopFile, new Date(now()).toISOString());
  const limit = now() + waitMs;
  while (now() < limit) {
    await sleep(intervalMs);
    if (!lock.isHeld()) return true;
  }
  return false;
}

module.exports = { LOCK_NAME, LOCK_STALE_MS, STOP_NAME, createLock, pidIsAlive, requestStop };
