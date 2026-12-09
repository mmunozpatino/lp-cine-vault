// Control center of the PC: memory used by the app and its programs, "stop everything" / "start everything" and the
// API keys of the programs that have one. Everything it needs comes in through `createControl` (the controller that
// already starts and stops each program, the status collector, the bot, the features, the data file), so tests run with
// fakes and never touch a real program.
//
// What it keeps on disk (<data folder>\control.json, written atomically, never any key):
//   { all: { at, ids } | null, parts: { <id>: at } }
//   - `all`: what "Frenar todo" stopped, so "Arrancar todo" starts only that and nothing else. It survives a restart.
//   - `parts`: programs the user stopped on purpose one by one; the home screen does not treat them as a problem.
// The HTTP service itself and Tailscale are never stopped from here (that would cut the remote access).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Programs in the order they are stopped (what feeds the others first). They start in the reverse order. */
export const STOP_ORDER = ['bot', 'seerr', 'bazarr', 'prowlarr', 'radarr', 'sonarr', 'qbittorrent', 'jellyfin'];

/** The included bot has no program of its own: it goes in the list under this id. */
export const INCLUDED_BOT = 'bot-included';

/** Programs with an API key that can be shown (the user asks for it with the administrator password). */
export const KEY_IDS = ['radarr', 'sonarr', 'prowlarr', 'bazarr'];

const NAMES = {
  bot: 'Bot de Telegram',
  [INCLUDED_BOT]: 'Bot de Telegram',
  seerr: 'Seerr',
  bazarr: 'Bazarr',
  prowlarr: 'Prowlarr',
  radarr: 'Radarr',
  sonarr: 'Sonarr',
  qbittorrent: 'qBittorrent',
  jellyfin: 'Jellyfin',
};

/**
 * The exact path of each program's executable (compared whole and without caring about case, never "contains").
 * Several programs of the same family share an entry. The ones the user installs somewhere else are not counted.
 */
export const DEFAULT_EXE_PATHS = {
  jellyfin: ['C:\\Program Files\\Jellyfin\\Server\\jellyfin.exe', 'C:\\Program Files\\Jellyfin\\Server\\jellyfin-windows-tray\\Jellyfin.Windows.Tray.exe'],
  radarr: ['C:\\ProgramData\\Radarr\\bin\\Radarr.exe'],
  sonarr: ['C:\\ProgramData\\Sonarr\\bin\\Sonarr.exe'],
  prowlarr: ['C:\\ProgramData\\Prowlarr\\bin\\Prowlarr.exe'],
  bazarr: ['C:\\Program Files\\Bazarr\\bazarr.exe'],
  qbittorrent: ['C:\\Program Files\\qBittorrent\\qbittorrent.exe'],
  seerr: ['C:\\Seerr\\node\\node.exe', 'C:\\Develop\\seerr\\node\\node.exe'],
  bot: [], // The installed bot lives in the user's folder: added by `botExe`.
};

const PROCESS_LIST_SCRIPT =
  "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
  // Windows hides the path of a service's process from a normal user: those are found by the process id of the service.
  "$s=@{};Get-CimInstance Win32_Service -Filter \"Name='Radarr' OR Name='Sonarr' OR Name='Prowlarr' OR Name='Bazarr'\" | ForEach-Object { if ($_.ProcessId) { $s[[string]$_.ProcessId]=$_.Name } };" +
  "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,WorkingSetSize,@{n='Service';e={$s[[string]$_.ProcessId]}} | ConvertTo-Json -Compress";

const bad = (status, error, code) => [status, { error, ...(code ? { code } : {}) }];
const FEATURE_OFF = { error: 'Esa función está apagada en Settings → Programas y funciones', code: 'feature-off' };

const normalizePath = (file) => String(file ?? '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const baseName = (file) => normalizePath(file).split('\\').pop();

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(temporary, file);
}

