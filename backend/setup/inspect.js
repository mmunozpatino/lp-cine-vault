// Looks at the PC without changing anything: which programs are there, where they answer, which ports are taken by something
// else, the disks, and what a first setup or a resumed one would have to do. The answer of `inspect` is built from this.
import path from 'node:path';
import { qbitIniPath } from './qbit.js';
import { detectPorts } from './portconfig.js';
import { DEFAULT_PORTS, TORRENT_PORT, portOf } from './ports.js';
import { PROGRAMS, REQUIRED_IDS } from './programs.js';

const GB = 1024 ** 3;

const ownerText = (owner) => (owner ? ` (${owner})` : '');
export const portConflictText = (port, name, owner) => `El puerto ${port} lo usa otro programa${ownerText(owner)}, y ${name} lo necesita. Cerralo o desinstalalo y volvé a intentar.`;
export const torrentPortText = (owner) => `El puerto ${TORRENT_PORT} (torrents de qBittorrent) lo usa otro programa${ownerText(owner)}. Cerralo o desinstalalo y volvé a intentar.`;

/** The folders proposed on the disk with most free room that is not the system's (or the system's if it is the only one). */
export function defaultFolders(disks, systemDrive = 'C:') {
  const fixed = disks.filter((d) => !d.removable && !d.network && d.free > 0);
  const system = `${systemDrive.toUpperCase()}\\`;
  const other = fixed.filter((d) => d.root !== system).sort((a, b) => b.free - a.free)[0];
  const disk = (other && other.free >= 50 * GB ? other : null) ?? fixed.find((d) => d.root === system) ?? fixed[0] ?? null;
  const root = disk?.root ?? system;
  return { disk, folders: { movies: `${root}Media\\Peliculas`, series: `${root}Media\\Series`, downloads: `${root}Media\\Descargas` } };
}

/**
 * Everything read from the PC. deps: platform, read (a file reader), appData (the user's %APPDATA%), setup (setup.json or null),
 * `wanted` (ids this run is about; default: the six required).
 */
export async function scan({ platform, read, appData, setup = null, wanted = REQUIRED_IDS, systemDrive = 'C:' }) {
  const [disks, versions] = await Promise.all([platform.disks(), platform.programVersions(PROGRAMS)]);
  const installed = PROGRAMS.filter((p) => versions[p.id] != null).map((p) => p.id);
  const detected = await detectPorts(installed, { read, qbitIni: qbitIniPath(appData) }).catch(() => ({}));
  const ports = {};
  for (const p of PROGRAMS.filter((x) => x.port)) ports[p.id] = installed.includes(p.id) && detected[p.id] ? detected[p.id] : DEFAULT_PORTS[p.id];
  // A port taken matters only for what is still to install: an installed program answering there is just itself.
  const missing = PROGRAMS.filter((p) => p.port && wanted.includes(p.id) && !installed.includes(p.id));
  const toCheck = [...missing.map((p) => portOf(p.id, ports)), ...(missing.some((p) => p.id === 'qbittorrent') ? [TORRENT_PORT] : [])];
  const busy = new Set();
  await Promise.all(toCheck.map(async (port) => {
    if (await platform.portOpen(port)) busy.add(port);
  }));
  const owners = busy.size && platform.portOwners ? await platform.portOwners([...busy]).catch(() => ({})) : {};
  const conflicts = [];
  for (const p of missing) {
    const port = portOf(p.id, ports);
    if (busy.has(port)) conflicts.push({ id: p.id, port, text: portConflictText(port, p.name, owners[port]) });
  }
  if (missing.some((p) => p.id === 'qbittorrent') && busy.has(TORRENT_PORT)) conflicts.push({ id: 'qbittorrent', port: TORRENT_PORT, text: torrentPortText(owners[TORRENT_PORT]) });
  const resume = setup?.state === 'started';
  const requiredInstalled = REQUIRED_IDS.filter((id) => installed.includes(id));
  let mode = 'new';
  if (resume) mode = 'partial';
  else if (requiredInstalled.length === REQUIRED_IDS.length) mode = 'existing';
  else if (installed.length > 0) mode = 'partial';
  return { disks, versions, installed, ports, conflicts, mode, resume, systemDrive };
}

/** The answer of `inspect`. */
export function inspectData(found, { setup = null } = {}) {
  const { disks, versions, installed, conflicts, mode, resume, systemDrive } = found;
  const proposed = setup?.folders && setup.folders.movies ? { disk: disks.find((d) => path.win32.parse(setup.folders.movies).root.toUpperCase() === d.root) ?? null, folders: setup.folders } : defaultFolders(disks, systemDrive);
  return {
    mode,
    programs: PROGRAMS.map((p) => ({ id: p.id, name: p.name, installed: installed.includes(p.id), version: versions[p.id] || null })),
    blockers: conflicts.map((c) => c.text),
    freeGb: proposed.disk ? Math.floor(proposed.disk.free / GB) : 0,
    defaults: proposed.folders,
    resume,
  };
}
