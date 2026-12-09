// "Fuera de casa" (stage 6), the PC side: the `remote` module of the service and what the routes /api/remote/* call.
// Contract: diseno-cine-vault/contrato-fuera-de-casa.md. Off by default: with no remote.json configured and on, nothing connects.
//
//   phone --HTTPS--> relay (Cloudflare) <==WebSocket out== this module --> the same `ordering` the HTTP routes use
//
// Everything outside comes in as an option (files, clock, fetch, WebSocket, timers, the check of "is this phone still paired"), so the
// tests run it with fakes and never touch the network, the real data folder or a real relay.
import path from 'node:path';
import { createConnection } from './client.js';
import {
  MAX_DEVICES,
  REMOTE_FILE,
  isConfigured,
  lockToUser,
  publicDevices,
  readRemoteConfig,
  validateRelayUrl,
  writeRemoteConfig,
} from './config.js';
import { newId, newKey, open, seal } from './crypto.js';
import { createHandler } from './handler.js';

const noLog = { info() {}, warn() {}, error() {} };
const HEALTH_TIMEOUT_MS = 8000;

/**
 * Options: `dataDir`, `ordering` ({ search, profiles, orders }), `features` (the reader of the person's choice), `isPaired(id)` (is that
 * phone still paired in the app), `log`, and for tests `fetchImpl`, `WebSocketImpl`, `setTimer`, `clearTimer`, `now`, `lock`, `files`.
 * Returns { module, control }: `module` is for the service; `control` answers [status, body] for the routes.
 */
