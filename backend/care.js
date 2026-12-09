// The care (Autocuidado, stage 5): the app watches the programs, starts them again when they fall, checks their connections
// and explains every failure on the home screen. Contract: diseno-cine-vault/contrato-autocuidado.md. The decisions are in
// care-rules.js (pure); this file does the doing, and EVERYTHING it touches comes in through `createCare` (the look at each
// program, the act, the stop-on-purpose list, the features, the setup file, the folders, the repairer, the clock, the timers
// and the files), so the tests run it with fakes, with a clock they move by hand and with no real program.
//
// What it never does:
//   - touch anything when it is off (the default is off, except in a server this app built: setup.json "done" and "install"),
//   - start what was stopped on purpose (control.json `all` or `parts`, read again right before acting), what is off in the
//     features, what is not installed, or what has an action or update in course (`busy`, shared with the HTTP routes),
//   - force qBittorrent or Jellyfin by itself (only "Solucionar" does),
//   - put a key or a title in the log, the history or an answer.
// One program at a time, and never two passes at once.
import {
  CARED_IDS,
  CARE_NAMES,
  MAX_ATTEMPTS,
  TIMING,
  afterAttempt,
  classifyAct,
  decide,
  newRecord,
  nextAttemptAt,
  observe,
  publicState,
  stoppedOnPurpose,
} from './care-rules.js';

