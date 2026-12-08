// The install command and the way the engine answers: the order of what it saves, blockers, the Windows permission prompt, adopting an
// existing server, Telegram without TMDB, and the shape of every output. Everything is faked: no folder outside a temporary one is
// ever created, and no program is ever started.
import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { COMMANDS, runCommand } from '../backend/setup/cli.js';
import { RECIPES } from '../backend/setup/recipes.js';
import { REQUIRED_IDS } from '../backend/setup/programs.js';
import { readSetup } from '../backend/setup/state.js';
import { checkTelegram, saveTelegram } from '../backend/setup/telegram.js';
import { elevatedSpawn, fakeDeps, fakePlatform } from './setup-fakes.js';
import { createWindowsPlatform } from '../backend/setup/windows.js';

const FOLDERS = { movies: 'D:\\Media\\Peliculas', series: 'D:\\Media\\Series', downloads: 'D:\\Media\\Descargas' };
const PASSWORD = 'una-clave-inventada-77';
const request = (extra = {}) => ({ acceptLicenses: true, user: 'ana.test', password: PASSWORD, folders: FOLDERS, tailscale: false, ...extra });
const exists = (p) => stat(p).then(() => true, () => false);

/** Deps where nothing outside the temporary folder is touched: mkdir is only recorded, stat finds nothing. */
async function scene({ busyPorts = [], installed = {}, run = null, extra = {} } = {}) {
  const state = { installed: { ...installed } };
  const platform = fakePlatform({ state, busyPorts });
  if (run) platform.spawn = elevatedSpawn(state, run);
  const made = [];
  const missing = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const sha = Object.fromEntries(Object.values(RECIPES).map((r) => [r.file, r.sha256]));
  const built = await fakeDeps({
    platform,
    extra: {
      mkdir: async (folder) => made.push(folder),
      stat: async () => {
        throw missing();
      },
      readdir: async () => {
        throw missing();
      },
      hasher: async (file) => sha[path.basename(file)] ?? 'otro',
      ...extra,
    },
  });
  // The "downloads" are already there (a cut run continues): one byte each, with the official hash by the fake hasher.
  const realStat = (await import('node:fs/promises')).stat;
  built.deps.stat = async (p) => {
    if (String(p).startsWith(built.root)) return realStat(p);
    throw missing();
  };
  const { mkdir } = await import('node:fs/promises');
  await mkdir(built.deps.workDir, { recursive: true });
  for (const r of Object.values(RECIPES)) await writeFile(path.join(built.deps.workDir, r.file), 'x');
  return { ...built, state, made };
}

const result = (lines) => lines.filter((l) => l.type === 'result');

test('every command answers with exactly one final result, and exit 1 when it failed', async () => {
  const s = await scene();
  try {
    assert.deepEqual(COMMANDS, ['inspect', 'check-folders', 'check-telegram', 'install', 'adopt', 'uninstall-plan', 'uninstall']);
    const code = await runCommand('no-existe', {}, s.deps, s.write);
    assert.equal(code, 1);
    assert.equal(result(s.lines).length, 1);
    assert.equal(s.lines.at(-1).ok, false);
    assert.equal(s.lines.at(-1).error.code, 'bad-command');
  } finally {
    await s.cleanup();
  }
});

test('the engine only runs on Windows', async () => {
  const s = await scene();
  try {
    s.deps.platform.name = 'linux';
    assert.equal(await runCommand('inspect', {}, s.deps, s.write), 1);
    assert.equal(s.lines.at(-1).error.code, 'unsupported');
  } finally {
    await s.cleanup();
  }
});

test('inspect on an empty PC proposes folders on the disk with room and starts nothing', async () => {
  const s = await scene();
  try {
    assert.equal(await runCommand('inspect', {}, s.deps, s.write), 0);
    const { data } = s.lines.at(-1);
    assert.equal(data.mode, 'new');
    assert.equal(data.programs.length, 7);
    assert.ok(data.programs.every((p) => p.installed === false));
    assert.match(data.defaults.movies, /^D:\\/);
    assert.deepEqual(data.blockers, []);
    assert.equal(s.state.launches.length, 0);
    assert.equal(await readSetup(s.deps.dataDir), null);
  } finally {
    await s.cleanup();
  }
});