/** The state file as it is on disk, completed and checked. A missing or broken file is the empty state. */
export function readControlState(file) {
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    raw = null;
  }
  const known = new Set([...STOP_ORDER, INCLUDED_BOT, 'tailscale']);
  const cleanIds = (ids) => (Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string' && known.has(id)))] : []);
  const iso = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null);
  const all = raw?.all && typeof raw.all === 'object' ? { at: iso(raw.all.at), ids: cleanIds(raw.all.ids) } : null;
  const parts = {};
  if (raw?.parts && typeof raw.parts === 'object' && !Array.isArray(raw.parts)) {
    for (const id of cleanIds(Object.keys(raw.parts))) parts[id] = iso(raw.parts[id]);
  }
  return { all, parts };
}

/**
 * Adds up the processes by group. `processes` come from Windows: { ProcessId, ParentProcessId, ExecutablePath,
 * WorkingSetSize, Service }; `Service` is the Windows service it belongs to, whose child processes count too. The service is this very process (and its supervisor, if it is the same executable); the app is every
 * other process of "LP Cine Vault 2.0.exe"; each program is the sum of the processes whose executable path is exactly one of
 * its own.
 */
export function groupMemory(processes, { exePaths, pid, ppid, execPath, appExeName = 'lp cine vault 2.0.exe' }) {
  const byPath = new Map();
  for (const [id, files] of Object.entries(exePaths)) for (const file of files) byPath.set(normalizePath(file), id);
  const totals = new Map();
  const add = (id, bytes) => totals.set(id, (totals.get(id) ?? 0) + bytes);
  let service = 0;
  let app = 0;
  const own = normalizePath(execPath);
  const list = Array.isArray(processes) ? processes : [];
  // Programs that run as a Windows service: their process and everything it started.
  const owner = new Map();
  for (const item of list) {
    const id = String(item?.Service ?? '').toLowerCase();
    if (Object.hasOwn(exePaths, id)) owner.set(Number(item.ProcessId), id);
  }
  for (let grew = owner.size > 0; grew; ) {
    grew = false;
    for (const item of list) {
      const [child, parent] = [Number(item?.ProcessId), Number(item?.ParentProcessId)];
      if (owner.has(child) || !owner.has(parent)) continue;
      owner.set(child, owner.get(parent));
      grew = true;
    }
  }
  for (const process of list) {
    const bytes = Number(process?.WorkingSetSize);
    if (!Number.isFinite(bytes) || bytes < 0) continue;
    const ownerId = owner.get(Number(process.ProcessId));
    if (ownerId) {
      add(ownerId, bytes);
      continue;
    }
    const file = normalizePath(process.ExecutablePath);
    if (!file) continue;
    if (baseName(file) === appExeName && file === own) {
      // The service (and its supervisor, which is this process's parent and the same executable) apart from the window.
      if (Number(process.ProcessId) === pid || Number(process.ProcessId) === ppid) service += bytes;
      else app += bytes;
      continue;
    }
    const id = byPath.get(file);
    if (id) add(id, bytes);
  }
  return { service, app, programs: [...totals.entries()].map(([id, bytes]) => ({ id, name: NAMES[id] ?? id, bytes })) };
}

