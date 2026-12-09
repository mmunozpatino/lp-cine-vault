// The care with everything simulated: programs that go up and down in a fake world, a clock moved by hand, timers that never fire,
// files in memory. No real program, service, folder or timer is touched.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createModules } from '../backend/service.js';
import { FOLDERS, MIN, OURS, T0, actsOf, advance, makeCare, makeWorld, noProgramCalls } from './care-fakes.js';

const GRACE = 3 * MIN;

/** The care started, with the grace over: from here on a falling program is acted upon. */
async function running(options = {}, extra = {}, prepare = null) {
  const world = makeWorld(options);
  prepare?.(world);
  const built = makeCare(world, extra);
  await built.care.module.start({});
  world.time += GRACE + 1000;
  await built.care.pass();
  return { world, ...built };
}
const stateOf = async (care, id) => (await care.info()).programs.find((program) => program.id === id);

// ---------- Off by default ----------

test('off by default without a server this app built: no program is asked anything, nothing is shown', async () => {
  for (const setup of [null, { state: 'done', mode: 'existing', installedByUs: [] }, { state: 'started', mode: 'install', installedByUs: OURS }, { state: 'done', installedByUs: OURS }]) {
    const world = makeWorld({ setup });
    const { care } = makeCare(world);
    await care.module.start({});
    world.programs.radarr.up = false;
    await advance(world, care, 20 * MIN);
    assert.ok(noProgramCalls(world), `calls: ${JSON.stringify(world.calls)}`);
    const info = await care.info();
    assert.deepEqual({ enabled: info.enabled, default: info.default, canRepair: info.canRepair, programs: info.programs, folders: info.folders }, { enabled: false, default: false, canRepair: false, programs: [], folders: [] });
    assert.equal(info.config.state, 'off');
    await care.module.stop();
  }
});

test('on by default only with setup done and mode install; the choice is kept in care.json and a broken file is the default', async () => {
  const world = makeWorld();
  const { care } = makeCare(world);
  let info = await care.info();
  assert.deepEqual([info.enabled, info.default, info.canRepair], [true, true, true]);
  assert.equal(info.programs.length, 6);
  const [status, body] = await care.setEnabled(false);
  assert.equal(status, 200);
  assert.equal(body.enabled, false);
  assert.deepEqual(JSON.parse(world.files.get('data/care.json')), { enabled: false });
  assert.deepEqual((await care.info()).programs, []);
  await care.pass();
  assert.ok(noProgramCalls(world));
  for (const broken of ['{ no es json', '[]', '"si"', '{"enabled":"yes"}', '']) {
    world.files.set('data/care.json', broken);
    assert.equal((await care.info()).enabled, true, `roto: ${broken}`);
  }
  world.files.delete('data/care.json');
  assert.equal((await care.info()).enabled, true);
  assert.equal((await care.setEnabled('si'))[0], 400);
  assert.equal((await care.setEnabled(undefined))[0], 400);
});

test('turned on by hand in a server that was adopted: it looks after the programs but never checks or reports folders', async () => {
  const world = makeWorld({ setup: { state: 'done', mode: 'existing', installedByUs: [] }, enabledFile: '{"enabled":true}' });
  const { care } = makeCare(world);
  await care.module.start({});
  world.time += GRACE + 1000;
  await advance(world, care, 10 * MIN);
  const info = await care.info();
  assert.deepEqual([info.enabled, info.default, info.canRepair], [true, false, false]);
  assert.equal(info.programs.length, 6);
  assert.deepEqual(info.folders, []);
  assert.equal(info.config.state, 'off');
  assert.equal(world.repairCalls.length, 0);
  assert.equal(world.dirsCalls, 0);
  await care.module.stop();
});

// ---------- Down, the ladder and gave-up ----------

