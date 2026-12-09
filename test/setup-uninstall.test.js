// Uninstalling is the dangerous part of the engine, so it is tested the most: only what the engine installed, never the library,
// never through a link, and nothing runs when something is wrong. The "elevated" run is a fake; no real program is touched.
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { PROGRAMS } from '../backend/setup/programs.js';
import { readSetup, updateSetup } from '../backend/setup/state.js';
import { SetupError } from '../backend/setup/util.js';
import { parseUninstallRequest, pathsToDelete, removeTree, runUninstall, targets, uninstallBlockers, uninstallPlan, uninstallScript } from '../backend/setup/uninstall.js';
import { elevatedSpawn, fakeDeps, fakePlatform, tempDir } from './setup-fakes.js';

const exists = (p) => stat(p).then(() => true, () => false);
const FOLDERS = { movies: 'D:\\Media\\Peliculas', series: 'D:\\Media\\Series', downloads: 'D:\\Media\\Descargas' };
const T = targets({ appData: 'X:\\fake\\AppData\\Roaming', localAppData: 'X:\\fake\\AppData\\Local' });

test('the request needs the confirmation, a boolean for the settings and known program ids only', () => {
  assert.equal(parseUninstallRequest(null), null);
  assert.equal(parseUninstallRequest({ programs: ['radarr'], wipeSettings: false }), null);
  assert.equal(parseUninstallRequest({ programs: ['radarr'], wipeSettings: 'si', confirm: true }), null);
  assert.equal(parseUninstallRequest({ programs: ['radarr', 'seerr'], wipeSettings: false, confirm: true }), null);
  assert.equal(parseUninstallRequest({ programs: ['../x'], wipeSettings: false, confirm: true }), null);
  assert.deepEqual(parseUninstallRequest({ programs: ['radarr', 'radarr'], wipeSettings: true, confirm: true }), { programs: ['radarr'], wipeSettings: true });
});

test('nothing that touches movies, series or downloads is ever deleted, in either direction, ignoring case', () => {
  const all = PROGRAMS.map((p) => p.id);
  // The real targets never touch D:\Media\...
  assert.deepEqual(uninstallBlockers(pathsToDelete(all, { wipeSettings: true, dataDir: 'C:\\Users\\invitada\\.lp-cine-vault-2' }, T), FOLDERS), []);
  // A folder that holds the library.
  assert.ok(uninstallBlockers(['D:\\Media'], FOLDERS).length >= 1);
  assert.ok(uninstallBlockers(['d:\\MEDIA\\peliculas'], FOLDERS).length >= 1);
  // Inside the library.
  assert.ok(uninstallBlockers(['D:\\Media\\Series\\Alguna'], FOLDERS).length >= 1);
  // Downloads too.
  assert.ok(uninstallBlockers(['D:\\Media\\Descargas'], FOLDERS).length >= 1);
  // A whole disk, whatever the folders.
  assert.ok(uninstallBlockers(['D:\\'], FOLDERS).length >= 1);
  assert.ok(uninstallBlockers(['C:'], null).length >= 1);
  // A library in the program's own folder or in the data folder.
  assert.ok(uninstallBlockers(['C:\\ProgramData\\Radarr\\bin'], { movies: 'C:\\ProgramData\\Radarr\\bin\\Pelis' }).length >= 1);
  assert.ok(uninstallBlockers(['C:\\Users\\invitada\\.lp-cine-vault-2'], { downloads: 'C:\\Users\\invitada\\.lp-cine-vault-2\\Bajadas' }).length >= 1);
  assert.deepEqual(uninstallBlockers(['C:\\ProgramData\\Radarr'], { movies: 'C:\\ProgramData\\RadarrOtro' }), []);
});

