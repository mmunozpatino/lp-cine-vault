// Where an already installed program says it answers, read from its own settings file (read only). A program this engine
// installs always uses its usual port, so this is only for what was on the PC before.
import { CONFIG_FILES } from './programs.js';
import { PORT_IDS } from './ports.js';

const SERVARR = ['radarr', 'sonarr', 'prowlarr'];
const number = (text) => {
  const n = Number(String(text ?? '').trim().replace(/^["']|["']$/g, ''));
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
};

/** Bazarr's config.yaml: "port" inside the top-level "general:" block. */
export function yamlPort(yaml) {
  const lines = String(yaml).split(/\r?\n/);
  const start = lines.findIndex((l) => /^general:\s*$/.test(l));
  if (start < 0) return null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const m = /^\s+port:\s*(.+?)\s*$/.exec(line);
    if (m) return number(m[1]);
  }
  return null;
}

/** qBittorrent's .ini: WebUI\Port inside [Preferences], or Port inside [WebUI] since 5.3. */
export function iniPort(text) {
  let inside = '';
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*\[.+\]\s*$/.test(line)) inside = line.trim();
    else if ((inside === '[Preferences]' && line.trim().startsWith('WebUI\\Port=')) || (inside === '[WebUI]' && line.trim().startsWith('Port='))) return number(line.slice(line.indexOf('=') + 1));
  }
  return null;
}

export function portIn(id, text) {
  const t = String(text ?? '');
  if (SERVARR.includes(id)) return number(/<Port>\s*([^<]*)<\/Port>/i.exec(t)?.[1]);
  if (id === 'jellyfin') return number(/<InternalHttpPort>\s*([^<]*)<\/InternalHttpPort>/i.exec(t)?.[1]);
  if (id === 'bazarr') return yamlPort(t);
  if (id === 'qbittorrent') return iniPort(t);
  return null;
}

/** Where the installed programs (`ids`) already answer: { radarr: 7879 }. Missing, unreadable or silent files are left out. */
export async function detectPorts(ids, { read, qbitIni }) {
  const files = { ...CONFIG_FILES, qbittorrent: qbitIni };
  const out = {};
  for (const id of ids.filter((i) => PORT_IDS.includes(i))) {
    if (!files[id]) continue;
    try {
      const port = portIn(id, await read(files[id], 'utf8'));
      if (port) out[id] = port;
    } catch {
      // No file: the usual port.
    }
  }
  return out;
}