test('a program that falls is started after two passes, and the grace of the service holds it back', async () => {
  const world = makeWorld();
  const { care } = makeCare(world);
  await care.module.start({});
  await care.pass();
  world.programs.radarr.up = false;
  await advance(world, care, 2 * MIN);
  assert.equal(actsOf(world).length, 0, 'inside the 3 minutes of grace nothing is touched');
  world.time += 2 * MIN;
  await care.pass(); // second look in a row
  assert.equal(actsOf(world).length, 1);
  assert.deepEqual(actsOf(world)[0], ['act', 'radarr', 'start']);
  const radarr = await stateOf(care, 'radarr');
  assert.equal(radarr.state, 'ok');
  assert.equal(radarr.attempts, 1);
  const info = await care.info();
  assert.equal(info.history[0].kind, 'restarted');
  assert.match(info.history[0].text, /^Radarr se había cerrado y lo volví a prender\.$/);
  await care.module.stop();
});

test('one look that fails is not a problem: the home screen keeps saying it is fine', async () => {
  const { world, care } = await running();
  world.programs.sonarr.up = false;
  world.actResult = () => ({ status: 200, ok: false, code: 'failed' });
  world.time += 30_000;
  await care.pass();
  assert.equal((await stateOf(care, 'sonarr')).state, 'ok');
  assert.equal(actsOf(world).length, 0);
  world.programs.sonarr.up = true;
  await advance(world, care, 3 * 30_000);
  assert.equal(actsOf(world).length, 0);
});

test('the ladder in the care: 0, 1, 5 and 15 minutes, then gave-up and once an hour, with the time of the next one', async () => {
  const { world, care } = await running();
  world.programs.radarr.up = false;
  world.actResult = () => ({ status: 200, ok: false, state: 'down', code: 'not-responding', message: 'x' });
  const at = [];
  let first = null;
  for (let elapsed = 0; elapsed <= 150 * MIN; elapsed += 30_000) {
    const before = actsOf(world).length;
    world.time += 30_000;
    await care.pass();
    if (actsOf(world).length > before) {
      first ??= world.time;
      at.push((world.time - first) / MIN);
    }
  }
  assert.deepEqual(at.slice(0, 5), [0, 1, 5, 15, 75]);
  const radarr = await stateOf(care, 'radarr');
  assert.equal(radarr.state, 'gave-up');
  assert.ok(radarr.attempts >= 4);
  assert.equal(radarr.reason, 'not-responding');
  assert.ok(Date.parse(radarr.nextAt) > world.time);
  const failed = (await care.info()).history.filter((item) => item.kind === 'failed');
  assert.equal(failed.length, 1, 'the history says it gave up once, not every hour');
  assert.match(failed[0].text, /Lo intenté 4 veces y Radarr no arranca\./);
});

test('after gave-up, one success and ten minutes working bring everything back to zero', async () => {
  const { world, care } = await running();
  world.programs.radarr.up = false;
  const real = world.actResult;
  world.actResult = () => ({ status: 200, ok: false, code: 'failed' });
  await advance(world, care, 20 * MIN);
  assert.equal((await stateOf(care, 'radarr')).state, 'gave-up');
  world.actResult = real;
  for (let i = 0; i < 130 && (await stateOf(care, 'radarr')).state !== 'ok'; i += 1) await advance(world, care, 30_000); // the hourly retry brings it up
  let radarr = await stateOf(care, 'radarr');
  assert.equal(radarr.state, 'ok');
  assert.ok(radarr.attempts > 0, 'the count stays until ten minutes of working');
  await advance(world, care, 11 * MIN);
  radarr = await stateOf(care, 'radarr');
  assert.equal(radarr.attempts, 0);
  assert.equal(radarr.nextAt, null);
});

test('Windows without permission: the reason is said and the history tells it once', async () => {
  const { world, care } = await running();
  world.programs.bazarr.up = false;
  world.actResult = () => ({ status: 200, ok: false, code: 'permission', message: 'x' });
  await advance(world, care, 7 * MIN);
  const bazarr = await stateOf(care, 'bazarr');
  assert.equal(bazarr.state, 'down');
  assert.equal(bazarr.reason, 'permission');
  const entries = (await care.info()).history.filter((item) => /Windows no me deja/.test(item.text));
  assert.equal(entries.length, 1);
});

