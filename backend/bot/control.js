// The Telegram bot as a part of the service: its own settings file, the module the service starts and stops, and what the
// app's Telegram screen asks for (check a token, save it, turn the bot on and off, allow people).
//
// Settings live in <data folder>\bot.json, written atomically:
//   { enabled, telegramToken, tmdbKey, mailboxKey, people: [{ id, name }], library?, botName? }
// The bot's token, TMDB key and mailbox key never leave this process: no response and no log carries them.
//
// NEVER used from here: the token, people, mode or mailbox key of the config of the other bot (the one in the hidden folder of
// the user, which the other bot program installed on the PC owns). Reading its token would put two programs on the same
// bot. The only things taken from there (never written) are ports, library, monitor and the qBittorrent key (shared-config.js).
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBotRuntime, redactor } from './runtime.js';
import { MAX_PEOPLE, botSettings, cleanName, isPersonId, isTelegramToken, isTmdbKey, peopleOf } from './agent/mode.js';
import { tmdbRequest } from './worker/src/tmdb.js';

export const CONFIG_FILE = 'bot.json';
export const CANDIDATE_TTL_MS = 10 * 60 * 1000;
const CHECK_TIMEOUT_MS = 15_000;

export const STATES = Object.freeze(['off', 'starting', 'ok', 'offline', 'other-pc', 'webhook', 'token', 'failed']);

const bad = (status, error, code) => [status, { error, ...(code ? { code } : {}) }];

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

/** The settings as they are on disk, completed and checked, or the empty settings when there is no usable file. */
export function readBotConfig(file) {
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    raw = null;
  }
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  return {
    enabled: config.enabled === true,
    telegramToken: isTelegramToken(config.telegramToken) ? text(config.telegramToken) : '',
    tmdbKey: isTmdbKey(config.tmdbKey) ? text(config.tmdbKey) : '',
    mailboxKey: text(config.mailboxKey),
    people: peopleOf(config.people),
    library: config.library && typeof config.library === 'object' && !Array.isArray(config.library) ? config.library : null,
    botName: /^[A-Za-z0-9_]{3,64}$/.test(config.botName ?? '') ? config.botName : null,
  };
}

/**
 * The bot of LP Cine Vault 2.0. Returns { module, control }:
 *  - module: { name: 'bot', start({ log, dataDir }), stop() } for the service. Not critical: if the bot fails, HTTP goes on.
 *  - control: what the HTTP routes call. Every method answers [status, body] like the other parts of the backend.
 * deps: fetchImpl, now, createRuntime, runtimeDeps (passed on to the runtime), dataDir/log (when not given by the service).
 */
