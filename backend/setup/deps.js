// The real effects the engine uses (the files, the network, PowerShell, Windows). Everything in the other modules gets them
// through one object, so the tests give fakes and nothing real is ever touched by them.
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import paths from '../paths.cjs';
import { createBot } from '../bot/control.js';
import { createAuth, createFeatures } from '../server.js';
import { hostLanAddress } from './install.js';
import { createWindowsPlatform } from './windows.js';
import { sleep } from './util.js';

const { dataDir } = paths;

/** The engine's real dependencies. `emit` is the output (util.js createEmitter); `env` the environment (tests pass their own). */
export function createRealDeps({ emit, env = process.env } = {}) {
  const home = env.USERPROFILE || env.HOME || '';
  const appData = env.APPDATA || path.win32.join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
  const programData = env.ProgramData || 'C:\\ProgramData';
  const platform = createWindowsPlatform({ readFile, env });
  const data = dataDir(env);
  const deps = {
    emit,
    dataDir: data,
    // Outside the user's AppData (virtualized for some tools) and without spaces, so the elevated script gets plain paths.
    workRoot: path.win32.join(programData, 'LPCineVault2Setup'),
    workDir: path.win32.join(programData, 'LPCineVault2Setup', 'work'),
    appData,
    localAppData,
    systemDrive: env.SystemDrive || 'C:',
    appVersion: env.LP_VERSION || null,
    platform,
    fetchImpl: (url, init) => fetch(url, init),
    readFile,
    writeFile,
    mkdir,
    rm,
    stat,
    readdir,
    rename,
    now: () => Date.now(),
    clock: () => new Date(),
    sleep,
    pollMs: 1000,
    makeAuth: (file) => createAuth({ file }),
    makeFeatures: (file) => createFeatures({ file }),
    makeBot: (options) => createBot(options),
    lanAddress: () => hostLanAddress(),
    // The jellyfin.key: private to this user.
    writeKey: async (file, key) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${key}\n`, { mode: 0o600 });
    },
    // A file with secrets: only this Windows user can read it (icacls). Best effort: a PC without it keeps the folder's own rules.
    lockFile: async () => {
      const sid = await platform.currentSid().catch(() => null);
      return sid ? (file) => platform.restrictToUser(file, sid).catch(() => {}) : null;
    },
    // The work folder: this user, the administrators and the system only (the elevated script runs from there).
    lockWorkDir: async (folder) => {
      const sid = await platform.currentSid().catch(() => null);
      if (sid) await platform.restrictFolder(folder, sid).catch(() => {});
    },
  };
  return deps;
}