test('inspect says when Smart App Control is blocking, and not being able to read it is no problem', async () => {
  for (const [read, expected] of [[async () => true, true], [async () => false, false], [async () => { throw new Error('no'); }, false]]) {
    const s = await scene();
    try {
      s.deps.platform.smartAppControl = read;
      assert.equal(await runCommand('inspect', {}, s.deps, s.write), 0);
      assert.equal(s.lines.at(-1).data.appControl, expected);
    } finally {
      await s.cleanup();
    }
  }
  for (const [value, expected] of [['1', true], ['0', false], ['2', false], ['', false]]) {
    assert.equal(await createWindowsPlatform({ run: async () => `${value}` }).smartAppControl(), expected);
  }
});

test('inspect names a busy port as a blocker, and says who has it', async () => {
  const s = await scene({ busyPorts: [8096] });
  try {
    await runCommand('inspect', {}, s.deps, s.write);
    const { data } = s.lines.at(-1);
    assert.equal(data.blockers.length, 1);
    assert.match(data.blockers[0], /8096/);
    assert.match(data.blockers[0], /otro-programa\.exe/);
  } finally {
    await s.cleanup();
  }
});

test('check-folders reports problems without creating anything', async () => {
  const s = await scene();
  try {
    await runCommand('check-folders', { folders: { movies: 'D:\\Media', series: 'D:\\Media\\Series', downloads: 'C:\\Windows\\Descargas' } }, s.deps, s.write);
    const { data } = s.lines.at(-1);
    assert.equal(data.valid, false);
    assert.ok(data.problems.length >= 2);
    assert.equal(s.made.length, 0);
  } finally {
    await s.cleanup();
  }
});

test('install without the licenses accepted does nothing and never prints the password', async () => {
  const s = await scene();
  try {
    assert.equal(await runCommand('install', request({ acceptLicenses: false }), s.deps, s.write), 1);
    assert.equal(s.lines.at(-1).error.code, 'licenses');
    assert.equal(s.made.length, 0);
    assert.equal(s.state.launches.length, 0);
    assert.equal(await readSetup(s.deps.dataDir), null);
    assert.ok(!JSON.stringify(s.lines).includes(PASSWORD));
  } finally {
    await s.cleanup();
  }
});

test('install with a busy port is a clear blocker: nothing is created or saved', async () => {
  const s = await scene({ busyPorts: [7878] });
  try {
    assert.equal(await runCommand('install', request(), s.deps, s.write), 1);
    const { error } = s.lines.at(-1);
    assert.equal(error.code, 'blocked');
    assert.match(error.text, /7878/);
    assert.equal(s.made.length, 0);
    assert.equal(s.state.launches.length, 0);
    assert.equal(await readSetup(s.deps.dataDir), null);
  } finally {
    await s.cleanup();
  }
});

test('install with weak input is refused before anything', async () => {
  const s = await scene();
  try {
    for (const bad of [request({ user: 'a' }), request({ password: 'corta' }), request({ folders: { ...FOLDERS, downloads: '\\\\servidor\\x' } })]) {
      s.lines.length = 0;
      assert.equal(await runCommand('install', bad, s.deps, s.write), 1);
      assert.ok(['bad-input', 'bad-folders'].includes(s.lines.at(-1).error.code));
    }
    assert.equal(s.made.length, 0);
    assert.equal(s.state.launches.length, 0);
  } finally {
    await s.cleanup();
  }
});

