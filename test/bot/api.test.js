// The routes of the Telegram screen (/api/bot...) and the rest of the app seeing what waits in the bot's mailbox.
// A real HTTP server on a free port, with the bot on doubles: nothing real is asked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { DEFAULT_CONFIG, createApp, createMailboxReader, createRequestRemover, listen, pickLanIp } from '../../backend/server.js';
import { createBot } from '../../backend/bot/control.js';
import { PERSON, STRANGER, TMDB_KEY, TOKEN, blockRealNetwork, createWorld, runtimeDeps, tempDir } from './fakes.js';

const ORIGIN = 'app://lp-cine-vault-2';
let restoreFetch;
let folder;
let world;
let bot;
let server;
let port;

beforeEach(async () => {
  restoreFetch = blockRealNetwork();
  folder = tempDir();
  world = createWorld();
  bot = createBot({ fetchImpl: world.fetch, runtimeDeps: runtimeDeps(world) });
  await bot.module.start({ log: { info() {}, warn() {}, error() {} }, dataDir: folder.dir });
  const auth = { isValidToken: (token) => token === 'session-token', adminInfo: () => null, logout() {} };
  server = createApp(async () => ({}), { allowedOrigins: [ORIGIN], auth, bot: bot.control });
  // On every interface, so the same server can be reached from this PC (127.0.0.1) and, if it has one, by its own LAN address.
  await listen(server, '0.0.0.0', 0);
  port = server.address().port;
});
afterEach(async () => {
  await bot.module.stop();
  await new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
  restoreFetch();
  folder.remove();
});

