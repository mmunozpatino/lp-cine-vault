// Checks the folders chosen for movies, series and downloads. Pure: the facts about each folder (exists, disk, free
// space, subfolders) are gathered elsewhere, so this runs the same in tests. Windows paths only.
import path from 'node:path';

export const ROLES = { movies: 'Películas', series: 'Series', downloads: 'Descargas' };
export const ROLE_IDS = Object.keys(ROLES);

const GB = 1024 ** 3;
export const LOW_SPACE = 100 * GB;
const NO_HARDLINKS = new Set(['exfat', 'fat32', 'fat', 'vfat']);
const SYSTEM_DIRS = [/^[A-Za-z]:\\Windows(\\|$)/i, /^[A-Za-z]:\\Program Files( \(x86\))?(\\|$)/i, /^[A-Za-z]:\\ProgramData(\\|$)/i];

// A clean absolute path with its drive letter, or null. "\\server\share" and "\folder" are refused: the programs run
// as services and see other drives.
export function cleanPath(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 240 || /[\0\r\n"<>|?*]/.test(raw.slice(2))) return null;
  if (!/^[A-Za-z]:[\\/]/.test(raw)) return null;
  const normal = path.win32.normalize(raw);
  return normal.length > 3 ? normal.replace(/\\+$/, '') : `${normal[0].toUpperCase()}:\\`;
}

const lower = (p) => p.toLowerCase();

/** "same", "inside" (a is inside b) or null. Windows ignores case. */
export function relation(a, b) {
  const rel = path.win32.relative(lower(b), lower(a));
  if (rel === '') return 'same';
  if (!rel.startsWith('..') && !path.win32.isAbsolute(rel)) return 'inside';
  return null;
}

/** Whether `a` and `b` are the same folder, or one holds the other. */
export const touches = (a, b) => relation(a, b) !== null || relation(b, a) !== null;

/**
 * @param {Record<string, string>} chosen movies, series, downloads as typed
 * @param {Record<string, {exists: boolean, isDir: boolean, disk: null | {root: string, fs: string, free: number, network: boolean}, subfolders: number}>} facts
 */
export function checkFolders(chosen, facts) {
  const problems = [];
  const add = (role, level, text) => problems.push({ role, level, text });
  const paths = {};
  for (const role of ROLE_IDS) {
    const clean = cleanPath(chosen?.[role]);
    if (!clean) add(role, 'error', 'Elegí una carpeta con su disco, por ejemplo D:\\Media.');
    else paths[role] = clean;
  }
  const roles = Object.keys(paths);
  for (const a of roles) {
    for (const b of roles) {
      if (a === b) continue;
      const rel = relation(paths[a], paths[b]);
      if (rel === 'same' && a < b) add(a, 'error', `${ROLES[a]} y ${ROLES[b]} no pueden ser la misma carpeta.`);
      if (rel === 'inside') {
        add(a, 'error', a === 'downloads' || b === 'downloads' ? 'Las descargas tienen que estar en una carpeta aparte, fuera de películas y series.' : `${ROLES[a]} no puede estar dentro de ${ROLES[b]}: cada una necesita su propia carpeta.`);
      }
    }
  }
  for (const role of roles) {
    if (SYSTEM_DIRS.some((re) => re.test(paths[role]))) add(role, 'error', 'Esa carpeta es del sistema o de los programas de Windows: elegí otra, por ejemplo D:\\Media.');
    const fact = facts?.[paths[role]];
    if (!fact || !fact.disk) {
      add(role, 'error', 'No encuentro ese disco en esta PC.');
      continue;
    }
    if (fact.exists && !fact.isDir) add(role, 'error', 'Esa ruta es un archivo, no una carpeta.');
    if (!fact.exists) add(role, 'info', 'Todavía no existe: se crea al instalar.');
    if (paths[role] === fact.disk.root) add(role, 'warn', 'Es la raíz del disco. Conviene una carpeta adentro, por ejemplo Media.');
    if (fact.disk.network) add(role, 'warn', 'Es un disco de red: los programas corren como servicios y pueden no verlo.');
    if (/^[A-Za-z]:\\Users\\[^\\]+(\\|$)/i.test(paths[role])) add(role, 'warn', 'Está dentro de una carpeta de usuario (C:\\Users\\…). Radarr, Sonarr y Bazarr corren como servicios de Windows, con otra cuenta, y pueden no verla. Conviene otra, por ejemplo D:\\Media.');
    if (role !== 'downloads' && fact.subfolders > 0) add(role, 'info', `Ya tiene ${fact.subfolders} carpeta${fact.subfolders === 1 ? '' : 's'}. No se tocan.`);
    if (role === 'downloads' && fact.disk.free < LOW_SPACE) add(role, 'warn', `Quedan ${(fact.disk.free / GB).toFixed(0)} GB libres en ${fact.disk.root}: una película en 4K puede pasar los 20 GB.`);
  }
  const down = facts?.[paths.downloads]?.disk;
  if (down) {
    for (const role of ['movies', 'series']) {
      const lib = facts?.[paths[role]]?.disk;
      if (lib && (lib.root !== down.root || NO_HARDLINKS.has(String(lib.fs).toLowerCase()))) add(role, 'info', 'Está en otro disco o en uno sin enlaces: al terminar cada descarga se copia y después se borra de Descargas.');
    }
  }
  return { ok: !problems.some((p) => p.level === 'error'), paths, problems };
}