test('"ya estaba levantado" (1056) that does not answer is not a success: it counts as an attempt that failed', async () => {
  const { world, care } = await running();
  world.programs.prowlarr.up = false;
  world.actResult = () => ({ status: 200, ok: false, code: 'already-running', state: 'down', message: 'x' });
  await advance(world, care, 90_000);
  const prowlarr = await stateOf(care, 'prowlarr');
  assert.equal(prowlarr.reason, 'not-responding');
  assert.equal((await care.info()).history.filter((item) => item.kind === 'restarted').length, 0);
});

// ---------- On but not answering ----------

test('on but not answering for 5 minutes: stopped and started, only the four with a service; qBittorrent and Jellyfin are never forced', async () => {
  const { world, care } = await running();
  for (const id of ['radarr', 'qbittorrent', 'jellyfin']) {
    world.programs[id].up = false;
    world.programs[id].service = true;
  }
  const real = world.actResult;
  world.actResult = (id, action) => (id === 'radarr' ? real(id, action) : { status: 200, ok: false, code: 'not-responding' });
  await advance(world, care, 4 * MIN);
  assert.equal(actsOf(world).length, 0, 'nothing before the 5 minutes');
  await advance(world, care, 2 * MIN);
  assert.deepEqual(actsOf(world), [['act', 'radarr', 'stop'], ['act', 'radarr', 'start']]);
  await advance(world, care, 60 * MIN);
  assert.ok(actsOf(world).every((call) => call[1] === 'radarr'), 'never a touch on qBittorrent or Jellyfin');
  const history = (await care.info()).history;
  assert.match(history.find((item) => item.kind === 'restarted').text, /Radarr no respondía y lo reinicié\./);
});

test('a program whose service is starting or stopping by itself is left alone', async () => {
  const { world, care } = await running();
  world.programs.sonarr.up = false;
  world.programs.sonarr.service = 'transition';
  await advance(world, care, 20 * MIN);
  assert.equal(actsOf(world).length, 0);
});

test('one program at a time: two that fell are not started in the same pass', async () => {
  const { world, care } = await running();
  world.programs.radarr.up = false;
  world.programs.sonarr.up = false;
  await advance(world, care, 30_000);
  const before = actsOf(world).length;
  world.time += 30_000;
  await care.pass();
  assert.equal(actsOf(world).length - before, 1);
  world.time += 30_000;
  await care.pass();
  assert.equal(actsOf(world).length - before, 2);
});

// ---------- What it never starts ----------

test('never starts what was stopped on purpose ("all" or by parts), is off, or is not installed', async () => {
  const { world, care } = await running();
  world.programs.radarr.up = false;
  world.control.parts.radarr = new Date(T0).toISOString();
  world.programs.sonarr.up = false;
  world.features = { enabled: { servers: { sonarr: false }, functions: { control: true } } };
  world.programs.bazarr.up = false;
  world.installed.delete('bazarr');
  const seen = world.calls.length;
  await advance(world, care, 10 * MIN);
  assert.equal(actsOf(world).length, 0);
  assert.deepEqual(world.calls.slice(seen).filter((call) => ['radarr', 'sonarr', 'bazarr'].includes(call[1])), [], 'not even looked at');
  const info = await care.info();
  assert.equal(info.programs.find((p) => p.id === 'radarr').state, 'stopped');
  assert.equal(info.programs.find((p) => p.id === 'sonarr'), undefined, 'a program that is off is not listed');
  assert.equal(info.programs.find((p) => p.id === 'bazarr').reason, 'not-installed');
  world.control = { all: { at: new Date(T0).toISOString(), ids: [] }, parts: {} };
  world.programs.prowlarr.up = false;
  await advance(world, care, 10 * MIN);
  assert.equal(actsOf(world).length, 0, 'and "Frenar todo" holds everything');
});

test('"stopped on purpose" is read again right before acting: stopped while the pass was looking, nothing happens', async () => {
  const { world, care } = await running();
  world.programs.radarr.up = false;
  world.time += 30_000;
  await care.pass(); // first look down
  world.afterLook = async (id) => {
    if (id === 'radarr') world.control.parts.radarr = new Date(world.time).toISOString();
  };
  world.time += 30_000;
  await care.pass(); // confirmed down: it would act, but the stop on purpose shows up
  assert.equal(actsOf(world).length, 0);
  assert.equal((await stateOf(care, 'radarr')).state, 'stopped');
});