export function createBot({ dataDir: givenDir, log: givenLog, fetchImpl = (...args) => fetch(...args), now = () => Date.now(), createRuntime = createBotRuntime, runtimeDeps = {} } = {}) {
  let dataDir = givenDir ?? null;
  let log = givenLog ?? {};
  let runtime = null;
  let started = false; // the service started this module
  let closed = false;
  let startFailed = false;
  let liveSince = now(); // when the bot last changed between working and failing
  let candidate = null; // { id, name, at }, only in memory
  let queue = Promise.resolve();

  const file = () => join(dataDir, CONFIG_FILE);
  const secrets = () => {
    const config = read();
    return [config.telegramToken, config.tmdbKey, config.mailboxKey];
  };
  const clean = redactor(() => secrets());
  const say = (level) => (line) => log[level]?.(`Bot: ${clean(line)}`);
  const logger = { info: say('info'), warn: say('warn'), error: say('error') };

  const read = () => (dataDir ? readBotConfig(file()) : readBotConfig(''));
  function write(config) {
    mkdirSync(dataDir, { recursive: true });
    writeJsonAtomic(file(), {
      enabled: config.enabled,
      telegramToken: config.telegramToken,
      tmdbKey: config.tmdbKey,
      mailboxKey: config.mailboxKey,
      people: config.people,
      ...(config.library ? { library: config.library } : {}),
      ...(config.botName ? { botName: config.botName } : {}),
    });
  }
  const isConfigured = (config) => Boolean(config.telegramToken && config.tmdbKey);
  // One at a time: two requests can never change the settings or the running bot together.
  const serial = (task) => {
    const result = queue.then(task, task);
    queue = result.catch(() => {});
    return result;
  };

  // --- Running ---

  async function stopRuntime() {
    const old = runtime;
    runtime = null;
    if (old) await old.stop();
  }

  /** Brings the running bot in line with the settings: running if enabled and configured, stopped otherwise. */
  async function apply({ restart = false } = {}) {
    if (closed || !started) return;
    let config = read();
    const wanted = config.enabled && isConfigured(config);
    if (wanted && !config.mailboxKey) {
      // The key of the bot's own mailbox is made here, once, and kept.
      write({ ...config, mailboxKey: randomBytes(24).toString('hex') });
      config = read();
    }
    if (!wanted || restart) await stopRuntime();
    if (!wanted) {
      startFailed = false;
      liveSince = now();
      return;
    }
    if (runtime) return;
    const next = createRuntime({
      settings: botSettings(config),
      dataDir,
      log: logger,
      library: () => read().library,
      onStranger: (person) => {
        if (!read().people.some((existing) => existing.id === person.id)) candidate = { ...person, at: now() };
      },
      onBotName: (name) => {
        const latest = read();
        if (latest.botName !== name && isConfigured(latest)) {
          try {
            write({ ...latest, botName: name });
          } catch {
            // The name is only for show.
          }
        }
      },
      ...runtimeDeps,
    });
    runtime = next;
    startFailed = false;
    liveSince = now();
    try {
      await next.start();
    } catch (error) {
      if (runtime === next) runtime = null;
      startFailed = true;
      liveSince = now();
      logger.error(`no se pudo prender (${error?.code ?? 'error'})`);
      // Without the original text: it can hold a path of this PC.
      throw Object.assign(new Error('No se pudo prender el bot de Telegram'), { code: error?.code });
    }
  }

  const botModule = {
    name: 'bot',
    async start(context = {}) {
      dataDir = context.dataDir ?? dataDir;
      log = context.log ?? log;
      closed = false;
      started = true;
      liveSince = now();
      const config = read();
      if (!isConfigured(config) || !config.enabled) {
        logger.info('en reposo: sin configurar o apagado');
        return;
      }
      await serial(() => apply());
    },
    async stop() {
      closed = true;
      started = false;
      await serial(() => stopRuntime());
    },
    /** How it is now, for GET /api/service: turning it on later from the app clears an old failure. */
    live() {
      if (!started || closed) return null;
      if (startFailed) return { state: 'failed', error: 'No se pudo prender el bot de Telegram' };
      return { state: 'running', since: new Date(liveSince).toISOString() };
    },
  };

  // --- Checking with Telegram and TMDB ---

  async function ask(url, init = {}) {
    // Only a fixed word comes out of a failed call: its error could name the address, which holds the token.
    try {
      return await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    } catch {
      return null;
    }
  }

  async function telegramCall(token, method) {
    const response = await ask(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (!response) return { unreachable: true };
    const data = await response.json().catch(() => null);
    return { status: response.status, data };
  }

  /** Validates what is given: { token } with getMe and getWebhookInfo, { tmdbKey } with a TMDB call. Never saves. */
  async function validate({ token, tmdbKey }) {
    let botName = null;
    if (token !== undefined) {
      if (!isTelegramToken(token)) return bad(400, 'Ese token no tiene el formato que da @BotFather (números, dos puntos y letras).', 'token-format');
      const me = await telegramCall(token.trim(), 'getMe');
      if (me.unreachable) return bad(502, 'No pude conectarme a Telegram. Revisá la conexión a internet.', 'unreachable');
      if (!me.data?.ok) {
        if (me.status === 401 || me.status === 404) return bad(400, 'Telegram no acepta ese token. Copialo de nuevo desde @BotFather.', 'token');
        return bad(502, 'Telegram no pudo confirmar el token. Probá de nuevo en un rato.', 'telegram');
      }
      botName = typeof me.data.result?.username === 'string' ? me.data.result.username : null;
      const hook = await telegramCall(token.trim(), 'getWebhookInfo');
      if (hook.unreachable) return bad(502, 'No pude conectarme a Telegram. Revisá la conexión a internet.', 'unreachable');
      if (!hook.data?.ok) return bad(502, 'Telegram no pudo revisar el bot. Probá de nuevo en un rato.', 'telegram');
      // A webhook means another mailbox serves this bot. It is never deleted from here: that would cut it off.
      if (typeof hook.data.result?.url === 'string' && hook.data.result.url !== '') {
        return bad(
          400,
          'Ese bot ya usa un buzón (tiene un webhook configurado), y sacárselo lo dejaría sin funcionar. Creá un bot nuevo con @BotFather y usá su token.',
          'webhook',
        );
      }
    }
    if (tmdbKey !== undefined) {
      if (!isTmdbKey(tmdbKey)) return bad(400, 'Esa clave de TMDB no parece válida: es una sola palabra, sin espacios.', 'tmdb-format');
      const { url, headers } = tmdbRequest(tmdbKey.trim(), '/configuration');
      const response = await ask(url, { headers });
      if (!response) return bad(502, 'No pude conectarme a TMDB. Revisá la conexión a internet.', 'unreachable');
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return bad(400, 'TMDB no aceptó esa clave. Copiala de nuevo desde tu cuenta de TMDB.', 'tmdb');
      if (!response.ok) return bad(502, 'TMDB no respondió bien. Probá de nuevo en un rato.', 'tmdb-down');
    }
    return [200, { ok: true, botName }];
  }

  const textField = (value) => (typeof value === 'string' ? value.trim() : undefined);

  // --- What the routes call ---

  function view(config, { local }) {
    const configured = isConfigured(config);
    let state = 'off';
    if (configured && config.enabled) {
      if (startFailed) state = 'failed';
      else if (runtime) state = runtime.state();
      else state = 'starting';
      if (!STATES.includes(state)) state = 'failed';
    }
    return {
      configured,
      enabled: configured && config.enabled,
      state,
      botName: config.botName,
      // The numbers only go to this PC's own app.
      people: config.people.map((person) => (local ? { id: person.id, name: person.name } : { name: person.name })),
      hasTmdbKey: Boolean(config.tmdbKey),
    };
  }

  const control = {
    /** GET /api/bot. */
    info: ({ local = false } = {}) => [200, view(read(), { local })],

    /** POST /api/bot/check { token, tmdbKey }: validates both with Telegram and TMDB, saves nothing. */
    check: async (body = {}) => {
      const token = textField(body.token);
      const tmdbKey = textField(body.tmdbKey);
      if (!token || !tmdbKey) return bad(400, 'Faltan el token del bot y la clave de TMDB.', 'missing');
      return validate({ token, tmdbKey });
    },

    /** For the first-run setup engine: checks a token alone (with a TMDB key too, if it is given). Saves nothing. */
    checkToken: async (body = {}) => {
      const token = textField(body.token);
      const tmdbKey = textField(body.tmdbKey);
      if (!token) return bad(400, 'Falta el token del bot.', 'missing');
      return validate({ token, ...(tmdbKey ? { tmdbKey } : {}) });
    },

    /**
     * For the first-run setup engine (no service running): validates and saves { token, tmdbKey? }. With the TMDB key the bot is
     * saved turned on; without it, saved and off (it needs both), and the answer says so.
     */
    saveForSetup: (body = {}) =>
      serial(async () => {
        if (!dataDir) return bad(503, 'No hay carpeta de datos.', 'starting');
        const config = read();
        const token = textField(body.token);
        const tmdbKey = textField(body.tmdbKey);
        const nextToken = token || config.telegramToken;
        const nextTmdb = tmdbKey || config.tmdbKey;
        if (!nextToken) return bad(400, 'Falta el token del bot.', 'missing');
        const checked = await validate({ ...(token ? { token } : {}), ...(tmdbKey ? { tmdbKey } : {}) });
        if (checked[0] !== 200) return checked;
        write({
          ...config,
          enabled: Boolean(nextTmdb),
          telegramToken: nextToken,
          tmdbKey: nextTmdb,
          mailboxKey: config.mailboxKey || randomBytes(24).toString('hex'),
          botName: token ? checked[1].botName : config.botName,
        });
        return [200, { ok: true, enabled: Boolean(nextTmdb), botName: read().botName }];
      }),

    /** POST /api/bot/save { token?, tmdbKey? }: validates again, saves and turns the bot on. */
    save: (body = {}) =>
      serial(async () => {
        if (!dataDir) return bad(503, 'El servicio todavía está arrancando. Probá de nuevo en un momento.', 'starting');
        const config = read();
        const token = textField(body.token);
        const tmdbKey = textField(body.tmdbKey);
        const nextToken = token || config.telegramToken;
        const nextTmdb = tmdbKey || config.tmdbKey;
        if (!nextToken || !nextTmdb) return bad(400, 'Faltan el token del bot y la clave de TMDB.', 'missing');
        const checked = await validate({ ...(token ? { token } : {}), ...(tmdbKey ? { tmdbKey } : {}) });
        if (checked[0] !== 200) return checked;
        const changed = nextToken !== config.telegramToken || nextTmdb !== config.tmdbKey;
        write({
          ...config,
          enabled: true,
          telegramToken: nextToken,
          tmdbKey: nextTmdb,
          mailboxKey: config.mailboxKey || randomBytes(24).toString('hex'),
          botName: token ? checked[1].botName : config.botName,
        });
        try {
          await apply({ restart: changed });
        } catch {
          // The state shows it as failed; what was saved stays.
        }
        return [200, view(read(), { local: true })];
      }),

    /** POST /api/bot/enable and /disable. */
    setEnabled: (enabled) =>
      serial(async () => {
        if (!dataDir) return bad(503, 'El servicio todavía está arrancando. Probá de nuevo en un momento.', 'starting');
        const config = read();
        if (enabled && !isConfigured(config)) return bad(400, 'Primero guardá el token del bot y la clave de TMDB.', 'not-configured');
        write({ ...config, enabled, mailboxKey: config.mailboxKey || randomBytes(24).toString('hex') });
        try {
          await apply();
        } catch {
          // The state shows it as failed.
        }
        return [200, view(read(), { local: true })];
      }),

    /** GET /api/bot/candidate: the last person not allowed who wrote to the bot, while it is recent. */
    candidate: () => {
      if (!candidate || now() - candidate.at > CANDIDATE_TTL_MS) {
        candidate = null;
        return [200, { candidate: null }];
      }
      return [200, { candidate: { id: candidate.id, name: candidate.name, secondsAgo: Math.max(0, Math.round((now() - candidate.at) / 1000)) } }];
    },

    /** POST /api/bot/people { id }: only accepts the person in `candidate`. */
    addPerson: (body = {}) =>
      serial(async () => {
        if (!dataDir) return bad(503, 'El servicio todavía está arrancando. Probá de nuevo en un momento.', 'starting');
        const id = typeof body.id === 'string' && /^\d{1,15}$/.test(body.id) ? Number(body.id) : body.id;
        if (!isPersonId(id)) return bad(400, 'Ese número de persona no es válido.', 'bad-id');
        if (!candidate || now() - candidate.at > CANDIDATE_TTL_MS || candidate.id !== id) {
          return bad(409, 'Esa persona ya no es la última que le escribió al bot. Pedile que le escriba de nuevo y volvé a elegirla.', 'not-candidate');
        }
        const config = read();
        if (config.people.some((person) => person.id === id)) {
          candidate = null;
          return [200, view(config, { local: true })];
        }
        if (config.people.length >= MAX_PEOPLE) return bad(400, `Ya hay ${MAX_PEOPLE} personas autorizadas: sacá alguna antes de sumar otra.`, 'too-many');
        const people = [...config.people, { id, name: cleanName(candidate.name) }];
        write({ ...config, people });
        candidate = null;
        runtime?.setPeople(people);
        return [200, view(read(), { local: true })];
      }),

    /** POST /api/bot/people/<id>/remove. */
    removePerson: (rawId) =>
      serial(async () => {
        if (!dataDir) return bad(503, 'El servicio todavía está arrancando. Probá de nuevo en un momento.', 'starting');
        const id = Number(rawId);
        if (!isPersonId(id)) return bad(400, 'Ese número de persona no es válido.', 'bad-id');
        const config = read();
        if (!config.people.some((person) => person.id === id)) return bad(404, 'Esa persona no está en la lista.', 'not-found');
        const people = config.people.filter((person) => person.id !== id);
        write({ ...config, people });
        runtime?.setPeople(people);
        return [200, view(read(), { local: true })];
      }),

    /** True when the bot of this app is the one in use (configured and on): the rest of the app then uses its mailbox. */
    active: () => {
      if (!dataDir || closed) return false;
      const config = read();
      return config.enabled && isConfigured(config);
    },

    /** { base, key, fetch } of the mailbox in memory while the bot runs, else null. */
    mailbox: () => runtime?.mailbox() ?? null,
  };

  return { module: botModule, control };
}
