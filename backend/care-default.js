// The care wired to the real PC: the real look at each program, the real controller (shared with the HTTP routes and the updater),
// the real files. Only the service (backend/service.js) builds this; the tests build `createCare` with fakes instead.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { createCare } from './care.js';
import { createCareRepair } from './care-repair.js';
import { DEFAULT_EXE_PATHS, readControlState } from './control.js';
import paths from './paths.cjs';
import ports from './ports.cjs';
import { DEFAULT_CONFIG, createCareProbe } from './server.js';
import { PROGRAMS } from './setup/programs.js';
import { readSetup } from './setup/state.js';

const noLog = { info() {}, warn() {}, error() {} };

/** Whether a program is on this PC: any of its usual files (its program or its settings file) is there. Only looks. */
export function isInstalledHere(id, { exists = existsSync, config = DEFAULT_CONFIG } = {}) {
  const files = [
    PROGRAMS.find((program) => program.id === id)?.exe,
    ...(DEFAULT_EXE_PATHS[id] ?? []),
    ...[config.services[id]?.keyFile].flat(),
  ].filter((file) => typeof file === 'string');
  return files.some((file) => {
    try {
      return exists(file);
    } catch {
      return false;
    }
  });
}

/** Files of the data folder: written whole to a temporary file and renamed, so a cut leaves the old one. */
export function createCareFiles({ readFile = (file) => readFileSync(file, 'utf8'), writeFile = writeFileSync, rename = renameSync, mkdir = mkdirSync } = {}) {
  return {
    read: (file) => readFile(file),
    write(file, text) {
      mkdir(path.dirname(file), { recursive: true });
      const temporary = `${file}.tmp`;
      writeFile(temporary, text, { mode: 0o600 });
      rename(temporary, file);
    },
  };
}

/**
 * `shared` is what `createSharedActions` (server.js) made: the busy set and the controller the routes also use. `features` is the
 * reader of the user's choice of programs. `log` is { info, warn, error } (the service's logger).
 */
export function createDefaultCare({ shared, features, log = noLog, dataDir = paths.dataDir() }) {
  const repair = createCareRepair({ dataDir, ports: () => ports.currentPorts(), log });
  return createCare({
    probe: createCareProbe(DEFAULT_CONFIG),
    act: shared.controller,
    readControlState: () => readControlState(path.join(dataDir, 'control.json')),
    features,
    readSetup: () => readSetup(dataDir),
    installed: (id) => isInstalledHere(id),
    dirExists: async (folder) => {
      try {
        return (await stat(folder)).isDirectory();
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
        throw error;
      }
    },
    repair,
    busy: shared.busy,
    isControlBusy: () => shared.isControlBusy(),
    files: createCareFiles(),
    dataDir,
    log,
  });
}
