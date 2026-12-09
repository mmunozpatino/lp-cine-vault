// The ONE script that runs with administrator rights, so Windows asks for permission once: install the programs, leave
// their services Automatic and Running, narrow the firewall rules the installers add, give the services access to the
// folders they write in, and open the app's and Jellyfin's ports to the local network only.
//
// The script only gets fixed values: the recipes' arguments, literal paths this engine resolved (never %USERPROFILE%
// or %APPDATA%: with another administrator account those would be somebody else's) and the SHA-256 of each download,
// which it checks again right before running the file. It writes its progress as JSON lines in the work folder.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_FILES, INSTALL_DIRS, STARTUP_SHORTCUTS, programById } from './programs.js';
import { ps, psList } from './util.js';

export const APP_RULE = 'LP Cine Vault - App';
export const JELLYFIN_RULE = 'LP Cine Vault - Jellyfin';
/** The remote addresses the app and Jellyfin accept: the local network, plus Tailscale's range if it is used. */
export const remoteAddresses = (tailscale) => (tailscale ? ['LocalSubnet', '100.64.0.0/10'] : ['LocalSubnet']);

// Exit code of the launcher when the person says no to the Windows prompt.
export const ADMIN_DENIED_CODE = 3;

/** The services of the programs this app installed that the care may start and stop: only these four have a Windows service of their own. */
export const CARE_SERVICE_IDS = ['radarr', 'sonarr', 'prowlarr', 'bazarr'];
/** What the user's own account gets on those services: query status (LC), start (RP), stop (WP) and interrogate (LO). NOT change configuration. */
export const CARE_ACE_RIGHTS = 'LCRPWPLO';
/** The SID of the Windows user that installs: a local account's, read BEFORE asking for administrator rights. Nothing else is accepted. */
export const USER_SID = /^S-1-5-21-[\d-]+$/;
export const careAce = (sid) => `(A;;${CARE_ACE_RIGHTS};;;${sid})`;
/** The failure actions of those services: restart after 1 minute, again after 1, then after 5; the count resets after a day. */
export const CARE_FAILURE_ARGS = ['reset=', '86400', 'actions=', 'restart/60000/restart/60000/restart/300000'];

// Pure text work, so it can be tried without touching any service: the service's security descriptor (what `sc sdshow` prints) with
// one more ACE at the end of its DACL, before the SACL if it has one. The same text if the ACE is already there; $null if the
// descriptor has no DACL (everybody already has access, or it cannot be read: nothing is written then).
const SDDL_FUNCTION = [
  'function Get-ServerSddlWithAce($sd, $ace) {',
  '  $sd = ([string]$sd).Trim()',
  '  if ($sd.Contains($ace)) { return $sd }',
  "  if ($sd.IndexOf('D:') -lt 0) { return $null }",
  "  $m = [regex]::Match($sd, '(?<=\\))S:')",
  '  $at = if ($m.Success) { $m.Index } else { $sd.Length }',
  '  return $sd.Substring(0, $at) + $ace + $sd.Substring($at)',
  '}',
];
export const SDDL_FUNCTION_TEXT = SDDL_FUNCTION.join('\r\n');

