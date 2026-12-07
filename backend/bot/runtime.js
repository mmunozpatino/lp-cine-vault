// The bot, as something that starts and stops. It used to be an endless loop with global state, started once when the
// program began; here everything lives in one "run" that start() creates and stop() takes apart completely, so the
// bot can be turned on and off (or its token changed) many times in the same process without leaving anything behind.
//
// What a run holds, and how stop() ends each of it:
//   - the Telegram reader (long polling, up to 50 s a read): stop() aborts the read in course, it does not wait for it;
//   - the loops that report the state of the PC, the service commands, Tailscale and downloads (setInterval): cleared;
//   - the main loop (requests, series, wanted, cancel): its waits and its calls are aborted;
//   - every call to Telegram, TMDB, Radarr, Sonarr and qBittorrent goes through one fetch tied to the run's abort
//     signal, so none outlives it;
//   - the database: closed after waiting (with a limit) for the passes that were running.
// Everything outside the process (fetch, the database, the files with the API keys, the real service controllers) comes in
// through `deps`, so tests run it with doubles. The mailbox lives in memory: no port is opened.
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import worker from './worker/src/index.js';
import { BOT_COMMANDS } from './worker/src/commands.js';
import { openLocalDb } from './agent/localdb.js';
import { IN_PROCESS_BASE, CONFLICT_TEXT, abortableSleep, loadSchema, startTelegramPoller } from './agent/simple.js';
import { runOnce } from './agent/core.js';
import { checkService, createStatusPass, realStatusDeps } from './agent/status.js';
import { createSeriesPass } from './agent/series.js';
import { realControllers, runServiceCommands } from './agent/services.js';
import { createWantedPass } from './agent/wanted.js';
import { createCancelPass } from './agent/cancel.js';
import { runTailscaleOnce } from './agent/tailscale.js';
import { createQbit, runDownloadsOnce } from './agent/downloads.js';
import { monitorSettings } from './agent/monitor.js';
import { librarySettings } from './agent/library.js';
import { localUrl, resolvePorts } from './agent/ports.js';
import { createVersionInfo } from './agent/version.js';
import { cleanName, peopleOf } from './agent/mode.js';
import { createSharedConfigReader } from './shared-config.js';

export const DB_FILE = 'bot.db';
export const STATE_FILE = 'bot-state.json';
const RADARR_CONFIG = 'C:\\ProgramData\\Radarr\\config.xml';
const SONARR_CONFIG = 'C:\\ProgramData\\Sonarr\\config.xml';
const DEFAULT_TIMING = Object.freeze({ pollMs: 60_000, serviceMs: 20_000, requestTimeoutMs: 30_000, stopWaitMs: 5000 });
const CANCEL_CHECKS_PER_POLL = 3;

/** A line for a log with no secrets: the keys given and anything that looks like a token or a long id is hidden. */
export function redactor(secrets = () => []) {
  return (line) => {
    let text = String(line);
    for (const secret of secrets()) if (typeof secret === 'string' && secret.length >= 6) text = text.split(secret).join('***');
    return text
      // No address at all: the token travels in the address of every call to Telegram.
      .replace(/https?:\/\/\S+/gi, '[dirección]')
      .replace(/\d{5,15}:[A-Za-z0-9_-]{30,60}/g, '***')
      .replace(/\beyJ[\w-]{20,}(?:\.[\w-]+)*/g, '***')
      .replace(/\b\d{6,}\b/g, '#')
      .slice(0, 300);
  };
}

function httpCall(fetchImpl, timeoutMs) {
  return async function call(base, headers, method, path, body) {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const detail = Array.isArray(data) ? data.map((e) => e.errorMessage).filter(Boolean).join('; ') : data?.message ?? data?.error;
      // Without the query string: it can hold ids.
      const err = new Error(`${method} ${path.split('?')[0]} -> ${res.status}`);
      err.status = res.status;
      err.detail = detail;
      throw err;
    }
    return data;
  };
}

const apiKeyFrom = (xml, what) => {
  const match = String(xml).match(/<ApiKey>([^<]+)<\/ApiKey>/);
  if (!match) throw new Error(`${what} API key not found`);
  return match[1];
};

/**
 * One bot that can be started and stopped.
 *  - settings: { token, tmdbKey, key, people } (see agent/mode.js botSettings); `setPeople` changes who is allowed live.
 *  - dataDir: where bot.db and bot-state.json live.
 *  - log: { info, warn, error }, already without secrets (this also hides the keys and long ids).
 *  - library: () => the "library" section (folders and profiles), or null.
 *  - sharedConfig: () => the shared part of the other config (ports, library, monitor, qbittorrentApiKey).
 *  - onState(state), onStranger({ id, name }), onBotName(name): what the app wants to hear about.
 *  - deps: fetchImpl, openDb, schema, sleep, now, readText, controllers, statfs, tailscaleExec, interfaces, timing, version.
 */
