// The list of modules of the background service: each one is an object `{ name, start(context), stop() }` that the
// service starts together and stops together. This is the single place where a new part (for example the Telegram bot)
// plugs in. A module that fails does not take the others down, and the state of each one can be asked at any time.
//
//   registry.add({ name: 'bot', start: async ({ log }) => {...}, stop: async () => {...} })
//
// `critical: true` means the service is useless without that module (the HTTP backend): the service process ends if it
// fails, so the supervisor starts it again. Only native Node modules.

export const STATES = Object.freeze({ idle: 'idle', starting: 'starting', running: 'running', stopping: 'stopping', stopped: 'stopped', failed: 'failed' });

const STOP_TIMEOUT_MS = 8000;

function withTimeout(promise, ms, message) {
  let timer;
  const limit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** `module.live()` is optional: { state: 'running' | 'failed', error?, since? } or null to use the registry's own record. */
function safeLive(module) {
  try {
    const live = module.live?.();
    return live && (live.state === STATES.running || live.state === STATES.failed) ? live : null;
  } catch {
    return null;
  }
}

export function createModuleRegistry({ log = { info() {}, warn() {}, error() {} }, now = () => Date.now(), stopTimeoutMs = STOP_TIMEOUT_MS, context = {} } = {}) {
  const entries = [];

  const byName = (name) => entries.find((entry) => entry.module.name === name);

  function add(module) {
    if (!module || typeof module.name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(module.name)) throw new Error('Module needs a lowercase name');
    if (typeof module.start !== 'function' || typeof module.stop !== 'function') throw new Error(`Module "${module.name}" needs start() and stop()`);
    if (byName(module.name)) throw new Error(`Module "${module.name}" is already registered`);
    entries.push({ module, state: STATES.idle, since: now(), error: null, errorCode: null });
  }

  function setState(entry, state, error = null) {
    entry.state = state;
    entry.since = now();
    entry.error = error ? String(error.message ?? error).slice(0, 300) : null;
    entry.errorCode = error?.code ? String(error.code) : null;
  }

  async function startOne(entry) {
    if (entry.state === STATES.running || entry.state === STATES.starting) return;
    setState(entry, STATES.starting);
    try {
      await entry.module.start(context);
      setState(entry, STATES.running);
      log.info(`Módulo ${entry.module.name}: andando`);
    } catch (error) {
      setState(entry, STATES.failed, error);
      log.error(`Módulo ${entry.module.name}: no arrancó (${error?.code ?? error?.message ?? error})`);
    }
  }

  async function stopOne(entry) {
    // A module recorded as failed that was turned on later (see `live`) still has to be stopped.
    const aliveLater = entry.state === STATES.failed && safeLive(entry.module)?.state === STATES.running;
    if (entry.state !== STATES.running && entry.state !== STATES.starting && !aliveLater) return;
    setState(entry, STATES.stopping);
    try {
      await withTimeout(Promise.resolve(entry.module.stop()), stopTimeoutMs, `El módulo ${entry.module.name} no frenó a tiempo`);
      setState(entry, STATES.stopped);
      log.info(`Módulo ${entry.module.name}: frenado`);
    } catch (error) {
      setState(entry, STATES.failed, error);
      log.error(`Módulo ${entry.module.name}: no frenó bien (${error?.message ?? error})`);
    }
  }

  return {
    add,
    /** Starts every module in the order they were added, one at a time. A failure is recorded and the next one goes on. */
    async startAll() {
      for (const entry of entries) await startOne(entry);
    },
    /** Stops them in reverse order. Each one has a time limit, so a stuck module cannot keep the service from closing. */
    async stopAll() {
      for (const entry of [...entries].reverse()) await stopOne(entry);
    },
    /** [{ name, state, since (ISO), error, critical }] for GET /api/service. Never holds keys. */
    status() {
      return entries.map((entry) => {
        // A module may turn on or off after the service started (the Telegram bot does, from the app): `live()` says how it
        // really is now, so a module that failed at the start and was turned on later is not shown as failed forever.
        const live = entry.state === STATES.running || entry.state === STATES.failed ? safeLive(entry.module) : null;
        return {
          name: entry.module.name,
          state: live?.state ?? entry.state,
          since: new Date(live ? live.since ?? entry.since : entry.since).toISOString(),
          error: live ? live.error ?? null : entry.error,
          critical: Boolean(entry.module.critical),
        };
      });
    },
    /** The critical modules that failed to start, with their error codes. */
    failedCritical() {
      return entries.filter((entry) => entry.module.critical && entry.state === STATES.failed).map((entry) => ({ name: entry.module.name, code: entry.errorCode }));
    },
  };
}
