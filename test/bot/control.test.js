// The bot as a part of the service: its settings file, the module, and what the Telegram screen asks for.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { CANDIDATE_TTL_MS, createBot, readBotConfig } from '../../backend/bot/control.js';
import { createSharedConfigReader, readSharedConfig } from '../../backend/bot/shared-config.js';
import { OTHER_TOKEN, PERSON, STRANGER, TMDB_KEY, TOKEN, blockRealNetwork, createWorld, runtimeDeps, tempDir } from './fakes.js';

let restoreFetch;
let folder;
let world;
let logs;
let clock;
let bots;

beforeEach(() => {
  restoreFetch = blockRealNetwork();
  folder = tempDir();
  world = createWorld();
  logs = [];
  clock = 1_000_000;
  bots = [];
});
afterEach(async () => {
  await Promise.all(bots.map((bot) => bot.module.stop()));
  restoreFetch();
  folder.remove();
});

const log = { info: (line) => logs.push(line), warn: (line) => logs.push(line), error: (line) => logs.push(line) };
const file = () => join(folder.dir, 'bot.json');
const stored = () => JSON.parse(readFileSync(file(), 'utf8'));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const texts = () => world.sent().map((call) => call.body.text ?? call.body.caption ?? '');

function make(over = {}) {
  const bot = createBot({ fetchImpl: world.fetch, now: () => clock, runtimeDeps: runtimeDeps(world), ...over });
  bots.push(bot);
  return bot;
}
const startModule = (bot) => bot.module.start({ log, dataDir: folder.dir });
/** A bot already configured and on, as the Telegram screen leaves it. */
async function configured(over = {}) {
  const bot = make(over);
  await startModule(bot);
  const [status] = await bot.control.save({ token: TOKEN, tmdbKey: TMDB_KEY });
  assert.equal(status, 200);
  await world.waitFor(() => bot.control.info()[1].state === 'ok');
  return bot;
}

describe('without configuration', () => {
  test('the module stays at rest: no error, no call to anyone, no file', async () => {
    const bot = make();
    await startModule(bot);
    assert.deepEqual(bot.control.info({ local: true }), [200, { configured: false, enabled: false, state: 'off', botName: null, people: [], hasTmdbKey: false }]);
    assert.equal(world.calls.telegram.length + world.calls.tmdb.length, 0);
    assert.equal(existsSync(file()), false);
    assert.equal(bot.control.active(), false);
    assert.equal(bot.control.mailbox(), null);
    assert.ok(logs.some((line) => /en reposo/.test(line)));
    await bot.module.stop();
  });

  test('a broken or odd bot.json counts as no configuration and nothing crashes', async () => {
    mkdirSync(folder.dir, { recursive: true });
    for (const text of ['{ not json', '[]', 'null', '"x"', JSON.stringify({ enabled: true, telegramToken: 'nope', tmdbKey: 5, people: 'x' })]) {
      writeFileSync(file(), text);
      const bot = make();
      await startModule(bot);
      assert.equal(bot.control.info()[1].configured, false, text);
      assert.equal(bot.control.info()[1].state, 'off');
      await bot.module.stop();
    }
    assert.equal(world.calls.telegram.length, 0);
  });

  test('configured but turned off stays at rest too', async () => {
    const bot = await configured();
    await bot.module.stop();
    const again = make();
    await again.control.setEnabled(false).catch(() => {});
    await startModule(again);
    assert.equal((await again.control.setEnabled(false))[1].state, 'off');
    await again.module.stop();
    const reopened = make();
    const before = world.calls.telegram.length;
    await startModule(reopened);
    assert.equal(reopened.control.info()[1].state, 'off');
    assert.equal(world.calls.telegram.length, before, 'it does not read Telegram while turned off');
  });
});