test('the uninstall script has only literal paths from the fixed list, long function names and a link-safe deleter', () => {
  const script = uninstallScript({ ids: ['radarr', 'qbittorrent', 'jellyfin'], wipeSettings: true }, T);
  assert.ok(!/%\w+%|\$env:/i.test(script));
  assert.ok(!/function Uninstall\b/i.test(script));
  assert.ok(!/(^|\s)Uninstall(\s|$)/m.test(script));
  assert.ok(script.includes('function Invoke-ServerUninstaller'));
  assert.ok(script.includes('ReparsePoint'));
  assert.ok(!/Remove-Item[^\n]*-Recurse/.test(script));
  assert.ok(!script.includes('D:\\Media'));
  // qBittorrent's per-user data is not in the elevated script (it belongs to the user): no wrong-account deletion.
  assert.ok(!script.includes('X:\\fake\\AppData'));
  assert.ok(script.includes("Remove-ServerTree 'C:\\ProgramData\\Radarr'"));
  // Without wipeSettings the settings stay.
  const keep = uninstallScript({ ids: ['radarr'], wipeSettings: false }, T);
  assert.ok(!keep.includes("Remove-ServerTree 'C:\\ProgramData\\Radarr'"));
  assert.ok(keep.includes("Remove-ServerTree 'C:\\ProgramData\\Radarr\\bin'"));
});

test('removeTree deletes a folder but never follows a link out of it', async () => {
  const root = await tempDir();
  try {
    const outside = path.join(root, 'biblioteca');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'pelicula.mkv'), 'datos');
    const victim = path.join(root, 'datos-programa');
    await mkdir(path.join(victim, 'sub'), { recursive: true });
    await writeFile(path.join(victim, 'sub', 'config.xml'), 'x');
    let linked = true;
    try {
      await symlink(outside, path.join(victim, 'enlace'), 'junction');
    } catch {
      linked = false;
    }
    await removeTree(victim);
    assert.equal(await exists(victim), false);
    assert.equal(await readFile(path.join(outside, 'pelicula.mkv'), 'utf8'), 'datos', linked ? 'la carpeta enlazada se salvó' : 'sin enlaces en esta PC');
    // A path that does not exist is not an error.
    await removeTree(path.join(root, 'no-existe'));
  } finally {
    await import('node:fs/promises').then((fs) => fs.rm(root, { recursive: true, force: true }));
  }
});

async function scene({ installedByUs = ['radarr', 'sonarr'], installed = { radarr: '6.4.4', sonarr: '4.0.20', prowlarr: '2.7.0' }, run, folders = FOLDERS } = {}) {
  const state = { installed: { ...installed } };
  const platform = fakePlatform({ state });
  const scripts = [];
  platform.spawn = elevatedSpawn(state, async (_command, args) => {
    const file = args.join(' ').match(/'-File','"([^"]+)"'/)?.[1] ?? null;
    const dir = file ? path.dirname(file) : null;
    if (file) scripts.push(await readFile(file, 'utf8'));
    return run ? run({ dir, state, scripts }) : 0;
  });
  const made = await fakeDeps({ platform });
  await updateSetup(made.deps.dataDir, { state: 'done', mode: 'install', installedByUs, folders });
  return { ...made, state, scripts };
}

const says = (dir, events) => writeFile(path.join(dir, 'progress.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);

test('uninstall: a program the engine did not install is refused and never reaches the script', async () => {
  const s = await scene({
    run: async ({ dir, state }) => {
      await says(dir, [{ step: '_', status: 'started', text: '' }, { step: 'radarr', status: 'removed', text: '' }]);
      delete state.installed.radarr;
      return 0;
    },
  });
  try {
    const result = await runUninstall({ programs: ['radarr', 'prowlarr'], wipeSettings: false, confirm: true }, s.deps);
    assert.deepEqual(result.removed, ['radarr']);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].id, 'prowlarr');
    assert.ok(!/Prowlarr/.test(s.scripts[0].replace(/ProgramData\\Prowlarr/g, '')) || !s.scripts[0].includes("Say 'prowlarr'"));
    assert.ok(!s.scripts[0].includes("Say 'prowlarr'"));
    assert.deepEqual((await readSetup(s.deps.dataDir)).installedByUs, ['sonarr']);
  } finally {
    await s.cleanup();
  }
});

