// Removes programs this engine installed. HARD RULES, checked here and again by the tests:
//   - Only programs in setup.json's `installedByUs` can be removed, whatever the request says: one that was already on the PC is
//     refused. Tailscale is only offered if this engine installed it.
//   - Movies, series and downloads are NEVER touched: if anything to delete is, holds or is inside one of those folders, or is a
//     whole disk, nothing runs (uninstallBlockers). Junctions and links are removed as links, never followed.
//   - Each program is removed with its own official uninstaller, silently (MSI /qn, Inno /VERYSILENT, NSIS /S), then checked.
//   - `wipeSettings` also deletes the settings and data of those programs, our firewall rules and <datos>. Without it they stay.
// The elevated script gets literal paths only. Its functions have long names: a short one like "Uninstall" could run the
// Uninstall.exe of another program in the PATH.
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { APP_RULE, JELLYFIN_RULE, runAsAdmin } from './elevated.js';
import { ROLE_IDS, ROLES, relation } from './folders.js';
import { PROGRAMS, STARTUP_SHORTCUTS, programById } from './programs.js';
import { readSetup, updateSetup } from './state.js';
import { SetupError, ps, psList } from './util.js';

/** What each program leaves on the PC (literal paths). `entry`: its name in Windows' list of installed programs. */
export function targets({ appData, localAppData }) {
  return {
    jellyfin: { entry: 'Jellyfin Server*', services: ['JellyfinServer'], stopUnder: ['C:\\Program Files\\Jellyfin'], remove: ['C:\\Program Files\\Jellyfin'], data: ['C:\\ProgramData\\Jellyfin'], rules: [JELLYFIN_RULE] },
    radarr: { entry: 'Radarr*', services: ['Radarr'], stopUnder: ['C:\\ProgramData\\Radarr'], remove: ['C:\\ProgramData\\Radarr\\bin'], data: ['C:\\ProgramData\\Radarr'], startup: [STARTUP_SHORTCUTS.radarr], rules: [] },
    sonarr: { entry: 'Sonarr*', services: ['Sonarr'], stopUnder: ['C:\\ProgramData\\Sonarr'], remove: ['C:\\ProgramData\\Sonarr\\bin'], data: ['C:\\ProgramData\\Sonarr'], startup: [STARTUP_SHORTCUTS.sonarr], rules: [] },
    prowlarr: { entry: 'Prowlarr*', services: ['Prowlarr'], stopUnder: ['C:\\ProgramData\\Prowlarr'], remove: ['C:\\ProgramData\\Prowlarr\\bin'], data: ['C:\\ProgramData\\Prowlarr'], startup: [STARTUP_SHORTCUTS.prowlarr], rules: [] },
    bazarr: { entry: 'Bazarr*', services: ['Bazarr'], stopUnder: ['C:\\Bazarr'], remove: ['C:\\Bazarr'], data: ['C:\\ProgramData\\Bazarr'], startup: [STARTUP_SHORTCUTS.bazarr], rules: [] },
    qbittorrent: {
      entry: 'qBittorrent*',
      stopUnder: ['C:\\Program Files\\qBittorrent'],
      remove: ['C:\\Program Files\\qBittorrent'],
      data: [path.win32.join(appData, 'qBittorrent'), path.win32.join(localAppData, 'qBittorrent')],
      rules: [],
    },
    tailscale: { entry: 'Tailscale*', services: ['Tailscale'], stopUnder: ['C:\\Program Files\\Tailscale'], remove: ['C:\\Program Files\\Tailscale'], data: ['C:\\ProgramData\\Tailscale'], rules: [] },
  };
}

/** Every path the plan would delete (the user-level data included), to check against the folders of the library. */
export function pathsToDelete(ids, { wipeSettings, dataDir }, t) {
  const out = [];
  for (const id of ids) out.push(...t[id].remove, ...(wipeSettings ? t[id].data : []));
  if (wipeSettings && dataDir) out.push(dataDir);
  return out;
}

const lower = (p) => p.toLowerCase();

