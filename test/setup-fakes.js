// Fakes for the tests of the installer engine. Nothing here touches the PC: the platform is a plain object, the files are in a
// temporary folder, the "elevated" run is a function, and every name, folder and password is invented.
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEmitter } from '../backend/setup/util.js';

export const GB = 1024 ** 3;

export async function tempDir(prefix = 'lpcv-setup-') {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * A Windows platform without Windows. `state.installed` is { id: version }; `run(command, args)` answers each launch of
 * powershell (the elevated script) and returns { code, events? } (events are written as the script's progress file).
 */
export function fakePlatform({ state = {}, disks, run = null, busyPorts = [] } = {}) {
  state.installed ??= {};
  state.launches ??= [];
  state.runValues ??= {};
  const platform = {
    name: 'win32',
    async disks() {
      return disks ?? [{ root: 'D:\\', fs: 'NTFS', free: 500 * GB, removable: false, network: false }, { root: 'C:\\', fs: 'NTFS', free: 80 * GB, removable: false, network: false }];
    },
    async programVersions(programs) {
      return Object.fromEntries(programs.map((p) => [p.id, state.installed[p.id] ?? null]));
    },
    async portOpen(port) {
      return busyPorts.includes(port);
    },
    async portOwners(ports) {
      return Object.fromEntries(ports.map((p) => [p, 'otro-programa.exe']));
    },
    async listeners() {
      return {};
    },
    async services() {
      return state.services ?? {};
    },
    async firewallRules() {
      return state.firewall ?? [];
    },
    async processRunning() {
      return false;
    },
    async closeProcess() {},
    async currentSid() {
      return 'S-1-5-21-1-2-3-1001';
    },
    async setRunValue(name, command) {
      state.runValues[name] = command;
    },
    async removeRunValue(name) {
      delete state.runValues[name];
    },
    launch() {},
    async restrictToUser() {},
    async restrictFolder() {},
    async portOpenOn() {
      return false;
    },
    spawn: (command, args) => elevated(command, args),
  };
  const elevated = elevatedSpawn(state, async (command, args) => {
    const result = (await (run ?? (() => ({ code: 0 })))(command, args, state)) ?? { code: 0 };
    return result.code ?? 0;
  });
  return platform;
}

/** What the elevated launcher does: `behavior(workDir, scriptText)` can write the progress file; the code is what it returns. */
export function elevatedSpawn(state, behavior) {
  return (command, args) => {
    state.launches.push({ command, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(async () => {
      let code = 0;
      try {
        code = await behavior(command, args);
      } catch {
        code = 1;
      }
      child.emit('close', code);
    });
    return child;
  };
}

/** A set of deps for the commands: real files in temporary folders, fake Windows. */
export async function fakeDeps({ platform, fetchImpl, extra = {} } = {}) {
  const root = await tempDir();
  const lines = [];
  const write = (text) => lines.push(...String(text).split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  const dataDir = path.join(root, 'data');
  const workDir = path.join(root, 'work');
  const appData = path.join(root, 'appdata');
  const localAppData = path.join(root, 'localappdata');
  await mkdir(dataDir, { recursive: true });
  const deps = {
    emit: createEmitter(write),
    dataDir,
    workDir,
    workRoot: workDir,
    appData,
    localAppData,
    systemDrive: 'C:',
    appVersion: '0.0.0-test',
    platform: platform ?? fakePlatform(),
    fetchImpl: fetchImpl ?? (async () => ({ ok: false, status: 503 })),
    readFile,
    writeFile,
    mkdir,
    rm,
    stat,
    readdir,
    rename,
    now: () => Date.now(),
    clock: () => new Date('2026-01-01T00:00:00Z'),
    sleep: async () => {},
    pollMs: 5,
    waitMs: 1,
    makeAuth: () => {
      throw new Error('makeAuth no esperado');
    },
    makeFeatures: () => {
      throw new Error('makeFeatures no esperado');
    },
    lanAddress: () => '192.0.2.10',
    writeKey: async () => {},
    lockFile: async () => null,
    lockWorkDir: async () => {},
    ...extra,
  };
  return { deps, lines, root, write, cleanup: () => rm(root, { recursive: true, force: true }) };
}