test('uninstall: when the chosen folders overlap what would be deleted, nothing runs at all', async () => {
  const s = await scene({ folders: { movies: 'C:\\ProgramData\\Radarr\\bin\\Pelis', series: 'D:\\Media\\Series', downloads: 'D:\\Media\\Descargas' } });
  try {
    await assert.rejects(runUninstall({ programs: ['radarr'], wipeSettings: false, confirm: true }, s.deps), (e) => e instanceof SetupError && e.code === 'blocked');
    assert.equal(s.state.launches.length, 0);
  } finally {
    await s.cleanup();
  }
});

test('uninstall: a refused Windows prompt gives admin-denied and changes nothing', async () => {
  const s = await scene({ run: async () => 3 });
  try {
    const lines = [];
    await assert.rejects(runUninstall({ programs: ['radarr'], wipeSettings: true, confirm: true }, s.deps), (e) => e.code === 'admin-denied');
    assert.deepEqual((await readSetup(s.deps.dataDir)).installedByUs, ['radarr', 'sonarr']);
    assert.ok(await exists(s.deps.dataDir));
    void lines;
  } finally {
    await s.cleanup();
  }
});

test('uninstall: the result comes from looking at the PC again, not from the script', async () => {
  const s = await scene({
    run: async ({ dir }) => {
      await says(dir, [{ step: '_', status: 'started', text: '' }, { step: 'radarr', status: 'removed', text: '' }]);
      return 0; // radarr is still in the fake PC afterwards
    },
  });
  try {
    const result = await runUninstall({ programs: ['radarr'], wipeSettings: true, confirm: true }, s.deps);
    assert.deepEqual(result.removed, []);
    assert.match(result.failed[0].text, /sigue instalado/);
    // Not everything went: the data folder stays.
    assert.ok(await exists(s.deps.dataDir));
  } finally {
    await s.cleanup();
  }
});

test('uninstall with settings: the data folder goes only when every program went, and the library folders are never touched', async () => {
  const library = await tempDir('lpcv-library-');
  try {
    await writeFile(path.join(library, 'pelicula.mkv'), 'datos');
    const s = await scene({
      installedByUs: ['radarr'],
      installed: { radarr: '6.4.4' },
      run: async ({ dir, state }) => {
        await says(dir, [{ step: '_', status: 'started', text: '' }, { step: 'radarr', status: 'removed', text: '' }]);
        delete state.installed.radarr;
        return 0;
      },
    });
    try {
      await writeFile(path.join(s.deps.dataDir, 'auth.json'), '{}');
      const result = await runUninstall({ programs: ['radarr'], wipeSettings: true, confirm: true }, s.deps);
      assert.deepEqual(result.removed, ['radarr']);
      assert.equal(await exists(s.deps.dataDir), false);
      assert.equal(await readFile(path.join(library, 'pelicula.mkv'), 'utf8'), 'datos');
      assert.equal(s.state.launches.length, 1);
    } finally {
      await s.cleanup();
    }
  } finally {
    await import('node:fs/promises').then((fs) => fs.rm(library, { recursive: true, force: true }));
  }
});

test('uninstall plan: offers only what the engine installed and is still there, and says what is kept', async () => {
  const s = await scene({ installedByUs: ['radarr', 'sonarr', 'bazarr'], installed: { radarr: '6.4.4', prowlarr: '2.7.0' } });
  try {
    const plan = await uninstallPlan(s.deps);
    assert.deepEqual(plan.programs.map((p) => p.id), ['radarr']);
    assert.ok(plan.kept.some((t) => t.includes(FOLDERS.movies)));
    assert.ok(plan.kept.some((t) => /Prowlarr/.test(t) && /ya estaban/.test(t)));
    assert.equal(plan.downloads, FOLDERS.downloads);
  } finally {
    await s.cleanup();
  }
});

test('uninstall without the confirmation does nothing', async () => {
  const s = await scene();
  try {
    await assert.rejects(runUninstall({ programs: ['radarr'], wipeSettings: false }, s.deps), (e) => e.code === 'bad-input');
    assert.equal(s.state.launches.length, 0);
  } finally {
    await s.cleanup();
  }
});