/** The programs whose connections the repair looks at (Jellyfin never: it needs its password). */
export const REPAIRABLE_IDS = ['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent'];
const ROLES = ['movies', 'series', 'downloads'];
const HISTORY_MAX = 20;
const HISTORY_KINDS = new Set(['restarted', 'failed', 'repaired']);
const FIRST_CHECK_WAIT_MS = 15 * 60_000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const parseJson = (text) => {
  try {
    const value = JSON.parse(String(text).replace(/^﻿/, ''));
    return isObject(value) || Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const isFolder = (value) => typeof value === 'string' && /^[A-Za-z]:\\.+/.test(value);
const reply = (status, ok, code, text, extra = {}) => [status, { ok, ...(code ? { code } : {}), error: text, message: text, ...extra }];

export function createCare({
  probe,
  act,
  readControlState,
  features,
  readSetup,
  installed = () => true,
  dirExists = async () => true,
  repair = null,
  busy = new Set(),
  isControlBusy = () => false,
  now = () => Date.now(),
  timers = { setTimeout: (...args) => setTimeout(...args), clearTimeout: (id) => clearTimeout(id) },
  files,
  dataDir,
  log = { info() {}, warn() {}, error() {} },
  firstPassMs = 5000,
  settleMs = 3000,
  stopWaitMs = 6000,
  folderTimeoutMs = 5000,
}) {
  const joinFile = (name) => `${String(dataDir).replace(/[\\/]+$/, '')}/${name}`;
  const CARE_FILE = joinFile('care.json');
  const HISTORY_FILE = joinFile('care-history.json');

  const records = new Map();
  const versions = new Map();
  const running = new Map(); // last answer about each Windows service
  const stoppedIds = new Set();
  const notInstalledIds = new Set();
  const failCounts = new Map();
  let folderState = [];
  let foldersAt = null;
  let config = { state: 'idle', checkedAt: null, problems: [], nextAt: null, versionDue: false };
  let history = null;
  let startedAt = null;
  let graceUntil = 0;
  let abort = null;
  let stopping = false;
  let passing = null;
  let working = null; // { id, kind }: one action at a time (a pass, or a "Solucionar")
  let restartingId = null;
  let timer = null;

  const say = (level, message) => {
    try {
      log[level]?.(message);
    } catch {
      // The log is a courtesy.
    }
  };
  const nameOf = (id) => CARE_NAMES[id] ?? id;

  // ---------- Files: broken or missing ones are the default ----------

  function readFileSafe(file) {
    try {
      return files.read(file);
    } catch {
      return null;
    }
  }

  function writeFileSafe(file, value) {
    try {
      files.write(file, `${JSON.stringify(value, null, 2)}\n`);
      return true;
    } catch (error) {
      say('warn', `Cuidado: no pude guardar ${file.split('/').pop()} (${error?.code ?? 'error'})`);
      return false;
    }
  }

  function loadHistory() {
    if (history) return history;
    const parsed = parseJson(readFileSafe(HISTORY_FILE) ?? '');
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.history) ? parsed.history : [];
    history = list
      .filter((item) => isObject(item) && typeof item.at === 'string' && !Number.isNaN(Date.parse(item.at)) && HISTORY_KINDS.has(item.kind) && typeof item.text === 'string' && typeof item.id === 'string')
      .map((item) => ({ at: item.at, kind: item.kind, id: item.id.slice(0, 20), text: item.text.slice(0, 200) }))
      .slice(0, HISTORY_MAX);
    return history;
  }

  function addHistory(kind, id, text) {
    const list = loadHistory();
    list.unshift({ at: iso(now()), kind, id, text });
    list.length = Math.min(list.length, HISTORY_MAX);
    writeFileSafe(HISTORY_FILE, { history: list });
  }

  /** What the user chose, or null when there is no (readable) choice. */
  function readChoice() {
    const value = parseJson(readFileSafe(CARE_FILE) ?? '');
    return isObject(value) && typeof value.enabled === 'boolean' ? value.enabled : null;
  }

  /** setup.json as far as the care cares: is this a server the app built, and what did it install. Never throws. */
  async function readSetupInfo() {
    let setup = null;
    try {
      setup = await readSetup();
    } catch {
      setup = null;
    }
    const installMode = isObject(setup) && setup.state === 'done' && setup.mode === 'install';
    const ours = Array.isArray(setup?.installedByUs) ? setup.installedByUs.filter((id) => typeof id === 'string') : [];
    const folders = {};
    for (const role of ROLES) if (isFolder(setup?.folders?.[role])) folders[role] = setup.folders[role];
    return { installMode, ours, folders };
  }

  async function snapshot() {
    const setup = await readSetupInfo();
    const choice = readChoice();
    return { ...setup, default: setup.installMode, enabled: choice ?? setup.installMode };
  }

  function safeControl() {
    try {
      return readControlState();
    } catch {
      return { all: null, parts: {} };
    }
  }

  function safeFeatures() {
    try {
      return features();
    } catch {
      return { enabled: { servers: {}, functions: {} } };
    }
  }

  const programOn = (id) => safeFeatures().enabled?.servers?.[id] !== false;

  const sleep = (ms, signal) =>
    new Promise((resolve) => {
      if (ms <= 0 || signal?.aborted) return resolve();
      const id = timers.setTimeout(done, ms);
      function done() {
        timers.clearTimeout(id);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      signal?.addEventListener('abort', done, { once: true });
    });

  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const id = timers.setTimeout(() => reject(new Error('timeout')), ms);
      Promise.resolve(promise).then(
        (value) => {
          timers.clearTimeout(id);
          resolve(value);
        },
        (error) => {
          timers.clearTimeout(id);
          reject(error);
        },
      );
    });
  }

  // ---------- Acting on a program ----------

  /** Starts it, or stops it and starts it again. Returns the care's word for the result: ok, busy, aborted, permission, not-responding, failed. */
  async function startOrRestart(id, kind, signal) {
    try {
      if (kind === 'restart') {
        const stopped = classifyAct(await act(id, 'stop', { signal }));
        if (stopped !== 'ok') return stopped === 'not-responding' ? 'failed' : stopped;
        await sleep(settleMs, signal);
        if (signal?.aborted) return 'aborted';
      }
      return classifyAct(await act(id, 'start', { signal }));
    } catch {
      return 'failed';
    }
  }

  function recordOf(id) {
    return records.get(id) ?? newRecord();
  }

  /** Writes what an attempt did into the record and the history. */
  function settle(id, kind, outcome, manual = false) {
    let record = afterAttempt(recordOf(id), outcome, now());
    const name = nameOf(id);
    if (outcome === 'ok') {
      addHistory('restarted', id, manual ? `${name} no andaba y lo volví a prender.` : kind === 'restart' ? `${name} no respondía y lo reinicié.` : `${name} se había cerrado y lo volví a prender.`);
      if (manual) record = { ...record, attempts: 0, lastAttemptAt: null, loggedGaveUp: false, loggedPermission: false };
      say('info', `Cuidado: ${name} volvió a andar${kind === 'restart' ? ' (reiniciado)' : ''}`);
    } else if (outcome === 'permission' && !record.loggedPermission) {
      record.loggedPermission = true;
      addHistory('failed', id, `Windows no me deja prender ${name}. Reiniciá la PC.`);
      say('warn', `Cuidado: Windows no dio permiso para prender ${name}`);
    } else if (record.attempts >= MAX_ATTEMPTS && !record.loggedGaveUp) {
      record.loggedGaveUp = true;
      addHistory('failed', id, `Lo intenté ${MAX_ATTEMPTS} veces y ${name} no arranca.`);
      say('warn', `Cuidado: ${name} no arranca después de ${MAX_ATTEMPTS} intentos`);
    }
    records.set(id, record);
  }

  /** The act of a pass on one program, with every check made again as late as possible. */
  async function actOn(id, kind) {
    if (stopping || working) return;
    if (readChoice() === false) return; // Turned off during this pass.
    // "Frenar" on purpose, an off program, an action or an update in course: look again right before acting.
    if (stoppedOnPurpose(safeControl(), id)) {
      records.set(id, newRecord());
      stoppedIds.add(id);
      return;
    }
    if (!programOn(id) || busy.has(id) || isControlBusy()) return;
    working = { id, kind: 'pass' };
    restartingId = id;
    try {
      const outcome = await startOrRestart(id, kind, abort?.signal);
      if (outcome === 'busy' || outcome === 'aborted') return;
      settle(id, kind, outcome);
    } finally {
      working = null;
      restartingId = null;
    }
  }

  // ---------- Folders ----------

  async function checkFolders(setup) {
    const t = now();
    if (foldersAt !== null && t - foldersAt < TIMING.foldersEveryMs) return;
    foldersAt = t;
    const next = [];
    for (const role of ROLES) {
      if (!setup.folders[role]) continue;
      const before = folderState.find((item) => item.role === role)?.ok ?? true;
      let ok = before;
      try {
        ok = Boolean(await withTimeout(dirExists(setup.folders[role]), folderTimeoutMs));
      } catch {
        // No answer in time: it says nothing, the last known value stays.
      }
      next.push({ role, ok });
    }
    folderState = next;
  }

  // ---------- Checking the connections (the repair) ----------

  function eligibleIds(setup, control) {
    return REPAIRABLE_IDS.filter((id) => setup.ours.includes(id) && programOn(id) && !notInstalledIds.has(id) && !stoppedOnPurpose(control, id));
  }

  async function runConfigCheck(setup, ids, { manual = false } = {}) {
    if (!repair || !ids.length) return null;
    const prior = config.state === 'checking' ? 'idle' : config.state;
    config = { ...config, state: 'checking' };
    working = { id: 'config', kind: manual ? 'fix' : 'pass' };
    let results = [];
    try {
      const out = await repair({ ids, signal: abort?.signal });
      results = Array.isArray(out?.results) ? out.results : [];
    } catch (error) {
      say('warn', `Cuidado: no pude revisar la configuración (${error?.code ?? 'error'})`);
      results = ids.map((id) => ({ id, status: 'failed', changed: false }));
    } finally {
      working = null;
    }
    if (stopping) return null;
    const t = now();
    let failed = 0;
    for (const id of ids) {
      const result = results.find((item) => item.id === id);
      if (!result || result.status === 'skipped') continue;
      if (result.status === 'failed') {
        failed += 1;
        // A failure that is passing does not show until the second check in a row fails too (a manual one is deliberate).
        failCounts.set(id, manual ? Math.max((failCounts.get(id) ?? 0) + 1, 2) : (failCounts.get(id) ?? 0) + 1);
      } else {
        failCounts.set(id, 0);
        if (result.changed) addHistory('repaired', id, `Revisé la conexión de ${nameOf(id)} y arreglé lo que faltaba.`);
      }
    }
    const problems = [...failCounts.entries()]
      .filter(([id, count]) => count >= 2 && REPAIRABLE_IDS.includes(id))
      .map(([id]) => ({ id, text: `${nameOf(id)} no está bien conectado con los otros programas y no pude arreglarlo.` }));
    config = {
      state: problems.length ? 'problem' : failed ? (prior === 'problem' ? 'idle' : prior) : 'ok',
      checkedAt: iso(t),
      problems,
      nextAt: t + (problems.length ? TIMING.configProblemRetryMs : failed ? TIMING.configRetryMs : TIMING.configEveryMs),
      versionDue: false,
    };
    if (failed) say('warn', `Cuidado: la revisión de la configuración falló en ${failed} programa(s)`);
    return { failed, problems };
  }

  async function maybeCheckConfig(setup, control, t) {
    if (!repair || !setup.installMode || working || stopping) return;
    const eligible = eligibleIds(setup, control);
    const responding = eligible.filter((id) => recordOf(id).ok === true && !busy.has(id));
    if (!responding.length) return; // Nobody answers: it waits, it does not repair.
    const everyoneAnswers = eligible.every((id) => recordOf(id).ok === true);
    const first = config.nextAt === null;
    const due = first
      ? t >= graceUntil && (everyoneAnswers || t >= startedAt + FIRST_CHECK_WAIT_MS)
      : t >= config.nextAt;
    if (!due && !config.versionDue) return;
    if (isControlBusy()) return;
    await runConfigCheck(setup, responding);
  }

  // ---------- A pass ----------

  async function runPass() {
    const setup = await readSetupInfo();
    const choice = readChoice();
    const enabled = choice ?? setup.installMode;
    if (!enabled) {
      // Off: nothing is asked of any program, and what was learnt is forgotten.
      records.clear();
      versions.clear();
      running.clear();
      stoppedIds.clear();
      notInstalledIds.clear();
      failCounts.clear();
      folderState = [];
      foldersAt = null;
      config = { state: 'idle', checkedAt: null, problems: [], nextAt: null, versionDue: false };
      return;
    }
    const t = now();
    const control = safeControl();
    const wanted = CARED_IDS.filter((id) => programOn(id));
    const targets = [];
    stoppedIds.clear();
    notInstalledIds.clear();
    for (const id of wanted) {
      if (stoppedOnPurpose(control, id)) {
        // Stopped on purpose: no look, no count; when it comes back it starts from nothing.
        records.set(id, newRecord());
        stoppedIds.add(id);
        continue;
      }
      let there = true;
      try {
        there = Boolean(await installed(id));
      } catch {
        there = true;
      }
      if (!there) {
        notInstalledIds.add(id);
        records.set(id, newRecord());
        continue;
      }
      targets.push(id);
    }
    for (const id of CARED_IDS) if (!wanted.includes(id)) records.delete(id);
    if (stopping) return;

    const looks = await Promise.all(
      targets.map(async (id) => {
        try {
          return [id, await probe(id, { signal: abort?.signal })];
        } catch {
          return [id, null];
        }
      }),
    );
    if (stopping) return;
    for (const [id, look] of looks) {
      if (!look) continue;
      records.set(id, observe(recordOf(id), { responding: look.state !== 'down', running: look.running ?? null }, t));
      running.set(id, look.running ?? null);
      if (typeof look.version === 'string' && look.version) {
        const before = versions.get(id);
        if (before && before !== look.version) config = { ...config, versionDue: true };
        versions.set(id, look.version);
      }
    }

    for (const id of targets) {
      const verdict = decide(recordOf(id), { id, running: running.get(id) ?? null, now: now(), graceUntil });
      if (verdict.action === 'none') continue;
      await actOn(id, verdict.action);
      break; // One program per pass.
    }
    if (stopping) return;

    if (setup.installMode) await checkFolders(setup);
    else folderState = [];
    if (stopping) return;
    await maybeCheckConfig(setup, safeControl(), now());
  }

  function pass() {
    if (stopping) return Promise.resolve();
    if (passing) return passing; // Never two at once.
    passing = runPass()
      .catch((error) => say('warn', `Cuidado: una pasada falló (${error?.code ?? 'error'})`))
      .finally(() => {
        passing = null;
      });
    return passing;
  }

  function schedule(ms) {
    if (stopping) return;
    timer = timers.setTimeout(async () => {
      timer = null;
      await pass();
      schedule(TIMING.passEveryMs);
    }, ms);
    timer?.unref?.();
  }

  // ---------- What the routes use ----------

  async function info() {
    const setup = await snapshot();
    const body = {
      enabled: setup.enabled,
      default: setup.default,
      canRepair: setup.installMode,
      programs: [],
      folders: [],
      config: { state: 'off', checkedAt: null, problems: [], },
      history: loadHistory().slice(0, HISTORY_MAX),
    };
    if (!setup.enabled) return body;
    const t = now();
    const wanted = CARED_IDS.filter((id) => programOn(id));
    body.programs = wanted.map((id) => {
      const record = recordOf(id);
      const stopped = stoppedIds.has(id);
      const notInstalled = notInstalledIds.has(id);
      const state = notInstalled ? 'unknown' : publicState(record, { stopped, restarting: restartingId === id });
      const due = state === 'down' || state === 'gave-up' ? nextAttemptAt(record, t) : null;
      return {
        id,
        name: nameOf(id),
        state,
        since: stopped || notInstalled ? null : iso(record.since),
        attempts: record.attempts,
        nextAt: due !== null && !stopping ? iso(Math.max(due, graceUntil)) : null,
        reason: notInstalled ? 'not-installed' : state === 'down' || state === 'gave-up' || state === 'restarting' ? record.reason ?? null : null,
      };
    });
    body.folders = setup.installMode ? folderState.map((item) => ({ role: item.role, ok: item.ok })) : [];
    body.config = setup.installMode
      ? { state: config.state === 'checking' ? 'checking' : config.state, checkedAt: config.checkedAt, problems: config.problems.map((item) => ({ ...item })) }
      : { state: 'off', checkedAt: null, problems: [] };
    return body;
  }

  async function setEnabled(value) {
    if (typeof value !== 'boolean') return reply(400, false, 'bad-request', 'Falta elegir si el autocuidado está prendido o apagado.');
    if (!writeFileSafe(CARE_FILE, { enabled: value })) return reply(500, false, 'not-saved', 'No pude guardar la elección.');
    if (!value) {
      records.clear();
      stoppedIds.clear();
      notInstalledIds.clear();
      folderState = [];
      foldersAt = null;
      config = { state: 'idle', checkedAt: null, problems: [], nextAt: null, versionDue: false };
    }
    return [200, await info()];
  }

  /** "Solucionar": tries now, without waiting for its turn, even with the care off. */
  async function fix(target) {
    if (typeof target !== 'string' || (target !== 'config' && !CARED_IDS.includes(target))) {
      return reply(400, false, 'bad-target', 'No sé qué solucionar.');
    }
    if (stopping || working) return reply(409, false, 'busy', 'Ya estoy haciendo otra cosa. Esperá un momento y probá de nuevo.');
    working = { id: target, kind: 'fix' }; // Taken before any wait, so two at once cannot both go in.
    try {
      if (target === 'config') return await fixConfig();
      return await fixProgram(target);
    } finally {
      working = null;
      restartingId = null;
    }
  }

  async function fixProgram(id) {
    const name = nameOf(id);
    const signal = abort?.signal;
    if (stoppedOnPurpose(safeControl(), id)) return reply(409, false, 'stopped', `${name} está frenado a propósito. Prendelo desde su tarjeta.`);
    if (!programOn(id)) return reply(403, false, 'feature-off', 'Ese programa está apagado en Ajustes.');
    if (busy.has(id) || isControlBusy()) return reply(409, false, 'busy', `${name} ya tiene una acción en curso.`);
    let look;
    try {
      look = await probe(id, { signal });
    } catch {
      return reply(200, false, 'failed', `No pude ver cómo está ${name}.`, { care: await info() });
    }
    if (look.state !== 'down') {
      records.set(id, observe(recordOf(id), { responding: true }, now()));
      return [200, { ok: true, message: `${name} ya está andando.`, care: await info() }];
    }
    if (look.running === 'transition') return reply(409, false, 'busy', `Windows está cambiando el estado de ${name}. Esperá un momento y probá de nuevo.`);
    restartingId = id;
    // On but not answering: stop and start. Off: start; if that does not bring it back, stop and start (also qBittorrent and Jellyfin).
    let kind = look.running === true ? 'restart' : 'start';
    let outcome = await startOrRestart(id, kind, signal);
    if (outcome === 'not-responding' && kind === 'start') {
      kind = 'restart';
      outcome = await startOrRestart(id, kind, signal);
    }
    if (outcome === 'busy') return reply(409, false, 'busy', `${name} ya tiene una acción en curso.`);
    if (outcome === 'aborted') return reply(503, false, 'aborted', 'El servicio se está cerrando.');
    restartingId = null; // Over: the answer below already shows how it ended.
    settle(id, kind, outcome, true);
    if (outcome === 'ok') return [200, { ok: true, message: `${name} volvió a andar.`, care: await info() }];
    addHistory('failed', id, `No pude arreglar ${name}.`);
    const text =
      outcome === 'permission' ? `Windows no me deja prender ${name}. Reiniciá la PC.` : outcome === 'not-responding' ? `Probé prender ${name} y todavía no responde.` : `No pude prender ${name}.`;
    return [200, { ok: false, code: outcome, message: text, care: await info() }];
  }

  async function fixConfig() {
    const setup = await readSetupInfo();
    if (!setup.installMode) return [200, { ok: false, code: 'off', message: 'La revisión de la configuración es solo para un servidor armado por la app.', care: await info() }];
    if (!repair) return [200, { ok: false, code: 'off', message: 'No puedo revisar la configuración en este momento.', care: await info() }];
    const control = safeControl();
    const ids = [];
    for (const id of eligibleIds(setup, control)) {
      if (busy.has(id)) continue;
      try {
        if ((await probe(id, { signal: abort?.signal })).state !== 'down') ids.push(id);
      } catch {
        // Not seen: it waits.
      }
    }
    if (!ids.length) return [200, { ok: false, code: 'not-responding', message: 'No hay programas respondiendo para revisar. Probá de nuevo cuando estén prendidos.', care: await info() }];
    const result = await runConfigCheck(setup, ids, { manual: true });
    if (!result) return reply(503, false, 'aborted', 'El servicio se está cerrando.');
    const ok = result.failed === 0;
    return [200, { ok, ...(ok ? {} : { code: 'failed' }), message: ok ? 'Revisé la configuración: todo está bien conectado.' : 'Revisé la configuración y algo no pude arreglarlo.', care: await info() }];
  }

  // ---------- The service module ----------

  const module = {
    name: 'care',
    critical: false,
    async start(context = {}) {
      if (context.log) log = context.log;
      stopping = false;
      abort = new AbortController();
      startedAt = now();
      graceUntil = startedAt + TIMING.graceMs;
      schedule(firstPassMs);
    },
    /** Cuts the timer and the pass in course (their waits end at once): well inside the 8 seconds the registry gives. */
    async stop() {
      stopping = true;
      if (timer) timers.clearTimeout(timer);
      timer = null;
      abort?.abort();
      const current = passing;
      if (current) {
        let limit = null;
        const waited = new Promise((resolve) => {
          limit = timers.setTimeout(resolve, stopWaitMs);
        });
        await Promise.race([current, waited]);
        timers.clearTimeout(limit);
      }
    },
  };

  return { module, info, setEnabled, fix, pass, name: 'care' };
}
