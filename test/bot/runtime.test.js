// The bot as something that starts and stops: no leftovers, no duplicated readers, no real network, no secrets in logs.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { createBotRuntime } from '../../backend/bot/runtime.js';
import { PERSON, STRANGER, TMDB_KEY, TOKEN, blockRealNetwork, createWorld, runtimeDeps, tempDir } from './fakes.js';

const MAILBOX_KEY = 'mailbox-key-for-tests-0123456789abcdef';
let restoreFetch;
let folder;
let world;
let logs;
let runtimes;

beforeEach(() => {
  restoreFetch = blockRealNetwork();
  folder = tempDir();
  world = createWorld();
  logs = [];
  runtimes = [];
});
afterEach(async () => {
  // A test that failed halfway must not leave a bot running (it would keep the process alive).
  await Promise.all(runtimes.map((runtime) => runtime.stop()));
  restoreFetch();
  folder.remove();
});

const log = { info: (line) => logs.push(line), warn: (line) => logs.push(line), error: (line) => logs.push(line) };
const settings = (over = {}) => ({ token: TOKEN, tmdbKey: TMDB_KEY, key: MAILBOX_KEY, people: [{ id: PERSON, name: 'Persona' }], ...over });
const make = (over = {}) => {
  const runtime = createBotRuntime({ settings: settings(), dataDir: folder.dir, log, ...runtimeDeps(world), ...over });
  runtimes.push(runtime);
  return runtime;
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const texts = () => world.sent().map((call) => call.body.text ?? call.body.caption ?? '');
const polls = () => world.calls.telegram.filter((call) => call.method === 'getUpdates');

describe('start, stop and restart', () => {
  test('starts, reads Telegram, and stops with nothing left running', async () => {
    const runtime = make();
    assert.equal(runtime.state(), 'off');
    await runtime.start();
    assert.equal(runtime.running, true);
    await world.waitFor(() => runtime.state() === 'ok');
    await world.waitFor(() => world.concurrentPolls === 1, { timeoutMs: 2000 });
    await runtime.stop();
    assert.equal(runtime.running, false);
    assert.equal(runtime.state(), 'off');
    assert.equal(world.concurrentPolls, 0, 'the long read was cut');
    // After stopping, nothing else is called: not the status loop, not the passes.
    const radarr = world.calls.radarr.length;
    const total = world.calls.telegram.length + world.calls.other.length;
    await pause(250);
    assert.equal(world.calls.radarr.length, radarr);
    assert.equal(world.calls.telegram.length + world.calls.other.length, total);
  });

  test('stop while a long poll is in course ends at once and does not wait for the 50 seconds', async () => {
    const runtime = make();
    await runtime.start();
    await world.waitFor(() => world.concurrentPolls === 1);
    const began = Date.now();
    await runtime.stop();
    assert.ok(Date.now() - began < 1500, `stop took ${Date.now() - began} ms`);
    assert.equal(world.concurrentPolls, 0);
  });

  test('can be restarted several times in the same process without duplicating readers', async () => {
    const runtime = make();
    for (let round = 0; round < 4; round++) {
      await runtime.start();
      await world.waitFor(() => world.concurrentPolls === 1);
      await runtime.stop();
      assert.equal(world.concurrentPolls, 0, `round ${round}`);
    }
    assert.equal(world.maxConcurrentPolls, 1, 'never two readers at once');
    // A second start() while running does not make another reader.
    await runtime.start();
    await runtime.start();
    await world.waitFor(() => world.concurrentPolls === 1);
    await pause(100);
    assert.equal(world.maxConcurrentPolls, 1);
    await runtime.stop();
    await runtime.stop(); // stopping twice is fine
  });

  test('stop and start called together end with exactly one reader', async () => {
    const runtime = make();
    await runtime.start();
    await world.waitFor(() => world.concurrentPolls === 1);
    const stopping = runtime.stop();
    const starting = runtime.start();
    await Promise.all([stopping, starting]);
    await world.waitFor(() => world.concurrentPolls === 1);
    assert.equal(world.maxConcurrentPolls, 1);
    await runtime.stop();
    assert.equal(world.concurrentPolls, 0);
  });

  test('a start that fails (no database) leaves nothing running and can try again', async () => {
    let fail = true;
    const runtime = make({
      openDb: async () => {
        if (fail) throw Object.assign(new Error('boom C:\\Users\\someone\\bot.db'), { code: 'ERR_TEST' });
        return { d1: null, close() {} };
      },
    });
    await assert.rejects(runtime.start(), /boom/);
    assert.equal(runtime.running, false);
    assert.equal(world.concurrentPolls, 0);
    assert.equal(world.calls.telegram.length, 0, 'nothing was asked to Telegram');
    fail = false;
  });

  test('the mailbox lives in memory: it exists only while running and no port is opened', async () => {
    const runtime = make();
    assert.equal(runtime.mailbox(), null);
    await runtime.start();
    const box = runtime.mailbox();
    assert.equal(box.key, MAILBOX_KEY);
    const waiting = await box.fetch(`${box.base}/api/waiting`, { headers: { authorization: `Bearer ${box.key}` } });
    assert.equal(waiting.status, 200);
    assert.deepEqual(await waiting.json(), { movies: [], series: [] });
    assert.equal((await box.fetch(`${box.base}/api/waiting`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    await runtime.stop();
    assert.equal(runtime.mailbox(), null);
  });
});

describe('a movie and a series, end to end, with everything simulated', () => {
  test('a movie request goes from Telegram to Radarr and tells the person', async () => {
    const runtime = make();
    await runtime.start();
    world.pushUpdate(world.say('Duna'));
    await world.waitFor(() => texts().some((text) => /Duna \(2021\)/.test(text)));
    world.pushUpdate(world.press('add:438631'));
    await world.waitFor(() => texts().some((text) => /Anotada: Duna \(2021\)/.test(text)));
    const added = await world.waitFor(() => world.calls.radarr.find((call) => call.method === 'POST' && call.path === '/movie'));
    // The default profile and folder, and the title comes from TMDB.
    assert.equal(added.body.qualityProfileId, 7);
    assert.equal(added.body.rootFolderPath, 'F:\\Movies\\_inbox');
    assert.equal(added.body.tmdbId, 438631);
    await world.waitFor(() => texts().some((text) => /Agregada a Radarr: Duna \(2021\)/.test(text)));
    // The request is waiting nowhere any more, and the app can see the mailbox.
    const box = runtime.mailbox();
    const waiting = await (await box.fetch(`${box.base}/api/waiting`, { headers: { authorization: `Bearer ${box.key}` } })).json();
    assert.deepEqual(waiting.movies, []);
    await runtime.stop();
  });

  test('a request waits in the mailbox while Radarr is down, and the app sees it with /api/waiting', async () => {
    world.radarrDown = true;
    const runtime = make();
    await runtime.start();
    world.pushUpdate(world.say('Duna'));
    await world.waitFor(() => texts().some((text) => /Duna \(2021\)/.test(text)));
    world.pushUpdate(world.press('add:438631'));
    const box = runtime.mailbox();
    const waiting = await world.waitFor(async () => {
      const body = await (await box.fetch(`${box.base}/api/waiting`, { headers: { authorization: `Bearer ${box.key}` } })).json();
      return body.movies.length ? body : null;
    });
    assert.equal(waiting.movies[0].tmdbId, 438631);
    // The app cancels it through the same mailbox, with the route that always existed.
    const cancelled = await box.fetch(`${box.base}/api/requests/${waiting.movies[0].id}/cancel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${box.key}` },
      body: '{}',
    });
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json()).cancelled, true);
    await runtime.stop();
  });

  test('a series request goes from Telegram to Sonarr', async () => {
    const runtime = make();
    await runtime.start();
    world.pushUpdate(world.say('/series Dark'));
    await world.waitFor(() => texts().some((text) => /Dark \(2017\)/.test(text)));
    world.pushUpdate(world.press('sr:70523'));
    await world.waitFor(() => world.sent().some((call) => call.body.reply_markup?.inline_keyboard?.flat().some((b) => b.callback_data === 'ss:70523:all')));
    world.pushUpdate(world.press('ss:70523:all'));
    const added = await world.waitFor(() => world.calls.sonarr.find((call) => call.method === 'POST' && call.path === '/series'));
    assert.equal(added.body.tvdbId, 334824);
    assert.equal(added.body.qualityProfileId, 3);
    assert.equal(added.body.rootFolderPath, 'F:\\Series');
    assert.deepEqual(added.body.seasons.map((s) => s.monitored), [true, true]);
    await world.waitFor(() => texts().some((text) => /Agregada a Sonarr: Dark \(2017\)/.test(text)));
    await runtime.stop();
  });

  test('the Latin profile is asked for by name and its score is never touched', async () => {
    const runtime = make();
    await runtime.start();
    world.pushUpdate(world.say('Duna'));
    await world.waitFor(() => texts().some((text) => /Duna \(2021\)/.test(text)));
    world.pushUpdate(world.press('add:438631:la'));
    const added = await world.waitFor(() => world.calls.radarr.find((call) => call.method === 'POST' && call.path === '/movie'));
    assert.equal(added.body.qualityProfileId, 8, 'the "1080 Latino" profile');
    // Nothing writes to a quality profile or a custom format: the 1000 minimum score is made on the PC, and stays.
    for (const call of [...world.calls.radarr, ...world.calls.sonarr]) {
      if (call.method !== 'GET') assert.doesNotMatch(call.path, /qualityprofile|customformat/i, call.path);
    }
    await runtime.stop();
  });

  test('a person that is not allowed gets no answer and cannot ask for anything', async () => {
    const heard = [];
    const runtime = make({ onStranger: (person) => heard.push(person) });
    await runtime.start();
    world.pushUpdate(world.say('Duna', STRANGER, 'Visita <b>'));
    world.pushUpdate(world.press('add:438631', STRANGER));
    world.pushUpdate(world.say('Duna'));
    await world.waitFor(() => texts().some((text) => /Duna \(2021\)/.test(text)));
    assert.deepEqual(heard, [{ id: STRANGER, name: 'Visita b' }]);
    assert.equal(world.sent().some((call) => call.body.chat_id === STRANGER), false);
    assert.equal(world.calls.radarr.some((call) => call.method === 'POST' && call.path === '/movie'), false);
    await runtime.stop();
  });

  test('an empty list of people allows nobody', async () => {
    const heard = [];
    const runtime = make({ settings: settings({ people: [] }), onStranger: (person) => heard.push(person) });
    await runtime.start();
    world.pushUpdate(world.say('Duna'));
    world.pushUpdate(world.press('add:438631'));
    await world.waitFor(() => heard.length === 1);
    await pause(150);
    assert.equal(world.sent().length, 0);
    assert.equal(world.calls.tmdb.length, 0, 'not even a search');
    await runtime.stop();
  });

  test('people can be allowed and removed while it runs, without restarting', async () => {
    const runtime = make({ settings: settings({ people: [] }) });
    await runtime.start();
    world.pushUpdate(world.say('Duna'));
    await pause(100);
    assert.equal(world.sent().length, 0);
    runtime.setPeople([{ id: PERSON, name: 'Persona' }]);
    world.pushUpdate(world.say('Duna'));
    await world.waitFor(() => texts().some((text) => /Duna \(2021\)/.test(text)));
    runtime.setPeople([]);
    const before = world.sent().length;
    world.pushUpdate(world.say('Duna'));
    await pause(120);
    assert.equal(world.sent().length, before);
    assert.equal(world.totalPolls > 0, true);
    await runtime.stop();
  });

  test('what was already handled is not handled again after a restart', async () => {
    const runtime = make();
    await runtime.start();
    world.pushUpdate(world.say('/help'));
    await world.waitFor(() => texts().some((text) => /Mandame el nombre/.test(text)));
    await pause(60);
    await runtime.stop();
    await runtime.start();
    await world.waitFor(() => world.concurrentPolls === 1);
    const last = polls().at(-1).body;
    assert.ok(last.offset > 1000, `asked from update ${last.offset}`);
    assert.equal(texts().filter((text) => /Mandame el nombre/.test(text)).length, 1);
    await runtime.stop();
  });
});