describe('checking a token and a TMDB key', () => {
  test('a good pair is confirmed with the name of the bot, and nothing is saved or started', async () => {
    const bot = make();
    await startModule(bot);
    const [status, body] = await bot.control.check({ token: TOKEN, tmdbKey: TMDB_KEY });
    assert.equal(status, 200);
    assert.deepEqual(body, { ok: true, botName: 'example_bot' });
    assert.equal(existsSync(file()), false);
    assert.deepEqual(world.calls.telegram.map((call) => call.method), ['getMe', 'getWebhookInfo']);
    assert.equal(world.calls.tmdb.length, 1);
    assert.equal(world.calls.tmdb[0].authorized, true);
  });

  test('a bot with a webhook is refused with an explanation, and the webhook is never deleted', async () => {
    world.webhookUrl = 'https://mailbox.example.test/telegram/webhook';
    const bot = make();
    await startModule(bot);
    const [status, body] = await bot.control.check({ token: TOKEN, tmdbKey: TMDB_KEY });
    assert.equal(status, 400);
    assert.equal(body.code, 'webhook');
    assert.match(body.error, /ya usa un buzón/);
    assert.match(body.error, /@BotFather/);
    assert.equal(world.calls.telegram.some((call) => /^(delete|set)Webhook$/.test(call.method)), false);
    const [saved] = await bot.control.save({ token: TOKEN, tmdbKey: TMDB_KEY });
    assert.equal(saved, 400);
    assert.equal(existsSync(file()), false, 'nothing is saved for a bot with a webhook');
    assert.equal(world.calls.telegram.some((call) => /^(delete|set)Webhook$/.test(call.method) || call.method === 'getUpdates'), false);
  });

  test('wrong token, wrong format, wrong TMDB key and no internet each say what happened in Spanish', async () => {
    const bot = make();
    await startModule(bot);
    assert.deepEqual((await bot.control.check({ token: 'abc', tmdbKey: TMDB_KEY }))[1].code, 'token-format');
    assert.deepEqual((await bot.control.check({ token: TOKEN, tmdbKey: 'two words' }))[1].code, 'tmdb-format');
    assert.deepEqual((await bot.control.check({ token: TOKEN }))[1].code, 'missing');
    assert.deepEqual((await bot.control.check({}))[1].code, 'missing');
    assert.deepEqual((await bot.control.check({ token: OTHER_TOKEN, tmdbKey: TMDB_KEY }))[1].code, 'token');
    assert.equal((await bot.control.check({ token: TOKEN, tmdbKey: 'wrongkey0123456789' }))[1].code, 'tmdb');
    world.tmdbStatus = 500;
    assert.equal((await bot.control.check({ token: TOKEN, tmdbKey: TMDB_KEY }))[1].code, 'tmdb-down');
    for (const [, body] of [await bot.control.check({ token: OTHER_TOKEN, tmdbKey: TMDB_KEY })]) assert.match(body.error, /^[A-ZÁÉÍÓÚ¿]/);
  });

  test('TMDB accepts the short key and the long read token, each the way TMDB wants it', async () => {
    const bot = make();
    await startModule(bot);
    const long = `eyJ${'a'.repeat(60)}`;
    world.tmdbKey = long;
    assert.equal((await bot.control.check({ token: TOKEN, tmdbKey: long }))[0], 200);
    world.tmdbKey = TMDB_KEY;
    assert.equal((await bot.control.check({ token: TOKEN, tmdbKey: TMDB_KEY }))[0], 200);
  });

  test('an unreachable Telegram or TMDB answers 502 and the error never carries the address with the token', async () => {
    const failing = (url) => {
      throw new TypeError(`request to ${url} failed`);
    };
    const bot = make({ fetchImpl: failing });
    await startModule(bot);
    const first = await bot.control.check({ token: TOKEN, tmdbKey: TMDB_KEY });
    assert.equal(first[0], 502);
    assert.equal(JSON.stringify(first).includes(TOKEN), false);
    assert.equal(JSON.stringify(first).includes('api.telegram'), false);
    const onlyTmdb = make({ fetchImpl: (url, init) => (String(url).includes('telegram') ? world.fetch(url, init) : failing(url)) });
    await startModule(onlyTmdb);
    const second = await onlyTmdb.control.check({ token: TOKEN, tmdbKey: TMDB_KEY });
    assert.equal(second[0], 502);
    assert.equal(JSON.stringify(second).includes(TMDB_KEY), false);
  });
});

