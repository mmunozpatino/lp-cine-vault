// Runs service commands queued from Telegram. Only the fixed actions below can run: nothing
// from a command is ever used as a program, path or argument, and processes are always
// matched by their exact executable path, never by name alone.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { checkService } from './status.js';

const SC = 'C:\\Windows\\System32\\sc.exe';
const TASKKILL = 'C:\\Windows\\System32\\taskkill.exe';
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
// C:\Seerr is where the server wizard builds it; C:\Develop\seerr is an older layout.
export const SEERR_NODES = ['C:\\Seerr\\node\\node.exe', 'C:\\Develop\\seerr\\node\\node.exe'];
const SEERR_NODE = SEERR_NODES.find((p) => existsSync(p)) ?? SEERR_NODES[0];
const QBITTORRENT = 'C:\\Program Files\\qBittorrent\\qbittorrent.exe';
const JELLYFIN_DIR = 'C:\\Program Files\\Jellyfin\\Server';
const JELLYFIN = `${JELLYFIN_DIR}\\jellyfin.exe`;
const JELLYFIN_TRAY = `${JELLYFIN_DIR}\\jellyfin-windows-tray\\Jellyfin.Windows.Tray.exe`;
const JELLYFIN_HELPERS = [`${JELLYFIN_DIR}\\ffmpeg.exe`, `${JELLYFIN_DIR}\\ffprobe.exe`];

// sc.exe exits with the Windows error code, which doesn't depend on the system language.
const ACCESS_DENIED = 5;
const ALREADY_RUNNING = 1056;
const ALREADY_STOPPED = 1062;
const SERVER_RUNNING = 3; // our own exit code, see JELLYFIN_CLEAR_TRAY

const DEFAULT_CHECKS = 15;
const POWERSHELL_TIMEOUT_MS = 30_000;
const JELLYFIN_STOP_TIMEOUT_MS = 60_000;

// PowerShell expression listing the processes of one exact executable.
export const findProcess = (path) =>
  `(Get-CimInstance Win32_Process -Filter "Name='${path.split('\\').pop()}'" | Where-Object { $_.ExecutablePath -eq '${path}' })`;

// Matches the exact Node that belongs to Seerr, so the bot's own Node and others are safe.
export const FIND_SEERR = `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -eq '${SEERR_NODE}' -and $_.CommandLine -match 'dist\\\\index\\.js' }`;
const STOP_SEERR = `${FIND_SEERR} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;

export const PROCESS_PATHS = { QBITTORRENT, JELLYFIN, JELLYFIN_TRAY, JELLYFIN_HELPERS };

// Asks qBittorrent to close, like the X of its window, and never forces it: a forced close during a
// download can mean rechecking the torrent. Its WebUI could do this too, but that needs its password.
// The second round is for a window that went to the tray on the first one.
export const STOP_QBITTORRENT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  `foreach ($round in 1, 2) { $found = @(${findProcess(QBITTORRENT)}); if (-not $found.Count) { break }; foreach ($p in $found) { & '${TASKKILL}' /PID $p.ProcessId | Out-Null }; Start-Sleep -Seconds 5 }`,
].join('; ');

const CONSOLE_API =
  '[DllImport("kernel32")] public static extern bool AttachConsole(uint id); ' +
  '[DllImport("kernel32")] public static extern bool FreeConsole(); ' +
  '[DllImport("kernel32")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool ignore); ' +
  '[DllImport("kernel32")] public static extern bool GenerateConsoleCtrlEvent(uint signal, uint group);';

// Jellyfin saves and exits on Ctrl+C, sent through its hidden console. Its API could also do it, but
// that needs a key. If it hasn't exited after 25 seconds it is forced. The tray only holds an icon and
// would refuse to start a second copy, so it goes too, along with any transcoding left behind.
export const jellyfinStopScript = (
  server = findProcess(JELLYFIN),
  leftovers = [JELLYFIN_TRAY, ...JELLYFIN_HELPERS].map(findProcess),
) =>
  [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `Add-Type -Namespace PelisBot -Name ConsoleApi -MemberDefinition '${CONSOLE_API}'`,
    `foreach ($p in @(${server})) { [PelisBot.ConsoleApi]::FreeConsole() | Out-Null; if ([PelisBot.ConsoleApi]::AttachConsole([uint32]$p.ProcessId)) { [PelisBot.ConsoleApi]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null; [PelisBot.ConsoleApi]::GenerateConsoleCtrlEvent(0, 0) | Out-Null; Start-Sleep -Milliseconds 500; [PelisBot.ConsoleApi]::FreeConsole() | Out-Null } }`,
    `for ($i = 0; $i -lt 25 -and @(${server}).Count; $i++) { Start-Sleep -Seconds 1 }`,
    ...[server, ...leftovers].map((find) => `${find} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`),
  ].join('; ');

// Before starting: a server already alive may just be slow to answer, so it is left alone (and a second
// one must not start). A tray alone is left over from a crash and would block the new one.
const JELLYFIN_CLEAR_TRAY = `if (@(${findProcess(JELLYFIN)}).Count) { exit ${SERVER_RUNNING} }; ${findProcess(JELLYFIN_TRAY)} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;

