import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import worker from '../../backend/bot/worker/src/index.js';

function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../backend/bot/worker/schema.sql', import.meta.url), 'utf8'));
  return {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind: (...a) => ((args = a), stmt),
        first: async () => db.prepare(sql).get(...args) ?? null,
        all: async () => ({ results: db.prepare(sql).all(...args) }),
        run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
      };
      return stmt;
    },
  };
}

const USER = 111;
const CHAT = 111;
let env;
let sent;

const DUNE = { id: 438631, title: 'Duna', release_date: '2021-09-15', overview: 'Paul <Atreides>', poster_path: '/p.jpg' };
const NO_POSTER = { id: 5, title: 'Sin póster', release_date: '', overview: '', poster_path: null };

beforeEach(() => {
  sent = [];
  env = {
    DB: fakeD1(),
    TELEGRAM_TOKEN: 'tok',
    TMDB_KEY: 'key',
    WEBHOOK_SECRET: 'hook',
    MAILBOX_KEY: 'box',
    ALLOWED_USER_IDS: String(USER),
  };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://api.telegram.org/')) {
      const method = url.split('/').pop();
      sent.push({ method, body: JSON.parse(init.body) });
      return Response.json({ ok: true, result: {} });
    }
    if (url.includes('/search/movie')) return Response.json({ results: [DUNE, NO_POSTER] });
    if (url.includes('/movie/438631')) return Response.json(DUNE);
    throw new Error(`unexpected fetch ${url}`);
  };
});

const hook = (update, secret = 'hook') =>
  worker.fetch(
    new Request('https://x.test/telegram/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': secret },
      body: JSON.stringify(update),
    }),
    env,
  );