const FUNCTIONS = [
  'param([Parameter(Mandatory)][string]$Work)',
  "$ErrorActionPreference = 'Stop'",
  "$log = Join-Path $Work 'progress.jsonl'",
  'function Say($step, $status, $text) { [IO.File]::AppendAllText($log, ((@{ step = $step; status = $status; text = [string]$text } | ConvertTo-Json -Compress) + "`n")) }',
  'function Test-ServerFile($file, $sha) { if (-not (Test-Path -LiteralPath $file)) { throw "Falta el archivo descargado" }; if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLower() -ne $sha) { throw "El archivo descargado cambió desde que se verificó" } }',
  // Sets one element of an XML settings file (Servarr's config.xml), creating the file if it is not there yet (the
  // program fills in the rest the first time it starts). Returns $true if the file changed. UTF-8 without a BOM.
  'function Set-ServerXmlValue($file, $root, $name, $value) {',
  '  $dir = Split-Path -Parent $file',
  '  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
  '  $x = New-Object Xml.XmlDocument',
  "  if (Test-Path -LiteralPath $file) { $x.Load($file) } else { $x.AppendChild($x.CreateXmlDeclaration('1.0', 'utf-8', $null)) | Out-Null; $x.AppendChild($x.CreateElement($root)) | Out-Null }",
  '  $node = $x.DocumentElement.SelectSingleNode($name)',
  '  if (-not $node) { $node = $x.CreateElement($name); $x.DocumentElement.AppendChild($node) | Out-Null }',
  '  if ($node.InnerText -eq [string]$value) { return $false }',
  '  $node.InnerText = [string]$value',
  '  $s = New-Object Xml.XmlWriterSettings; $s.Indent = $true; $s.Encoding = New-Object Text.UTF8Encoding $false',
  '  $w = [Xml.XmlWriter]::Create($file, $s); try { $x.Save($w) } finally { $w.Close() }',
  '  return $true',
  '}',
  // The same for one key of a section of Bazarr's config.yaml.
  'function Set-ServerYamlValue($file, $section, $key, $value) {',
  '  $dir = Split-Path -Parent $file',
  '  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
  '  $lines = New-Object System.Collections.Generic.List[string]',
  '  if (Test-Path -LiteralPath $file) { foreach ($l in [IO.File]::ReadAllLines($file)) { $lines.Add($l) } }',
  '  $start = -1; for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i] -eq ($section + \':\')) { $start = $i; break } }',
  "  if ($start -lt 0) { $lines.Insert(0, ($section + ':')); $start = 0 }",
  '  $at = -1',
  "  for ($i = $start + 1; $i -lt $lines.Count -and $lines[$i] -notmatch '^\\S'; $i++) { if ($lines[$i] -match ('^\\s+' + $key + ':')) { $at = $i; break } }",
  "  $want = '  ' + $key + ': ' + [string]$value",
  '  if ($at -ge 0) { if ($lines[$at] -eq $want) { return $false }; $lines[$at] = $want } else { $lines.Insert($start + 1, $want) }',
  '  [IO.File]::WriteAllText($file, (($lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding $false))',
  '  return $true',
  '}',
  // Services run with some account; folders are granted by its SID (LocalSystem already sees everything).
  'function Get-ServerAccountSid($start) {',
  "  if ($start -match '^(LocalSystem|NT AUTHORITY\\\\SYSTEM)$') { return 'S-1-5-18' }",
  "  if ($start -match '^NT AUTHORITY\\\\LocalService$') { return 'S-1-5-19' }",
  "  if ($start -match '^NT AUTHORITY\\\\NetworkService$') { return 'S-1-5-20' }",
  "  $name = $start -replace '^\\.\\\\', ($env:COMPUTERNAME + '\\')",
  '  try { return ([Security.Principal.NTAccount]$name).Translate([Security.Principal.SecurityIdentifier]).Value } catch { return $null }',
  '}',
  'function Set-ServerFirewallRule($name, $port, $remote) {',
  '  $rule = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue',
  '  if ($rule) { $rule | Set-NetFirewallRule -Direction Inbound -Action Allow -Enabled True -Profile Any -Protocol TCP -LocalPort $port -RemoteAddress $remote }',
  '  else { New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port -RemoteAddress $remote -Profile Any | Out-Null }',
  '}',
  ...SDDL_FUNCTION,
];

/** The lines that run one installer: hash checked again, then silent. */
function installLines(step) {
  const lines = [`$file = ${ps(step.file)}`, `Test-ServerFile $file ${ps(step.sha256)}`];
  if (step.zip) {
    lines.push(
      `$dir = ${ps(`${step.file}.unzipped`)}`,
      'Expand-Archive -LiteralPath $file -DestinationPath $dir -Force -ErrorAction Stop',
      '$file = @(Get-ChildItem -LiteralPath $dir -Recurse -Filter *.exe)[0].FullName',
      'if (-not $file) { throw "El zip no tiene instalador" }',
    );
  }
  if (step.kind === 'msi') {
    lines.push(
      `$p = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', ('"' + $file + '"'), ${step.args.map(ps).join(', ')}) -Wait -PassThru -ErrorAction Stop`,
      'if ($p.ExitCode -notin 0, 3010) { throw "El instalador terminó con el código $($p.ExitCode)" }',
    );
  } else {
    lines.push(
      `$p = Start-Process -FilePath $file -ArgumentList ${psList(step.args)} -Wait -PassThru -ErrorAction Stop`,
      'if ($p.ExitCode -ne 0) { throw "El instalador terminó con el código $($p.ExitCode)" }',
    );
  }
  return lines;
}

