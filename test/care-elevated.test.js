// The permissions the installer adds for the care, inside the one elevated script: failure actions and ONE ACE for the user on
// the services of what the app installed. The PowerShell is tried for real (PowerShell only, on Windows) but with `sc.exe` replaced
// by a fake before it runs, and the test checks first that the text has no `sc.exe` left: no real service is ever touched.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { runCommand } from '../backend/setup/cli.js';
import { CARE_ACE_RIGHTS, CARE_SERVICE_IDS, SDDL_FUNCTION_TEXT, USER_SID, careAce, careLines, installScript } from '../backend/setup/elevated.js';
import { RECIPES } from '../backend/setup/recipes.js';
import { elevatedSpawn, fakeDeps, fakePlatform } from './setup-fakes.js';

const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const ACE = `(A;;LCRPWPLO;;;${SID})`;
const windows = process.platform === 'win32';

test('the care permissions: failure actions and one ACE for the user, only on the four services, query-start-stop and nothing more', () => {
  const lines = careLines({ sid: SID, services: ['radarr', 'sonarr', 'prowlarr', 'bazarr'] }).join('\n');
  for (const service of ['Radarr', 'Sonarr', 'Prowlarr', 'Bazarr']) {
    assert.ok(lines.includes(`& sc.exe failure '${service}' 'reset=' '86400' 'actions=' 'restart/60000/restart/60000/restart/300000'`), service);
    assert.ok(lines.includes(`& sc.exe sdshow '${service}'`));
    assert.ok(lines.includes(`& sc.exe sdset '${service}' $wanted`));
    assert.ok(lines.includes(`Say 'care:${service.toLowerCase()}' 'done' ''`));
  }
  assert.equal(CARE_ACE_RIGHTS, 'LCRPWPLO');
  assert.equal(careAce(SID), ACE);
  assert.ok(lines.includes(`'${ACE}'`));
  // No right to change the configuration, delete or take ownership, and not for everybody.
  assert.ok((lines.match(/\(A;[^)]*\)/g) ?? []).length >= 4);
  for (const found of lines.match(/\(A;[^)]*\)/g) ?? []) assert.equal(found, ACE);
  // The ids that are not on the list are ignored.
  assert.equal(careLines({ sid: SID, services: ['qbittorrent', 'tailscale', 'seerr'] }).length, 0);
  assert.equal(careLines(null).length, 0);
  assert.deepEqual(CARE_SERVICE_IDS, ['jellyfin', 'radarr', 'sonarr', 'prowlarr', 'bazarr']);
  const media = careLines({ sid: SID, services: ['jellyfin'] }).join('\n');
  assert.ok(media.includes("if (Get-Service -Name 'JellyfinServer'") && media.includes("sc.exe sdset 'JellyfinServer' $wanted"));
  const only = careLines({ sid: SID, services: ['sonarr'] }).join('\n');
  assert.ok(only.includes("'Sonarr'") && !only.includes("'Radarr'"));
});

test('an invalid SID writes no permission at all, whatever it looks like', () => {
  for (const sid of [undefined, null, '', 'S-1-5-18', 'S-1-1-0', 'S-1-5-32-544', 'S-1-12-1-1-2-3-4', `${SID}; Remove-Item C:\\ -Recurse`, `${SID}')(A;;GA;;;WD`, ` ${SID}`, `${SID}\n`, 'S-1-5-21-', 'S-1-5-21-abc', 42, ['S-1-5-21-1']]) {
    const lines = careLines({ sid, services: ['radarr', 'sonarr'] });
    assert.deepEqual(lines, ["Say '_' 'care-skipped' ''"], String(sid));
    assert.ok(!lines.join('').includes('sc.exe'));
  }
  assert.equal(USER_SID.test(SID), true);
  assert.equal(USER_SID.test('S-1-5-21-1-2-3-500'), true);
});

test('in the whole script the care comes after the services, before the firewall, with literal values and the function defined once', () => {
  const script = installScript({ steps: [], services: ['radarr'], care: { sid: SID, services: ['radarr'] }, firewall: { app: 8797, jellyfin: false, tailscale: false } });
  assert.ok(script.indexOf("Say 'svc:radarr' 'started'") < script.indexOf('sc.exe failure'));
  assert.ok(script.indexOf('sc.exe failure') < script.indexOf('Set-ServerFirewallRule \'LP Cine Vault 2.0 - App\''));
  assert.equal(script.split('function Get-ServerSddlWithAce').length - 1, 1);
  assert.ok(!/%USERPROFILE%|%APPDATA%|\$env:(APPDATA|USERPROFILE|LOCALAPPDATA)/i.test(script));
  const without = installScript({ steps: [], firewall: { app: 8797, jellyfin: false, tailscale: false } });
  assert.ok(!without.includes('sc.exe'));
});