export const powershellArgs = (script) => ['-NoProfile', '-NonInteractive', '-Command', script];

function realExec(file, args, timeoutMs = POWERSHELL_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });
}

// Detached, so restarting the agent doesn't take the program down with it.
function realLaunch(path) {
  return new Promise((resolve, reject) => {
    const child = spawn(path, [], { detached: true, stdio: 'ignore', cwd: dirname(path) });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export function createControllers({ exec = realExec, launch = realLaunch, isUp = checkService } = {}) {
  const powershell = (script, timeoutMs) => exec(POWERSHELL, powershellArgs(script), timeoutMs);

  // Only says whether Windows accepted the request: the caller confirms by checking the service.
  const sc = async (verb, service) => {
    try {
      await exec(SC, [verb, service]);
    } catch (err) {
      if (err.code === ACCESS_DENIED) throw Object.assign(new Error('access denied'), { reason: 'permission' });
      if (err.code !== ALREADY_RUNNING && err.code !== ALREADY_STOPPED) throw err;
    }
  };
  const windowsService = (name, service) => ({
    isUp: () => isUp(name),
    stop: () => sc('stop', service),
    start: () => sc('start', service),
    checks: 45,
  });

  return {
    jellyfin: {
      isUp: () => isUp('jellyfin'),
      stop: () => powershell(jellyfinStopScript(), JELLYFIN_STOP_TIMEOUT_MS),
      start: async () => {
        try {
          await powershell(JELLYFIN_CLEAR_TRAY);
        } catch (err) {
          if (err.code === SERVER_RUNNING) return;
          throw err;
        }
        await launch(JELLYFIN_TRAY); // the tray starts the server, same as at logon
      },
      checks: 60,
    },
    seerr: {
      isUp: () => isUp('seerr'),
      stop: () => powershell(STOP_SEERR),
      start: () => powershell("Start-ScheduledTask -TaskName 'Seerr'"),
    },
    radarr: windowsService('radarr', 'Radarr'),
    sonarr: windowsService('sonarr', 'Sonarr'),
    prowlarr: windowsService('prowlarr', 'Prowlarr'),
    bazarr: windowsService('bazarr', 'Bazarr'),
    qbittorrent: {
      isUp: () => isUp('qbittorrent'),
      stop: () => powershell(STOP_QBITTORRENT),
      start: () => launch(QBITTORRENT),
      checks: 30,
      // Still up after asking it nicely: most likely it is waiting for someone at the PC.
      stuckStopReason: 'needs_confirmation',
    },
  };
}

export const realControllers = createControllers();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runServiceCommands({ mailbox, controllers, wait = sleep, checks, checkEveryMs = 2000, refreshStatus }) {
  const { commands } = await mailbox('GET', '/api/service-commands');
  for (const command of commands) {
    const controller = Object.hasOwn(controllers, command.service) ? controllers[command.service] : null;
    let ok = false;
    let reason;
    if (controller && (command.action === 'stop' || command.action === 'start')) {
      const wantUp = command.action === 'start';
      try {
        if ((await controller.isUp()) !== wantUp) await controller[command.action]();
        // The result comes from checking the service, not from the command having run.
        const tries = checks ?? controller.checks ?? DEFAULT_CHECKS;
        for (let i = 0; i < tries && !ok; i++) {
          ok = (await controller.isUp()) === wantUp;
          if (!ok) await wait(checkEveryMs);
        }
        if (!ok && !wantUp) reason = controller.stuckStopReason;
      } catch (err) {
        ok = false;
        reason = err.reason; // never err.message: only fixed words leave the PC
      }
    }
    // Before answering, so /status is already right when the user reads the answer.
    if (refreshStatus) await refreshStatus();
    await mailbox('POST', `/api/service-commands/${command.id}/result`, reason ? { ok, reason } : { ok });
  }
}