describe('saving and turning on and off', () => {
  test('save validates again, writes bot.json atomically, makes its own mailbox key and turns the bot on', async () => {
    const bot = make();
    await startModule(bot);
    const [status, body] = await bot.control.save({ token: TOKEN, tmdbKey: TMDB_KEY });
    assert.equal(status, 200);
    assert.deepEqual(body, { configured: true, enabled: true, state: body.state, botName: 'example_bot', people: [], hasTmdbKey: true });
    const onDisk = stored();
    assert.deepEqual(Object.keys(onDisk).sort(), ['botName', 'enabled', 'mailboxKey', 'people', 'telegramToken', 'tmdbKey']);
    assert.equal(onDisk.telegramToken, TOKEN);
    assert.match(onDisk.mailboxKey, /^[a-f0-9]{48}$/, 'random, made here');
    assert.deepEqual(readdirSync(folder.dir).filter((name) => name.endsWith('.tmp')), [], 'no temporary file is left');
    await world.waitFor(() => bot.control.info()[1].state === 'ok');
    assert.equal(bot.control.active(), true);
    assert.ok(bot.control.mailbox());
    // No secret is in what the screen gets, nor in what was logged.
    const shown = JSON.stringify(bot.control.info({ local: true }));
    for (const secret of [TOKEN, TMDB_KEY, onDisk.mailboxKey]) {
      assert.equal(shown.includes(secret), false);
      assert.equal(JSON.stringify(body).includes(secret), false);
      assert.equal(logs.join('\n').includes(secret), false);
    }
  });

  test('a mailbox key is made once and kept when the token changes', async () => {
    const bot = await configured();
    const key = stored().mailboxKey;
    world.token = OTHER_TOKEN;
    const [status] = await bot.control.save({ token: OTHER_TOKEN });
    assert.equal(status, 200);
    assert.equal(stored().mailboxKey, key);
    assert.equal(stored().telegramToken, OTHER_TOKEN);
    assert.equal(stored().tmdbKey, TMDB_KEY, 'only what is given changes');
  });

  test('saving the same data again does not restart; changing the token does, with one reader at all times', async () => {
    const bot = await configured();
    await world.waitFor(() => world.concurrentPolls === 1);
    const polls = () => world.calls.telegram.filter((call) => call.method === 'getUpdates').length;
    const before = polls();
    await bot.control.save({ tmdbKey: TMDB_KEY });
    await pause(60);
    assert.ok(polls() - before <= 1, 'the reader was not replaced');
    world.token = OTHER_TOKEN;
    await bot.control.save({ token: OTHER_TOKEN });
    await world.waitFor(() => world.calls.telegram.some((call) => call.method === 'getUpdates') && world.concurrentPolls === 1);
    assert.equal(world.maxConcurrentPolls, 1);
    assert.equal(bot.control.info()[1].state === 'ok' || bot.control.info()[1].state === 'starting', true);
  });

  test('save without both pieces says what is missing, and a bad pair saves nothing', async () => {
    const bot = make();
    await startModule(bot);
    assert.equal((await bot.control.save({ token: TOKEN }))[1].code, 'missing');
    assert.equal((await bot.control.save({ tmdbKey: TMDB_KEY }))[1].code, 'missing');
    assert.equal((await bot.control.save({ token: TOKEN, tmdbKey: 'badkey0123456789' }))[0], 400);
    assert.equal(existsSync(file()), false);
  });

  test('disable stops the reader, enable starts it again, and the people are kept', async () => {
    const bot = await configured();
    world.pushUpdate(world.say('hola', STRANGER, 'Visita'));
    await world.waitFor(() => bot.control.candidate()[1].candidate);
    await bot.control.addPerson({ id: STRANGER });
    await world.waitFor(() => world.concurrentPolls === 1);
    const [, off] = await bot.control.setEnabled(false);
    assert.equal(off.state, 'off');
    assert.equal(off.enabled, false);
    assert.equal(world.concurrentPolls, 0);
    assert.equal(bot.control.active(), false, 'the rest of the app goes back to what it did');
    assert.equal(bot.control.mailbox(), null);
    const [, on] = await bot.control.setEnabled(true);
    assert.equal(on.enabled, true);
    await world.waitFor(() => bot.control.info()[1].state === 'ok');
    assert.deepEqual(bot.control.info({ local: true })[1].people, [{ id: STRANGER, name: 'Visita' }]);
    assert.equal(world.maxConcurrentPolls, 1);
  });

  test('enable without a token and a TMDB key is refused', async () => {
    const bot = make();
    await startModule(bot);
    assert.equal((await bot.control.setEnabled(true))[0], 400);
    assert.equal(existsSync(file()), false);
  });

  test('stopping the module stops the bot, and later calls do not bring it back', async () => {
    const bot = await configured();
    await bot.module.stop();
    assert.equal(world.concurrentPolls, 0);
    const [status] = await bot.control.setEnabled(true);
    assert.equal(status, 200);
    await pause(100);
    assert.equal(world.concurrentPolls, 0, 'the service is closing: nothing starts');
    assert.equal(bot.control.active(), false);
  });
});