test('install: the plan is saved BEFORE installing, the prompt is announced, and a refusal is retryable', async () => {
  const s = await scene({ run: async () => 3 });
  try {
    assert.equal(await runCommand('install', request(), s.deps, s.write), 1);
    const error = s.lines.at(-1).error;
    assert.equal(error.code, 'admin-denied');
    assert.equal(error.step, 'install');
    // The line that announces the Windows prompt comes before the result.
    const adminAt = s.lines.findIndex((l) => l.type === 'admin');
    assert.ok(adminAt >= 0 && adminAt < s.lines.length - 1);
    // What was going to be installed is on disk before the installers ran, so an uninstall knows it.
    const setup = await readSetup(s.deps.dataDir);
    assert.equal(setup.state, 'started');
    assert.equal(setup.mode, 'install');
    assert.deepEqual([...setup.installedByUs].sort(), [...REQUIRED_IDS].sort());
    assert.deepEqual(setup.folders, FOLDERS);
    // Only the three chosen folders and their subfolders were made, nothing else.
    assert.ok(s.made.length >= 3);
    assert.ok(s.made.filter((f) => !f.startsWith(s.root)).every((f) => Object.values(FOLDERS).some((root) => f === root || f.startsWith(`${root}\\`))));
    // No credentials yet, no app administrator yet: the PC is not "set up".
    assert.equal(await exists(path.join(s.deps.dataDir, 'programs.json')), false);
    assert.equal(await exists(path.join(s.deps.dataDir, 'auth.json')), false);
    // The elevated script has hashes but never the person's password.
    const script = await readFile(path.join(s.deps.workDir, 'instalar.ps1'), 'utf8');
    for (const recipe of REQUIRED_IDS.map((id) => RECIPES[id])) assert.ok(script.includes(recipe.sha256));
    assert.ok(!script.includes(PASSWORD));
    assert.ok(!JSON.stringify(s.lines).includes(PASSWORD));
  } finally {
    await s.cleanup();
  }
});

test('install again after a cut: what was ours before stays ours, and downloads already there are not downloaded again', async () => {
  let attempts = 0;
  const s = await scene({
    run: async () => {
      attempts += 1;
      return 3;
    },
    extra: { fetchImpl: async () => assert.fail('no debía bajar de nuevo') },
  });
  try {
    await runCommand('install', request(), s.deps, s.write);
    // The first program is now installed by someone: a second run must not forget the others, nor claim what was there.
    s.state.installed.radarr = '6.4.4';
    s.lines.length = 0;
    await runCommand('install', request({ tailscale: false }), s.deps, s.write);
    const setup = await readSetup(s.deps.dataDir);
    assert.ok(setup.installedByUs.includes('radarr'), 'lo que ya era nuestro sigue siéndolo');
    assert.equal(attempts, 2);
  } finally {
    await s.cleanup();
  }
});

test('a program that was already on the PC is never added to installedByUs', async () => {
  const s = await scene({ installed: { sonarr: '4.0.20', prowlarr: '2.7.0' }, run: async () => 3 });
  try {
    await runCommand('install', request(), s.deps, s.write);
    const setup = await readSetup(s.deps.dataDir);
    assert.ok(!setup.installedByUs.includes('sonarr'));
    assert.ok(!setup.installedByUs.includes('prowlarr'));
    assert.ok(setup.installedByUs.includes('radarr'));
    const script = await readFile(path.join(s.deps.workDir, 'instalar.ps1'), 'utf8');
    assert.ok(!script.includes(RECIPES.sonarr.sha256));
  } finally {
    await s.cleanup();
  }
});

test('adopt: creates the administrator and marks it done, touching no program', async () => {
  const set = [];
  const saved = [];
  const s = await scene({
    installed: Object.fromEntries(REQUIRED_IDS.map((id) => [id, '1.0.0'])),
    extra: {
      makeAuth: () => ({ setPassword: (value) => (set.push(value), [200, { ok: true }]) }),
      makeFeatures: () => ({ save: (value) => (saved.push(value), [200, {}]) }),
    },
  });
  try {
    assert.equal(await runCommand('adopt', { user: 'ana.test', password: PASSWORD }, s.deps, s.write), 0);
    assert.equal(set.length, 1);
    assert.equal(saved[0].servers.radarr, true);
    assert.equal(saved[0].servers.tailscale, false);
    const setup = await readSetup(s.deps.dataDir);
    assert.equal(setup.state, 'done');
    assert.equal(setup.mode, 'existing');
    assert.deepEqual(setup.installedByUs, []);
    assert.equal(s.state.launches.length, 0);
    assert.equal(s.made.length, 0);
    assert.ok(!JSON.stringify(s.lines).includes(PASSWORD));
  } finally {
    await s.cleanup();
  }
});

