// What the bot may read from the other bot's configuration, %USERPROFILE%\.cine-vault\config.json. That file belongs to
// the bot program installed on the PC, with its own Telegram token, people and mode: LP Cine Vault 2.0 must never
// use any of those (two programs on the same bot would fight over it) and never writes there. Only these four things
// are taken, and everything else is dropped right here, so no other part of the code can reach it:
//   ports (where Radarr, Sonarr, qBittorrent and the rest listen), library (folders and profiles),
//   monitor (which services and drives to watch) and qbittorrentApiKey (to pause downloads).
import { readFileSync } from 'node:fs';
import ports from '../ports.cjs';

export const SHARED_KEYS = Object.freeze(['ports', 'library', 'monitor', 'qbittorrentApiKey']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Keeps only SHARED_KEYS of a parsed config. */
export function pickShared(config) {
  const out = {};
  if (!isObject(config)) return out;
  for (const key of SHARED_KEYS) if (config[key] !== undefined) out[key] = config[key];
  return out;
}

/** The shared part of the other config as it is now, or {} if there is none or it cannot be read. */
export function readSharedConfig({ home, read = (file) => readFileSync(file, 'utf8'), find = ports.findBotConfig, own = null } = {}) {
  let shared = {};
  try {
    const file = find(home === undefined ? {} : { home });
    if (file) shared = pickShared(JSON.parse(read(file).replace(/^﻿/, '')));
  } catch {
    shared = {};
  }
  // What the first-run setup of this app wrote has priority (own() returns {} for a server it did not build).
  let mine = {};
  try {
    mine = own ? pickShared(own()) : {};
  } catch {
    mine = {};
  }
  const merged = { ...shared, ...mine };
  if (shared.ports || mine.ports) merged.ports = { ...shared.ports, ...mine.ports };
  if (shared.library || mine.library) merged.library = { ...shared.library, ...mine.library };
  return merged;
}

/** The same, read again at most every `everyMs` (a status asks dozens of times). */
export function createSharedConfigReader({ everyMs = 5000, now = Date.now, ...options } = {}) {
  let cache = null;
  let cachedAt = -Infinity;
  return () => {
    if (!cache || now() - cachedAt >= everyMs) {
      cache = readSharedConfig(options);
      cachedAt = now();
    }
    return cache;
  };
}