// The program listens on this PC only (the app is the way in). Written before the installer so its first start already
// does it, and again after, restarting the service if the installer had started it open to the network.
function bindLines(id, restart) {
  const set = id === 'bazarr'
    ? `Set-ServerYamlValue ${ps(CONFIG_FILES.bazarr)} 'general' 'ip' '127.0.0.1'`
    : `Set-ServerXmlValue ${ps(CONFIG_FILES[id])} 'Config' 'BindAddress' '127.0.0.1'`;
  if (!restart) return [`$null = ${set}`];
  const service = ps(programById(id).service);
  return [`if (${set}) { $svc = Get-Service -Name ${service} -ErrorAction SilentlyContinue; if ($svc -and $svc.Status -eq 'Running') { Restart-Service -Name ${service} -Force -ErrorAction Stop } }`];
}

/** Lines that leave a program's Windows service Automatic and Running; each reports "svc:<id>". */
export function serviceLines(ids) {
  const lines = [];
  for (const id of ids) {
    const p = programById(id);
    const name = ps(p.service);
    const bin = id === 'radarr' || id === 'sonarr' || id === 'prowlarr' ? path.win32.dirname(p.exe) : null;
    lines.push('try {', `  Say ${ps(`svc:${id}`)} 'running' ''`);
    if (id === 'jellyfin') lines.push(`  if (-not (Get-Service -Name ${name} -ErrorAction SilentlyContinue)) { Say 'svc:jellyfin' 'tray' '' } else {`);
    else lines.push('  if ($true) {');
    if (bin) {
      // The silent install may leave it without its service (or running as a second, tray copy): its own ServiceInstall.exe fixes that.
      lines.push(
        `    if (-not (Get-Service -Name ${name} -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath (Join-Path ${ps(bin)} 'ServiceInstall.exe'))) {`,
        `      Get-Process -Name ${ps(path.win32.basename(p.exe, '.exe'))} -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith(${ps(`${bin}\\`)}, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue`,
        `      Start-Process -FilePath (Join-Path ${ps(bin)} 'ServiceInstall.exe') -WorkingDirectory ${ps(bin)} -Wait -ErrorAction Stop | Out-Null`,
        '    }',
      );
    }
    if (bin) {
      // Its service runs as LocalService (S-1-5-19), which must write its own settings there. Sonarr's silent install leaves it
      // without that permission, and it dies at startup with "config.xml is denied".
      lines.push(`    & icacls.exe ${ps(path.win32.dirname(bin))} /grant '*S-1-5-19:(OI)(CI)M' /T /C /Q | Out-Null`);
    }
    lines.push(
      `    if (-not (Get-Service -Name ${name} -ErrorAction SilentlyContinue)) { throw 'no quedó como servicio de Windows' }`,
      `    Set-Service -Name ${name} -StartupType Automatic -ErrorAction Stop`,
      `    if ((Get-Service -Name ${name}).Status -ne 'Running') { Start-Service -Name ${name} -ErrorAction Stop }`,
    );
    if (STARTUP_SHORTCUTS[id]) lines.push(`    foreach ($d in @([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('CommonStartup'))) { Remove-Item -LiteralPath (Join-Path $d ${ps(STARTUP_SHORTCUTS[id])}) -ErrorAction SilentlyContinue }`);
    lines.push(`    Say ${ps(`svc:${id}`)} 'started' ''`, '  }', `} catch { Say ${ps(`svc:${id}`)} 'start-failed' $_.Exception.Message }`);
  }
  return lines;
}