function request(method, route, { body, origin, token, host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const headers = { ...(origin ? { Origin: origin } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) };
    const req = http.request({ host, port, method, path: route, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, text, json: text ? JSON.parse(text) : null, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}
const here = (method, route, body) => request(method, route, { body, origin: ORIGIN });
const lan = pickLanIp(os.networkInterfaces());

describe('GET /api/bot', () => {
  test('without configuration: off, and the shape the screen expects', async () => {
    const res = await request('GET', '/api/bot');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { configured: false, enabled: false, state: 'off', botName: null, people: [], hasTmdbKey: false });
  });

  test('after saving: configured, on, with the name of the bot, and never a secret', async () => {
    const saved = await here('POST', '/api/bot/save', { token: TOKEN, tmdbKey: TMDB_KEY });
    assert.equal(saved.status, 200);
    await world.waitFor(async () => (await request('GET', '/api/bot')).json.state === 'ok');
    const res = await request('GET', '/api/bot');
    assert.deepEqual(res.json, { configured: true, enabled: true, state: 'ok', botName: 'example_bot', people: [], hasTmdbKey: true });
    const mailboxKey = JSON.parse(fs.readFileSync(path.join(folder.dir, 'bot.json'), 'utf8')).mailboxKey;
    for (const answer of [saved.text, res.text]) for (const secret of [TOKEN, TMDB_KEY, mailboxKey]) assert.equal(answer.includes(secret), false);
  });

  test('the states of the screen come out as they are: other PC, webhook, token and offline', async () => {
    await here('POST', '/api/bot/save', { token: TOKEN, tmdbKey: TMDB_KEY });
    await world.waitFor(async () => (await request('GET', '/api/bot')).json.state === 'ok');
    for (const [mode, state] of [['409', 'other-pc'], ['webhook-409', 'webhook'], ['401', 'token'], ['offline', 'offline']]) {
      world.telegramMode = mode;
      await here('POST', '/api/bot/disable');
      await here('POST', '/api/bot/enable');
      await world.waitFor(async () => (await request('GET', '/api/bot')).json.state === state);
    }
    assert.equal(world.calls.telegram.some((call) => /^(delete|set)Webhook$/.test(call.method)), false);
  });

  test('wrong method and unknown routes', async () => {
    assert.equal((await here('POST', '/api/bot')).status, 405);
    assert.equal((await here('GET', '/api/bot/nada')).status, 404);
    assert.equal((await here('GET', '/api/bot/save')).status, 405);
    assert.equal((await here('POST', '/api/bot/candidate')).status, 405);
    assert.equal((await here('GET', '/api/bot/people/5/remove')).status, 405);
    assert.equal((await here('POST', '/api/bot/save', '{ roto')).status, 400);
    assert.equal((await here('POST', '/api/bot/save', '[]')).status, 400);
  });
});

describe('only from the app of this PC', () => {
  test('changing anything needs the app of this PC: a request without its origin or from another origin is refused', async () => {
    for (const route of ['/api/bot/check', '/api/bot/save', '/api/bot/enable', '/api/bot/disable', '/api/bot/people', '/api/bot/people/5/remove']) {
      const bare = await request('POST', route, { body: { token: TOKEN, tmdbKey: TMDB_KEY } });
      assert.equal(bare.status, 403, route);
      assert.equal(bare.json.error, 'Solo desde la app de la PC');
      assert.equal((await request('POST', route, { body: {}, origin: 'https://evil.example' })).status, 403, route);
    }
    assert.equal((await request('GET', '/api/bot/candidate')).status, 403);
    assert.equal(world.calls.telegram.length, 0, 'nothing was asked to Telegram');
    assert.equal(fs.existsSync(path.join(folder.dir, 'bot.json')), false);
  });

  test('check, candidate and people work from the app, and the numbers of the people come out only there', async () => {
    const checked = await here('POST', '/api/bot/check', { token: TOKEN, tmdbKey: TMDB_KEY });
    assert.deepEqual(checked.json, { ok: true, botName: 'example_bot' });
    assert.equal(fs.existsSync(path.join(folder.dir, 'bot.json')), false);
    await here('POST', '/api/bot/save', { token: TOKEN, tmdbKey: TMDB_KEY });
    await world.waitFor(async () => (await request('GET', '/api/bot')).json.state === 'ok');
    assert.deepEqual((await here('GET', '/api/bot/candidate')).json, { candidate: null });
    world.pushUpdate(world.say('hola', STRANGER, 'Visita'));
    const candidate = await world.waitFor(async () => (await here('GET', '/api/bot/candidate')).json.candidate);
    assert.equal(candidate.id, STRANGER);
    assert.equal(candidate.name, 'Visita');
    assert.equal((await here('POST', '/api/bot/people', { id: STRANGER + 1 })).status, 409);
    const added = await here('POST', '/api/bot/people', { id: STRANGER });
    assert.equal(added.status, 200);
    assert.deepEqual(added.json.people, [{ id: STRANGER, name: 'Visita' }]);
    assert.deepEqual((await request('GET', '/api/bot')).json.people, [{ id: STRANGER, name: 'Visita' }], 'from this PC the numbers are shown');
    const removed = await here('POST', `/api/bot/people/${STRANGER}/remove`);
    assert.deepEqual(removed.json.people, []);
    assert.equal((await here('POST', `/api/bot/people/${STRANGER}/remove`)).status, 404);
  });

  test('errors come in Spanish, with a code', async () => {
    const res = await here('POST', '/api/bot/save', { token: 'abc', tmdbKey: TMDB_KEY });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /@BotFather/);
    assert.equal(res.json.code, 'token-format');
    assert.equal((await here('POST', '/api/bot/enable')).json.code, 'not-configured');
  });

  test('from the network, reading needs a session and shows no numbers, and changing is refused', { skip: !lan && 'this PC has no LAN address' }, async () => {
    await here('POST', '/api/bot/save', { token: TOKEN, tmdbKey: TMDB_KEY });
    await world.waitFor(async () => (await request('GET', '/api/bot')).json.state === 'ok');
    world.pushUpdate(world.say('hola', STRANGER, 'Visita'));
    await world.waitFor(async () => (await here('GET', '/api/bot/candidate')).json.candidate);
    await here('POST', '/api/bot/people', { id: STRANGER });
    // Without a session: 401, like /api/status.
    assert.equal((await request('GET', '/api/bot', { host: lan })).status, 401);
    assert.equal((await request('GET', '/api/status', { host: lan })).status, 401);
    // With a session: the state and the names, never the numbers.
    const seen = await request('GET', '/api/bot', { host: lan, token: 'session-token' });
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.json.people, [{ name: 'Visita' }]);
    assert.equal(seen.text.includes(String(STRANGER)), false);
    // Changing, from the network, never: not even with a session and the app's origin.
    for (const route of ['/api/bot/check', '/api/bot/save', '/api/bot/enable', '/api/bot/disable', '/api/bot/people']) {
      const res = await request('POST', route, { host: lan, token: 'session-token', origin: ORIGIN, body: { token: TOKEN, tmdbKey: TMDB_KEY, id: STRANGER } });
      assert.equal(res.status, 403, route);
    }
    assert.equal((await request('GET', '/api/bot/candidate', { host: lan, token: 'session-token', origin: ORIGIN })).status, 403);
  });
});