test('with an action or an update in course (busy) it waits and the attempt is not used; same for "Frenar todo" running', async () => {
  const { world, care } = await running();
  world.programs.radarr.up = false;
  await advance(world, care, 30_000);
  world.busy.add('radarr');
  await advance(world, care, 3 * MIN);
  assert.equal(actsOf(world).length, 0);
  assert.equal((await stateOf(care, 'radarr')).attempts, 0);
  world.busy.delete('radarr');
  world.controlBusy = true;
  await advance(world, care, MIN);
  assert.equal(actsOf(world).length, 0);
  world.controlBusy = false;
  await advance(world, care, 30_000);
  assert.equal(actsOf(world).length, 1);
  // And a controller that answers busy does not use the attempt either.
  const second = await running();
  second.world.programs.sonarr.up = false;
  second.world.actResult = () => ({ status: 409, ok: false, code: 'busy' });
  await advance(second.world, second.care, 5 * MIN);
  assert.equal((await stateOf(second.care, 'sonarr')).attempts, 0);
});

// ---------- Solucionar (fix) ----------

test('fix: two at once, the second one is told busy; and a pass does not act while a fix is working', async () => {
  const { world, care } = await running();
  world.programs.radarr.up = false;
  world.programs.sonarr.up = false;
  let release;
  world.actHook = () => new Promise((resolve) => { release = resolve; });
  const first = care.fix('radarr');
  await new Promise((resolve) => setImmediate(resolve));
  const [status, body] = await care.fix('sonarr');
  assert.equal(status, 409);
  assert.equal(body.code, 'busy');
  const callsBefore = actsOf(world).length;
  await advance(world, care, 3 * MIN);
  assert.equal(actsOf(world).length, callsBefore, 'the pass leaves its turn');
  world.actHook = null;
  release();
  const [done, result] = await first;
  assert.equal(done, 200);
  assert.equal(result.ok, true);
  assert.ok(result.care.programs.length > 0);
});

test('fix: works with the care off, says "ya anda" when it is fine, and refuses a wrong target, a stopped one or a busy one', async () => {
  const world = makeWorld({ enabledFile: '{"enabled":false}' });
  const { care } = makeCare(world);
  assert.equal((await care.fix('radarr'))[1].message, 'Radarr ya está andando.');
  assert.equal(actsOf(world).length, 0);
  world.programs.radarr.up = false;
  const [status, body] = await care.fix('radarr');
  assert.deepEqual([status, body.ok], [200, true]);
  assert.deepEqual(actsOf(world), [['act', 'radarr', 'start']]);
  assert.equal((await care.fix('seerr'))[0], 400);
  assert.equal((await care.fix('tailscale'))[0], 400);
  assert.equal((await care.fix(undefined))[0], 400);
  world.programs.sonarr.up = false;
  world.control.parts.sonarr = 'x';
  assert.deepEqual([(await care.fix('sonarr'))[0], (await care.fix('sonarr'))[1].code], [409, 'stopped']);
  world.control = { all: null, parts: {} };
  world.busy.add('sonarr');
  assert.deepEqual([(await care.fix('sonarr'))[0], (await care.fix('sonarr'))[1].code], [409, 'busy']);
});

test('fix: a qBittorrent that did not come up by starting is stopped and started; the care alone would never force it', async () => {
  const world = makeWorld();
  const { care } = makeCare(world);
  world.programs.qbittorrent.up = false;
  world.programs.qbittorrent.service = null;
  let starts = 0;
  world.actResult = (id, action) => {
    if (action === 'start') {
      starts += 1;
      if (starts === 1) return { status: 200, ok: false, code: 'not-responding' };
    }
    world.programs[id].up = action === 'start';
    return { status: 200, ok: true };
  };
  const [status, body] = await care.fix('qbittorrent');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(actsOf(world).map((call) => call[2]), ['start', 'stop', 'start']);
  const wrong = makeWorld();
  const second = makeCare(wrong);
  wrong.programs.jellyfin.up = false;
  wrong.actResult = () => ({ status: 200, ok: false, code: 'permission' });
  const [, failed] = await second.care.fix('jellyfin');
  assert.equal(failed.ok, false);
  assert.match(failed.message, /Windows no me deja prender Jellyfin/);
});

