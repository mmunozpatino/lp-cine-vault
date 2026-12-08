// The parts of the installer engine that need no PC: recipes, folders, output, secrets, downloads, the elevated script, the files
// of the data folder and what the app reads from them. All data is invented.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { readOwnConfig } from '../backend/own-config.js';
import { createSharedConfigReader, readSharedConfig } from '../backend/bot/shared-config.js';
import ports from '../backend/ports.cjs';
import { downloadRecipe } from '../backend/setup/download.js';
import { ADMIN_DENIED_CODE, APP_RULE, JELLYFIN_RULE, installScript, parseProgress, remoteAddresses, runAsAdmin } from '../backend/setup/elevated.js';
import { checkFolders, cleanPath } from '../backend/setup/folders.js';
import { PROGRAMS, REQUIRED_IDS, wantedIds } from '../backend/setup/programs.js';
import { RECIPES, maxBytes } from '../backend/setup/recipes.js';
import { generateCredentials, readPrograms, readSetup, updateSetup, writePrograms } from '../backend/setup/state.js';
import { createEmitter, forgetSecrets, ps, redact, registerSecret } from '../backend/setup/util.js';
import { GB, elevatedSpawn, tempDir } from './setup-fakes.js';

test('the program list is the six required, and Tailscale only when asked', () => {
  assert.deepEqual(REQUIRED_IDS, ['jellyfin', 'radarr', 'sonarr', 'prowlarr', 'qbittorrent', 'bazarr']);
  assert.deepEqual(wantedIds(), REQUIRED_IDS);
  assert.ok(wantedIds({ tailscale: true }).includes('tailscale'));
  assert.ok(!PROGRAMS.some((p) => /seerr|git/i.test(p.id)));
});

test('every recipe is pinned: https from its official place, a SHA-256, a size and a silent way to run it', () => {
  for (const id of wantedIds({ tailscale: true })) {
    const recipe = RECIPES[id];
    assert.ok(recipe, id);
    assert.match(recipe.url, /^https:\/\/(github\.com\/|repo\.jellyfin\.org\/|sourceforge\.net\/|pkgs\.tailscale\.com\/)/, id);
    assert.match(recipe.sha256, /^[0-9a-f]{64}$/, id);
    assert.ok(recipe.size > 1_000_000, id);
    assert.ok(['inno', 'nsis', 'msi'].includes(recipe.kind), id);
    assert.ok(recipe.args.length > 0, id);
    assert.ok(recipe.version && recipe.file, id);
    assert.ok(maxBytes(recipe) > recipe.size && maxBytes(recipe) < recipe.size * 1.05, id);
  }
  assert.ok(RECIPES.radarr.args.includes('/VERYSILENT'));
  assert.deepEqual(RECIPES.qbittorrent.args, ['/S']);
  assert.ok(RECIPES.tailscale.args.includes('/qn'));
});

test('folders: system folders, nesting and missing disks are errors; what exists is only reported', () => {
  const disk = { root: 'D:\\', fs: 'NTFS', free: 500 * GB, network: false };
  const fact = { exists: true, isDir: true, disk, subfolders: 0 };
  const good = { 'D:\\Media\\Peliculas': fact, 'D:\\Media\\Series': fact, 'D:\\Media\\Descargas': fact };
  const ok = checkFolders({ movies: 'D:\\Media\\Peliculas', series: 'D:\\Media\\Series', downloads: 'D:\\Media\\Descargas' }, good);
  assert.equal(ok.ok, true);
  const nested = checkFolders({ movies: 'D:\\Media', series: 'D:\\Media\\Series', downloads: 'D:\\Media\\Descargas' }, { ...good, 'D:\\Media': fact });
  assert.equal(nested.ok, false);
  const system = checkFolders({ movies: 'C:\\Windows\\Peliculas', series: 'D:\\Media\\Series', downloads: 'D:\\Media\\Descargas' }, { ...good, 'C:\\Windows\\Peliculas': fact });
  assert.equal(system.ok, false);
  const noDisk = checkFolders({ movies: 'Q:\\Peliculas', series: 'D:\\Media\\Series', downloads: 'D:\\Media\\Descargas' }, good);
  assert.equal(noDisk.ok, false);
  assert.equal(cleanPath('\\\\servidor\\carpeta'), null);
  assert.equal(cleanPath('D:/Media/Peliculas/'), 'D:\\Media\\Peliculas');
  assert.equal(cleanPath('D:\\a"b'), null);
});