/** Problems that stop the uninstall before anything runs. Windows paths are compared ignoring case. */
export function uninstallBlockers(paths, folders) {
  const problems = [];
  for (const p of paths) {
    if (/^[A-Za-z]:\\?$/.test(p)) problems.push(`No se borra un disco entero (${p}).`);
    for (const role of ROLE_IDS) {
      const kept = folders?.[role];
      if (!kept) continue;
      // Either way round: deleting a folder that holds them, or one inside them.
      if (relation(lower(kept), lower(p)) || relation(lower(p), lower(kept))) problems.push(`${p} toca la carpeta de ${ROLES[role].toLowerCase()} (${kept}): no se borra.`);
    }
  }
  return [...new Set(problems)];
}

/** Only exact, known values pass. */
export function parseUninstallRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { programs, wipeSettings, confirm } = body;
  if (confirm !== true || typeof wipeSettings !== 'boolean' || !Array.isArray(programs)) return null;
  const valid = new Set(PROGRAMS.map((p) => p.id));
  if (programs.some((id) => typeof id !== 'string' || !valid.has(id))) return null;
  return { programs: [...new Set(programs)], wipeSettings };
}

// Finds a program's UninstallString in Windows' list of installed programs, reading each entry on its own (one malformed value
// of any other program makes a bulk Get-ItemProperty throw).
const FIND_ENTRY = [
  "$uninstallRoots = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'",
  'function Find-ServerUninstallEntry($pattern) {',
  '  foreach ($root in $uninstallRoots) {',
  '    foreach ($key in @(Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue)) {',
  "      try { $name = [string]$key.GetValue('DisplayName'); $u = [string]$key.GetValue('UninstallString') } catch { continue }",
  '      if ($name -like $pattern -and $u) { return $u }',
  '    }',
  '  }',
  '}',
];

function stepLines(t, wipeSettings) {
  const lines = [];
  for (const name of t.services ?? []) lines.push(`Get-Service -Name ${ps(name)} -ErrorAction SilentlyContinue | Where-Object { $_.Status -ne 'Stopped' } | Stop-Service -Force -ErrorAction SilentlyContinue`);
  if (t.stopUnder?.length) lines.push(`Stop-ServerProgramsUnder ${psList(t.stopUnder)}`);
  if (t.entry) lines.push(`Invoke-ServerUninstaller ${ps(t.entry)}`);
  for (const name of t.services ?? []) lines.push(`if (Get-Service -Name ${ps(name)} -ErrorAction SilentlyContinue) { & sc.exe delete ${ps(name)} | Out-Null }`);
  for (const lnk of t.startup ?? []) lines.push(`foreach ($d in @([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('CommonStartup'))) { Remove-Item -LiteralPath (Join-Path $d ${ps(lnk)}) -ErrorAction SilentlyContinue }`);
  for (const rule of t.rules ?? []) lines.push(`Get-NetFirewallRule -DisplayName ${ps(rule)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue`);
  if (t.stopUnder?.length) lines.push(`Remove-ServerRulesUnder ${psList(t.stopUnder)}`);
  for (const dir of t.remove) lines.push(`Remove-ServerTree ${ps(dir)}`);
  if (wipeSettings) for (const dir of t.data.filter((x) => !/qBittorrent$/i.test(x))) lines.push(`Remove-ServerTree ${ps(dir)}`);
  return lines;
}

/**
 * The script with administrator rights. Its only inputs are the fixed paths of `targets()` (already checked by
 * uninstallBlockers). qBittorrent's per-user data is not here: the engine deletes it as the user.
 */
