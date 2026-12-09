// "Fuera de casa": <datos>\remote.json and the rules for the address of the relay.
//   { enabled, relayUrl, houseId, pcKey, devices: [{ id, pairedDeviceId, name, key, createdAt, lastSeenAt, counter }] }
// It holds keys, so it is written whole to a temporary file, locked to this Windows user (like programs.json, with icacls) and
// renamed. Nothing here ever goes into an answer or a log: `publicDevices` is the only view that leaves the PC.
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HOUSE_ID, KEY } from './crypto.js';

export const REMOTE_FILE = 'remote.json';
export const MAX_DEVICES = 20;

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * The address of the relay: `https://` plus a name, and nothing else (no IP, no `http`, no port, no path, no user, no query).
 * It ends in `.workers.dev` or is the person's own domain. Returns { ok, url } with `https://name` or { ok: false }.
 */
export function validateRelayUrl(text) {
  if (typeof text !== 'string') return { ok: false };
  const match = /^https:\/\/([^/:?#@\s\\]+)\/?$/i.exec(text.trim());
  if (!match || text.length > 253) return { ok: false };
  const host = match[1].toLowerCase();
  if (!HOST.test(host) || host.length > 253) return { ok: false };
  // A name whose last part is only digits is an address (192.168.0.5, or 0x7f.1 style): never accepted.
  if (!/[a-z]/.test(host.split('.').at(-1))) return { ok: false };
  if (host === 'localhost' || host.endsWith('.localhost')) return { ok: false };
  return { ok: true, url: `https://${host}` };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const iso = (value) => (typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value)) ? value : null);

export const emptyConfig = () => ({ enabled: false, relayUrl: '', houseId: '', pcKey: '', devices: [] });

/** Keeps only what is well formed: a damaged entry is dropped instead of breaking the rest. */
export function cleanConfig(raw) {
  if (!isObject(raw)) return emptyConfig();
  const config = emptyConfig();
  const url = validateRelayUrl(raw.relayUrl);
  config.relayUrl = url.ok ? url.url : '';
  config.houseId = typeof raw.houseId === 'string' && HOUSE_ID.test(raw.houseId) ? raw.houseId : '';
  config.pcKey = typeof raw.pcKey === 'string' && KEY.test(raw.pcKey) ? raw.pcKey : '';
  config.enabled = raw.enabled === true && Boolean(config.relayUrl && config.houseId && config.pcKey);
  const seen = new Set();
  for (const item of Array.isArray(raw.devices) ? raw.devices : []) {
    if (!isObject(item) || config.devices.length >= MAX_DEVICES) continue;
    if (typeof item.id !== 'string' || !HOUSE_ID.test(item.id) || seen.has(item.id)) continue;
    if (typeof item.key !== 'string' || !KEY.test(item.key)) continue;
    if (typeof item.pairedDeviceId !== 'string' || !/^[a-f0-9]{1,64}$/.test(item.pairedDeviceId)) continue;
    seen.add(item.id);
    config.devices.push({
      id: item.id,
      pairedDeviceId: item.pairedDeviceId,
      name: text(item.name, 60) || 'Celular',
      key: item.key,
      createdAt: iso(item.createdAt) ?? new Date(0).toISOString(),
      lastSeenAt: iso(item.lastSeenAt),
      counter: Number.isSafeInteger(item.counter) && item.counter >= 0 ? item.counter : 0,
    });
  }
  return config;
}

export const isConfigured = (config) => Boolean(config.relayUrl && config.houseId && config.pcKey);

/** What the app of the PC may see of the devices: never the key. */
export const publicDevices = (config) => config.devices.map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, createdAt, lastSeenAt }));

/** The file as it is: { config } or, if it exists but cannot be used, { config: empty, broken: true }. A missing file is not an error. */
export function readRemoteConfig(file, read = (target) => readFileSync(target, 'utf8')) {
  let raw;
  try {
    raw = read(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return { config: emptyConfig(), broken: false };
    return { config: emptyConfig(), broken: true };
  }
  try {
    const value = JSON.parse(String(raw).replace(/^﻿/, ''));
    if (!isObject(value)) return { config: emptyConfig(), broken: true };
    return { config: cleanConfig(value), broken: false };
  } catch {
    return { config: emptyConfig(), broken: true };
  }
}

let cachedSid = null;

/**
 * Only this Windows user can read the file: `icacls /inheritance:r /grant:r *<SID>:F`, with the SID of the current user taken from
 * `whoami /user`. Best effort, like programs.json: a PC where it fails keeps the permissions of its folder. Outside Windows, 0600.
 */
export async function lockToUser(file, { platform = process.platform, run = execFileText } = {}) {
  try {
    if (platform !== 'win32') {
      chmodSync(file, 0o600);
      return;
    }
    cachedSid ??= /"(S-1-5-[0-9-]+)"\s*$/m.exec(await run('whoami.exe', ['/user', '/fo', 'csv', '/nh']))?.[1] ?? null;
    if (cachedSid) await run('icacls.exe', [file, '/inheritance:r', '/grant:r', `*${cachedSid}:F`]);
  } catch {
    // Best effort.
  }
}

function execFileText(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 15_000 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
  });
}

/** Writes the whole file to a temporary one, locks that one and renames it over the real one: a cut leaves the old file. */
export async function writeRemoteConfig(file, config, { lock = lockToUser, write = writeFileSync, rename = renameSync, mkdir = mkdirSync } = {}) {
  mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  write(temporary, JSON.stringify(config, null, 2), { mode: 0o600 });
  await lock(temporary);
  rename(temporary, file);
}