describe('the rest of the app sees and cancels what waits in the bot', () => {
  async function runningBot() {
    world.radarrDown = true; // the request stays in the mailbox
    await here('POST', '/api/bot/save', { token: TOKEN, tmdbKey: TMDB_KEY });
    await world.waitFor(async () => (await request('GET', '/api/bot')).json.state === 'ok');
    world.pushUpdate(world.say('hola', STRANGER, 'Persona'));
    await world.waitFor(async () => (await here('GET', '/api/bot/candidate')).json.candidate);
    await here('POST', '/api/bot/people', { id: STRANGER });
    world.pushUpdate(world.say('Duna', STRANGER));
    await world.waitFor(() => world.sent().some((call) => /Duna/.test(call.body.caption ?? call.body.text ?? '')));
    world.pushUpdate(world.press('add:438631', STRANGER));
    await world.waitFor(() => bot.control.mailbox().fetch(`${bot.control.mailbox().base}/api/waiting`, { headers: { authorization: `Bearer ${bot.control.mailbox().key}` } }).then((r) => r.json()).then((b) => b.movies.length));
  }

  test('the reader uses the mailbox in memory when the bot is on, and never reaches out', async () => {
    await runningBot();
    const asked = [];
    const read = createMailboxReader({ file: () => null, fetchImpl: async (url) => (asked.push(url), new Response('', { status: 500 })), inProcess: bot.control });
    const waiting = await read();
    assert.equal(waiting.movies.length, 1);
    assert.equal(waiting.movies[0].tmdbId, 438631);
    assert.equal(read.isLocal(), true);
    assert.deepEqual(asked, [], 'no network call for it');
  });

  test('it never asks for /api/pending: that marks the program as alive', async () => {
    await runningBot();
    const seen = [];
    const spying = { ...bot.control, mailbox: () => ({ ...bot.control.mailbox(), fetch: (url, init) => (seen.push(String(url)), bot.control.mailbox().fetch(url, init)) }) };
    const read = createMailboxReader({ file: () => null, inProcess: spying });
    await read();
    assert.deepEqual(seen.map((url) => new URL(url).pathname), ['/api/waiting']);
  });

  test('with the bot off, the reader behaves exactly as before: the address and key of the other config', async () => {
    const other = path.join(folder.dir, 'otro.json');
    fs.writeFileSync(other, JSON.stringify({ mailboxUrl: 'https://buzon.example', mailboxKey: 'clave-del-otro' }));
    const asked = [];
    const read = createMailboxReader({
      file: other,
      fetchImpl: async (url, options) => (asked.push([url, options.headers.Authorization]), Response.json({ movies: [{ id: 3, tmdbId: 840, title: 'Metropolis' }], series: [] })),
      inProcess: bot.control,
    });
    assert.equal((await read()).movies[0].tmdbId, 840);
    assert.deepEqual(asked, [['https://buzon.example/api/waiting', 'Bearer clave-del-otro']]);
    assert.equal(read.isLocal(), false);
  });

  test('turned on but not running yet (or failed), it shows nothing instead of the other bot\'s requests', async () => {
    await here('POST', '/api/bot/save', { token: TOKEN, tmdbKey: TMDB_KEY });
    await here('POST', '/api/bot/disable');
    const other = path.join(folder.dir, 'otro.json');
    fs.writeFileSync(other, JSON.stringify({ mailboxUrl: 'https://buzon.example', mailboxKey: 'clave-del-otro' }));
    const asked = [];
    const failing = { active: () => true, mailbox: () => null };
    const read = createMailboxReader({ file: other, fetchImpl: async (url) => (asked.push(url), Response.json({ movies: [], series: [] })), inProcess: failing });
    assert.equal(await read(), null);
    assert.deepEqual(asked, []);
  });

  test('cancelling a request that waits goes to the mailbox in memory', async () => {
    await runningBot();
    const box = bot.control.mailbox();
    const waiting = (await (await box.fetch(`${box.base}/api/waiting`, { headers: { authorization: `Bearer ${box.key}` } })).json()).movies[0];
    const keyFile = path.join(folder.dir, 'clave.xml');
    fs.writeFileSync(keyFile, '<Config><ApiKey>clave-de-prueba</ApiKey></Config>');
    const config = {
      ...DEFAULT_CONFIG,
      httpTimeoutMs: 1000,
      services: { ...DEFAULT_CONFIG.services, radarr: { url: 'http://radarr', keyFile }, sonarr: { url: 'http://sonarr', keyFile }, seerr: { url: 'http://seerr', keyFile }, jellyfin: { url: 'http://jellyfin' } },
    };
    const outside = [];
    const remover = createRequestRemover(config, {
      fetchImpl: async (url) => {
        outside.push(String(url));
        return Response.json(new URL(String(url)).pathname.includes('/movie') ? [] : {});
      },
      sleep: async () => {},
      mailboxConfigFile: () => null,
      jellyfinKeyFile: path.join(folder.dir, 'sin-clave'),
      inProcess: bot.control,
    });
    const id = `buzon-movie-${waiting.id}-${waiting.tmdbId}`;
    const [status, plan] = await remover.plan(id);
    assert.equal(status, 200, JSON.stringify(plan));
    const result = await remover.remove(id, { token: plan.token });
    assert.equal(result[0], 200, JSON.stringify(result));
    assert.ok(JSON.stringify(result).includes('Cancelado en el buzón del bot'));
    assert.equal(outside.some((url) => url.includes('mailbox.invalid')), false, 'the mailbox is not reached through the network');
    const after = await (await box.fetch(`${box.base}/api/waiting`, { headers: { authorization: `Bearer ${box.key}` } })).json();
    assert.deepEqual(after.movies, []);
    // The person was told, by the same code as always.
    await world.waitFor(() => world.sent().some((call) => /cancel/i.test(call.body.text ?? '')));
  });
});
