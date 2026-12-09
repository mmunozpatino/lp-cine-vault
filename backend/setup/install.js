// `install`: the whole first setup in one run, and safe to cut and run again (it continues where it stopped):
//   download  the official installers, pinned in recipes.js (3 attempts each, hash checked), into a work folder;
//   install   ONE elevated script (one Windows permission): the installers, the services, the firewall;
//   connect   the accounts, then the connections between the programs (accounts.js, connect.js);
//   quality   the quality profiles and size caps (quality.js);
//   check     everything answers, listens where it should and the rules are in place.
// `installedByUs` is saved BEFORE installing (only the programs that were not there): it is what uninstall may remove.
// What was already installed keeps its password and settings; if that leaves something unconnected, `notes` says so.
// Never moves, renames or deletes anything in the chosen folders: it only creates the ones that are missing.
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { accessCheckScript, accessNotes, accessRequest, parseAccess, planGrants } from './access.js';
import { CARE_SERVICE_IDS, JELLYFIN_RULE, APP_RULE, USER_SID, installScript, remoteAddresses, runAsAdmin } from './elevated.js';
import { applyAccounts, configureQbit, PASSWORD_RULE, USER_RULE, validPassword, validUser } from './accounts.js';
import { applyConnect } from './connect.js';
import { downloadRecipe } from './download.js';
import { ROLES, ROLE_IDS, checkFolders, cleanPath } from './folders.js';
import { arrHealth } from './health.js';
import { inspectData, scan } from './inspect.js';
import { APP_PORT, changedPorts, portOf } from './ports.js';
import { INSTALL_DIRS, PROGRAMS, REQUIRED_IDS, programById, wantedIds } from './programs.js';
import { applyQuality } from './quality.js';
import { RECIPES } from './recipes.js';
import { CREDENTIAL_IDS, generateCredentials, readPrograms, readSetup, updateSetup, writePrograms } from './state.js';
import { saveTelegram } from './telegram.js';
import { SetupError, redact, registerSecret } from './util.js';
import { CATEGORIES, qbitIniPath } from './qbit.js';
import { servarr } from './apps.js';

