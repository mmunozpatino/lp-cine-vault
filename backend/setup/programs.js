// The programs this engine installs and looks after. Windows only. `exe` is where each one is found once installed
// (the first place is where this engine installs it); the version is read from the file, or from a VERSION text.
export const PROGRAMS = [
  { id: 'jellyfin', name: 'Jellyfin', port: 8096, exe: 'C:\\Program Files\\Jellyfin\\Server\\jellyfin.exe', version: 'file', service: 'JellyfinServer', web: true, waitMs: 180_000, required: true },
  { id: 'radarr', name: 'Radarr', port: 7878, exe: 'C:\\ProgramData\\Radarr\\bin\\Radarr.exe', version: 'file', service: 'Radarr', web: true, required: true },
  { id: 'sonarr', name: 'Sonarr', port: 8989, exe: 'C:\\ProgramData\\Sonarr\\bin\\Sonarr.exe', version: 'file', service: 'Sonarr', web: true, required: true },
  { id: 'prowlarr', name: 'Prowlarr', port: 9696, exe: 'C:\\ProgramData\\Prowlarr\\bin\\Prowlarr.exe', version: 'file', service: 'Prowlarr', web: true, required: true },
  { id: 'qbittorrent', name: 'qBittorrent', port: 8080, exe: 'C:\\Program Files\\qBittorrent\\qbittorrent.exe', version: 'file', web: true, required: true },
  { id: 'bazarr', name: 'Bazarr', port: 6767, exe: 'C:\\Bazarr\\VERSION', version: 'text', service: 'Bazarr', web: true, required: true },
  { id: 'tailscale', name: 'Tailscale', port: null, exe: 'C:\\Program Files\\Tailscale\\tailscale.exe', version: 'file', service: 'Tailscale', web: false, required: false },
];

export const PROGRAM_IDS = PROGRAMS.map((p) => p.id);
export const REQUIRED_IDS = PROGRAMS.filter((p) => p.required).map((p) => p.id);
export const programById = (id) => PROGRAMS.find((p) => p.id === id);
export const DEFAULT_WAIT_MS = 90_000;

/** The programs this run is about: the six always, Tailscale only if asked. */
export const wantedIds = ({ tailscale = false } = {}) => (tailscale ? PROGRAM_IDS : REQUIRED_IDS);

/** Servarr programs: one Windows service each, a config.xml and an API under /api/v3 (or v1). */
export const SERVARR_IDS = ['radarr', 'sonarr', 'prowlarr'];

// Where each one keeps its settings.
export const CONFIG_FILES = {
  radarr: 'C:\\ProgramData\\Radarr\\config.xml',
  sonarr: 'C:\\ProgramData\\Sonarr\\config.xml',
  prowlarr: 'C:\\ProgramData\\Prowlarr\\config.xml',
  bazarr: 'C:\\ProgramData\\Bazarr\\config\\config.yaml',
  jellyfin: 'C:\\ProgramData\\Jellyfin\\Server\\config\\network.xml',
};

/** Folders the installers create: firewall rules they add for programs in here are narrowed right away. */
export const INSTALL_DIRS = {
  jellyfin: 'C:\\Program Files\\Jellyfin',
  radarr: 'C:\\ProgramData\\Radarr',
  prowlarr: 'C:\\ProgramData\\Prowlarr',
  sonarr: 'C:\\ProgramData\\Sonarr',
  bazarr: 'C:\\Bazarr',
  qbittorrent: 'C:\\Program Files\\qBittorrent',
};

/** What each program's Servarr-style start-up shortcut is called (a second copy at sign-in that is not needed). */
export const STARTUP_SHORTCUTS = { radarr: 'Radarr.lnk', sonarr: 'Sonarr.lnk', prowlarr: 'Prowlarr.lnk', bazarr: 'Bazarr.lnk' };
