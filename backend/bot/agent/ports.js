// Local ports of each service, from the optional "ports" section of the shared config (shared-config.js). Anything
// missing or invalid falls back to the usual port. Everything is on 127.0.0.1.
import { readSharedConfig } from '../shared-config.js';

export const LOCAL = 'http://127.0.0.1';

export const DEFAULT_PORTS = Object.freeze({
  jellyfin: 8096,
  radarr: 7878,
  sonarr: 8989,
  prowlarr: 9696,
  qbittorrent: 8080,
  bazarr: 6767,
  seerr: 5055,
});

const isPort = (value) => Number.isInteger(value) && value >= 1024 && value <= 65535;

export function resolvePorts(config) {
  const chosen = config?.ports;
  const valid = chosen !== null && typeof chosen === 'object' && !Array.isArray(chosen);
  return Object.fromEntries(
    Object.entries(DEFAULT_PORTS).map(([name, port]) => [name, valid && isPort(chosen[name]) ? chosen[name] : port]),
  );
}

// Re-read on every use, so a port that changes in the file is picked up without restarting.
export const currentPorts = (readConfig = readSharedConfig) => resolvePorts(readConfig());

export const localUrl = (port, path = '') => `${LOCAL}:${port}${path}`;
