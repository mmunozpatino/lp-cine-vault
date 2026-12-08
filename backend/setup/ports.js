// Where each program answers. A program this engine installs uses its usual port (a port taken by another program is
// a blocker, never moved); one that was already installed answers where its own settings say (portconfig.js).
export const DEFAULT_PORTS = Object.freeze({ jellyfin: 8096, radarr: 7878, sonarr: 8989, prowlarr: 9696, qbittorrent: 8080, bazarr: 6767 });
export const PORT_IDS = Object.keys(DEFAULT_PORTS);
/** qBittorrent's torrent port, which also has to be free. */
export const TORRENT_PORT = 48231;
/** The app's own port (the previous app uses 8787). */
export const APP_PORT = 8797;

const anyPort = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;

export const portOf = (id, ports) => (anyPort(ports?.[id]) ? ports[id] : DEFAULT_PORTS[id]);
export const localUrl = (id, ports) => `http://127.0.0.1:${portOf(id, ports)}`;

/** Only the ports that differ from the usual one, as the shared `ports` section keeps them. */
export const changedPorts = (ports) => Object.fromEntries(PORT_IDS.filter((id) => anyPort(ports?.[id]) && ports[id] !== DEFAULT_PORTS[id]).map((id) => [id, ports[id]]));