test('output: one JSON line per event, and the error never carries a secret or the user name', () => {
  registerSecret('clave-inventada-12345');
  const lines = [];
  const emit = createEmitter((text) => lines.push(JSON.parse(text)));
  emit.step('download', 'running', 'Bajando', 10);
  emit.admin();
  emit.fail(Object.assign(new Error('falló con clave-inventada-12345'), { code: 'x', title: 'Titulo', detail: 'password=otra-cosa-larga' }));
  forgetSecrets();
  assert.deepEqual(lines.map((l) => l.type), ['step', 'admin', 'result']);
  assert.equal(lines[2].ok, false);
  assert.ok(!JSON.stringify(lines[2]).includes('clave-inventada-12345'));
  assert.ok(!JSON.stringify(lines[2]).includes('otra-cosa-larga'));
  assert.equal(redact('el bot 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA ya'), 'el bot *** ya');
});

test('ps() quotes anything as one literal PowerShell string', () => {
  assert.equal(ps("it's"), "'it''s'");
  assert.equal(ps('C:\\Mi carpeta\\x'), "'C:\\Mi carpeta\\x'");
  // A value that tries to leave the quotes stays inside them.
  const nasty = "x'; Remove-Item C:\\ -Recurse; '";
  assert.equal(ps(nasty), "'x''; Remove-Item C:\\ -Recurse; '''");
});

test('the elevated script: literal paths, hash checked again, narrow firewall, long function names', () => {
  const script = installScript({
    steps: [{ id: 'radarr', file: "C:\\ProgramData\\LP Cine's\\Radarr.exe", sha256: RECIPES.radarr.sha256, kind: 'inno', args: RECIPES.radarr.args, zip: false }],
    services: ['radarr'],
    narrow: ['C:\\ProgramData\\Radarr'],
    dropRules: ['Bazarr'],
    grants: [{ id: 'radarr', folders: ['D:\\Media\\Descargas'] }],
    firewall: { app: 8797, jellyfin: 8096, tailscale: false },
  });
  assert.ok(script.includes("'C:\\ProgramData\\LP Cine''s\\Radarr.exe'"));
  assert.ok(script.includes(`Test-ServerFile $file '${RECIPES.radarr.sha256}'`));
  assert.ok(script.includes(`Set-ServerFirewallRule '${APP_RULE}' 8797 @('LocalSubnet')`));
  assert.ok(script.includes(`Set-ServerFirewallRule '${JELLYFIN_RULE}' 8096 @('LocalSubnet')`));
  assert.ok(!/100\.64/.test(script));
  assert.ok(!/%USERPROFILE%|%APPDATA%|\$env:(APPDATA|USERPROFILE|LOCALAPPDATA)/i.test(script));
  assert.ok(!/(^|\s)(Uninstall|Install)\(/.test(script));
  assert.ok(script.includes('/grant'));
  // Never recursive over the person's folders: only over the programs' own ones in ProgramData.
  for (const l of script.split('\n').filter((x) => /icacls/.test(x) && /\/T\b/.test(x))) assert.match(l, /icacls\.exe 'C:\\ProgramData\\(Radarr|Sonarr|Prowlarr)' \/grant '\*S-1-5-19:/);
  assert.ok(!/-RemoteAddress\s+('?Any'?|\*)/i.test(script));
  const withTailscale = installScript({ steps: [], firewall: { app: 8797, jellyfin: false, tailscale: true } });
  assert.ok(withTailscale.includes("'100.64.0.0/10'"));
  assert.deepEqual(remoteAddresses(true), ['LocalSubnet', '100.64.0.0/10']);
});

test('admin rights: a refused prompt is reported as denied, an accepted one is not', async () => {
  const dir = await tempDir();
  try {
    const state = { launches: [] };
    const denied = await runAsAdmin({ spawn: elevatedSpawn(state, async () => ADMIN_DENIED_CODE), work: dir, name: 'x.ps1', text: 'Write-Output 1', pollMs: 5 });
    assert.equal(denied.denied, true);
    assert.equal(denied.events.length, 0);
    const script = await readFile(path.join(dir, 'x.ps1'));
    assert.deepEqual([...script.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const args = state.launches[0].args.join(' ');
    assert.ok(args.includes('-Verb RunAs'));
    const accepted = await runAsAdmin({
      spawn: elevatedSpawn(state, async () => {
        await writeFile(path.join(dir, 'progress.jsonl'), `${JSON.stringify({ step: '_', status: 'started', text: '' })}\n`);
        return 0;
      }),
      work: dir,
      name: 'y.ps1',
      text: 'x',
      pollMs: 5,
    });
    assert.equal(accepted.denied, false);
    assert.equal(accepted.events[0].status, 'started');
  } finally {
    await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true }));
  }
  assert.deepEqual(parseProgress('{"a":1}\nbasura\n\n{"b":2}'), [{ a: 1 }, { b: 2 }]);
});

test('downloads: a wrong hash is refused, three tries on a cut connection, a good file is kept', async () => {
  const dir = await tempDir();
  const body = Buffer.from('instalador de prueba');
  const recipe = { url: 'https://example.invalid/x.exe', sha256: createHash('sha256').update(body).digest('hex'), size: body.length };
  const respond = (data) => async () => ({ ok: true, status: 200, body: new Blob([data]).stream() });
  try {
    const bad = path.join(dir, 'bad.exe');
    await assert.rejects(downloadRecipe({ recipe, file: bad, fetchImpl: respond(Buffer.from('otra cosa')), sleep: async () => {} }), /no coincide/);
    await assert.rejects(stat(bad));
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      if (calls < 3) throw new Error('red');
      return respond(body)();
    };
    const good = path.join(dir, 'good.exe');
    assert.equal(await downloadRecipe({ recipe, file: good, fetchImpl: flaky, sleep: async () => {} }), 'downloaded');
    assert.equal(calls, 3);
    // Run again: the file is there with the right hash, so nothing is downloaded.
    assert.equal(await downloadRecipe({ recipe, file: good, fetchImpl: async () => assert.fail('no debía bajar'), sleep: async () => {} }), 'cached');
    // More than expected is cut.
    const big = path.join(dir, 'big.exe');
    await assert.rejects(downloadRecipe({ recipe, file: big, fetchImpl: respond(Buffer.alloc(body.length + 5000)), sleep: async () => {} }));
  } finally {
    await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true }));
  }
});