export const DOWNLOAD_SUBFOLDERS = [CATEGORIES.radarr, CATEGORIES.sonarr, 'incompletas'];
const STEP_TEXT = {
  download: 'Bajar los programas',
  install: 'Instalarlos',
  connect: 'Conectarlos entre sí',
  quality: 'Crear los perfiles de calidad',
  check: 'Comprobar que todo ande',
};
const nameOf = (id) => programById(id)?.name ?? id;
const list = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} y ${names.at(-1)}` : names[0] ?? '');

/** Checks the request: exact shapes only. Returns the clean values. */
export function parseInstallRequest(input) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (body.acceptLicenses !== true) throw new SetupError('licenses', 'Faltan las licencias', 'Para instalar hay que aceptar las licencias de los programas.');
  if (!validUser(body.user)) throw new SetupError('bad-input', 'Revisá el usuario', USER_RULE);
  if (!validPassword(body.password)) throw new SetupError('bad-input', 'Revisá la contraseña', PASSWORD_RULE);
  const folders = {};
  for (const role of ROLE_IDS) {
    folders[role] = cleanPath(body.folders?.[role]);
    if (!folders[role]) throw new SetupError('bad-folders', 'Revisá las carpetas', `${ROLES[role]}: elegí una carpeta con su disco, por ejemplo D:\\Media.`);
  }
  const telegram = body.telegram && typeof body.telegram === 'object' && typeof body.telegram.token === 'string' && body.telegram.token.trim()
    ? { token: body.telegram.token.trim(), ...(typeof body.telegram.tmdbKey === 'string' && body.telegram.tmdbKey.trim() ? { tmdbKey: body.telegram.tmdbKey.trim() } : typeof body.tmdbKey === 'string' && body.tmdbKey.trim() ? { tmdbKey: body.tmdbKey.trim() } : {}) }
    : null;
  return { folders, user: body.user, password: body.password, telegram, tailscale: body.tailscale === true };
}

/** The facts checkFolders needs, for each path. */
export async function folderFacts(d, paths) {
  const disks = await d.platform.disks();
  const facts = {};
  for (const folder of paths) {
    const fact = { exists: false, isDir: false, disk: diskOf(folder, disks), subfolders: 0 };
    try {
      const info = await (d.stat ?? stat)(folder);
      fact.exists = true;
      fact.isDir = info.isDirectory();
      if (fact.isDir) fact.subfolders = (await (d.readdir ?? readdir)(folder, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$')).length;
    } catch {
      // Missing: it is created on install.
    }
    facts[folder] = fact;
  }
  return facts;
}

const diskOf = (folder, disks) => disks.find((x) => x.root === `${path.win32.parse(folder).root.toUpperCase()}`) ?? null;

async function isDirectory(d, folder) {
  try {
    return (await (d.stat ?? stat)(folder)).isDirectory();
  } catch {
    return false;
  }
}

/** Creates the folders that are missing (empty). Returns the ones made now. Nothing that exists is touched. */
async function makeFolders(d, folders) {
  const made = [];
  const wanted = [folders.movies, folders.series, folders.downloads, ...DOWNLOAD_SUBFOLDERS.map((sub) => path.win32.join(folders.downloads, sub))];
  for (const folder of wanted) {
    if (await isDirectory(d, folder)) continue;
    await d.mkdir(folder, { recursive: true });
    made.push(folder);
  }
  return made;
}

/** The services among `ids` that are not Automatic and Running yet. A Jellyfin without its service is a tray app: left as it is. */
async function servicesToFix(d, ids, fresh) {
  const withService = ids.filter((id) => programById(id)?.service);
  const status = await d.platform.services(withService.map((id) => programById(id).service)).catch(() => ({}));
  return withService.filter((id) => {
    if (fresh.includes(id)) return true;
    const s = status[programById(id).service];
    if (!s && id === 'jellyfin') return false;
    return !(s && s.start === 'Automatic' && s.status === 'Running');
  });
}

async function firewallOk(d, expected) {
  const rules = await d.platform.firewallRules(expected.map((e) => e.name)).catch(() => null);
  if (!rules) return false;
  return expected.every((e) => {
    const rule = rules.find((r) => r.name === e.name);
    return rule && rule.port.includes(String(e.port)) && rule.remote.length === e.remote.length && e.remote.every((a) => rule.remote.includes(a));
  });
}

/** Generates (once) the credentials of the programs this engine installed and keeps them in programs.json before using them. */
async function ensureCredentials(d, ours) {
  const have = await readPrograms(d.dataDir);
  let changed = false;
  for (const id of CREDENTIAL_IDS.filter((i) => ours.includes(i))) {
    if (!have[id]) {
      have[id] = generateCredentials();
      changed = true;
    }
  }
  if (changed) await writePrograms(d.dataDir, have, { lock: await d.lockFile?.() });
  for (const c of Object.values(have)) registerSecret(c.password);
  return have;
}

async function waitForPorts(d, ids, ports) {
  const down = [];
  await Promise.all(ids.map(async (id) => {
    const p = programById(id);
    const until = d.now() + (d.waitMs ?? p.waitMs ?? 90_000);
    for (;;) {
      if (await d.platform.portOpen(portOf(id, ports))) return;
      if (d.now() >= until) {
        down.push(id);
        return;
      }
      await d.sleep(2000);
    }
  }));
  return down;
}

export async function runInstall(input, d) {
  const request = parseInstallRequest(input);
  registerSecret(request.password);
  registerSecret(request.telegram?.token);
  registerSecret(request.telegram?.tmdbKey);
  const { folders, user, password, telegram, tailscale } = request;
  const emit = d.emit;
  const say = (id, status, text, percent = null) => emit.step(id, status, text, percent);
  const fail = (code, title, text, step, detail = '') => new SetupError(code, title, text, { step, detail });
  const wanted = wantedIds({ tailscale });
  const notes = [];

  // ---- Look at the PC and the folders before changing anything ----
  const setup = await readSetup(d.dataDir);
  const found = await scan({ platform: d.platform, read: d.readFile, appData: d.appData, setup, wanted, systemDrive: d.systemDrive });
  if (found.conflicts.length) throw fail('blocked', 'Hay algo que lo impide', found.conflicts.map((c) => c.text).join(' '), 'download');
  const facts = await folderFacts(d, Object.values(folders));
  const checked = checkFolders(folders, facts);
  if (!checked.ok) throw fail('bad-folders', 'Revisá las carpetas', checked.problems.filter((p) => p.level === 'error').map((p) => `${ROLES[p.role]}: ${p.text}`).join(' '), 'download');

  const toInstall = wanted.filter((id) => !found.installed.includes(id));
  const previousOurs = setup?.installedByUs ?? [];
  const ours = [...new Set([...previousOurs, ...toInstall])];
  const ports = found.ports;

  // ---- Folders (only the missing ones), and what is about to happen, saved before doing it ----
  const made = await makeFolders(d, folders);
  const createdFolders = [...new Set([...(setup?.createdFolders ?? []), ...made])];
  await updateSetup(d.dataDir, {
    state: 'started',
    mode: 'install',
    installedByUs: ours,
    folders,
    ports: changedPorts(ports),
    createdFolders,
  }, { now: d.clock, appVersion: d.appVersion });

  // ---- 1. Download ----
  const work = d.workDir;
  say('download', 'running', STEP_TEXT.download, 0);
  await d.mkdir(work, { recursive: true });
  await d.lockWorkDir?.(work);
  const total = toInstall.reduce((sum, id) => sum + RECIPES[id].size, 0);
  let finished = 0;
  let lastPercent = -1;
  for (const [i, id] of toInstall.entries()) {
    const recipe = RECIPES[id];
    const file = path.win32.join(work, recipe.file);
    const report = (bytes) => {
      const percent = total ? Math.min(99, Math.floor(((finished + Math.min(bytes, recipe.size)) / total) * 100)) : 100;
      if (percent !== lastPercent) {
        lastPercent = percent;
        say('download', 'running', `Bajando ${nameOf(id)} (${i + 1} de ${toInstall.length})`, percent);
      }
    };
    try {
      await downloadRecipe({ recipe, file, fetchImpl: d.fetchImpl, onBytes: report, sleep: d.sleep, hasher: d.hasher });
    } catch (err) {
      throw fail('download-failed', `No se pudo bajar ${nameOf(id)}`, `No pude bajar ${nameOf(id)} (${err.message}). Revisá tu conexión a internet y volvé a intentar: sigue desde donde quedó.`, 'download', `${id} ${recipe.version}: ${err.message}`);
    }
    finished += recipe.size;
  }
  say('download', 'done', STEP_TEXT.download, 100);

  // ---- 2. Install: one elevated script ----
  say('install', 'running', STEP_TEXT.install, 0);
  const fresh = toInstall;
  const toFix = await servicesToFix(d, wanted.filter((id) => found.installed.includes(id) || toInstall.includes(id)), fresh);
  const firewall = {
    app: APP_PORT,
    jellyfin: ours.includes('jellyfin') && wanted.includes('jellyfin') ? portOf('jellyfin', ports) : false,
    tailscale,
  };
  const expectedRules = [{ name: APP_RULE, port: firewall.app, remote: remoteAddresses(tailscale) }, ...(firewall.jellyfin ? [{ name: JELLYFIN_RULE, port: firewall.jellyfin, remote: remoteAddresses(tailscale) }] : [])];
  const needAdmin = toInstall.length > 0 || toFix.length > 0 || !(await firewallOk(d, expectedRules));
  if (needAdmin) {
    // The user's SID is read now, before Windows asks for permission: afterwards the script runs as the administrator, who may be someone else.
    const userSid = await Promise.resolve().then(() => d.platform.currentSid?.()).catch(() => null);
    const careServices = ours.filter((id) => CARE_SERVICE_IDS.includes(id) && wanted.includes(id));
    const plan = {
      steps: toInstall.map((id) => ({ id, file: path.win32.join(work, RECIPES[id].file), sha256: RECIPES[id].sha256, kind: RECIPES[id].kind, args: RECIPES[id].args, zip: Boolean(RECIPES[id].zip) })),
      services: toFix,
      narrow: toInstall.map((id) => INSTALL_DIRS[id]).filter(Boolean),
      dropRules: toInstall.includes('bazarr') ? ['Bazarr'] : [],
      grants: planGrants({ available: wanted, folders, created: createdFolders }),
      firewall,
      care: { sid: userSid, services: careServices },
    };
    await d.rm(path.win32.join(work, 'progress.jsonl'), { force: true });
    emit.admin();
    let seen = 0;
    const done = new Set();
    const onEvents = (events) => {
      for (const e of events.slice(seen)) {
        if (e.step === '_' || String(e.step).includes(':')) continue;
        if (e.status === 'running') say('install', 'running', `Instalando ${nameOf(e.step)} (${done.size + 1} de ${toInstall.length})`, Math.round((done.size / Math.max(1, toInstall.length)) * 100));
        if (e.status === 'installed' || e.status === 'failed') done.add(e.step);
      }
      seen = events.length;
    };
    const { code, events, denied } = await runAsAdmin({ spawn: d.platform.spawn, work, name: 'instalar.ps1', text: installScript(plan), pollMs: d.pollMs, onEvents, write: d.writeFile, read: d.readFile });
    if (denied) throw fail('admin-denied', 'Falta el permiso de Windows', 'Para instalar hace falta el permiso de administrador de Windows. Apretá Reintentar y, cuando aparezca el aviso, aceptalo.', 'install');
    if (!events.some((e) => e.step === '_' && e.status === 'started')) throw fail('install-not-started', 'No arrancó la instalación', `No pude arrancar el paso con permiso de administrador (código ${code}). Volvé a intentar.`, 'install', `código de salida ${code}`);
    const failed = events.filter((e) => e.status === 'failed' && !String(e.step).includes(':') && e.step !== '_');
    const svcFailed = events.filter((e) => e.status === 'start-failed');
    const grantFailed = events.filter((e) => String(e.step).startsWith('grant:') && e.status === 'failed');
    if (failed.length || svcFailed.length) {
      const names = [...new Set([...failed.map((e) => e.step), ...svcFailed.map((e) => e.step.slice(4))])].map(nameOf);
      throw fail('install-failed', `No se pudo instalar ${list(names)}`, `No pude dejar andando ${list(names)}. Volvé a intentar: sigue desde donde quedó, sin volver a bajar lo que ya está.`, 'install', [...failed, ...svcFailed].map((e) => `${e.step}: ${e.text}`).join(' | '));
    }
    if (careServices.length && !(typeof userSid === 'string' && USER_SID.test(userSid))) notes.push('No pude saber qué usuario de Windows sos, así que la app no va a poder prender sola Radarr, Sonarr, Prowlarr y Bazarr si se caen. Todo lo demás anda igual.');
    for (const e of events.filter((x) => String(x.step).startsWith('care:') && x.status === 'failed')) notes.push(`No pude dejar que la app prenda y frene ${nameOf(e.step.slice(5))} sola si se cae (${e.text}). Todo lo demás anda igual.`);
    for (const e of grantFailed) notes.push(`No pude darle permiso a ${nameOf(e.step.slice(6))} sobre sus carpetas (${e.text}). Si no ve las descargas, dale permiso de Modificar a su cuenta en las carpetas elegidas.`);
    if (events.some((e) => e.step === '_' && (e.status === 'firewall-failed' || e.status === 'narrow-failed'))) notes.push('No pude ajustar todas las reglas del firewall de Windows. Revisá que la app y Jellyfin solo respondan en tu red local.');
    if (events.some((e) => e.step === 'svc:jellyfin' && e.status === 'tray')) notes.push('Jellyfin quedó como app de bandeja y no como servicio de Windows: arranca con la PC solo si figura prendida en Configuración → Aplicaciones → Inicio.');
  }
  const versions = await d.platform.programVersions(PROGRAMS);
  const missing = wanted.filter((id) => versions[id] == null);
  if (missing.length) throw fail('install-failed', `No quedó instalado ${list(missing.map(nameOf))}`, `Terminó la instalación pero no encuentro ${list(missing.map(nameOf))} en la PC. Volvé a intentar.`, 'install', `faltan: ${missing.join(', ')}`);
  say('install', 'done', STEP_TEXT.install, 100);
  const available = wanted.filter((id) => versions[id] != null);

  // ---- Accounts: generated for what is ours (saved before they are used), qBittorrent opened with its own file ----
  const generated = await ensureCredentials(d, ours.filter((id) => available.includes(id)));
  const ctx = {
    fetchImpl: d.fetchImpl, read: d.readFile, writeFile: d.writeFile, mkdir: d.mkdir, appData: d.appData, ports, folders, available,
    isRunning: (image) => d.platform.processRunning(image), sleep: d.sleep, admin: { username: user, password },
    qbitCreds: ours.includes('qbittorrent') ? generated.qbittorrent ?? null : null,
    readKey: async () => String(await d.readFile(path.join(d.dataDir, 'jellyfin.key'), 'utf8').catch(() => '')).trim() || null,
  };
  if (available.includes('qbittorrent') && ours.includes('qbittorrent')) {
    let q = await configureQbit({ creds: generated.qbittorrent, ctx, ours: true });
    if (!q.ok && (await d.platform.processRunning('qbittorrent.exe'))) {
      // Its file is only written with it closed: it is asked to exit (never forced) and waited for.
      await d.platform.closeProcess('qbittorrent.exe').catch(() => {});
      for (let i = 0; i < 10 && (await d.platform.processRunning('qbittorrent.exe')); i++) await d.sleep(1000);
      q = await configureQbit({ creds: generated.qbittorrent, ctx, ours: true });
    }
    if (!q.ok) throw fail('qbittorrent-open', 'qBittorrent está abierto', q.text, 'install', q.text);
    // Starts with this user's sign-in (the way its own option does it) and now, so the next steps find it.
    await d.platform.setRunValue('qBittorrent', `"${programById('qbittorrent').exe}"`).catch(() => notes.push('No pude dejar qBittorrent arrancando con tu sesión: abrilo a mano después de reiniciar.'));
    if (!(await d.platform.processRunning('qbittorrent.exe'))) d.platform.launch(programById('qbittorrent').exe);
  }
  const notAnswering = await waitForPorts(d, available.filter((id) => programById(id).web), ports);
  if (notAnswering.length) throw fail('not-answering', `${list(notAnswering.map(nameOf))} no responde`, `${list(notAnswering.map(nameOf))} no respondió a tiempo. Esperá un momento y volvé a intentar: sigue desde donde quedó.`, 'install', `sin respuesta: ${notAnswering.join(', ')}`);

  // ---- 3. Connect ----
  say('connect', 'running', STEP_TEXT.connect, 0);
  const results = await applyAccounts({ available, ours, generated, admin: ctx.admin }, ctx);
  const connected = await applyConnect(ctx);
  results.push(...connected.results);
  if (connected.jellyfinKey) await d.writeKey(path.join(d.dataDir, 'jellyfin.key'), connected.jellyfinKey);
  if (connected.qbitApiKey && generated.qbittorrent) {
    generated.qbittorrent = { ...generated.qbittorrent, apiKey: connected.qbitApiKey };
    registerSecret(connected.qbitApiKey);
    await writePrograms(d.dataDir, generated, { lock: await d.lockFile?.() });
  }
  // A program that was already there and cannot be reached is a note, not a stop: it was never ours to change.
  const hard = results.filter((r) => r.status === 'failed' && ours.includes(r.id));
  for (const r of results.filter((x) => x.status === 'failed' && !ours.includes(x.id))) notes.push(r.text);
  for (const r of results.filter((x) => x.status === 'kept')) notes.push(r.text);
  if (hard.length) throw fail('connect-failed', 'No pude conectar todo', hard.map((r) => r.text).join(' '), 'connect', hard.map((r) => r.text).join(' | '));
  say('connect', 'done', STEP_TEXT.connect, 100);

  // ---- 4. Quality ----
  say('quality', 'running', STEP_TEXT.quality, 0);
  const quality = await applyQuality({ available, ours }, ctx);
  const qFailed = quality.filter((r) => r.status === 'failed' && ours.includes(r.id));
  for (const r of quality.filter((x) => x.status === 'failed' && !ours.includes(x.id))) notes.push(r.text);
  if (qFailed.length) throw fail('quality-failed', 'No pude crear los perfiles', qFailed.map((r) => r.text).join(' '), 'quality', qFailed.map((r) => r.text).join(' | '));
  say('quality', 'done', STEP_TEXT.quality, 100);

  // ---- 5. Check ----
  say('check', 'running', STEP_TEXT.check, 0);
  const down = await waitForPorts({ ...d, waitMs: 10_000 }, available.filter((id) => programById(id).web), ports);
  if (down.length) throw fail('check-failed', 'Algo no responde', `${list(down.map(nameOf))} no responde. Volvé a intentar.`, 'check', `sin respuesta: ${down.join(', ')}`);
  for (const id of ['radarr', 'sonarr'].filter((i) => available.includes(i))) {
    try {
      await (await servarr(id, ctx))('GET', '/system/status');
    } catch (err) {
      throw fail('check-failed', `${nameOf(id)} no me dejó entrar`, `${nameOf(id)}: ${err.message}.`, 'check', err.message);
    }
  }
  // Listening on this PC only (the programs this engine installed).
  const local = ours.filter((id) => ['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent'].includes(id) && available.includes(id));
  const listeners = await d.platform.listeners(local.map((id) => portOf(id, ports))).catch(() => []);
  for (const id of local) {
    const open = listeners.filter((l) => Number(l.port) === portOf(id, ports) && !['127.0.0.1', '::1'].includes(l.address));
    if (open.length) notes.push(`${nameOf(id)} sigue escuchando también en la red (${open[0].address}). La app lo usa desde esta PC: si no lo necesitás desde otros equipos, cerralo en su configuración.`);
  }
  const rules = await d.platform.firewallRules(expectedRules.map((e) => e.name)).catch(() => null);
  if (rules && !(await firewallOk(d, expectedRules))) notes.push('Alguna regla del firewall de la app o de Jellyfin no quedó como se esperaba. Se arregla volviendo a correr el instalador.');
  const request2 = accessRequest(available, folders);
  if (request2.length && d.platform.runScript) {
    const report = parseAccess(await d.platform.runScript(accessCheckScript(request2)).catch(() => ''), request2);
    notes.push(...accessNotes(report));
  }
  for (const id of ['radarr', 'sonarr'].filter((i) => available.includes(i))) {
    try {
      for (const h of await arrHealth(id, ctx)) notes.push(`${nameOf(id)} avisa: ${h.text}`);
    } catch {
      // Not important enough to stop for.
    }
  }
  notes.push('Falta un último paso tuyo: agregar tus fuentes en la pantalla Fuentes de la app. Este instalador no agrega ninguna.');
  if (tailscale && ours.includes('tailscale')) notes.push('Para llegar desde el celular fuera de casa, abrí Tailscale e iniciá sesión con tu cuenta.');
  say('check', 'done', STEP_TEXT.check, 100);

  // ---- Telegram (optional) ----
  let botOn = false;
  if (telegram) {
    const t = await saveTelegram(telegram, { dataDir: d.dataDir, fetchImpl: d.fetchImpl, makeBot: d.makeBot });
    botOn = t.saved;
    if (t.note) notes.push(t.note);
  }

  // ---- The app's administrator and its choice of programs, last: they mean "this PC is set up" ----
  const auth = d.makeAuth(path.join(d.dataDir, 'auth.json'));
  const set = auth.setPassword({ user, password });
  if (set[0] !== 200) throw fail('auth-failed', 'No pude crear el administrador de la app', set[1]?.error ?? 'No pude guardar el usuario.', 'check');
  const servers = Object.fromEntries(['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent', 'jellyfin', 'seerr', 'bot', 'tailscale'].map((id) => [id, id === 'seerr' ? false : id === 'bot' ? botOn : id === 'tailscale' ? tailscale : true]));
  const saved = d.makeFeatures(path.join(d.dataDir, 'features.json')).save({ servers, functions: {} });
  if (saved[0] !== 200) throw fail('features-failed', 'No pude guardar la elección de programas', saved[1]?.error ?? '', 'check');
  await updateSetup(d.dataDir, { state: 'done', finishedAt: d.clock().toISOString() }, { now: d.clock, appVersion: d.appVersion });
  await d.rm(work, { recursive: true, force: true }).catch(() => {});

  return { jellyfinUser: user, jellyfinUrl: `http://${d.lanAddress() ?? 'localhost'}:${portOf('jellyfin', ports)}`, notes: [...new Set(notes.map((n) => redact(n)))] };
}

export { REQUIRED_IDS, inspectData };
export const hostLanAddress = (interfaces = os.networkInterfaces()) => {
  for (const addrs of Object.values(interfaces)) {
    for (const a of addrs ?? []) if ((a.family === 'IPv4' || a.family === 4) && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) return a.address;
  }
  return null;
};
export { qbitIniPath };