describe('people', () => {
  test('the last person who is not allowed becomes the candidate, who expires after ten minutes', async () => {
    const bot = await configured();
    assert.deepEqual(bot.control.candidate(), [200, { candidate: null }]);
    world.pushUpdate(world.say('hola', STRANGER, 'Visita Nueva'));
    const [, first] = await world.waitFor(() => (bot.control.candidate()[1].candidate ? bot.control.candidate() : null));
    assert.deepEqual(first.candidate, { id: STRANGER, name: 'Visita Nueva', secondsAgo: 0 });
    clock += 90_000;
    assert.equal(bot.control.candidate()[1].candidate.secondsAgo, 90);
    // The last one wins.
    world.pushUpdate(world.say('hola', STRANGER + 1, 'Otra'));
    await world.waitFor(() => bot.control.candidate()[1].candidate?.id === STRANGER + 1);
    clock += CANDIDATE_TTL_MS + 1;
    assert.deepEqual(bot.control.candidate(), [200, { candidate: null }]);
    assert.equal((await bot.control.addPerson({ id: STRANGER + 1 }))[0], 409, 'an expired candidate cannot be allowed');
  });

  test('the candidate is only in memory, and an allowed person is never a candidate', async () => {
    const bot = await configured();
    world.pushUpdate(world.say('hola', STRANGER, 'Visita'));
    await world.waitFor(() => bot.control.candidate()[1].candidate);
    assert.equal(readFileSync(file(), 'utf8').includes(String(STRANGER)), false);
    assert.equal(JSON.stringify(readdirSync(folder.dir)).includes('candidate'), false);
    await bot.control.addPerson({ id: STRANGER });
    world.pushUpdate(world.say('/help', STRANGER, 'Visita'));
    await world.waitFor(() => texts().some((text) => /Mandame el nombre/.test(text)));
    assert.equal(bot.control.candidate()[1].candidate, null);
  });

  test('only the current candidate can be allowed; then the person can ask for things without restarting', async () => {
    const bot = await configured();
    assert.equal((await bot.control.addPerson({ id: STRANGER }))[0], 409, 'nobody wrote yet');
    world.pushUpdate(world.say('Duna', STRANGER, 'Visita'));
    await world.waitFor(() => bot.control.candidate()[1].candidate);
    assert.equal(world.sent().length, 0, 'no answer before being allowed');
    for (const id of [PERSON, STRANGER + 5, -1, 0, 1.5, 'abc', null, undefined, '1e3']) {
      assert.notEqual((await bot.control.addPerson({ id }))[0], 200, String(id));
    }
    const polls = world.totalPolls;
    const [status, body] = await bot.control.addPerson({ id: STRANGER });
    assert.equal(status, 200);
    assert.deepEqual(body.people, [{ id: STRANGER, name: 'Visita' }]);
    assert.deepEqual(stored().people, [{ id: STRANGER, name: 'Visita' }]);
    assert.equal(bot.control.candidate()[1].candidate, null);
    world.pushUpdate(world.say('Duna', STRANGER, 'Visita'));
    await world.waitFor(() => world.sent().some((call) => call.body.chat_id === STRANGER && /Duna/.test(call.body.text ?? call.body.caption ?? '')));
    assert.ok(world.totalPolls - polls < 10 && world.maxConcurrentPolls === 1, 'applied without restarting the reader');
  });

  test('removing a person takes effect at once, and removing a stranger says so', async () => {
    const bot = await configured();
    world.pushUpdate(world.say('hola', STRANGER, 'Visita'));
    await world.waitFor(() => bot.control.candidate()[1].candidate);
    await bot.control.addPerson({ id: STRANGER });
    assert.equal((await bot.control.removePerson('999'))[0], 404);
    assert.equal((await bot.control.removePerson('abc'))[0], 400);
    const [status, body] = await bot.control.removePerson(String(STRANGER));
    assert.equal(status, 200);
    assert.deepEqual(body.people, []);
    world.pushUpdate(world.say('Duna', STRANGER, 'Visita'));
    await pause(150);
    assert.equal(world.sent().some((call) => call.body.chat_id === STRANGER), false, 'an empty list allows nobody');
  });

  test('the numbers of the people only go to this PC', async () => {
    const bot = await configured();
    world.pushUpdate(world.say('hola', STRANGER, 'Visita'));
    await world.waitFor(() => bot.control.candidate()[1].candidate);
    await bot.control.addPerson({ id: STRANGER });
    assert.deepEqual(bot.control.info({ local: true })[1].people, [{ id: STRANGER, name: 'Visita' }]);
    assert.deepEqual(bot.control.info({ local: false })[1].people, [{ name: 'Visita' }]);
    assert.deepEqual(bot.control.info()[1].people, [{ name: 'Visita' }], 'by default, no numbers');
  });

  test('names are cleaned and the list has a limit', async () => {
    const bot = await configured();
    world.pushUpdate({ message: { message_id: 1, text: 'hola', from: { id: STRANGER, first_name: '<script>alert(1)</script>\u0007 ' + 'x'.repeat(200) }, chat: { id: STRANGER, type: 'private' } } });
    await world.waitFor(() => bot.control.candidate()[1].candidate);
    const { name } = bot.control.candidate()[1].candidate;
    assert.ok(name.length <= 64);
    assert.doesNotMatch(name, /[<>\u0007]/);
  });
});

