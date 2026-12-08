// What the app knows about a server that its own installer built: setup.json (folders and ports) and programs.json (the
// qBittorrent API key). It only counts when the installer finished a real install (mode "install"): a server that was
// adopted keeps using what the bot's config.json says, exactly as before. Read only, synchronous and never throws.
import { readFileSync } from 'node:fs';
import path from 'node:path';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPort = (value) => Number.isInteger(value) && value >= 1024 && value <= 65535;
const isFolder = (value) => typeof value === 'string' && /^[A-Za-z]:\\.+/.test(value);

function readJson(file, read) {
  try {
    const parsed = JSON.parse(String(read(file)).replace(/^﻿/, ''));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** { ports?, library?, qbittorrentApiKey?, folders? } of this installation, or {} when it was not built by the installer. */
export function readOwnConfig(dataDir, { read = (file) => readFileSync(file, 'utf8') } = {}) {
  if (!dataDir) return {};
  const setup = readJson(path.join(dataDir, 'setup.json'), read);
  if (!setup || setup.state !== 'done' || setup.mode !== 'install') return {};
  const out = {};
  if (isObject(setup.ports)) {
    const ports = {};
    for (const [id, value] of Object.entries(setup.ports)) if (isPort(value)) ports[id] = value;
    if (Object.keys(ports).length) out.ports = ports;
  }
  const folders = isObject(setup.folders) ? setup.folders : {};
  if (isFolder(folders.movies) && isFolder(folders.series)) {
    out.folders = { movies: folders.movies, series: folders.series };
    out.library = { moviesFolder: folders.movies, seriesFolder: folders.series, movieProfile: '1080 and up', seriesProfile: '1080 and up' };
  }
  const programs = readJson(path.join(dataDir, 'programs.json'), read);
  const key = programs?.qbittorrent?.apiKey;
  if (typeof key === 'string' && key) out.qbittorrentApiKey = key;
  return out;
}