const api = (method, path, body, key = 'box') =>
  worker.fetch(
    new Request(`https://x.test${path}`, {
      method,
      headers: { authorization: `Bearer ${key}` },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
  );

const say = (text, from = USER, type = 'private') => ({
  message: { text, from: { id: from }, chat: { id: from, type } },
});
const press = (data = 'add:438631', from = USER) => ({
  callback_query: { id: 'q', data, from: { id: from }, message: { message_id: 9, chat: { id: CHAT } } },
});

test('rejects webhook calls without the secret', async () => {
  const res = await hook(say('Dune'), 'wrong');
  assert.equal(res.status, 403);
  assert.equal(sent.length, 0);
});

test('rejects mailbox calls without the key', async () => {
  const res = await api('GET', '/api/pending', null, 'wrong');
  assert.equal(res.status, 401);
});

test('ignores people who are not allowed, including their button presses', async () => {
  await hook(say('Dune', 222));
  await hook(press('add:438631', 222));
  assert.equal(sent.length, 0);
  const { requests } = await (await api('GET', '/api/pending')).json();
  assert.equal(requests.length, 0);
});

test('an empty list of people allows nobody: no answer, no request', async () => {
  env.ALLOWED_USER_IDS = '';
  await hook(say('Dune', 222));
  await hook(press('add:438631', 222));
  assert.equal(sent.length, 0);
  const { requests } = await (await api('GET', '/api/pending')).json();
  assert.equal(requests.length, 0);
});

test('someone who is not allowed is reported to the app and gets no answer', async () => {
  const heard = [];
  env.onStranger = (from) => heard.push(from);
  await hook(say('Dune', 999));
  await hook(say('Dune', 998, 'group'));
  await hook(press('add:438631', 997));
  await hook({ message: { text: 'hola', from: { id: 555, is_bot: true, first_name: 'Robot' }, chat: { id: 555, type: 'private' } } });
  await hook(say('Dune', USER));
  assert.deepEqual(heard.map((from) => from.id), [999], 'only a private message from a person that is not allowed');
  assert.equal(sent.some((call) => [999, 998, 997, 555].includes(call.body.chat_id)), false);
});

test('ignores group chats', async () => {
  await hook(say('Dune', USER, 'group'));
  assert.equal(sent.length, 0);
});

test('search shows posters and escapes TMDB text', async () => {
  await hook(say('Dune'));
  assert.equal(sent[0].method, 'sendPhoto');
  assert.match(sent[0].body.caption, /Paul &lt;Atreides&gt;/);
  assert.equal(sent[0].body.reply_markup.inline_keyboard[0][0].callback_data, 'add:438631');
  assert.equal(sent[1].method, 'sendMessage');
});

test('search marks movies already in the library without a button', async () => {
  await api('PUT', '/api/library', { tmdbIds: [438631] });
  await hook(say('Dune'));
  assert.match(sent[0].body.caption, /Ya está en Radarr/);
  assert.equal(sent[0].body.reply_markup, undefined);
});

test('adding queues the movie once and uses the TMDB title', async () => {
  await hook(press());
  await hook(press());
  const { requests } = await (await api('GET', '/api/pending')).json();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tmdb_id, 438631);
  assert.equal(requests[0].title, 'Duna');
  assert.equal(requests[0].year, 2021);
  assert.ok(sent.some((s) => /ya estaba anotada/.test(s.body.text ?? '')));
});

test('the add message depends on whether the PC was seen recently', async () => {
  await hook(press());
  assert.ok(sent.some((s) => /cuando se prenda/.test(s.body.text ?? '')));
  const { requests } = await (await api('GET', '/api/pending')).json();
  await api('POST', `/api/requests/${requests[0].id}/result`, { status: 'added', text: 'ok' });
  sent = [];
  await api('GET', '/api/pending');
  await hook(press());
  assert.ok(sent.some((s) => /en un minuto/.test(s.body.text ?? '')));
});

test('results notify once and leave the queue, and the movie can be asked again', async () => {
  await hook(press());
  const { requests } = await (await api('GET', '/api/pending')).json();
  sent = [];
  const path = `/api/requests/${requests[0].id}/result`;
  await api('POST', path, { status: 'added', text: 'hecho' });
  const repeat = await (await api('POST', path, { status: 'added', text: 'hecho' })).json();
  assert.equal(repeat.duplicate, true);
  assert.equal(sent.filter((s) => s.body.text === 'hecho').length, 1);
  assert.equal((await (await api('GET', '/api/pending')).json()).requests.length, 0);
  await hook(press());
  assert.equal((await (await api('GET', '/api/pending')).json()).requests.length, 1);
});

test('rejects an unknown result status and bad library bodies', async () => {
  await hook(press());
  const { requests } = await (await api('GET', '/api/pending')).json();
  const res = await api('POST', `/api/requests/${requests[0].id}/result`, { status: 'nope', text: 'x' });
  assert.equal(res.status, 400);
  assert.equal((await api('PUT', '/api/library', { tmdbIds: ['a'] })).status, 400);
});

test('a broken callback payload does not queue anything', async () => {
  await hook(press('add:abc'));
  assert.equal((await (await api('GET', '/api/pending')).json()).requests.length, 0);
});

test('a movie can be requested without subtitles, and the choice reaches the agent', async () => {
  await hook(say('Dune'));
  const rows = sent[0].body.reply_markup.inline_keyboard.map((r) => r[0].callback_data);
  assert.deepEqual(rows, ['add:438631', 'add:438631:0', 'add:438631:la']);
  sent = [];
  await hook(press('add:438631:0'));
  assert.match(sent.at(-1).body.text, /Sin subtítulos automáticos/);
  const { requests } = await (await api('GET', '/api/pending')).json();
  assert.equal(requests[0].subtitles, false);
});

test('a movie can be requested with Latino audio, without automatic subtitles', async () => {
  await hook(press('add:438631:la'));
  assert.match(sent.at(-1).body.text, /español latino/);
  const { requests } = await (await api('GET', '/api/pending')).json();
  assert.equal(requests[0].latino, true);
  assert.equal(requests[0].subtitles, false);
});

test('a movie requested normally keeps automatic subtitles', async () => {
  await hook(press('add:438631'));
  const { requests } = await (await api('GET', '/api/pending')).json();
  assert.equal(requests[0].subtitles, true);
  assert.equal(requests[0].latino, false);
});

test('malformed subtitle choices on movie buttons are rejected', async () => {
  await hook(press('add:438631:1'));
  await hook(press('add:438631:0:0'));
  await hook(press('add:438631:lat'));
  await hook(press('add:438631:la:0'));
  const { requests } = await (await api('GET', '/api/pending')).json();
  assert.equal(requests.length, 0);
});