export function uninstallScript({ ids, wipeSettings }, t) {
  const lines = [
    'param([Parameter(Mandatory)][string]$Work)',
    "$ErrorActionPreference = 'Stop'",
    "$log = Join-Path $Work 'progress.jsonl'",
    'function Say($step, $status, $text) { [IO.File]::AppendAllText($log, ((@{ step = $step; status = $status; text = [string]$text } | ConvertTo-Json -Compress) + "`n")) }',
    ...FIND_ENTRY,
    'function Stop-ServerProgramsUnder($dirs) { Get-CimInstance Win32_Process | Where-Object { $p = $_.ExecutablePath; $p -and ($dirs | Where-Object { $p -like ($_ + \'\\*\') }) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }',
    'function Remove-ServerRulesUnder($dirs) { Get-NetFirewallApplicationFilter | Where-Object { $p = $_.Program; $dirs | Where-Object { $p -like ($_ + \'\\*\') } } | Get-NetFirewallRule -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue }',
    // The program's own uninstaller, silent: MSI, Inno Setup (unins000.exe) or NSIS (/S).
    'function Invoke-ServerUninstaller($pattern) {',
    '  $u = Find-ServerUninstallEntry $pattern',
    '  if (-not $u) { return }',
    "  if ($u -match '(?i)msiexec.*(\\{[0-9A-F-]+\\})') { $p = Start-Process msiexec.exe -ArgumentList '/x', $Matches[1], '/qn', '/norestart' -Wait -PassThru; if ($p.ExitCode -notin 0, 1605, 3010) { throw \"El desinstalador terminó con el código $($p.ExitCode)\" }; return }",
    "  if ($u -match '^\\s*\"([^\"]+)\"') { $exe = $Matches[1] } else { $exe = ($u -split '\\s+/')[0].Trim() }",
    "  $flags = if ($exe -match '(?i)unins\\d+\\.exe$') { @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART') } else { @('/S') }",
    '  $p = Start-Process -FilePath $exe -ArgumentList $flags -Wait -PassThru',
    '  if ($p.ExitCode -ne 0) { throw "El desinstalador terminó con el código $($p.ExitCode)" }',
    // NSIS uninstallers copy themselves to a temporary folder and return at once: wait for the real one.
    '  for ($i = 0; $i -lt 120 -and (Test-Path -LiteralPath $exe); $i++) { Start-Sleep -Seconds 1 }',
    '}',
    // Deletes a folder or file by hand. A link or junction is removed as a link and NEVER followed: what it points to stays.
    'function Remove-ServerTree($target) {',
    '  $item = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue',
    '  if (-not $item) { return }',
    '  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { if ($item.PSIsContainer) { [IO.Directory]::Delete($target) } else { [IO.File]::Delete($target) }; return }',
    '  if (-not $item.PSIsContainer) { Remove-Item -LiteralPath $target -Force -ErrorAction Stop; return }',
    '  foreach ($child in Get-ChildItem -LiteralPath $target -Force) { Remove-ServerTree $child.FullName }',
    '  [IO.Directory]::Delete($target)',
    '}',
    "Say '_' 'started' ''",
  ];
  for (const id of ids) lines.push('try {', `  Say ${ps(id)} 'running' ''`, ...stepLines(t[id], wipeSettings).map((l) => `  ${l}`), `  Say ${ps(id)} 'removed' ''`, `} catch { Say ${ps(id)} 'failed' $_.Exception.Message }`);
  if (wipeSettings) lines.push(`try { Get-NetFirewallRule -DisplayName ${ps(APP_RULE)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue } catch {}`);
  lines.push("Say '_' 'finished' ''");
  return `${lines.join('\r\n')}\r\n`;
}

/** Removes a folder as this user, one entry at a time: a link or junction is removed as a link, never followed. */
export async function removeTree(target, ops = { lstat, readdir, rmdir, unlink }) {
  let info;
  try {
    info = await ops.lstat(target);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) {
    try {
      await ops.unlink(target);
    } catch {
      await ops.rmdir(target);
    }
    return;
  }
  if (!info.isDirectory()) {
    await ops.unlink(target);
    return;
  }
  for (const name of await ops.readdir(target)) await removeTree(path.join(target, name), ops);
  await ops.rmdir(target);
}