test('adopt on a PC without the programs says so', async () => {
  const s = await scene();
  try {
    assert.equal(await runCommand('adopt', { user: 'ana.test', password: PASSWORD }, s.deps, s.write), 1);
    assert.equal(s.lines.at(-1).error.code, 'nothing-to-adopt');
    assert.equal(await readSetup(s.deps.dataDir), null);
  } finally {
    await s.cleanup();
  }
});

function telegramFetch({ webhook = '' } = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(String(url));
    if (/getMe$/.test(url)) return new Response(JSON.stringify({ ok: true, result: { username: 'bot_de_prueba' } }), { status: 200 });
    if (/getWebhookInfo$/.test(url)) return new Response(JSON.stringify({ ok: true, result: { url: webhook } }), { status: 200 });
    return new Response('{}', { status: 200 });
  };
  return { impl, calls };
}
const TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

test('telegram: a token alone is checked, saved off without TMDB, and never shown', async () => {
  const s = await scene();
  try {
    const net = telegramFetch();
    const checked = await checkTelegram({ token: TOKEN }, { dataDir: s.deps.dataDir, fetchImpl: net.impl });
    assert.equal(checked.valid, true);
    assert.equal(checked.botName, 'bot_de_prueba');
    assert.equal(await exists(path.join(s.deps.dataDir, 'bot.json')), false, 'comprobar no guarda');
    const savedResult = await saveTelegram({ token: TOKEN }, { dataDir: s.deps.dataDir, fetchImpl: net.impl });
    assert.equal(savedResult.saved, true);
    assert.equal(savedResult.enabled, false);
    assert.match(savedResult.note, /TMDB/);
    assert.ok(!JSON.stringify(savedResult).includes(TOKEN));
    assert.equal(JSON.parse(await readFile(path.join(s.deps.dataDir, 'bot.json'), 'utf8')).enabled, false);
    // Through the command, the token is not in any output line.
    s.lines.length = 0;
    await runCommand('check-telegram', { token: TOKEN }, s.deps, (t) => s.write(t));
    assert.ok(!JSON.stringify(s.lines).includes(TOKEN));
  } finally {
    await s.cleanup();
  }
});

test('telegram: a bot that already has a webhook is refused, and nothing is saved', async () => {
  const s = await scene();
  try {
    const net = telegramFetch({ webhook: 'https://otro.example/hook' });
    const checked = await checkTelegram({ token: TOKEN }, { dataDir: s.deps.dataDir, fetchImpl: net.impl });
    assert.equal(checked.valid, false);
    const savedResult = await saveTelegram({ token: TOKEN }, { dataDir: s.deps.dataDir, fetchImpl: net.impl });
    assert.equal(savedResult.saved, false);
    assert.equal(await exists(path.join(s.deps.dataDir, 'bot.json')), false);
    assert.equal((await checkTelegram({ token: '' }, { dataDir: s.deps.dataDir, fetchImpl: net.impl })).valid, false);
  } finally {
    await s.cleanup();
  }
});

test('no file of the engine carries a key, a real address or the name of a person', async () => {
  const { readdir } = await import('node:fs/promises');
  const dir = new URL('../backend/setup/', import.meta.url);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.js'));
  for (const file of files) {
    const text = await readFile(new URL(file, dir), 'utf8');
    assert.doesNotMatch(text, /\b192\.168\.1\.\d+\b/, file);
    assert.doesNotMatch(text, /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/, file);
    for (const name of (process.env.LP_PRIVATE_NAMES ?? '').split(',').filter(Boolean)) assert.ok(!text.toLowerCase().includes(name.toLowerCase()), file);
    assert.doesNotMatch(text, /\bF:\\\\(Movies|Series)/, file);
    assert.doesNotMatch(text, /Co-Authored-By/i, file);
  }
});