// ---------- Stopping ----------

test('stop() in the middle of a pass: the timer is cut, the wait of the act is aborted and it ends well inside 8 seconds', async () => {
  const world = makeWorld();
  const { care, timers } = makeCare(world, { stopWaitMs: 2000 });
  await care.module.start({});
  assert.equal(timers.pending.size, 1, 'a pass is scheduled');
  world.time += GRACE + 1000;
  await care.pass();
  world.programs.radarr.up = false;
  world.time += 30_000;
  await care.pass();
  let sawSignal = null;
  world.actHook = (id, action, options) => new Promise((resolve) => {
    sawSignal = options.signal;
    options.signal.addEventListener('abort', resolve, { once: true });
  });
  world.actResult = () => ({ status: 200, ok: false, code: 'aborted' });
  world.time += 30_000;
  const pass = care.pass();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(sawSignal, 'the act got a signal');
  const started = Date.now();
  await care.module.stop();
  await pass;
  assert.ok(Date.now() - started < 1000, `stop() took ${Date.now() - started} ms`);
  assert.equal(sawSignal.aborted, true);
  assert.equal(timers.pending.size, 0, 'no timer left');
  const calls = world.calls.length;
  world.time += 10 * MIN;
  await care.pass();
  assert.equal(world.calls.length, calls, 'after stop() it does nothing');
  assert.equal((await stateOf(care, 'radarr')).attempts, 0, 'an act that was cut is not an attempt');
});

test('stop() does not wait for an act that ignores the signal for more than its limit', async () => {
  const world = makeWorld();
  const real = { setTimeout: (...args) => setTimeout(...args), clearTimeout: (id) => clearTimeout(id) };
  const { care } = makeCare(world, { stopWaitMs: 60, timers: real });
  await care.module.start({});
  world.time += GRACE + 1000;
  await care.pass();
  world.programs.radarr.up = false;
  world.time += 30_000;
  await care.pass();
  world.actHook = () => new Promise(() => {}); // never ends
  world.time += 30_000;
  care.pass();
  await new Promise((resolve) => setImmediate(resolve));
  const started = Date.now();
  await care.module.stop();
  assert.ok(Date.now() - started < 1000);
});

test('the module is { name: care, critical: false } and the timer chain keeps going until stop()', async () => {
  const world = makeWorld();
  const { care, timers } = makeCare(world);
  assert.equal(care.module.name, 'care');
  assert.equal(care.module.critical, false);
  await care.module.start({});
  const [[id, scheduled]] = [...timers.pending.entries()];
  timers.pending.delete(id);
  await scheduled.fn();
  assert.equal(timers.pending.size, 1, 'it scheduled the next one');
  assert.equal([...timers.pending.values()][0].ms, 30_000);
  await care.module.stop();
  assert.equal(timers.pending.size, 0);
});

// ---------- Files ----------

test('a broken history file is an empty one; a history that cannot be saved does not stop the care; the last 20, newest first', async () => {
  const world = makeWorld();
  world.files.set('data/care-history.json', '{{{ roto');
  const { care } = makeCare(world);
  assert.deepEqual((await care.info()).history, []);
  world.files.set('data/care-history.json', JSON.stringify({ history: [{ at: 'no es fecha', kind: 'restarted', id: 'radarr', text: 'x' }, { at: new Date(T0).toISOString(), kind: 'otra', id: 'radarr', text: 'x' }, { at: new Date(T0).toISOString(), kind: 'repaired', id: 'radarr', text: 'Bien.' }, 7, null] }));
  const again = makeCare(world);
  assert.deepEqual((await again.care.info()).history.map((item) => item.text), ['Bien.']);

  const busyWorld = makeWorld();
  busyWorld.failWrites = true;
  const built = makeCare(busyWorld);
  await built.care.module.start({});
  busyWorld.time += GRACE + 1000;
  await built.care.pass();
  busyWorld.programs.radarr.up = false;
  await advance(busyWorld, built.care, MIN);
  assert.equal((await stateOf(built.care, 'radarr')).state, 'ok', 'it started the program even if the history could not be written');

  const long = makeWorld();
  const many = makeCare(long);
  await many.care.module.start({});
  long.time += GRACE + 1000;
  await many.care.pass();
  for (let i = 0; i < 25; i += 1) {
    long.programs.radarr.up = false;
    await advance(long, many.care, MIN);
    long.programs.radarr.up = true;
    await advance(long, many.care, 11 * MIN);
  }
  const history = (await many.care.info()).history;
  assert.equal(history.length, 20);
  assert.ok(Date.parse(history[0].at) >= Date.parse(history[19].at));
});

