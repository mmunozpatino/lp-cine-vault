// Windows facts and the small things done as the user, through PowerShell. Reading never changes the PC. Everything the
// engine needs from the system comes through the object `createWindowsPlatform` returns, so tests replace all of it.
// Nothing in here installs, stops or removes a program: that is the elevated script (elevated.js, uninstall.js).
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { ps } from './util.js';

const asList = (value) => (value == null ? [] : Array.isArray(value) ? value : [value]);

/** Runs a PowerShell script as this user. The script is passed encoded, so accents and quotes survive. */
export function powershell(script, env = {}, timeout = 30_000) {
  const encoded = Buffer.from(`[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'; ${script}`, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { env: { ...process.env, ...env }, windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

// DriveType: 2 removable, 3 local, 4 network. CDs and empty card readers are left out.
export function parseDisks(json) {
  return asList(JSON.parse(json || 'null'))
    .filter((d) => d && d.DeviceID && [2, 3, 4].includes(d.DriveType) && d.Size > 0)
    .map((d) => ({ root: `${d.DeviceID.toUpperCase()}\\`, label: d.VolumeName || '', fs: d.FileSystem || '', size: Number(d.Size), free: Number(d.FreeSpace), removable: d.DriveType === 2, network: d.DriveType === 4 }));
}

export const diskFor = (folder, list) => list.find((d) => d.root === `${path.win32.parse(folder).root.toUpperCase()}`) ?? null;

/** "v5.3.0" -> "5.3.0"; "1.104.5-t788384763-gd9218e278" -> "1.104.5". Installed but unreadable -> "". */
export function cleanVersion(text) {
  const match = String(text).trim().match(/\d+(\.\d+)+/);
  return match ? match[0] : '';
}

export function parsePortOwners(json) {
  const owners = {};
  for (const r of asList(JSON.parse(json || 'null'))) {
    if (!r || !r.port || owners[r.port]) continue;
    const name = r.pid === 4 ? 'un servicio de Windows' : String(r.description || r.name || '').trim();
    if (name) owners[r.port] = name;
  }
  return owners;
}

/** Whether something answers on 127.0.0.1:<port>. */
export function portOpen(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export function createWindowsPlatform({ run = powershell, readFile, spawn = nodeSpawn, env = process.env } = {}) {
  const read = readFile;
  return {
    name: 'win32',
    spawn,
    portOpen,

    /** Runs a read-only PowerShell script and gives its output. */
    runScript: (script) => run(script),

    async disks() {
      return parseDisks(await run('Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID, DriveType, FileSystem, Size, FreeSpace, VolumeName | ConvertTo-Json -Compress'));
    },

    /** The version of each installed program, or null when it isn't there. Read only. */
    async programVersions(programs) {
      const files = programs.filter((p) => p.version === 'file').map((p) => p.exe);
      const out = await run(
        "($env:SETUP_PATHS | ConvertFrom-Json) | ForEach-Object { $i = Get-Item -LiteralPath $_ -ErrorAction SilentlyContinue; [pscustomobject]@{ path = $_; version = if ($i) { [string]$i.VersionInfo.ProductVersion } else { $null } } } | ConvertTo-Json -Compress",
        { SETUP_PATHS: JSON.stringify(files) },
      );
      const byPath = new Map(asList(JSON.parse(out || 'null')).map((r) => [r.path, r.version]));
      const result = {};
      for (const p of programs) {
        let found = null;
        if (p.version === 'file') found = byPath.get(p.exe) ?? null;
        else {
          try {
            found = String(await read(p.exe, 'utf8'));
          } catch {
            found = null;
          }
        }
        result[p.id] = found == null ? null : cleanVersion(found);
      }
      return result;
    },

    /** Who listens on each taken port, to name it when it blocks: { 8096: 'Emby Server' }. */
    async portOwners(ports) {
      const out = await run(
        "($env:SETUP_PORTS | ConvertFrom-Json) | ForEach-Object { $port = $_; Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -First 1 | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; [pscustomobject]@{ port = $port; pid = [int]$_.OwningProcess; name = if ($p) { $p.ProcessName } else { $null }; description = if ($p) { $p.Description } else { $null } } } } | ConvertTo-Json -Compress",
        { SETUP_PORTS: JSON.stringify(ports) },
      );
      return parsePortOwners(out);
    },

    /** On which address each port listens: [{ port, address }] (0.0.0.0, :: or 127.0.0.1). Read only. */
    async listeners(ports) {
      const out = await run(
        "($env:SETUP_PORTS | ConvertFrom-Json) | ForEach-Object { $port = $_; Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ port = $port; address = [string]$_.LocalAddress } } } | ConvertTo-Json -Compress",
        { SETUP_PORTS: JSON.stringify(ports) },
      );
      return asList(JSON.parse(out || 'null')).filter((r) => r && r.port);
    },

    /** { Name: { start, status } } for each Windows service that exists. Read only. */
    async services(names) {
      const out = await run(
        '$r = @{}; foreach ($n in ($env:SETUP_SERVICES | ConvertFrom-Json)) { $s = Get-Service -Name $n -ErrorAction SilentlyContinue; if ($s) { $r[$n] = @{ start = [string]$s.StartType; status = [string]$s.Status } } }; ConvertTo-Json -InputObject $r -Compress',
        { SETUP_SERVICES: JSON.stringify(names) },
      );
      return JSON.parse(out || '{}') ?? {};
    },

    /** The inbound rules with these names: [{ name, remote: [..] }]. Read only. */
    async firewallRules(names) {
      const out = await run(
        "($env:SETUP_RULES | ConvertFrom-Json) | ForEach-Object { $r = Get-NetFirewallRule -DisplayName $_ -ErrorAction SilentlyContinue; if ($r) { [pscustomobject]@{ name = $_; remote = @($r | Get-NetFirewallAddressFilter | ForEach-Object { $_.RemoteAddress }); port = @($r | Get-NetFirewallPortFilter | ForEach-Object { [string]$_.LocalPort }) } } } | ConvertTo-Json -Compress -Depth 4",
        { SETUP_RULES: JSON.stringify(names) },
      );
      return asList(JSON.parse(out || 'null')).map((r) => ({ name: r.name, remote: asList(r.remote).map(String), port: asList(r.port).map(String) }));
    },

    /** Whether Windows' Smart App Control is on and blocking (1; 0 is off and 2 only evaluates). Read only: it is never changed. */
    async smartAppControl() {
      const out = await run("(Get-ItemProperty -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy' -Name VerifiedAndReputablePolicyState -ErrorAction SilentlyContinue).VerifiedAndReputablePolicyState");
      return out.trim() === '1';
    },

    /** Whether a program is open, by its .exe name (read only). */
    async processRunning(image) {
      const out = await run('[bool](Get-Process -Name $env:SETUP_IMAGE -ErrorAction SilentlyContinue)', { SETUP_IMAGE: image.replace(/\.exe$/i, '') });
      return /true/i.test(out);
    },

    /** Asks a program to close (like its own Exit), as this user. Never forces it. */
    async closeProcess(image) {
      await run('Get-Process -Name $env:SETUP_IMAGE -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }', { SETUP_IMAGE: image.replace(/\.exe$/i, '') });
    },

    /** The SID of the user running this engine, for the permissions of the files with secrets. */
    async currentSid() {
      const out = await run('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
      const sid = out.trim();
      return /^S-1-[0-9-]+$/.test(sid) ? sid : null;
    },

    /** The user's own Run entry (start at sign-in), the way qBittorrent's own option does it. */
    async setRunValue(name, command) {
      await run(`New-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name ${ps(name)} -Value ${ps(command)} -PropertyType String -Force | Out-Null`);
    },

    async removeRunValue(name) {
      await run(`Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name ${ps(name)} -ErrorAction SilentlyContinue`);
    },

    /** Opens a program as this user and leaves it running on its own (qBittorrent). */
    // It stays open: standing in the app's own folder, it would lock it and block updating or uninstalling.
    launch(exe) {
      spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: false }).unref();
    },

    /** Runs icacls as this user on a file of its own: only this user (and nobody else) can read it. */
    async restrictToUser(file, sid) {
      await new Promise((resolve, reject) => {
        execFile('icacls.exe', [file, '/inheritance:r', '/grant:r', `*${sid}:F`], { windowsHide: true, timeout: 15_000 }, (err) => (err ? reject(err) : resolve()));
      });
    },

    /** The same for a work folder: this user, administrators and the system (so the elevated script can read it). */
    async restrictFolder(folder, sid) {
      await new Promise((resolve, reject) => {
        execFile('icacls.exe', [folder, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'], { windowsHide: true, timeout: 15_000 }, (err) => (err ? reject(err) : resolve()));
      });
    },

    env,
  };
}
