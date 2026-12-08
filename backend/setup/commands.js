// What each command of the engine does, with its request already read. Every handler gets (input, deps) and returns the
// `data` of the result or throws a SetupError.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { PASSWORD_RULE, USER_RULE, validPassword, validUser } from './accounts.js';
import { ROLE_IDS, checkFolders } from './folders.js';
import { folderFacts, runInstall } from './install.js';
import { inspectData, scan } from './inspect.js';
import { changedPorts } from './ports.js';
import { PROGRAMS, REQUIRED_IDS } from './programs.js';
import { readSetup, updateSetup } from './state.js';
import { checkTelegram } from './telegram.js';
import { SetupError } from './util.js';
import { runUninstall, uninstallPlan } from './uninstall.js';

const scanOf = async (d, setup) => scan({ platform: d.platform, read: d.readFile, appData: d.appData, setup, systemDrive: d.systemDrive });

async function inspect(_input, d) {
  const setup = await readSetup(d.dataDir);
  // Only a warning: not being able to read it never stops the wizard.
  const appControl = await Promise.resolve(d.platform.smartAppControl?.()).catch(() => false);
  return { ...inspectData(await scanOf(d, setup), { setup }), appControl: appControl === true };
}

async function checkFoldersCommand(input, d) {
  const chosen = Object.fromEntries(ROLE_IDS.map((role) => [role, input?.folders?.[role]]));
  const first = checkFolders(chosen, {});
  const facts = await folderFacts(d, Object.values(first.paths));
  const result = checkFolders(chosen, facts);
  return { valid: result.ok, problems: result.problems.map((p) => ({ role: p.role, text: p.text, level: p.level })), folders: result.paths };
}

async function checkTelegramCommand(input, d) {
  return checkTelegram({ token: input?.token, tmdbKey: input?.tmdbKey }, { dataDir: d.dataDir, fetchImpl: d.fetchImpl, makeBot: d.makeBot });
}

/** Adopt: the server that is already there is used as it is. Only the app's administrator and its own files are made. */
async function adopt(input, d) {
  if (!validUser(input?.user)) throw new SetupError('bad-input', 'Revisá el usuario', USER_RULE);
  if (!validPassword(input?.password)) throw new SetupError('bad-input', 'Revisá la contraseña', PASSWORD_RULE);
  const setup = await readSetup(d.dataDir);
  const found = await scanOf(d, setup);
  if (!REQUIRED_IDS.some((id) => found.installed.includes(id))) throw new SetupError('nothing-to-adopt', 'No encuentro un servidor', 'No encuentro Radarr, Sonarr ni los otros programas en esta PC: usá la instalación completa.');
  const auth = d.makeAuth(path.join(d.dataDir, 'auth.json'));
  const set = auth.setPassword({ user: input.user, password: input.password });
  if (set[0] !== 200) throw new SetupError('auth-failed', 'No pude crear el administrador', set[1]?.error ?? 'No pude guardar el usuario.');
  const notes = [];
  const featuresFile = path.join(d.dataDir, 'features.json');
  if (existsSync(featuresFile)) notes.push('La elección de programas que ya había se dejó como estaba.');
  else {
    // What is not in the list counts as chosen; only what is known to be missing is turned off.
    const servers = Object.fromEntries(['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent', 'jellyfin', 'tailscale'].map((id) => [id, found.installed.includes(id)]));
    const saved = d.makeFeatures(featuresFile).save({ servers, functions: {} });
    if (saved[0] !== 200) throw new SetupError('features-failed', 'No pude guardar la elección de programas', saved[1]?.error ?? '');
  }
  await updateSetup(d.dataDir, { state: 'done', mode: 'existing', installedByUs: [], ports: changedPorts(found.ports), finishedAt: d.clock().toISOString() }, { now: d.clock, appVersion: d.appVersion });
  notes.push(`Se usaron los programas que ya estaban (${PROGRAMS.filter((p) => found.installed.includes(p.id)).map((p) => p.name).join(', ')}), sin cambiarles nada.`);
  return { notes };
}

export const HANDLERS = {
  inspect,
  'check-folders': checkFoldersCommand,
  'check-telegram': checkTelegramCommand,
  install: runInstall,
  adopt,
  'uninstall-plan': (_input, d) => uninstallPlan(d),
  uninstall: runUninstall,
};