test('setup.json and programs.json: atomic, installedByUs kept, credentials random and never in setup.json', async () => {
  const dir = await tempDir();
  try {
    assert.equal(await readSetup(dir), null);
    await updateSetup(dir, { state: 'started', installedByUs: ['radarr', 'radarr'], folders: { movies: 'D:\\M' } }, { now: () => new Date('2026-01-01T00:00:00Z') });
    const next = await updateSetup(dir, { installedByUs: ['radarr', 'sonarr'] });
    assert.deepEqual(next.installedByUs, ['radarr', 'sonarr']);
    assert.equal(next.startedAt, '2026-01-01T00:00:00.000Z');
    const a = generateCredentials();
    const b = generateCredentials();
    assert.notEqual(a.password, b.password);
    assert.ok(a.password.length >= 20);
    await writePrograms(dir, { radarr: a, qbittorrent: { ...b, apiKey: 'k' } });
    const read = await readPrograms(dir);
    assert.equal(read.radarr.password, a.password);
    assert.equal(read.qbittorrent.apiKey, 'k');
    assert.ok(!(await readFile(path.join(dir, 'setup.json'), 'utf8')).includes(a.password));
  } finally {
    await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true }));
  }
});

test('the app reads its own folders and ports only from a finished install, never from an adopted server', async () => {
  const dir = await tempDir();
  try {
    await mkdir(dir, { recursive: true });
    const files = {};
    const read = (file) => {
      const name = path.basename(file);
      if (!(name in files)) throw new Error('no existe');
      return files[name];
    };
    assert.deepEqual(readOwnConfig(dir, { read }), {});
    files['setup.json'] = JSON.stringify({ state: 'done', mode: 'existing', folders: { movies: 'D:\\Pelis', series: 'D:\\Series' } });
    assert.deepEqual(readOwnConfig(dir, { read }), {});
    files['setup.json'] = JSON.stringify({ state: 'started', mode: 'install', folders: { movies: 'D:\\Pelis', series: 'D:\\Series' } });
    assert.deepEqual(readOwnConfig(dir, { read }), {});
    files['setup.json'] = JSON.stringify({ state: 'done', mode: 'install', folders: { movies: 'D:\\Pelis', series: 'D:\\Series', downloads: 'D:\\Bajadas' }, ports: { radarr: 7979, sonarr: 80, bazarr: 'x' } });
    files['programs.json'] = JSON.stringify({ qbittorrent: { username: 'u', password: 'p', apiKey: 'clave-qbit' } });
    const own = readOwnConfig(dir, { read });
    assert.deepEqual(own.ports, { radarr: 7979 });
    assert.equal(own.folders.movies, 'D:\\Pelis');
    assert.equal(own.library.moviesFolder, 'D:\\Pelis');
    assert.equal(own.library.movieProfile, '1080 and up');
    assert.equal(own.qbittorrentApiKey, 'clave-qbit');
    files['setup.json'] = '{ roto';
    assert.deepEqual(readOwnConfig(dir, { read }), {});
  } finally {
    await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true }));
  }
});