/**
 * The permissions the care needs, for each service of `care.services` (only the four that have one): the failure actions and ONE
 * ACE for the user. The SID is a literal that already passed USER_SID; anything else writes nothing (and says so). If a service
 * fails, it is reported (`care:<id>` "failed") and the install goes on.
 */
export function careLines(care) {
  if (!care || !Array.isArray(care.services)) return [];
  const ids = CARE_SERVICE_IDS.filter((id) => care.services.includes(id));
  if (!ids.length) return [];
  if (typeof care.sid !== 'string' || !USER_SID.test(care.sid)) return ["Say '_' 'care-skipped' ''"];
  const ace = ps(careAce(care.sid));
  const lines = [];
  for (const id of ids) {
    const service = ps(programById(id).service);
    const step = ps(`care:${id}`);
    lines.push(
      'try {',
      `  & sc.exe failure ${service} ${CARE_FAILURE_ARGS.map(ps).join(' ')} | Out-Null`,
      "  if ($LASTEXITCODE -ne 0) { throw ('sc failure terminó con el código ' + $LASTEXITCODE) }",
      `  $current = @(& sc.exe sdshow ${service} | Where-Object { $_ -match '^(O|G|D|S):' })`,
      "  if ($LASTEXITCODE -ne 0 -or $current.Count -ne 1) { throw 'No pude leer los permisos del servicio' }",
      `  $wanted = Get-ServerSddlWithAce $current[0] ${ace}`,
      "  if (-not $wanted) { throw 'Los permisos del servicio no tienen la forma esperada' }",
      `  if ($wanted -ne ([string]$current[0]).Trim()) { & sc.exe sdset ${service} $wanted | Out-Null; if ($LASTEXITCODE -ne 0) { throw ('sc sdset terminó con el código ' + $LASTEXITCODE) } }`,
      `  Say ${step} 'done' ''`,
      `} catch { Say ${step} 'failed' ([string]${service} + ': ' + $_.Exception.Message) }`,
    );
  }
  return lines;
}

/**
 * The whole script. plan: {
 *   steps: [{ id, file, sha256, kind, args, zip }]  the programs to install, with the verified file of each,
 *   services: [ids]    whose Windows service is left Automatic and Running,
 *   narrow: [folders]  where firewall rules the installers added are narrowed to the local network,
 *   dropRules: [names] firewall rules to remove (Bazarr's installer opens it to everyone),
 *   grants: [{ id, folders: [paths] }]  Modify for that service's account on those folders only (no recursion),
 *   firewall: { app, jellyfin, tailscale }  the ports to open to the local network (jellyfin: false if not installed),
 *   care: { sid, services: [ids] }  for those services (only the ones this app installed): restart on failure, and the user `sid`
 *         (checked against USER_SID) may query, start and stop them: ONE ACE added to the DACL they already have }
 */