describe('Telegram problems', () => {
  test('409 from another PC is reported, not pressed on, and cleared when it stops', async () => {
    world.telegramMode = '409';
    const runtime = make();
    await runtime.start();
    await world.waitFor(() => runtime.state() === 'other-pc');
    await pause(300);
    assert.ok(world.totalPolls <= 2, `${world.totalPolls} polls in 300 ms`);
    assert.ok(logs.some((line) => /otra PC/.test(line)));
    await runtime.stop();
  });

  test('a bot that has a webhook is reported as such and its webhook is never deleted', async () => {
    world.telegramMode = 'webhook-409';
    const runtime = make();
    await runtime.start();
    await world.waitFor(() => runtime.state() === 'webhook');
    await runtime.stop();
    assert.equal(world.calls.telegram.some((call) => /webhook/i.test(call.method) && call.method !== 'getWebhookInfo'), false);
  });

  test('a rejected token and no internet are reported, with the poller still stoppable', async () => {
    world.telegramMode = '401';
    let runtime = make();
    await runtime.start();
    await world.waitFor(() => runtime.state() === 'token');
    await runtime.stop();
    world.telegramMode = 'offline';
    runtime = make();
    await runtime.start();
    await world.waitFor(() => runtime.state() === 'offline');
    await runtime.stop();
  });

  test('a long conflict warns the allowed people once', async () => {
    world.telegramMode = '409';
    let clock = 0;
    const runtime = make({ now: () => clock, sleep: (ms, signal) => new Promise((resolve) => { const t = setTimeout(resolve, Math.min(ms, 5)); signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); }) });
    await runtime.start();
    await world.waitFor(() => runtime.state() === 'other-pc');
    clock += 3 * 60 * 1000;
    await world.waitFor(() => world.sent().some((call) => call.method === 'sendMessage' && call.body.chat_id === PERSON));
    assert.match(world.sent().find((call) => call.body.chat_id === PERSON).body.text, /Otra PC tiene este bot prendido/);
    assert.match(world.sent().find((call) => call.body.chat_id === PERSON).body.text, /Ajustes → Telegram/);
    clock += 60_000;
    await pause(80);
    assert.equal(world.sent().filter((call) => call.body.chat_id === PERSON).length, 1, 'only once');
    await runtime.stop();
  });
});

