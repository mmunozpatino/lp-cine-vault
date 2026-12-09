// The files the engine keeps in the data folder (<datos>, %USERPROFILE%\.lp-cine-vault-2; LP_CINE_VAULT_DATA in tests):
//   setup.json    { state: 'started'|'done', mode, installedByUs, folders, ports?, createdFolders?, startedAt, finishedAt, appVersion }
//                 no secrets, written atomically; the app reads it to know whether the wizard is done.
//   programs.json the generated user names and passwords of Radarr, Sonarr, Prowlarr, Bazarr and qBittorrent (the person
//                 never sees them), only readable by this Windows user. Never printed, never in a log.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { registerSecret } from './util.js';

export const SETUP_FILE = 'setup.json';
export const PROGRAMS_FILE = 'programs.json';
export const CREDENTIAL_IDS = ['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

async function readJson(file) {
  try {
    const parsed = JSON.parse(String(await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Writes a JSON file atomically (temporary file, then rename). `lock(file)` runs on the temporary one before the rename. */
export async function writeJsonAtomic(file, value, { lock = null } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  if (lock) await lock(tmp);
  await rename(tmp, file);
}

export const readSetup = (dir) => readJson(path.join(dir, SETUP_FILE));

/** Merges `patch` into setup.json. A first write sets startedAt. Returns the new content. */
export async function updateSetup(dir, patch, { now = () => new Date(), appVersion = null } = {}) {
  const current = (await readSetup(dir)) ?? {};
  const next = { ...current, ...patch };
  next.installedByUs = [...new Set(next.installedByUs ?? [])];
  next.startedAt ??= now().toISOString();
  next.appVersion = appVersion ?? next.appVersion ?? null;
  await writeJsonAtomic(path.join(dir, SETUP_FILE), next);
  return next;
}

export async function readPrograms(dir) {
  const data = await readJson(path.join(dir, PROGRAMS_FILE));
  const out = {};
  for (const id of CREDENTIAL_IDS) {
    const c = data?.[id];
    if (isObject(c) && typeof c.username === 'string' && typeof c.password === 'string') {
      out[id] = { username: c.username, password: c.password, ...(typeof c.apiKey === 'string' && c.apiKey ? { apiKey: c.apiKey } : {}) };
      registerSecret(c.password);
      registerSecret(c.apiKey);
    }
  }
  return out;
}

/** Saves the credentials; only the owner can read the file (`lock`: icacls on Windows). */
export async function writePrograms(dir, credentials, { lock = null } = {}) {
  const out = { version: 1 };
  for (const id of CREDENTIAL_IDS) if (credentials[id]) out[id] = credentials[id];
  await writeJsonAtomic(path.join(dir, PROGRAMS_FILE), out, { lock });
}

/** A fresh user name and password for one program, at random. */
export function generateCredentials() {
  const username = `lpcv-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  registerSecret(password);
  return { username, password };
}

export async function removeFile(file) {
  await rm(file, { force: true });
}