export function installScript(plan) {
  const steps = plan.steps ?? [];
  const lines = [...FUNCTIONS, "Say '_' 'started' ''"];
  for (const step of steps) {
    const binds = step.id === 'bazarr' || ['radarr', 'sonarr', 'prowlarr'].includes(step.id);
    lines.push(
      'try {',
      `  Say ${ps(step.id)} 'running' ''`,
      ...(binds ? bindLines(step.id, false) : []).map((l) => `  ${l}`),
      ...installLines(step).map((l) => `  ${l}`),
      ...(binds ? bindLines(step.id, true) : []).map((l) => `  ${l}`),
      `  Say ${ps(step.id)} 'installed' ''`,
      `} catch { Say ${ps(step.id)} 'failed' $_.Exception.Message }`,
    );
  }
  for (const name of plan.dropRules ?? []) lines.push(`try { Get-NetFirewallRule -DisplayName ${ps(name)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue } catch {}`);
  if (plan.narrow?.length) {
    lines.push(
      'try {',
      `  $dirs = ${psList(plan.narrow)}`,
      "  $filters = Get-NetFirewallApplicationFilter | Where-Object { $p = $_.Program; $dirs | Where-Object { $p -like ($_ + '\\*') } }",
      "  foreach ($f in $filters) { $f | Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' } | ForEach-Object { if ((($_ | Get-NetFirewallAddressFilter).RemoteAddress) -contains 'Any') { $_ | Set-NetFirewallRule -RemoteAddress LocalSubnet } } }",
      "  Say '_' 'narrowed' ''",
      "} catch { Say '_' 'narrow-failed' $_.Exception.Message }",
    );
  }
  lines.push(...serviceLines(plan.services ?? []));
  for (const g of plan.grants ?? []) {
    const service = ps(programById(g.id).service);
    lines.push(
      'try {',
      `  $svc = Get-CimInstance Win32_Service -Filter ${ps(`Name='${programById(g.id).service}'`)} -ErrorAction SilentlyContinue`,
      `  if ($svc) { $sid = Get-ServerAccountSid ([string]$svc.StartName); if ($sid -and $sid -ne 'S-1-5-18') { foreach ($f in ${psList(g.folders)}) { & icacls.exe $f /grant ("*$sid" + ':(OI)(CI)M') | Out-Null; if ($LASTEXITCODE -ne 0) { throw ('icacls terminó con el código ' + $LASTEXITCODE) } } } }`,
      `  Say ${ps(`grant:${g.id}`)} 'done' ''`,
      `} catch { Say ${ps(`grant:${g.id}`)} 'failed' ([string]${service} + ': ' + $_.Exception.Message) }`,
    );
  }
  lines.push(...careLines(plan.care));
  if (plan.firewall) {
    const remote = psList(remoteAddresses(plan.firewall.tailscale));
    lines.push('try {', `  Set-ServerFirewallRule ${ps(APP_RULE)} ${plan.firewall.app} ${remote}`);
    if (plan.firewall.jellyfin) lines.push(`  Set-ServerFirewallRule ${ps(JELLYFIN_RULE)} ${plan.firewall.jellyfin} ${remote}`);
    lines.push("  Say '_' 'firewall' ''", "} catch { Say '_' 'firewall-failed' $_.Exception.Message }");
  }
  lines.push("Say '_' 'finished' ''");
  return `${lines.join('\r\n')}\r\n`;
}

export function parseProgress(text) {
  return String(text)
    .replace(/^\uFEFF/, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}

/** Runs a program and hands each output line to onLine. Resolves with the exit code, -1 if it didn't start. */
export function runLines(spawn, command, args, onLine = () => {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true });
    let buffer = '';
    const feed = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      lines.forEach(onLine);
    };
    child.stdout?.on('data', feed);
    child.stderr?.on('data', feed);
    child.on('error', () => resolve(-1));
    child.on('close', (code) => resolve(code));
  });
}

/**
 * Writes `text` as a script in `work` and runs it with administrator rights: Windows asks once. The script gets -Work
 * and writes progress.jsonl there; onEvents gets all the events so far, while it runs and at the end. `denied` is true
 * when the person said no to the Windows prompt. Paths go quoted: the folders can have spaces.
 */
export async function runAsAdmin({ spawn, work, name, text, pollMs = 1000, onEvents = () => {}, write = writeFile, read = readFile }) {
  const script = path.win32.join(work, name);
  // With the BOM, Windows PowerShell 5.1 reads the file as UTF-8 and not as the local code page.
  await write(script, `\uFEFF${text}`, 'utf8');
  const progress = path.win32.join(work, 'progress.jsonl');
  const readEvents = async () => {
    const events = parseProgress(await read(progress, 'utf8').catch(() => ''));
    onEvents(events);
    return events;
  };
  const timer = setInterval(readEvents, pollMs);
  const quoted = (p) => ps(`"${p}"`);
  const code = await runLines(spawn, 'powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `try { Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ErrorAction Stop -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${quoted(script)},'-Work',${quoted(work)} } catch { [Environment]::Exit(${ADMIN_DENIED_CODE}) }`,
  ]);
  clearInterval(timer);
  const events = await readEvents();
  return { code, events, denied: code === ADMIN_DENIED_CODE && !events.some((e) => e.step === '_' && e.status === 'started') };
}

export { INSTALL_DIRS };
