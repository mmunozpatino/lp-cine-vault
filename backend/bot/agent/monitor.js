// What the agent watches, as saved in the shared config (shared-config.js) under "monitor". Without that section it watches everything, as before.

export const SERVICE_NAMES = ['jellyfin', 'seerr', 'radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent'];
export const DEFAULT_DRIVES = ['D', 'F'];
export const MAX_DRIVES = 8; // the Worker accepts no more

const isDrive = (d) => typeof d === 'string' && /^[A-Za-z]$/.test(d);

// Anything unknown in config.json is dropped, so a typo can never add a service or a path.
export function monitorSettings(config) {
  const monitor = config?.monitor;
  const configured = monitor !== null && typeof monitor === 'object' && !Array.isArray(monitor);
  const services = configured && Array.isArray(monitor.services)
    ? SERVICE_NAMES.filter((s) => monitor.services.includes(s))
    : [...SERVICE_NAMES];
  const drives = configured && Array.isArray(monitor.drives)
    ? [...new Set(monitor.drives.filter(isDrive).map((d) => d.toUpperCase()))].sort().slice(0, MAX_DRIVES)
    : [...DEFAULT_DRIVES];
  return { configured, services, drives };
}