test('shared config: what the installer wrote wins; with no installer data the result is what it was', () => {
  const botFile = JSON.stringify({ ports: { radarr: 7000, sonarr: 8000 }, library: { moviesFolder: 'F:\\Movies\\_inbox' }, telegramToken: 'no-debe-salir', qbittorrentApiKey: 'vieja' });
  const common = { find: () => 'x', read: () => botFile };
  const before = readSharedConfig(common);
  assert.deepEqual(Object.keys(before).sort(), ['library', 'ports', 'qbittorrentApiKey']);
  assert.deepEqual(readSharedConfig({ ...common, own: () => ({}) }), before);
  const merged = readSharedConfig({ ...common, own: () => ({ ports: { radarr: 7979 }, library: { moviesFolder: 'D:\\Pelis' }, qbittorrentApiKey: 'nueva', telegramToken: 'tampoco' }) });
  assert.deepEqual(merged.ports, { radarr: 7979, sonarr: 8000 });
  assert.equal(merged.library.moviesFolder, 'D:\\Pelis');
  assert.equal(merged.qbittorrentApiKey, 'nueva');
  assert.ok(!JSON.stringify(merged).includes('no-debe-salir') && !JSON.stringify(merged).includes('tampoco'));
  // An own() that fails changes nothing.
  assert.deepEqual(readSharedConfig({ ...common, own: () => { throw new Error('x'); } }), before);
  assert.equal(typeof createSharedConfigReader({ ...common, own: () => ({}) })(), 'object');
});

test('ports: the port the installer chose is used, and without its data nothing changes', async () => {
  const dir = await tempDir();
  try {
    await writeFile(path.join(dir, 'setup.json'), JSON.stringify({ state: 'done', mode: 'install', ports: { qbittorrent: 8081 } }));
    const withOwn = ports.createPortReader({ home: path.join(dir, 'sin-casa'), ownDir: dir })();
    assert.equal(withOwn.qbittorrent, 8081);
    assert.equal(withOwn.radarr, 7878);
    const without = ports.createPortReader({ home: path.join(dir, 'sin-casa') })();
    assert.equal(without.qbittorrent, 8080);
  } finally {
    await import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true }));
  }
});

test('the engine never adds indexers, and never deletes or moves anything in the chosen folders', async () => {
  const { readdir } = await import('node:fs/promises');
  const dir = new URL('../backend/setup/', import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.js'))) {
    const text = await readFile(new URL(file, dir), 'utf8');
    assert.doesNotMatch(text, /['"`]\/indexer['"`]\s*,\s*[{[]/, `${file}: agrega indexadores`);
    assert.doesNotMatch(text, /'POST',\s*'\/indexer/, file);
  }
  // The only places that remove files are the uninstaller and the work folder; the folder creator only makes missing ones.
  const install = await readFile(new URL('install.js', dir), 'utf8');
  assert.doesNotMatch(install, /\b(unlink|rmdir)\b/);
  assert.equal([...install.matchAll(/d\.rm\(([^)]*)\)/g)].every((m) => /work|progress/.test(m[1])), true);
});

test('qBittorrent keeps only a salted PBKDF2 hash of the password, never the password', async () => {
  const { qbitPasswordHash } = await import('../backend/setup/qbit.js');
  const a = qbitPasswordHash('clave-de-prueba-123');
  const b = qbitPasswordHash('clave-de-prueba-123');
  assert.match(a, /^@ByteArray\([A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+\)$/);
  assert.notEqual(a, b);
  assert.ok(!a.includes('clave-de-prueba-123'));
});

test('qBittorrent: the WebUI settings are read and written in the old and in the new place (5.3)', async () => {
  const { webUiEntries, webUiGet, webUiSet } = await import('../backend/setup/qbit.js');
  const old = '[Preferences]\r\nWebUI\\Enabled=true\r\nWebUI\\Username=ana\r\n';
  const moved = '[Meta]\r\nMigrationVersion=12\r\n\r\n[WebUI]\r\nEnabled=true\r\nPort=8080\r\nUsername=ana\r\n\r\n[Preferences]\r\nWebUI\\UPnP=false\r\n';
  for (const text of [old, moved]) {
    assert.equal(webUiGet(text, 'Username'), 'ana');
    const next = webUiSet(text, webUiEntries('beto', '@ByteArray(x:y)', 8080));
    assert.equal(webUiGet(next, 'Username'), 'beto');
    assert.equal(webUiGet(next, 'Address'), '127.0.0.1');
  }
  assert.ok(!/WebUI\\Username/.test(webUiSet(moved, webUiEntries('beto', 'x'))));
});