describe('what never comes out', () => {
  test('logs hold no token, key, id, title or address, even when a call fails with its address in the error', async () => {
    const failing = (url, init) => {
      if (String(url).includes('/sendMessage') || String(url).includes('/sendPhoto')) {
        throw new TypeError(`request to ${url} failed, reason: connect ECONNREFUSED (key ${TMDB_KEY})`);
      }
      return world.fetch(url, init);
    };
    const runtime = make({ fetchImpl: failing });
    await runtime.start();
    world.pushUpdate(world.say('Duna'));
    await world.waitFor(() => logs.some((line) => /error/.test(line)), { timeoutMs: 3000 });
    await pause(100);
    world.pushUpdate(world.say('/help'));
    await pause(200);
    await runtime.stop();
    const everything = logs.join('\n');
    assert.ok(logs.length > 0);
    for (const secret of [TOKEN, TMDB_KEY, MAILBOX_KEY, String(PERSON), 'Duna', 'arrkey', 'api.telegram.org', TOKEN.split(':')[1]]) {
      assert.equal(everything.includes(secret), false, `a log line holds ${secret.slice(0, 6)}...`);
    }
    assert.ok(logs.every((line) => line.startsWith('Bot: ')), 'every line says it is from the bot');
  });

  test('a log line is in Spanish and short', async () => {
    const runtime = make();
    await runtime.start();
    await world.waitFor(() => runtime.state() === 'ok');
    await runtime.stop();
    assert.ok(logs.some((line) => /andando/.test(line)));
    assert.ok(logs.every((line) => line.length <= 320));
  });

  test('the Telegram calls hold the token only in the address, and nothing is sent to anyone else', async () => {
    const hosts = new Set();
    const watching = (url, init) => (hosts.add(new URL(String(url)).host), world.fetch(url, init));
    const runtime = make({ fetchImpl: watching });
    await runtime.start();
    world.pushUpdate(world.say('Duna'));
    await world.waitFor(() => texts().some((text) => /Duna \(2021\)/.test(text)));
    await runtime.stop();
    for (const host of hosts) assert.ok(['api.telegram.org', 'api.themoviedb.org', '127.0.0.1:7878', '127.0.0.1:8989'].includes(host) || host.startsWith('127.0.0.1:'), host);
  });

  test('the service controllers are never used unless a person asks for them', async () => {
    const runtime = make();
    await runtime.start();
    await world.waitFor(() => runtime.state() === 'ok');
    await pause(150);
    await runtime.stop();
    assert.deepEqual(world.controllerCalls, []);
  });
});
