// Entry point of the background service of LP Cine Vault 2.0: the process that keeps working with no window open. The
// supervisor (backend/supervisor.js) starts it with the app's own .exe as Node; `npm run backend` starts it by hand.
//
// The service is a list of modules (backend/service-modules.js) started and stopped together: the HTTP backend and the
// Telegram bot (backend/bot). To plug in another one, add it to `createModules` below.
//
// It uses the user's session on purpose (qBittorrent and Jellyfin need it): no Windows service, no scheduled task.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultCare } from './care-default.js';
import { createAuth, createDefaultOrdering, createDefaultServer, createFeatures, createSharedActions, LISTEN, listen } from './server.js';
import { createDefaultRemote } from './remote/default.js';
import { createBot } from './bot/control.js';
import paths from './paths.cjs';
import { createLogger, LOG_NAME } from './service-log.js';
import { createModuleRegistry } from './service-modules.js';
import { EXIT_PORT_BUSY } from './supervisor.js';

/** The version the app installed: the supervisor passes LP_VERSION; by hand, build-info.json if it exists; otherwise null. */
export function readVersion({ env = process.env, read = (file) => readFileSync(file, 'utf8'), uiDir = fileURLToPath(new URL('../ui/', import.meta.url)) } = {}) {
  if (/^\d+(\.\d+){1,3}$/.test(String(env.LP_VERSION ?? ''))) return env.LP_VERSION;
  try {
    const version = JSON.parse(read(path.join(uiDir, 'build-info.json'))).version;
    return /^\d+(\.\d+){1,3}$/.test(String(version)) ? version : null;
  } catch {
    return null;
  }
}

/** What GET /api/service answers: version, since when it runs, pid, memory (bytes) and the state of each module. */
export function createService({ registry, version = null, now = Date.now, pid = process.pid, memoryUsage = () => process.memoryUsage().rss }) {
  const startedAt = now();
  return {
    registry,
    start: () => registry.startAll(),
    stop: () => registry.stopAll(),
    info: () => ({
      version: version ?? 'dev',
      startedAt: new Date(startedAt).toISOString(),
      pid,
      memoryBytes: memoryUsage(),
      modules: registry.status(),
    }),
  };
}

/** The HTTP backend as a module. Critical: without it the service is useless, so the process ends and gets restarted. */
export function createHttpModule({ createServer, host, port, listenImpl = listen }) {
  let server = null;
  return {
    name: 'http',
    critical: true,
    async start() {
      server = createServer();
      try {
        await listenImpl(server, host, port);
      } catch (error) {
        server = null;
        throw error;
      }
    },
    async stop() {
      if (!server) return;
      const closing = server;
      server = null;
      await new Promise((resolve) => {
        closing.close(() => resolve());
        closing.closeAllConnections?.();
      });
    },
  };
}

/**
 * THE place where a module plugs into the service: the list of modules in the order they start (they stop in reverse).
 * Each one is `{ name, start(context), stop() }`; `context` is `{ log, dataDir }`. A module that fails does not tire the
 * others. The Telegram bot is not critical: if it cannot start, HTTP goes on (and it stays at rest if it is not configured).
 * `bot` is the one made by createBot (backend/bot/control.js); the HTTP routes use its `control`. `orders` (orders made from the app,
 * backend/orders.js) retries the ones that were waiting for Radarr or Sonarr; not critical either. `care` (the Autocuidado,
 * backend/care.js) watches the programs and starts them again; not critical, and at rest unless it is on. `remote` ("Fuera de casa",
 * backend/remote) keeps the connection to the relay so the phone can order from outside; not critical, and it connects to nothing unless
 * it is configured and on. It attends with the same `ordering` as the routes, so it comes after `orders`.
 */
export function createModules({ createServer, host, port, bot = createBot(), orders = null, care = null, remote = null }) {
  return [
    createHttpModule({ createServer, host, port }),
    bot.module,
    ...(orders ? [orders.module] : []),
    ...(care ? [care.module] : []),
    ...(remote ? [remote.module] : []),
  ];
}

function ipcLogger() {
  // Under the supervisor the lines travel by its channel and it writes the file (a single writer). By hand, to the console.
  if (typeof process.send === 'function') {
    const send = (level) => (message) => {
      try {
        process.send({ type: 'log', level, message: String(message) });
      } catch {
        // The supervisor is gone.
      }
    };
    return { info: send('info'), warn: send('warn'), error: send('error') };
  }
  const file = path.join(paths.dataDir(), LOG_NAME);
  const logger = createLogger({ file });
  const toConsole = (level) => (message) => {
    console.log(`[${level}] ${message}`);
    logger[level](message);
  };
  return { info: toConsole('info'), warn: toConsole('warn'), error: toConsole('error') };
}

async function main() {
  const log = ipcLogger();
  const registry = createModuleRegistry({ log, context: { log, dataDir: paths.dataDir() } });
  const service = createService({ registry, version: readVersion() });
  const bot = createBot();
  const features = createFeatures();
  const ordering = createDefaultOrdering({ features: features.read, log });
  // The busy set and the controller are one for the HTTP routes, the updater and the care: nobody acts on a program someone else is acting on.
  const shared = createSharedActions();
  const care = createDefaultCare({ shared, features: features.read, log });
  // One auth for the routes and for "Fuera de casa": a phone removed from the pairing stops working outside too.
  const auth = createAuth();
  const remote = createDefaultRemote({ auth, ordering, features: features.read, log });
  const createServer = () => createDefaultServer({ service, bot: bot.control, ordering, care, shared, auth, remote: remote.control, log: (message) => log.info(message) });
  for (const module of createModules({ createServer, host: LISTEN.host, port: LISTEN.port, bot, orders: ordering.orders, care, remote })) registry.add(module);

  let closing = null;
  const shutdown = (code = 0) => {
    closing ??= service.stop().finally(() => process.exit(code));
    setTimeout(() => process.exit(code), 20000).unref();
    return closing;
  };
  process.on('message', (message) => message?.type === 'stop' && shutdown(0));
  process.on('disconnect', () => shutdown(0));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => shutdown(0));
  process.on('uncaughtException', (error) => {
    log.error(`Error sin atajar: ${error?.stack ?? error}`);
    shutdown(1);
  });
  process.on('unhandledRejection', (reason) => {
    log.error(`Promesa rechazada: ${reason?.stack ?? reason}`);
    shutdown(1);
  });

  log.info(`Servicio de LP Cine Vault 2.0 arrancando (pid ${process.pid}, puerto ${LISTEN.port}).`);
  await service.start();
  const failed = registry.failedCritical();
  if (failed.length) {
    log.error(`Falló ${failed.map((item) => item.name).join(', ')}: el servicio se cierra y el supervisor lo reintenta.`);
    await shutdown(failed.some((item) => item.code === 'EADDRINUSE') ? EXIT_PORT_BUSY : 1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