describe('inside the service: a failing bot never takes HTTP down', () => {
  test('a bot that cannot start fails alone, shows as failed, and the module list keeps http running', async () => {
    const { createHttpModule } = await import('../../backend/service.js');
    const { createModuleRegistry } = await import('../../backend/service-modules.js');
    mkdirSync(folder.dir, { recursive: true });
    writeFileSync(file(), JSON.stringify({ enabled: true, telegramToken: TOKEN, tmdbKey: TMDB_KEY, mailboxKey: 'k'.repeat(40), people: [] }));
    const bot = make({ runtimeDeps: { ...runtimeDeps(world), openDb: async () => { throw Object.assign(new Error('no sqlite at C:\\Users\\someone\\x'), { code: 'ERR_NO_SQLITE' }); } } });
    const registry = createModuleRegistry({ log, context: { log, dataDir: folder.dir } });
    let started = false;
    registry.add(createHttpModule({ createServer: () => ({}), host: '127.0.0.1', port: 0, listenImpl: async () => void (started = true) }));
    registry.add(bot.module);
    await registry.startAll();
    assert.equal(started, true);
    const [http, botState] = registry.status();
    assert.equal(http.state, 'running');
    assert.equal(botState.name, 'bot');
    assert.equal(botState.state, 'failed');
    assert.equal(botState.critical, false);
    assert.doesNotMatch(botState.error ?? '', /Users|someone/, 'no path of this PC in the error');
    assert.deepEqual(registry.failedCritical(), []);
    assert.equal(bot.control.info()[1].state, 'failed');
    assert.equal(bot.control.active(), true);
    assert.equal(bot.control.mailbox(), null);
    await registry.stopAll();
  });

  test('a bot that failed at the start and was turned on later from the app is not shown as failed in the module list', async () => {
    const { createModuleRegistry } = await import('../../backend/service-modules.js');
    mkdirSync(folder.dir, { recursive: true });
    writeFileSync(file(), JSON.stringify({ enabled: true, telegramToken: TOKEN, tmdbKey: TMDB_KEY, mailboxKey: 'k'.repeat(40), people: [] }));
    const deps = runtimeDeps(world);
    const { openLocalDb } = await import('../../backend/bot/agent/localdb.js');
    let attempts = 0;
    const bot = make({ runtimeDeps: { ...deps, openDb: async (...args) => { attempts += 1; if (attempts === 1) throw new Error('first try fails'); return openLocalDb(...args); } } });
    const registry = createModuleRegistry({ log, context: { log, dataDir: folder.dir } });
    registry.add(bot.module);
    await registry.startAll();
    assert.equal(registry.status()[0].state, 'failed');
    assert.match(registry.status()[0].error, /bot de Telegram/);
    // The user turns it off and on again from the app: it works now, and the list says so.
    await bot.control.setEnabled(false);
    assert.equal(registry.status()[0].state, 'running');
    assert.equal(registry.status()[0].error, null);
    assert.equal((await bot.control.setEnabled(true))[1].state !== 'failed', true);
    await world.waitFor(() => bot.control.info()[1].state === 'ok');
    assert.equal(registry.status()[0].state, 'running');
    await registry.stopAll();
    // Once the service stops it, the registry's own record counts again.
    assert.equal(registry.status()[0].state, 'stopped');
  });

  test('the module is plugged in after http, is not critical, and a service can start with it at rest', async () => {
    const { createModules } = await import('../../backend/service.js');
    const modules = createModules({ createServer: () => ({}), host: '127.0.0.1', port: 0 });
    assert.deepEqual(modules.map((module) => module.name), ['http', 'bot']);
    assert.equal(Boolean(modules[1].critical), false);
    assert.equal(typeof modules[1].start, 'function');
    assert.equal(typeof modules[1].stop, 'function');
  });
});