export function createRemote({
  dataDir,
  ordering,
  features,
  isPaired,
  log = noLog,
  fetchImpl = (...args) => fetch(...args),
  WebSocketImpl = globalThis.WebSocket,
  setTimer,
  clearTimer,
  now = () => Date.now(),
  lock = lockToUser,
  files = {},
}) {
  const file = path.join(dataDir, REMOTE_FILE);
  const handler = createHandler({ ordering, features });
  let config = null;
  let broken = false;
  let running = false;
  let connection = null;
  let queue = Promise.resolve();
  let wasConnected = false;
  let lastError = null;

  function load() {
    ({ config, broken } = readRemoteConfig(file, files.read));
    if (broken) log.warn('Fuera de casa: remote.json no se pudo leer; queda apagado.');
  }
  const current = () => {
    if (!config) load();
    return config;
  };
  const paired = (id) => {
    try {
      return Boolean(isPaired(id));
    } catch {
      return false;
    }
  };

  /** Saves, one write at a time. A phone that is not paired in the app anymore is dropped from the file here. */
  function persist() {
    const settings = current();
    settings.devices = settings.devices.filter((device) => paired(device.pairedDeviceId));
    const run = queue.then(() => writeRemoteConfig(file, settings, { lock, write: files.write, rename: files.rename, mkdir: files.mkdir }));
    queue = run.catch(() => {});
    return run;
  }

  function onState({ connected, error }) {
    lastError = error;
    if (connected !== wasConnected) {
      wasConnected = connected;
      log.info(connected ? 'Fuera de casa: conectado con el relevo.' : 'Fuera de casa: sin conexión con el relevo.');
    }
  }

  /** One request from the relay: the sealed answer, or null for "bad" (anything that does not check out, with no detail). */
  async function handleRequest({ d, n, iv, c }) {
    const settings = current();
    if (!settings.enabled || !isConfigured(settings)) return null;
    const device = typeof d === 'string' ? settings.devices.find((candidate) => candidate.id === d) : null;
    // A phone removed from the pairing in the app stops working, even if its key is still in this file.
    if (!device || !paired(device.pairedDeviceId)) return null;
    if (!Number.isSafeInteger(n) || n <= device.counter) return null;
    const content = open({ key: device.key, houseId: settings.houseId, device: device.id, direction: 'q', n, iv, c });
    if (!content) return null;
    // Authentic, so the counter moves now (before any await): the same message twice at once cannot get in twice. A message that does
    // not authenticate never moves it, so nobody can burn a counter without the key.
    device.counter = n;
    device.lastSeenAt = new Date(now()).toISOString();
    try {
      await persist();
    } catch {
      return null;
    }
    const { op, result } = await handler(content);
    const [status, body] = result;
    log.info(`pedido remoto, op ${op ?? 'no permitida'}, ${status}`);
    return seal({ key: device.key, houseId: settings.houseId, device: device.id, direction: 'r', n, value: { status, body } }) ?? seal({ key: device.key, houseId: settings.houseId, device: device.id, direction: 'r', n, value: { status: 502, body: { code: 'too-big' } } });
  }

  async function reconnect() {
    await connection?.stop();
    const settings = current();
    if (running && settings.enabled && isConfigured(settings)) connection?.start();
  }

  const module = {
    name: 'remote',
    critical: false,
    async start() {
      load();
      running = true;
      connection = createConnection({ settings: () => current(), onRequest: handleRequest, onState, WebSocketImpl, fetchImpl, ...(setTimer ? { setTimer } : {}), ...(clearTimer ? { clearTimer } : {}) });
      if (current().enabled && isConfigured(current())) connection.start();
    },
    async stop() {
      running = false;
      await connection?.stop();
      connection = null;
    },
  };

  const reply = (status, ok, code, error, extra = {}) => [status, { ok, ...(code ? { code } : {}), ...(error ? { error } : {}), ...extra }];

  const control = {
    /** GET /api/remote. From the PC: everything except keys. From the network (the phone at home): only if it is on and connected. */
    info({ local = false } = {}) {
      const settings = current();
      const connected = Boolean(connection?.connected);
      if (!local) return [200, { enabled: settings.enabled, connected }];
      const error = broken ? 'El archivo de configuración está dañado: volvé a cargar la dirección del relevo.' : settings.enabled ? connection?.lastError ?? lastError : null;
      return [
        200,
        {
          enabled: settings.enabled,
          configured: isConfigured(settings),
          relayUrl: settings.relayUrl,
          connected,
          lastError: error ?? null,
          devices: publicDevices({ devices: settings.devices.filter((device) => paired(device.pairedDeviceId)) }),
        },
      ];
    },

    /** POST /api/remote/setup { relayUrl }: checks /health, makes the house id and key if missing, saves and turns it on. */
    async setup(body) {
      const url = validateRelayUrl(body?.relayUrl);
      if (!url.ok) return reply(400, false, 'bad-url', 'La dirección del relevo tiene que empezar con https:// y ser solo el nombre, sin puerto, ruta ni IP.');
      try {
        const response = await fetchImpl(`${url.url}/health`, { redirect: 'manual', signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
        const health = response.status === 200 ? await response.json() : null;
        if (health?.ok !== true || health?.v !== 1) throw new Error('not a relay');
      } catch {
        return reply(502, false, 'relay-down', 'No se pudo hablar con el relevo en esa dirección. Revisala y probá de nuevo.');
      }
      const settings = current();
      settings.relayUrl = url.url;
      settings.houseId ||= newId();
      settings.pcKey ||= newKey();
      settings.enabled = true;
      broken = false;
      try {
        await persist();
      } catch {
        return reply(500, false, 'save-failed', 'No se pudo guardar la configuración.');
      }
      await reconnect();
      return [200, { ok: true, ...control.info({ local: true })[1] }];
    },

    async setEnabled(value) {
      const settings = current();
      if (value && !isConfigured(settings)) return reply(409, false, 'not-configured', 'Primero cargá la dirección del relevo.');
      settings.enabled = Boolean(value);
      try {
        await persist();
      } catch {
        return reply(500, false, 'save-failed', 'No se pudo guardar la configuración.');
      }
      await reconnect();
      return [200, { ok: true, ...control.info({ local: true })[1] }];
    },

    /** POST /api/remote/devices/<id>/remove. */
    async removeDevice(id) {
      const settings = current();
      const before = settings.devices.length;
      settings.devices = settings.devices.filter((device) => device.id !== id);
      if (settings.devices.length === before) return reply(404, false, 'not-found', 'No existe');
      try {
        await persist();
      } catch {
        return reply(500, false, 'save-failed', 'No se pudo guardar la configuración.');
      }
      return reply(200, true);
    },

    /**
     * POST /api/remote/my-phone: the credentials of a phone that is paired in the app: { u, h, d, k } (address, house, device, key).
     * One device per paired phone. Asking again renews it: same id, a new key and the counter back to 0, so a phone that lost them can
     * always recover, and whatever it had before stops working.
     */
    async myPhone({ pairedDeviceId, name }) {
      const settings = current();
      if (!isConfigured(settings)) return reply(409, false, 'not-configured', 'Fuera de casa no está configurado en la PC.');
      if (!settings.enabled) return reply(409, false, 'off', 'Fuera de casa está apagado en la PC.');
      if (typeof pairedDeviceId !== 'string' || !paired(pairedDeviceId)) return reply(403, false, 'not-paired', 'Este celular no está emparejado.');
      let device = settings.devices.find((candidate) => candidate.pairedDeviceId === pairedDeviceId);
      if (!device && settings.devices.length >= MAX_DEVICES) return reply(409, false, 'too-many', 'Ya hay demasiados celulares activados.');
      const label = typeof name === 'string' && name.trim() ? name.trim().slice(0, 60) : 'Celular';
      if (!device) {
        device = { id: newId(), pairedDeviceId, name: label, key: '', createdAt: new Date(now()).toISOString(), lastSeenAt: null, counter: 0 };
        settings.devices.push(device);
      }
      device.name = label;
      device.key = newKey();
      device.counter = 0;
      device.lastSeenAt = null;
      try {
        await persist();
      } catch {
        settings.devices = settings.devices.filter((candidate) => candidate !== device);
        return reply(500, false, 'save-failed', 'No se pudo guardar la configuración.');
      }
      return [200, { u: settings.relayUrl, h: settings.houseId, d: device.id, k: device.key }];
    },
  };

  return { module, control, handleRequest };
}
