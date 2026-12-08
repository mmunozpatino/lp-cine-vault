// Windows: can the services read and write the folders they use? Radarr, Sonarr and Bazarr run as Windows services (as
// LocalSystem, LocalService or another account) and qBittorrent runs as the user: a downloads folder only the user can open
// makes Radarr say "places downloads in ... but Radarr cannot see this directory". This only LOOKS (Get-Acl, as the user):
// the grants that fix it are part of the one elevated script (elevated.js), so Windows asks for permission only once.
import { relation } from './folders.js';
import { ps } from './util.js';

/** The Windows service of each program that writes in the folders, and which folders it uses. */
export const SERVICE_NAMES = { radarr: 'Radarr', sonarr: 'Sonarr', bazarr: 'Bazarr' };
export const USES = { radarr: ['downloads', 'movies'], sonarr: ['downloads', 'series'], bazarr: ['movies', 'series'] };

// Read, write and delete inside, without changing permissions: what Modify gives (FileSystemRights.Modify).
const MODIFY = 0x301bf;

/** The script that looks. Prints one JSON line: for each service, its account and, for each folder, ok, no, missing or unknown. */
export function accessCheckScript(services) {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'function Get-ServerAccountSids($sid) {',
    "  if ($sid -eq 'S-1-5-18') { return @($sid, 'S-1-5-32-544', 'S-1-1-0', 'S-1-5-11') }",
    "  return @($sid, 'S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-6')",
    '}',
    'function Get-ServerAccountSid($start) {',
    "  if ($start -match '^(LocalSystem|NT AUTHORITY\\\\SYSTEM)$') { return 'S-1-5-18' }",
    "  if ($start -match '^NT AUTHORITY\\\\LocalService$') { return 'S-1-5-19' }",
    "  if ($start -match '^NT AUTHORITY\\\\NetworkService$') { return 'S-1-5-20' }",
    "  $name = $start -replace '^\\.\\\\', ($env:COMPUTERNAME + '\\')",
    '  try { return ([Security.Principal.NTAccount]$name).Translate([Security.Principal.SecurityIdentifier]).Value } catch { return $null }',
    '}',
    'function Test-ServerFolderAccess($folder, $sids) {',
    "  if (-not (Test-Path -LiteralPath $folder -PathType Container)) { return 'missing' }",
    '  $root = [IO.Path]::GetPathRoot($folder)',
    "  if ($root.StartsWith('\\\\')) { return 'unknown' }",
    // exFAT and FAT have no permissions: every account can write.
    "  try { $fs = ([IO.DriveInfo]::new($root)).DriveFormat } catch { return 'unknown' }",
    "  if ($fs -notin 'NTFS', 'ReFS') { return 'ok' }",
    "  try { $acl = Get-Acl -LiteralPath $folder } catch { return 'unknown' }",
    '  [long]$allow = 0; [long]$deny = 0',
    '  foreach ($r in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {',
    '    if ($sids -notcontains $r.IdentityReference.Value) { continue }',
    '    if ($r.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }',
    '    [long]$m = [long][int]$r.FileSystemRights',
    '    if ($m -band 0x10000000) { $m = $m -bor 0x1F01FF }',
    '    if ($m -band 0x40000000) { $m = $m -bor 0x120116 }',
    '    if ($m -band 0x80000000) { $m = $m -bor 0x120089 }',
    "    if ($r.AccessControlType -eq 'Deny') { $deny = $deny -bor $m } else { $allow = $allow -bor $m }",
    '  }',
    `  if ((($allow -band (-bnot $deny)) -band ${MODIFY}) -eq ${MODIFY}) { return 'ok' } else { return 'no' }`,
    '}',
    '$out = @()',
  ];
  for (const s of services) {
    lines.push(
      `$svc = Get-CimInstance Win32_Service -Filter ${ps(`Name='${SERVICE_NAMES[s.id]}'`)} -ErrorAction SilentlyContinue`,
      'if ($svc) {',
      '  $start = [string]$svc.StartName',
      '  $sid = Get-ServerAccountSid $start',
      '  $folders = @()',
      // By position, not by path: the console may garble accents on the way back.
      ...s.folders.map((f, i) => `  $folders += @{ index = ${i}; state = $(if ($sid) { Test-ServerFolderAccess ${ps(f)} (Get-ServerAccountSids $sid) } else { 'unknown' }) }`),
      `  $out += @{ id = ${ps(s.id)}; account = $start; sid = $sid; folders = $folders }`,
      '}',
    );
  }
  lines.push("Write-Output ('@access ' + (ConvertTo-Json -InputObject @($out) -Compress -Depth 5))");
  return lines.join('\r\n');
}

/** The JSON line of accessCheckScript, with each folder's path put back from `services`; null if there is none. */
export function parseAccess(output, services) {
  const line = String(output).split(/\r?\n/).find((l) => l.startsWith('@access '));
  if (!line) return null;
  try {
    const list = JSON.parse(line.slice('@access '.length));
    const asked = Object.fromEntries(services.map((s) => [s.id, s.folders]));
    return (Array.isArray(list) ? list : [list]).filter((s) => s && asked[s.id]).map((s) => ({
      id: s.id,
      account: String(s.account ?? ''),
      sid: /^S-1-[0-9-]+$/.test(String(s.sid ?? '')) ? String(s.sid) : null,
      folders: (Array.isArray(s.folders) ? s.folders : [s.folders])
        .filter((f) => f && asked[s.id][f.index] !== undefined)
        .map((f) => ({ path: asked[s.id][f.index], state: ['ok', 'no', 'missing', 'unknown'].includes(f.state) ? f.state : 'unknown' })),
    }));
  } catch {
    return null;
  }
}

/** The services to look at, from what is available: [{ id, folders }]. */
export function accessRequest(available, folders) {
  return Object.keys(USES).filter((id) => available.includes(id)).map((id) => ({ id, folders: USES[id].map((r) => folders[r]).filter(Boolean) }));
}

/** What to do with each folder a service can't write in: the grants the elevated script gets. Never on a library folder that already existed. */
export function planGrants({ available, folders, created = [] }) {
  const wasCreated = (p) => created.some((c) => relation(c.toLowerCase(), p.toLowerCase()) === 'same');
  const grants = [];
  for (const id of Object.keys(USES).filter((i) => available.includes(i))) {
    // Downloads always (the service writes there); a movies or series folder only if this engine made it (it is empty).
    const list = USES[id].map((r) => folders[r]).filter((p) => p && (p === folders.downloads || wasCreated(p)));
    if (list.length) grants.push({ id, folders: list });
  }
  return grants;
}

/** Notes (Spanish) for what a read-only report says is still not writable. */
export function accessNotes(report, names = { radarr: 'Radarr', sonarr: 'Sonarr', bazarr: 'Bazarr' }) {
  const notes = [];
  for (const s of report ?? []) {
    for (const f of s.folders) {
      if (f.state === 'no') notes.push(`${names[s.id]} (cuenta ${s.account}) no puede escribir en ${f.path}: dale permiso de Modificar a esa cuenta (botón derecho en la carpeta → Propiedades → Seguridad).`);
    }
  }
  return notes;
}