test('what is said never carries keys, titles or addresses', async () => {
  const { world, care } = await running();
  world.programs.radarr.up = false;
  world.actResult = () => ({ status: 200, ok: false, code: 'failed', message: 'clave-secreta-123 http://127.0.0.1:7878 Pelicula Inventada' });
  await advance(world, care, 20 * MIN);
  const text = JSON.stringify(await care.info()) + JSON.stringify(world.logs);
  assert.doesNotMatch(text, /clave-secreta|127\.0\.0\.1|Pelicula Inventada/);
});

// ---------- Folders ----------

test('folders: only in a server the app built, every 60 seconds, and a missing one shows as not ok', async () => {
  const { world, care } = await running();
  assert.deepEqual((await care.info()).folders.map((f) => [f.role, f.ok]), [['movies', true], ['series', true], ['downloads', true]]);
  const calls = world.dirsCalls;
  await advance(world, care, 30_000);
  assert.equal(world.dirsCalls, calls, 'not again before 60 seconds');
  world.dirs.delete(FOLDERS.movies);
  await advance(world, care, 31_000);
  assert.deepEqual((await care.info()).folders.find((f) => f.role === 'movies'), { role: 'movies', ok: false });
  assert.ok(world.dirsCalls > calls);
  assert.equal(actsOf(world).length, 0, 'a missing folder is only reported');
});

test('folders: a check that does not answer in time says nothing new (the last value stays)', async () => {
  const real = { setTimeout: (...args) => setTimeout(...args), clearTimeout: (id) => clearTimeout(id) };
  const { care } = await running({}, { dirExists: () => new Promise(() => {}), folderTimeoutMs: 10, timers: real });
  const info = await care.info();
  assert.ok(info.folders.length === 3 && info.folders.every((f) => f.ok === true));
  await care.module.stop();
});

// ---------- Checking the configuration ----------

test('config: it is checked once the programs answer, not before; again every 6 hours and when a program changes version', async () => {
  const world = makeWorld();
  const { care } = makeCare(world);
  await care.module.start({});
  await care.pass();
  await advance(world, care, 2 * MIN);
  assert.equal(world.repairCalls.length, 0, 'not during the grace');
  assert.equal((await care.info()).config.state, 'idle');
  await advance(world, care, 2 * MIN);
  assert.equal(world.repairCalls.length, 1);
  assert.deepEqual(world.repairCalls[0].sort(), [...OURS].sort(), 'only what the app installed, never Jellyfin');
  let info = await care.info();
  assert.equal(info.config.state, 'ok');
  assert.ok(info.config.checkedAt);
  await advance(world, care, 5 * 60 * MIN);
  assert.equal(world.repairCalls.length, 1);
  await advance(world, care, 61 * MIN);
  assert.equal(world.repairCalls.length, 2, 'six hours later');
  world.programs.sonarr.version = '9.9.9';
  await advance(world, care, 30_000);
  assert.equal(world.repairCalls.length, 3, 'a new version of a program');
  await care.module.stop();
});

test('config: with no program answering it waits and does not repair; only the ones that answer are included', async () => {
  const world = makeWorld();
  const { care } = makeCare(world);
  await care.module.start({});
  world.time += GRACE + 1000;
  for (const id of OURS) world.programs[id].up = false;
  world.actResult = () => ({ status: 200, ok: false, code: 'failed' });
  await advance(world, care, 3 * MIN);
  assert.equal(world.repairCalls.length, 0);
  world.programs.radarr.up = true;
  world.time += 16 * MIN;
  await care.pass();
  await care.pass();
  assert.deepEqual(world.repairCalls.at(-1), ['radarr']);
  await care.module.stop();
});