// ---------- The PowerShell itself, with a fake sc.exe ----------

const ORIGINAL = 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)';
const WITH_SACL = `${ORIGINAL}S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)`;

/** Runs the care block of the script for each scenario with `sc.exe` swapped for a fake that records and answers from memory. */
function runScenarios(scenarios) {
  const block = careLines({ sid: SID, services: ['radarr'] }).join('\r\n');
  assert.ok(block.includes('sc.exe'));
  const faked = block.replaceAll('sc.exe', 'Invoke-FakeSc');
  assert.ok(!faked.includes('sc.exe'), 'nothing real is left in the text that runs');
  const program = [
    "$ErrorActionPreference = 'Stop'",
    SDDL_FUNCTION_TEXT,
    '$script:events = @()',
    'function Say($step, $status, $text) { $script:events += ,@([string]$step, [string]$status, [string]$text) }',
    'function Invoke-FakeSc {',
    '  $script:calls += ,($args -join " | ")',
    '  if ($args[0] -eq "failure") { $global:LASTEXITCODE = $script:failureCode; return }',
    '  if ($args[0] -eq "sdshow") { $global:LASTEXITCODE = 0; "" ; $script:sd ; "" ; return }',
    '  if ($args[0] -eq "sdset") { $script:sd = $args[2]; $global:LASTEXITCODE = 0; return }',
    '}',
    `$scenarios = '${JSON.stringify(scenarios).replaceAll("'", "''")}' | ConvertFrom-Json`,
    "$block = @'",
    faked,
    "'@",
    '$out = @()',
    'foreach ($s in $scenarios) {',
    '  $script:calls = @(); $script:events = @(); $script:sd = [string]$s.sd; $script:failureCode = [int]$s.failureCode',
    '  Invoke-Expression $block',
    '  $out += [pscustomobject]@{ name = $s.name; calls = @($script:calls); events = @($script:events | ForEach-Object { ,@($_) }); sd = $script:sd }',
    '}',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'ConvertTo-Json -InputObject @($out) -Depth 6 -Compress',
  ].join('\r\n');
  const encoded = Buffer.from(program, 'utf16le').toString('base64');
  const stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
  return JSON.parse(stdout);
}

test('PowerShell: one ACE is added to the DACL, the SACL and the other ACEs stay, a second run adds nothing, and failures are reported', { skip: !windows && 'solo se prueba con PowerShell de Windows' }, () => {
  const results = Object.fromEntries(runScenarios([
    { name: 'sacl', sd: WITH_SACL, failureCode: 0 },
    { name: 'again', sd: `${ORIGINAL}${ACE}S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)`, failureCode: 0 },
    { name: 'nosacl', sd: ORIGINAL, failureCode: 0 },
    { name: 'flags', sd: `D:PAI(A;;LCRPWP;;;SY)S:NO_ACCESS_CONTROL`, failureCode: 0 },
    { name: 'nodacl', sd: 'S:(AU;FA;GA;;;WD)', failureCode: 0 },
    { name: 'failurecode', sd: ORIGINAL, failureCode: 5 },
  ]).map((r) => [r.name, r]));
  const sdOf = (r) => r.sd;
  const count = (text, part) => text.split(part).length - 1;

  // With a SACL: the new ACE goes at the end of the DACL, just before the SACL; nothing else changes.
  assert.equal(sdOf(results.sacl), `${ORIGINAL}${ACE}S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)`);
  assert.deepEqual(results.sacl.calls.map((c) => c.split(' | ')[0]), ['failure', 'sdshow', 'sdset']);
  assert.equal(results.sacl.calls[0], 'failure | Radarr | reset= | 86400 | actions= | restart/60000/restart/60000/restart/300000');
  assert.deepEqual(results.sacl.events.map((e) => [e[0], e[1]]), [['care:radarr', 'done']]);
  // Already there: not duplicated, and not even written.
  assert.equal(count(sdOf(results.again), ACE), 1);
  assert.ok(!results.again.calls.some((c) => c.startsWith('sdset')));
  // Without a SACL: at the end. With flags: kept.
  assert.equal(sdOf(results.nosacl), `${ORIGINAL}${ACE}`);
  assert.equal(sdOf(results.flags), `D:PAI(A;;LCRPWP;;;SY)${ACE}S:NO_ACCESS_CONTROL`);
  // No DACL: nothing is written and it is said.
  assert.ok(!results.nodacl.calls.some((c) => c.startsWith('sdset')));
  assert.equal(results.nodacl.events[0][1], 'failed');
  // `sc failure` fails: reported, and the permission is not touched.
  assert.equal(results.failurecode.events[0][1], 'failed');
  assert.ok(!results.failurecode.calls.some((c) => c.startsWith('sdset')));
});