/** What the uninstall screen offers: only what this engine installed and is still there, and what is kept. */
export async function uninstallPlan(d) {
  const setup = await readSetup(d.dataDir);
  const versions = await d.platform.programVersions(PROGRAMS);
  const ours = setup?.installedByUs ?? [];
  const programs = PROGRAMS.filter((p) => ours.includes(p.id) && versions[p.id] != null).map((p) => ({ id: p.id, name: p.name }));
  const kept = [];
  const f = setup?.folders;
  if (f?.movies && f?.series) kept.push(`Tus películas (${f.movies}) y tus series (${f.series}) no se tocan.`);
  if (f?.downloads) kept.push(`Tus descargas (${f.downloads}) no se tocan.`);
  const others = PROGRAMS.filter((p) => !ours.includes(p.id) && versions[p.id] != null).map((p) => p.name);
  if (others.length) kept.push(`Estos programas ya estaban en tu PC y no los instaló LP Cine Vault 2.0, así que no se desinstalan: ${others.join(', ')}.`);
  return { programs, downloads: f?.downloads ?? null, kept };
}

export async function runUninstall(input, d) {
  const request = parseUninstallRequest(input);
  if (!request) throw new SetupError('bad-input', 'Pedido inválido', 'Falta la confirmación o algún dato del pedido de desinstalación.');
  const setup = await readSetup(d.dataDir);
  const ours = setup?.installedByUs ?? [];
  const failed = [];
  const allowed = [];
  for (const id of request.programs) {
    if (ours.includes(id)) allowed.push(id);
    else failed.push({ id, text: `${programById(id).name} no lo instaló LP Cine Vault 2.0: no se desinstala.` });
  }
  const t = targets({ appData: d.appData, localAppData: d.localAppData });
  const folders = setup?.folders ?? null;
  const blockers = uninstallBlockers(pathsToDelete(allowed, { wipeSettings: request.wipeSettings, dataDir: d.dataDir }, t), folders);
  if (blockers.length) throw new SetupError('blocked', 'No se puede desinstalar', `${blockers.join(' ')} No se tocó nada.`);
  const removed = [];
  if (allowed.length) {
    for (const id of allowed) d.emit.step(id, 'running', `Desinstalando ${programById(id).name}`, null);
    await d.rm(path.win32.join(d.workDir, 'progress.jsonl'), { force: true }).catch(() => {});
    await d.mkdir(d.workDir, { recursive: true });
    await d.lockWorkDir?.(d.workDir);
    d.emit.admin();
    const { events, denied } = await runAsAdmin({ spawn: d.platform.spawn, work: d.workDir, name: 'desinstalar.ps1', text: uninstallScript({ ids: allowed, wipeSettings: request.wipeSettings }, t), pollMs: d.pollMs, write: d.writeFile, read: d.readFile });
    if (denied) throw new SetupError('admin-denied', 'Falta el permiso de Windows', 'Para desinstalar hace falta el permiso de administrador de Windows. Volvé a intentar y aceptá el aviso.', { step: 'uninstall' });
    // The final word comes from looking at the PC again.
    const versions = await d.platform.programVersions(PROGRAMS);
    for (const id of allowed) {
      const event = events.find((e) => e.step === id && e.status === 'failed');
      const started = events.some((e) => e.step === '_' && e.status === 'started');
      if (!started) failed.push({ id, text: 'No arrancó la desinstalación.' });
      else if (event) failed.push({ id, text: `No se pudo desinstalar ${programById(id).name}: ${event.text}` });
      else if (versions[id] != null) failed.push({ id, text: `Terminó, pero ${programById(id).name} sigue instalado.` });
      else removed.push(id);
      const ok = removed.includes(id);
      d.emit.step(id, ok ? 'done' : 'failed', ok ? `${programById(id).name} desinstalado` : failed.find((f) => f.id === id).text, null);
    }
    if (removed.includes('qbittorrent')) {
      await d.platform.removeRunValue('qBittorrent').catch(() => {});
      if (request.wipeSettings) for (const dir of t.qbittorrent.data) await removeTree(dir).catch(() => {});
    }
  }
  if (request.wipeSettings && allowed.length > 0 && removed.length === allowed.length) {
    // Settings and the app's own data go with it: the wizard opens again the next time.
    await removeTree(d.dataDir).catch(() => failed.push({ id: 'datos', text: 'No pude borrar la carpeta de datos de la app.' }));
  } else if (removed.length) {
    await updateSetup(d.dataDir, { installedByUs: ours.filter((id) => !removed.includes(id)) }, { now: d.clock, appVersion: d.appVersion });
  }
  return { removed, failed };
}