test('config: a failure that passes is not reported until the second check fails too; "kept" and "ya estaba" are not problems', async () => {
  let round = 0;
  const { world, care } = await running({}, {}, (w) => {
    w.repairResult = (ids) => {
      round += 1;
      return { results: ids.map((id) => ({ id, status: id === 'radarr' && round <= 2 ? 'failed' : id === 'sonarr' ? 'kept' : 'done', changed: false })) };
    };
  });
  let info = await care.info(); // the first check was due as soon as the grace ended
  assert.ok(round >= 1);
  assert.deepEqual(info.config.problems, [], 'the first failure is not told');
  assert.notEqual(info.config.state, 'problem');
  await advance(world, care, 6 * MIN); // the second check, soon after
  info = await care.info();
  assert.equal(info.config.state, 'problem');
  assert.deepEqual(info.config.problems.map((p) => p.id), ['radarr']);
  assert.ok(!JSON.stringify(info.config).includes('sonarr'), 'kept is not a problem');
  assert.equal(info.history.filter((item) => item.kind === 'repaired').length, 0, 'nothing changed, so nothing repaired');
  await advance(world, care, 31 * MIN); // the third check works
  info = await care.info();
  assert.equal(info.config.state, 'ok');
  assert.deepEqual(info.config.problems, []);
});

test('config: what really changed is a repair in the history, in simple words', async () => {
  const { care } = await running({}, {}, (w) => {
    w.repairResult = (ids) => ({ results: ids.map((id) => ({ id, status: 'done', changed: id === 'prowlarr' })) });
  });
  const repaired = (await care.info()).history.filter((item) => item.kind === 'repaired');
  assert.equal(repaired.length, 1);
  assert.equal(repaired[0].id, 'prowlarr');
  assert.match(repaired[0].text, /^Revisé la conexión de Prowlarr y arreglé lo que faltaba\.$/);
});

test('config fix: manual, reports the problem at once if it fails, and says so when nothing answers or the server is not ours', async () => {
  const { world, care } = await running();
  world.repairResult = (ids) => ({ results: ids.map((id) => ({ id, status: id === 'bazarr' ? 'failed' : 'done', changed: false })) });
  const [, body] = await care.fix('config');
  assert.equal(body.ok, false);
  assert.equal(body.care.config.state, 'problem');
  assert.deepEqual(body.care.config.problems.map((p) => p.id), ['bazarr']);
  world.repairResult = null;
  const [, again] = await care.fix('config');
  assert.equal(again.ok, true);
  assert.equal(again.care.config.state, 'ok');
  for (const id of OURS) world.programs[id].up = false;
  const [, none] = await care.fix('config');
  assert.equal(none.ok, false);
  assert.equal(none.code, 'not-responding');
  const adopted = makeWorld({ setup: { state: 'done', mode: 'existing', installedByUs: [] } });
  const other = makeCare(adopted);
  const [, off] = await other.care.fix('config');
  assert.equal(off.ok, false);
  assert.equal(adopted.repairCalls.length, 0);
});

test('config: a stopped-on-purpose program is not part of the check', async () => {
  const { world, care } = await running();
  world.control.parts.qbittorrent = 'x';
  world.control.parts.bazarr = 'x';
  await care.fix('config');
  assert.ok(!world.repairCalls.at(-1).includes('qbittorrent'));
  assert.ok(!world.repairCalls.at(-1).includes('bazarr'));
});

test('plugged into the service after http and the bot, not critical', async () => {
  const world = makeWorld();
  const { care } = makeCare(world);
  const modules = createModules({ createServer: () => ({}), host: '127.0.0.1', port: 0, bot: { module: { name: 'bot' } }, care });
  assert.deepEqual(modules.map((module) => module.name), ['http', 'bot', 'care']);
  assert.equal(Boolean(modules[2].critical), false);
  assert.equal(createModules({ createServer: () => ({}), host: '127.0.0.1', port: 0, bot: { module: { name: 'bot' } } }).length, 2, 'without care nothing changes');
});