export function createControl({
  act,
  collect,
  bot = null,
  features = () => ({ enabled: { servers: {}, functions: { control: true } } }),
  file,
  run = null,
  readKey = async () => {
    throw new Error('Sin lector de claves');
  },
  exePaths = DEFAULT_EXE_PATHS,
  botExe = null,
  execPath = process.execPath,
  pid = process.pid,
  ppid = process.ppid,
  memoryUsage = () => process.memoryUsage().rss,
  totalMemory = () => os.totalmem(),
  now = () => Date.now(),
  cacheMs = 5000,
  commandTimeoutMs = 15000,
} = {}) {
  let busy = false;
  let cache = null; // { at, value }
  let inFlight = null;

  const paths = { ...exePaths, bot: [...(exePaths.bot ?? []), ...(botExe ? [botExe] : [])] };
  const read = () => readControlState(file);
  const save = (state) => writeJsonAtomic(file, state);
  const nowIso = () => new Date(now()).toISOString();

  // --- Memory and keys: one query, shared and kept for a few seconds ---

  async function readMemory() {
    const total = totalMemory();
    const serviceOnly = { totalBytes: total, serviceBytes: memoryUsage(), appBytes: 0, programsBytes: 0, usedBytes: memoryUsage(), items: [], complete: false };
    if (!run) return serviceOnly;
    let stdout;
    try {
      stdout = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROCESS_LIST_SCRIPT], { timeoutMs: commandTimeoutMs });
    } catch {
      return serviceOnly;
    }
    let list;
    try {
      const value = JSON.parse(String(stdout).trim() || '[]');
      list = Array.isArray(value) ? value : [value];
    } catch {
      return serviceOnly;
    }
    const grouped = groupMemory(list, { exePaths: paths, pid, ppid, execPath });
    // The service always knows its own memory, even when the list does not carry it.
    const serviceBytes = grouped.service || memoryUsage();
    const programsBytes = grouped.programs.reduce((sum, item) => sum + item.bytes, 0);
    return {
      totalBytes: total,
      serviceBytes,
      appBytes: grouped.app,
      programsBytes,
      usedBytes: serviceBytes + grouped.app + programsBytes,
      items: grouped.programs.sort((a, b) => b.bytes - a.bytes),
      complete: true,
    };
  }

  async function readableKeys() {
    const on = features().enabled.servers;
    const found = [];
    for (const id of KEY_IDS) {
      if (on[id] === false) continue;
      try {
        if (await readKey(id)) found.push(id);
      } catch {
        // No readable key: the button is not offered.
      }
    }
    return found;
  }

  function slowPart() {
    if (cache && now() - cache.at < cacheMs) return Promise.resolve(cache.value);
    inFlight ??= Promise.all([readMemory(), readableKeys()])
      .then(([ram, keys]) => {
        cache = { at: now(), value: { ram, keys } };
        return cache.value;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  /** What "stopped on purpose" is right now: the "Frenar todo" list and the programs stopped one by one. */
  function stoppedView(state = read()) {
    const ids = [...new Set([...(state.all?.ids ?? []), ...Object.keys(state.parts)])];
    return { allStopped: Boolean(state.all), stoppedAt: state.all?.at ?? null, stoppedIds: ids };
  }

  // --- Stop and start everything ---

  const functionOn = () => features().enabled.functions.control !== false;
  const programOn = (id) => features().enabled.servers[id] !== false;

  async function currentStates() {
    try {
      const status = await collect();
      return new Map((status?.parts ?? []).map((part) => [part.id, part.state]));
    } catch {
      return new Map();
    }
  }

  const resultOf = (id, outcome) => ({ id, name: NAMES[id] ?? id, ...outcome });

  async function includedBot(enabled) {
    if (!bot) return { skipped: true, message: 'No está' };
    const [status, body] = await bot.setEnabled(enabled);
    if (status !== 200) return { ok: false, message: body?.error ?? 'No se pudo' };
    return { ok: true, message: enabled ? 'Bot de Telegram prendido' : 'Bot de Telegram frenado' };
  }

  async function stopAll({ remoteAddress } = {}) {
    if (!functionOn()) return [403, FEATURE_OFF];
    if (busy) return bad(409, 'Ya hay una acción en curso. Esperá a que termine.', 'busy');
    busy = true;
    try {
      const states = await currentStates();
      const results = [];
      const stopped = [];
      for (const id of STOP_ORDER) {
        if (!programOn(id)) continue;
        if (id === 'bot') {
          // The bot of this app first (if it is on), then the installed one (if it runs).
          if (bot && bot.info({ local: true })[1]?.enabled) {
            const outcome = await includedBot(false);
            results.push(resultOf(INCLUDED_BOT, outcome));
            if (outcome.ok) stopped.push(INCLUDED_BOT);
          }
          if (states.get('bot') === undefined || states.get('bot') === 'down') continue;
        } else if (states.get(id) === 'down') {
          results.push(resultOf(id, { ok: true, skipped: true, message: 'Ya estaba frenado' }));
          continue;
        }
        let outcome;
        try {
          const { status, ...body } = await actRemembered(id, 'stop', { remoteAddress });
          outcome = status === 200 ? { ok: Boolean(body.ok), message: body.message ?? '' } : { ok: false, message: body.message ?? 'No se pudo' };
        } catch {
          outcome = { ok: false, message: 'No se pudo hacer' };
        }
        results.push(resultOf(id, outcome));
        if (outcome.ok) stopped.push(id);
      }
      const state = read();
      state.all = { at: nowIso(), ids: [...new Set([...(state.all?.ids ?? []), ...stopped])] };
      save(state);
      cache = null;
      return [200, { ok: results.every((item) => item.ok), results, ...stoppedView(state) }];
    } finally {
      busy = false;
    }
  }

  async function startAll({ remoteAddress } = {}) {
    if (!functionOn()) return [403, FEATURE_OFF];
    if (busy) return bad(409, 'Ya hay una acción en curso. Esperá a que termine.', 'busy');
    const before = read();
    if (!before.all) return bad(409, 'No hay nada frenado con "Frenar todo".', 'nothing-stopped');
    busy = true;
    try {
      const wanted = new Set(before.all.ids);
      const results = [];
      const failed = [];
      for (const id of [...STOP_ORDER].reverse()) {
        const ids = id === 'bot' ? ['bot', INCLUDED_BOT] : [id];
        for (const item of ids) {
          if (!wanted.has(item)) continue;
          if (!programOn(id)) continue;
          let outcome;
          if (item === INCLUDED_BOT) {
            outcome = await includedBot(true);
          } else {
            try {
              const { status, ...body } = await actRemembered(item, 'start', { remoteAddress });
              outcome = status === 200 ? { ok: Boolean(body.ok), message: body.message ?? '' } : { ok: false, message: body.message ?? 'No se pudo' };
            } catch {
              outcome = { ok: false, message: 'No se pudo hacer' };
            }
          }
          results.push(resultOf(item, outcome));
          if (!outcome.ok) failed.push(item);
        }
      }
      const state = read();
      // What did not start stays in the list, so "Arrancar todo" can try again; if everything started, nothing is left.
      state.all = failed.length ? { at: before.all.at, ids: failed } : null;
      save(state);
      cache = null;
      return [200, { ok: results.every((item) => item.ok), results, ...stoppedView(state) }];
    } finally {
      busy = false;
    }
  }

  // --- Marking what is stopped on purpose, one by one ---

  /** The same controller, but a successful stop or start is remembered: a program stopped on purpose is not a problem. */
  function wrapAct(inner) {
    return async function actAndRemember(id, action, options) {
      const result = await inner(id, action, options);
      if (result?.status === 200 && result.ok && (action === 'stop' || action === 'start')) {
        try {
          const state = read();
          if (action === 'stop') {
            state.parts[id] = nowIso();
          } else {
            delete state.parts[id];
            if (state.all) {
              const ids = state.all.ids.filter((item) => item !== id);
              state.all = ids.length ? { ...state.all, ids } : null;
            }
          }
          save(state);
        } catch {
          // Remembering is a courtesy: the action already happened.
        }
      }
      return result;
    };
  }

  const actRemembered = wrapAct(act);

  return {
    /** The controller the routes use: the same one, plus remembering what was stopped on purpose. */
    act: actRemembered,
    /** True while "Frenar todo" or "Arrancar todo" is running (the care waits for it to finish). */
    isBusy: () => busy,
    stopAll,
    startAll,
    /** GET /api/control. */
    async info() {
      const { ram, keys } = await slowPart();
      return [200, { ram, keys, ...stoppedView() }];
    },
    /** POST /api/parts/<id>/key (the administrator's password was already checked by the route). */
    async key(id) {
      if (!KEY_IDS.includes(id)) return bad(404, 'Ese programa no tiene una clave para mostrar.', 'no-key');
      if (!programOn(id)) return [403, FEATURE_OFF];
      try {
        const key = await readKey(id);
        if (!key) throw new Error('vacía');
        return [200, { key: String(key), name: NAMES[id] }];
      } catch {
        return bad(409, `No pude leer la clave de ${NAMES[id]}. ¿Está instalado en esta PC?`, 'key-unreadable');
      }
    },
  };
}
