// How each program is installed on Windows: a direct download from its official source, pinned to a version, a URL
// and a SHA-256. The hash is checked after downloading and again inside the elevated script, right before running.
// There is no winget: a fresh Windows (or a Sandbox) may not have it.
//
// Where each hash comes from (nothing was installed to get them):
//   - Radarr, Prowlarr, Sonarr, Bazarr: the `digest` GitHub shows for each release asset (GitHub Releases API).
//   - Jellyfin, qBittorrent, Tailscale: the manifests of microsoft/winget-pkgs, which hold the vendor's hash of the same
//     URL; also checked by downloading the file once and hashing it. (repo.jellyfin.org publishes no .sha256sum.)
// To update one, change version, URL, size and hash together, from the project's own release page.
//
// `kind` is how the installer is run silently:
//   inno:  <file> /VERYSILENT /SUPPRESSMSGBOXES /NORESTART
//   nsis:  <file> /S
//   msi:   msiexec /i <file> /qn /norestart
// `zip: true`: the download is a zip with the installer (an Inno one) inside.
const INNO = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'];

export const RECIPES = {
  jellyfin: {
    version: '10.11.11',
    url: 'https://repo.jellyfin.org/files/server/windows/stable/v10.11.11/amd64/jellyfin_10.11.11_windows-x64.exe',
    file: 'jellyfin_10.11.11_windows-x64.exe',
    sha256: '29f4960865b1ab5317696173497513bfc5865e609c7ea0f198f0fbc52eed6275',
    size: 167435328,
    kind: 'nsis',
    args: ['/S'],
  },
  // The Servarr installers do not register the Windows service when they run silently unless this task is chosen;
  // elevated.js registers it with ServiceInstall.exe if it is still missing.
  radarr: {
    version: '6.4.4.10685',
    url: 'https://github.com/Radarr/Radarr/releases/download/v6.4.4.10685/Radarr.master.6.4.4.10685.windows-core-x64-installer.exe',
    file: 'Radarr.master.6.4.4.10685.windows-core-x64-installer.exe',
    sha256: 'c0384281ca8edbe2ac34e85c9e0b23b8dea22c1035ec8226cf7178b5a000cbed',
    size: 80170582,
    kind: 'inno',
    args: [...INNO, '/TASKS=windowsService'],
  },
  sonarr: {
    version: '4.0.20.3014',
    url: 'https://github.com/Sonarr/Sonarr/releases/download/v4.0.20.3014/Sonarr.main.4.0.20.3014.win-x64-installer.exe',
    file: 'Sonarr.main.4.0.20.3014.win-x64-installer.exe',
    sha256: '70b29e5588cac4df22bccc6fb420ea5b5c22e6ef0f155bfd1d0dbf34ea8c18a2',
    size: 76051174,
    kind: 'inno',
    args: [...INNO, '/TASKS=windowsService'],
  },
  prowlarr: {
    version: '2.7.0.5723',
    url: 'https://github.com/Prowlarr/Prowlarr/releases/download/v2.7.0.5723/Prowlarr.master.2.7.0.5723.windows-core-x64-installer.exe',
    file: 'Prowlarr.master.2.7.0.5723.windows-core-x64-installer.exe',
    sha256: '389ec6a625c8d854cab6e4eb0d6e270e4192b31f7321a7218ca01e10ba1428dd',
    size: 73395532,
    kind: 'inno',
    args: [...INNO, '/TASKS=windowsService'],
  },
  // A zip with the installer inside. That installer opens Bazarr to every network: its rule is removed afterwards.
  bazarr: {
    version: '1.17',
    url: 'https://github.com/bazarr/bazarr.github.io/releases/download/v1.17/Bazarr.zip',
    file: 'Bazarr.zip',
    sha256: '8c2737c492ddfcf9c28ecb8895e3145f9b42f13916ae1bc539151d9faea06373',
    size: 43823750,
    kind: 'inno',
    args: INNO,
    zip: true,
  },
  qbittorrent: {
    version: '5.3.1',
    url: 'https://sourceforge.net/projects/qbittorrent/files/qbittorrent-win32/qbittorrent-5.3.1/qbittorrent_5.3.1_x64_setup.exe/download',
    file: 'qbittorrent_5.3.1_x64_setup.exe',
    sha256: '836d0f415fdf195cb861a3bc88ac603d2bf4480f78a334d512ad0e458e7c8db5',
    size: 50567475,
    kind: 'nsis',
    args: ['/S'],
  },
  tailscale: {
    version: '1.98.10',
    url: 'https://pkgs.tailscale.com/stable/tailscale-setup-1.98.10-amd64.msi',
    file: 'tailscale-setup-1.98.10-amd64.msi',
    sha256: 'a66919f0e4a2008ad47a666ba041db3a986e41692ad00e743237e65c7a1f4fda',
    size: 36498944,
    kind: 'msi',
    args: ['/qn', '/norestart'],
  },
};

/** The biggest download accepted for any recipe: its pinned size plus a little, never open-ended. */
export const maxBytes = (recipe) => Math.ceil(recipe.size * 1.02) + 1024;