export function createBotRuntime({ settings, dataDir, log = {}, library = () => null, sharedConfig = createSharedConfigReader(), onState = () => {}, onStranger = () => {}, onBotName = () => {}, ...deps }) {
  const timing = { ...DEFAULT_TIMING, ...(deps.timing ?? {}) };
  const fetchImpl = deps.fetchImpl ?? ((...args) => fetch(...args));
  const openDb = deps.openDb ?? openLocalDb;
  const sleep = deps.sleep ?? abortableSleep;
  const now = deps.now ?? (() => Date.now());
  const readText = deps.readText ?? ((file) => readFileSync(file, 'utf8'));
  const clean = redactor(() => [current.token, current.tmdbKey, current.key]);
  const say = (level) => (line) => log[level]?.(`Bot: ${clean(line)}`);
  const logger = { info: say('info'), warn: say('warn'), error: say('error') };

  // What is running now, or null. `current` always holds the settings of this runtime, also at rest.
  const current = { token: settings.token, tmdbKey: settings.tmdbKey, key: settings.key, people: peopleOf(settings.people) };
  let run = null;
  let starting = null;
  let stopping = null;
  let telegramState = null;

  const setTelegramState = (next) => {
    telegramState = next;
    onState(next);
  };

  async function start() {
    if (stopping) await stopping;
    if (run) return;
    telegramState = null;
    const thisRun = { controller: new AbortController(), timers: new Set(), inflight: new Set(), stopped: false, db: null, poller: null, main: null, env: null, mailbox: null };
    run = thisRun;
    try {
      starting = boot(thisRun);
      await starting;
    } catch (error) {
      await teardown(thisRun);
      if (run === thisRun) run = null;
      throw error;
    }
  }

  async function boot(thisRun) {
    const { signal } = thisRun.controller;
    // One fetch for everything the run calls: it also ends when the run is stopped, and has a limit of its own.
    const guardedFetch = (url, init = {}) =>
      fetchImpl(url, { ...init, signal: AbortSignal.any([init.signal ?? AbortSignal.timeout(timing.requestTimeoutMs), signal]) });
    const call = httpCall(guardedFetch, timing.requestTimeoutMs);

    thisRun.db = await openDb(join(dataDir, DB_FILE), deps.schema ?? loadSchema());
    const env = {
      DB: thisRun.db.d1,
      TELEGRAM_TOKEN: current.token,
      TMDB_KEY: current.tmdbKey,
      MAILBOX_KEY: current.key,
      // Only this process hands updates in, through the same check the webhook has.
      WEBHOOK_SECRET: randomBytes(24).toString('hex'),
      ALLOWED_USER_IDS: current.people.map((person) => person.id).join(','),
      BOT_MODE: 'simple',
      FETCH: guardedFetch,
      logError: (message) => {
        if (!thisRun.stopped) logger.warn(`el buzón tuvo un error (${message})`);
      },
      onStranger: (from) => {
        try {
          const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || '';
          onStranger({ id: Number(from.id), name: cleanName(name) });
        } catch {
          // The app hearing about a stranger never stops the bot.
        }
      },
    };
    thisRun.env = env;
    const handle = (request) => worker.fetch(request, env);
    const mailboxFetch = (url, init) => handle(new Request(url, init));
    thisRun.mailbox = { base: IN_PROCESS_BASE, key: current.key, fetch: mailboxFetch };

    const telegram = (method, body) =>
      guardedFetch(`https://api.telegram.org/bot${current.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then((response) => response.json());

    // Best effort, and without waiting: the menu of commands and the public name of the bot.
    telegram('setMyCommands', { commands: BOT_COMMANDS }).catch(() => {});
    telegram('getMe', {})
      .then((answer) => {
        if (!thisRun.stopped && typeof answer?.result?.username === 'string') onBotName(answer.result.username);
      })
      .catch(() => {});

    const botId = current.token.split(':')[0];
    const readOffset = async () => {
      try {
        const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind('telegram_offset').first();
        const saved = row ? JSON.parse(row.value) : null;
        // Only for the same bot: another bot's update numbers have nothing to do with these.
        return saved?.bot === botId && Number.isSafeInteger(saved.offset) && saved.offset > 0 ? saved.offset : 0;
      } catch {
        return 0;
      }
    };
    const saveOffset = (offset) =>
      env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind('telegram_offset', JSON.stringify({ bot: botId, offset }))
        .run()
        .catch(() => {});

    // Passes and loops (everything the program of the PC did, now with an end).
    const shared = () => sharedConfig();
    const ports = () => resolvePorts(shared());
    const statusDeps0 = { ...realStatusDeps, fetch: guardedFetch, readFile: async (file) => readText(file), ports, ...(deps.statusDeps ?? {}) };
    const isUp = (name) => checkService(name, statusDeps0);
    const monitor = monitorSettings(shared());
    const watched = (name) => monitor.services.includes(name);
    const versionInfo = createVersionInfo(deps.version ? { version: deps.version } : undefined);
    // The mailbox is in this process: its own fetch, not the network.
    const mailboxCall = httpCall(mailboxFetch, timing.requestTimeoutMs);
    const toMailbox = (method, path, body) =>
      mailboxCall(IN_PROCESS_BASE, { authorization: `Bearer ${current.key}`, ...versionInfo.headers() }, method, path, body);
    const tailscaleState = {};

    const statePath = join(dataDir, STATE_FILE);
    let state;
    try {
      state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
    } catch {
      state = null;
    }
    state = state && typeof state === 'object' ? { watch: [], librarySignature: null, ...state } : { watch: [], librarySignature: null };

    const quiet = (fn) => (line) => {
      if (!thisRun.stopped) fn(line);
    };
    const info = quiet(logger.info);
    const rootDeps = {
      state,
      library: librarySettings({ library: library() ?? shared().library }),
      now,
      saveState: (next) => {
        if (thisRun.stopped) return;
        const tmp = `${statePath}.tmp`;
        writeFileSync(tmp, JSON.stringify(next));
        renameSync(tmp, statePath);
      },
      mailbox: toMailbox,
      // Re-read each call: the key changes if it is regenerated in Radarr.
      radarr: (method, path, body) => call(localUrl(ports().radarr, '/api/v3'), { 'X-Api-Key': apiKeyFrom(readText(RADARR_CONFIG), 'Radarr') }, method, path, body),
      sonarr: async (method, path, body) => call(localUrl(ports().sonarr, '/api/v3'), { 'X-Api-Key': apiKeyFrom(readText(SONARR_CONFIG), 'Sonarr') }, method, path, body),
      // Radarr and Sonarr lose any grab made while qBittorrent is closed, as right after a reboot.
      qbitUp: watched('qbittorrent') ? () => isUp('qbittorrent') : undefined,
    };
    // qBittorrent may have been closed while the bot was off: search again once on start.
    state.searchAgainMovies = true;
    state.searchAgainSeries = true;
    const runSeries = createSeriesPass(rootDeps, info);
    const runWanted = createWantedPass(rootDeps, info);
    const runCancel = createCancelPass({ ...rootDeps, isUp }, info);
    const statusPassDeps = { ...statusDeps0, services: monitor.services, drives: monitor.drives, mailbox: toMailbox, log: info };
    const refreshStatus = createStatusPass(statusPassDeps);
    // A service that isn't watched can't be turned on or off from Telegram either.
    const allControllers = deps.controllers ?? realControllers;
    const controllers = Object.fromEntries(Object.entries(allControllers).filter(([name]) => watched(name)));
    const getQbit = () => createQbit(() => shared().qbittorrentApiKey, guardedFetch, ports().qbittorrent);

    const track = (promise) => {
      thisRun.inflight.add(promise);
      promise.finally(() => thisRun.inflight.delete(promise)).catch(() => {});
      return promise;
    };
    // A loop with its own interval; a pass that is still running makes the next one wait. Errors are logged once.
    const every = (name, ms, pass) => {
      let running = false;
      let lastError = null;
      const tick = () => {
        if (thisRun.stopped || running) return;
        running = true;
        track(
          (async () => {
            try {
              await pass();
              lastError = null;
            } catch (err) {
              if (!thisRun.stopped && err?.message !== lastError) info(`${name}: error (${err?.message ?? 'sin detalle'})`);
              lastError = err?.message ?? 'error';
            } finally {
              running = false;
            }
          })(),
        );
      };
      tick();
      const timer = setInterval(tick, ms);
      timer.unref?.();
      thisRun.timers.add(timer);
    };

    // Telegram, last, once everything it needs exists.
    const initialOffset = await readOffset();
    thisRun.poller = startTelegramPoller({
      token: current.token,
      offset: initialOffset,
      deliver: (update) =>
        handle(
          new Request(`${IN_PROCESS_BASE}/telegram/webhook`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': env.WEBHOOK_SECRET },
            body: JSON.stringify(update),
          }),
        ),
      report: (next) => {
        if (!thisRun.stopped) setTelegramState(next);
      },
      onOffset: (offset) => {
        if (!thisRun.stopped) saveOffset(offset);
      },
      onLongConflict: () => {
        logger.warn('otra PC tiene este bot prendido: se avisa a las personas autorizadas');
        for (const person of current.people) telegram('sendMessage', { chat_id: person.id, text: CONFLICT_TEXT }).catch(() => {});
      },
      log: logger.info,
      fetchImpl,
      sleep,
      now,
      ...(deps.pollSeconds ? { pollSeconds: deps.pollSeconds } : {}),
    });

    logger.info(monitor.configured ? `andando, vigila ${monitor.services.join(', ') || 'nada'}` : 'andando, vigila todos los servicios');

    every('estado de la PC', timing.pollMs, refreshStatus);
    every('comandos de servicios', timing.serviceMs, () => runServiceCommands({ mailbox: toMailbox, controllers, refreshStatus, wait: (ms) => sleep(ms, signal) }));
    every('Tailscale', timing.serviceMs, () =>
      runTailscaleOnce({ mailbox: toMailbox, jellyfinPort: () => ports().jellyfin, state: tailscaleState, ...(deps.tailscaleExec ? { exec: deps.tailscaleExec } : {}), ...(deps.interfaces ? { interfaces: deps.interfaces } : {}) }),
    );
    every('descargas', timing.serviceMs, () => runDownloadsOnce({ mailbox: toMailbox, getQbit, state, saveState: rootDeps.saveState }));

    // The main loop: requests, series, wanted and cancel, with the waits between them.
    thisRun.main = track(
      (async () => {
        let lastError = null;
        while (!thisRun.stopped) {
          try {
            await runOnce(rootDeps);
            if (lastError) info('pedidos: se recuperó');
            lastError = null;
          } catch (err) {
            // No internet or Radarr still starting: pending requests wait for the next pass.
            if (!thisRun.stopped && err?.message !== lastError) info(`pedidos: error (${err?.message ?? 'sin detalle'})`);
            lastError = err?.message ?? 'error';
          }
          if (thisRun.stopped) break;
          await runSeries(); // separate from movies: neither side can block the other
          await runWanted();
          // Between the other passes, never during them: those rewrite the same watch lists.
          for (let i = 0; i < CANCEL_CHECKS_PER_POLL && !thisRun.stopped; i++) {
            await runCancel();
            await sleep(timing.pollMs / CANCEL_CHECKS_PER_POLL, signal);
          }
        }
      })(),
    );
  }

  async function teardown(thisRun) {
    thisRun.stopped = true;
    thisRun.controller.abort();
    for (const timer of thisRun.timers) clearInterval(timer);
    thisRun.timers.clear();
    const waiting = [thisRun.poller?.stop(), ...thisRun.inflight].filter(Boolean);
    let limit;
    await Promise.race([
      Promise.allSettled(waiting),
      new Promise((resolve) => {
        limit = setTimeout(resolve, timing.stopWaitMs);
        limit.unref?.();
      }),
    ]);
    clearTimeout(limit);
    try {
      thisRun.db?.close?.();
    } catch {
      // Already closed.
    }
    thisRun.db = null;
    thisRun.poller = null;
  }

  function stop() {
    if (stopping) return stopping;
    const ending = run;
    if (!ending) return Promise.resolve();
    run = null;
    // A start that is still opening the database finishes first, so nothing is left half open.
    stopping = Promise.resolve(starting)
      .catch(() => {})
      .then(() => teardown(ending))
      .catch(() => {})
      .finally(() => {
        stopping = null;
        telegramState = null;
      });
    return stopping;
  }

  return {
    start,
    stop,
    /** True between a start() that worked and stop(). */
    get running() {
      return run !== null;
    },
    /** 'off' (not running), 'starting' (no answer from Telegram yet), or what the Telegram reader reported. */
    state: () => (!run ? 'off' : telegramState ?? 'starting'),
    /** { base, key, fetch } of the mailbox in memory, or null when not running. */
    mailbox: () => run?.mailbox ?? null,
    /** Changes who is allowed, without restarting. */
    setPeople(people) {
      current.people = peopleOf(people);
      if (run?.env) run.env.ALLOWED_USER_IDS = current.people.map((person) => person.id).join(',');
    },
    /** For tests: the settings of this runtime, with no secrets. */
    describe: () => ({ people: current.people.length }),
  };
}
