// Light supervisor of the background service. It runs as its own process (the app's own .exe with ELECTRON_RUN_AS_NODE=1,
// detached and without a window), starts backend/service.js as a child and starts it again if it falls, waiting longer
// each time (1 s, 2 s, 5 s ... up to 60 s; back to 1 s once it ran a stable while). Closing the window or quitting from
// the tray does not touch it.
//
// - One service only: a lock file (service.lock, with the pid and a heartbeat) in the data folder. A second supervisor
//   finds it held and ends right away. A busy port is not a fast loop: the child ends, and the wait grows.
// - Clean stop: whoever must close the service (the updater, the uninstaller, `--stop`) calls requestStop(), which writes
//   service.stop; the supervisor sees it, asks the child to stop, and ends without starting it again.
// - Log: service.log in the data folder, written only from here (service-log.js: size cap, no secrets).
//
// Everything with side effects comes in as a parameter, so the tests run it with fake children and real temp folders.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import paths from './paths.cjs';
import lockModule from './service-lock.cjs';
import { createLogger, LOG_NAME } from './service-log.js';

/** Wait before starting the child again after its 1st, 2nd, 3rd ... fall in a row. The last one repeats. */
export const BACKOFF_STEPS_MS = [1000, 2000, 5000, 10000, 20000, 40000, 60000];
/** A child that ran this long counts as healthy: the next fall starts again from the first wait. */
export const STABLE_MS = 2 * 60 * 1000;
/** Exit code of the service when its port is taken by someone else. */
export const EXIT_PORT_BUSY = 3;

const { LOCK_NAME, STOP_NAME, createLock, pidIsAlive, requestStop } = lockModule;
export { LOCK_NAME, STOP_NAME, createLock, requestStop };

export function backoffDelay(failuresInARow, steps = BACKOFF_STEPS_MS) {
  return steps[Math.min(Math.max(failuresInARow, 0), steps.length - 1)];
}

/**
 * The supervisor. `spawnChild()` starts the service and returns something like a ChildProcess: `on('exit'|'error')`,
 * `send(message)`, `kill()` and, optionally, `stdout` and `stderr`. `run()` ends with 'stopped' after a stop request or
 * 'already-running' if another supervisor holds the lock.
 */
export function createSupervisor({
  dir,
  spawnChild,
  log,
  fsImpl = fs,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  setRepeat = setInterval,
  clearRepeat = clearInterval,
  pid = process.pid,
  isAlive = pidIsAlive,
  steps = BACKOFF_STEPS_MS,
  stableMs = STABLE_MS,
  pollMs = 500,
  heartbeatMs = 5000,
  stopGraceMs = 10000,
}) {
  const lock = createLock({ dir, fsImpl, pid, now, isAlive });

  function run() {
    if (!lock.acquire()) {
      log.info('Ya hay un servicio andando: este no arranca.');
      return Promise.resolve('already-running');
    }
    log.info(`Supervisor listo (pid ${pid}).`);

    return new Promise((resolve) => {
      let child = null;
      let childStartedAt = 0;
      let failures = 0;
      let restartTimer = null;
      let killTimer = null;
      let stopping = false;
      let lastHeartbeat = now();

      function finish() {
        clearRepeat(ticker);
        clearTimer(restartTimer);
        clearTimer(killTimer);
        lock.release();
        log.info('Supervisor frenado.');
        resolve('stopped');
      }

      function watchOutput(stream, label) {
        stream?.on?.('data', (chunk) => {
          for (const line of String(chunk).split(/\r?\n/).filter(Boolean).slice(0, 20)) log.info(`[${label}] ${line}`);
        });
      }

      function launch() {
        restartTimer = null;
        childStartedAt = now();
        let current;
        try {
          current = spawnChild();
        } catch (error) {
          log.error(`No se pudo arrancar el servicio: ${error.message}`);
          return scheduleRestart();
        }
        child = current;
        log.info(`Servicio arrancado (pid ${current.pid ?? '?'}).`);
        watchOutput(current.stdout, 'servicio');
        watchOutput(current.stderr, 'servicio');
        // The service sends its log lines through the channel: this process is the only one that writes the file.
        current.on('message', (message) => {
          if (message?.type === 'log' && typeof message.message === 'string') (log[message.level] ?? log.info)(`[servicio] ${message.message}`);
        });
        let gone = false;
        const onGone = (text) => {
          if (gone || child !== current) return;
          gone = true;
          child = null;
          clearTimer(killTimer);
          if (stopping) return finish();
          log.warn(`El servicio terminó (${text}).`);
          scheduleRestart();
        };
        current.on('exit', (code, signal) => onGone(code === EXIT_PORT_BUSY ? 'código 3: el puerto lo usa otro programa' : `código ${code ?? '-'}${signal ? `, señal ${signal}` : ''}`));
        current.on('error', (error) => onGone(`error: ${error.message}`));
      }

      function scheduleRestart() {
        if (now() - childStartedAt >= stableMs) failures = 0;
        const wait = backoffDelay(failures, steps);
        failures += 1;
        log.info(`Vuelvo a levantarlo en ${wait / 1000} s.`);
        restartTimer = setTimer(launch, wait);
      }

      function beginStop() {
        if (stopping) return;
        stopping = true;
        log.info('Pedido de frenar: cierro el servicio.');
        clearTimer(restartTimer);
        if (!child) return finish();
        try {
          child.send({ type: 'stop' });
        } catch {
          // Without a channel, the kill below does it.
        }
        killTimer = setTimer(() => {
          log.warn('El servicio no cerró a tiempo: lo fuerzo.');
          try {
            child?.kill();
          } catch {
            // Already gone.
          }
        }, stopGraceMs);
      }

      const ticker = setRepeat(() => {
        if (stopping) return;
        if (fsImpl.existsSync(lock.stopFile)) return beginStop();
        if (now() - lastHeartbeat >= heartbeatMs) {
          lastHeartbeat = now();
          lock.heartbeat();
        }
      }, pollMs);
      ticker.unref?.();

      supervisorControl.stop = beginStop;
      launch();
    });
  }

  const supervisorControl = { stop: () => {} };
  return { run, stop: () => supervisorControl.stop(), lock };
}

/** The real child: backend/service.js with this same executable as Node, with a channel to ask it to stop. */
export function spawnServiceChild({ execPath = process.execPath, script = fileURLToPath(new URL('./service.js', import.meta.url)), env = process.env, spawnImpl = spawn } = {}) {
  return spawnImpl(execPath, [script], {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
}

async function main() {
  const dir = paths.dataDir();
  if (process.argv.includes('--stop')) {
    const stopped = await requestStop({ dir });
    console.log(stopped ? 'No queda ningún servicio andando.' : 'El servicio no cerró a tiempo.');
    process.exitCode = stopped ? 0 : 1;
    return;
  }
  const log = createLogger({ file: path.join(dir, LOG_NAME) });
  const supervisor = createSupervisor({ dir, log, spawnChild: () => spawnServiceChild() });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => supervisor.stop());
  process.on('uncaughtException', (error) => log.error(`Error del supervisor: ${error?.stack ?? error}`));
  await supervisor.run();
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