describe('what it takes from the other bot, and what it never does', () => {
  test('only ports, library, monitor and the qBittorrent key are taken from the shared file', () => {
    const files = {
      'C:/home/.cine-vault/config.json': JSON.stringify({
        mode: 'simple',
        telegramToken: OTHER_TOKEN,
        tmdbKey: 'other-tmdb-key-0000',
        allowedUserIds: [PERSON],
        mailboxKey: 'other-mailbox-key-0000000',
        mailboxUrl: 'https://other.example',
        ports: { radarr: 17878 },
        library: { moviesFolder: 'F:\\Peliculas' },
        monitor: { services: ['radarr'] },
        qbittorrentApiKey: 'qbit-key',
      }),
    };
    const shared = readSharedConfig({ find: () => 'C:/home/.cine-vault/config.json', read: (path) => files[path] });
    assert.deepEqual(Object.keys(shared).sort(), ['library', 'monitor', 'ports', 'qbittorrentApiKey']);
    assert.equal(JSON.stringify(shared).includes('other'), false);
    assert.deepEqual(readSharedConfig({ find: () => null }), {});
    assert.deepEqual(readSharedConfig({ find: () => 'x', read: () => '{ broken' }), {});
    const bom = readSharedConfig({ find: () => 'x', read: () => `\uFEFF${JSON.stringify({ ports: { radarr: 17878 } })}` });
    assert.deepEqual(bom, { ports: { radarr: 17878 } });
  });

  test('with the other bot installed, its token, people and mailbox key are never used', async () => {
    // A home folder with the other bot's configuration (made up) and USERPROFILE pointing at it.
    const home = tempDir('cv-home-');
    const other = join(home.dir, '.cine-vault');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'config.json'), JSON.stringify({ mode: 'simple', telegramToken: OTHER_TOKEN, tmdbKey: TMDB_KEY, allowedUserIds: [PERSON], mailboxKey: 'm'.repeat(40), mailboxUrl: 'http://127.0.0.1:8790', ports: { radarr: 17878 } }));
    world.radarrPort = 17878;
    const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
    process.env.USERPROFILE = home.dir;
    process.env.HOME = home.dir;
    try {
      const bot = make({ runtimeDeps: { ...runtimeDeps(world), sharedConfig: createSharedConfigReader({ everyMs: 0 }) } });
      await startModule(bot);
      assert.equal(bot.control.info({ local: true })[1].configured, false, 'its token does not configure this bot');
      assert.equal(bot.control.active(), false);
      assert.equal(world.calls.telegram.length + world.calls.wrongToken.length, 0, 'Telegram was never asked with its token');
      // Configured with its own token: the other people are not allowed, the other key is not the mailbox key.
      const [status] = await bot.control.save({ token: TOKEN, tmdbKey: TMDB_KEY });
      assert.equal(status, 200);
      assert.deepEqual(stored().people, []);
      assert.notEqual(stored().mailboxKey, 'm'.repeat(40));
      await world.waitFor(() => bot.control.info()[1].state === 'ok');
      world.pushUpdate(world.say('Duna', PERSON));
      await pause(200);
      assert.equal(world.sent().length, 0, 'the people of the other bot are strangers here');
      assert.equal(world.calls.wrongToken.length, 0);
      // What it does take: the port of Radarr, from ports. The double only answers on that port.
      assert.ok(world.calls.radarr.length > 0, 'it used the port the other config gave');
      // And nothing was written to the other folder.
      assert.deepEqual(readdirSync(other), ['config.json']);
      assert.equal(JSON.parse(readFileSync(join(other, 'config.json'), 'utf8')).telegramToken, OTHER_TOKEN);
    } finally {
      process.env.USERPROFILE = saved.USERPROFILE;
      if (saved.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = saved.HOME;
      home.remove();
    }
  });

  test('bot.json is the only configuration of this bot: it reads people and keys from there', () => {
    mkdirSync(folder.dir, { recursive: true });
    writeFileSync(file(), JSON.stringify({ enabled: true, telegramToken: ` ${TOKEN} `, tmdbKey: TMDB_KEY, mailboxKey: 'k'.repeat(30), people: [{ id: PERSON, name: 'A' }, { id: PERSON, name: 'repeated' }, { id: -4, name: 'bad' }, { id: 'x' }], library: { moviesFolder: 'F:\\Mis Peliculas' } }));
    const config = readBotConfig(file());
    assert.equal(config.telegramToken, TOKEN);
    assert.deepEqual(config.people, [{ id: PERSON, name: 'A' }]);
    assert.deepEqual(config.library, { moviesFolder: 'F:\\Mis Peliculas' });
  });
});