test('PowerShell: the function alone never loses what was there, whatever the descriptor', { skip: !windows && 'solo se prueba con PowerShell de Windows' }, () => {
  const descriptors = [WITH_SACL, ORIGINAL, `O:SYG:SY${WITH_SACL}`, `D:(A;;GA;;;SY)S:AI(AU;FA;GA;;;WD)(AU;FA;GR;;;SY)`];
  const program = [
    SDDL_FUNCTION_TEXT,
    `$ace = '${ACE}'`,
    `$list = '${JSON.stringify(descriptors)}' | ConvertFrom-Json`,
    '$r = @(); foreach ($d in $list) { $a = Get-ServerSddlWithAce $d $ace; $b = Get-ServerSddlWithAce $a $ace; $r += [pscustomobject]@{ before = $d; after = $a; twice = $b } }',
    'ConvertTo-Json -InputObject @($r) -Compress',
  ].join('\r\n');
  const out = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(program, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 60_000, windowsHide: true }));
  for (const { before, after, twice } of out) {
    assert.equal(twice, after, 'a second time changes nothing');
    assert.equal(after.split(ACE).length - 1, 1);
    // Take the ACE out and what is left is exactly what was there.
    assert.equal(after.replace(ACE, ''), before);
  }
});

// ---------- The installer asks for it ----------

async function installScene({ sid, installed = {} } = {}) {
  const state = { installed };
  const platform = fakePlatform({ state });
  platform.spawn = elevatedSpawn(state, async () => 3); // The person says no: the script stays on disk to be read.
  if (sid !== undefined) platform.currentSid = async () => sid;
  const made = [];
  const missing = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const sha = Object.fromEntries(Object.values(RECIPES).map((r) => [r.file, r.sha256]));
  const built = await fakeDeps({ platform, extra: { mkdir: async (folder) => made.push(folder), stat: async () => { throw missing(); }, readdir: async () => { throw missing(); }, hasher: async (file) => sha[path.basename(file)] ?? 'otro' } });
  const realStat = (await import('node:fs/promises')).stat;
  built.deps.stat = async (p) => {
    if (String(p).startsWith(built.root)) return realStat(p);
    throw missing();
  };
  await mkdir(built.deps.workDir, { recursive: true });
  for (const r of Object.values(RECIPES)) await writeFile(path.join(built.deps.workDir, r.file), 'x');
  return built;
}
const REQUEST = { acceptLicenses: true, user: 'ana.test', password: 'una-clave-inventada-77', folders: { movies: 'D:\\Media\\Peliculas', series: 'D:\\Media\\Series', downloads: 'D:\\Media\\Descargas' }, tailscale: false };

test('the installer reads the user\'s SID before the Windows prompt and gives the care permissions only to what it installed', async () => {
  const s = await installScene({ installed: { jellyfin: '10.11.0', qbittorrent: '5.1.0' } });
  try {
    await runCommand('install', REQUEST, s.deps, s.write);
    const script = await readFile(path.join(s.deps.workDir, 'instalar.ps1'), 'utf8');
    for (const service of ['Radarr', 'Sonarr', 'Prowlarr', 'Bazarr']) assert.ok(script.includes(`& sc.exe failure '${service}'`), service);
    assert.ok(script.includes(`'(A;;LCRPWPLO;;;S-1-5-21-1-2-3-1001)'`));
    assert.ok(!script.includes("sc.exe failure 'Jellyfin"));
    assert.ok(!script.includes(REQUEST.password));
  } finally {
    await s.cleanup();
  }
  // A program that was already there is not ours: its service is not touched.
  const other = await installScene({ installed: { radarr: '6.4.4' } });
  try {
    await runCommand('install', REQUEST, other.deps, other.write);
    const script = await readFile(path.join(other.deps.workDir, 'instalar.ps1'), 'utf8');
    assert.ok(!script.includes("sc.exe failure 'Radarr'"));
    assert.ok(script.includes("sc.exe failure 'Sonarr'"));
  } finally {
    await other.cleanup();
  }
});

test('with a SID that is not a local user\'s, the install goes on with no care permission', async () => {
  for (const sid of [null, 'S-1-12-1-1-2-3-4']) {
    const s = await installScene({ sid });
    try {
      await runCommand('install', REQUEST, s.deps, s.write);
      const script = await readFile(path.join(s.deps.workDir, 'instalar.ps1'), 'utf8');
      assert.ok(!script.includes('sc.exe'));
      assert.ok(script.includes("'care-skipped'"));
      assert.ok(await stat(path.join(s.deps.workDir, 'instalar.ps1')));
    } finally {
      await s.cleanup();
    }
  }
});
