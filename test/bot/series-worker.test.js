import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import worker from '../../backend/bot/worker/src/index.js';

const SCHEMA = readFileSync(new URL('../../backend/bot/worker/schema.sql', import.meta.url), 'utf8');

// The schema as it was before series, to prove the migration keeps existing rows.
const OLD_SCHEMA = `
  CREATE TABLE requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tmdb_id INTEGER NOT NULL, title TEXT NOT NULL, year INTEGER,
    chat_id INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', detail TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX requests_one_pending ON requests (tmdb_id) WHERE status = 'pending';
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO requests (tmdb_id, title, year, chat_id, created_at, updated_at) VALUES (5, 'Vieja', 1999, 111, 'x', 'x');
`;

function fakeD1(sql = SCHEMA) {
  const db = new DatabaseSync(':memory:');
  db.exec(sql);
  return {
    raw: db,
    prepare(query) {
      let args = [];
      const stmt = {
        bind: (...a) => ((args = a), stmt),
        first: async () => db.prepare(query).get(...args) ?? null,
        all: async () => ({ results: db.prepare(query).all(...args) }),
        run: async () => ({ meta: { changes: Number(db.prepare(query).run(...args).changes) } }),
      };
      return stmt;
    },
  };
}

const USER = 111;
const DARK = {
  id: 70523,
  name: 'Dark',
  first_air_date: '2017-12-01',
  overview: 'Un <pueblo>',
  poster_path: '/d.jpg',
  external_ids: { tvdb_id: 334824 },
  seasons: [
    { season_number: 0, episode_count: 3 },
    { season_number: 1, episode_count: 10 },
    { season_number: 2, episode_count: 8 },
    { season_number: 3, episode_count: 8 },
    { season_number: 4, episode_count: 0 },
  ],
};
const NO_TVDB = { id: 999, name: 'Sin TVDB', first_air_date: '', overview: '', poster_path: null, external_ids: { tvdb_id: null }, seasons: [{ season_number: 1, episode_count: 1 }] };

let env;
let sent;

beforeEach(() => {
  sent = [];
  env = { DB: fakeD1(), TELEGRAM_TOKEN: 'tok', TMDB_KEY: 'key', WEBHOOK_SECRET: 'hook', MAILBOX_KEY: 'box', ALLOWED_USER_IDS: String(USER) };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://api.telegram.org/')) {
      sent.push({ method: url.split('/').pop(), body: JSON.parse(init.body) });
      return Response.json({ ok: true, result: {} });
    }
    if (url.includes('/search/tv')) return Response.json({ results: [DARK, NO_TVDB] });
    if (url.includes('/tv/70523')) return Response.json(DARK);
    if (url.includes('/tv/999')) return Response.json(NO_TVDB);
    if (url.includes('/search/movie')) return Response.json({ results: [] });
    if (url.includes('/movie/70523')) return Response.json({ id: 70523, title: 'Peli homónima', release_date: '2001-01-01' });
    throw new Error(`unexpected fetch ${url}`);
  };
});

const hook = (update) =>
  worker.fetch(
    new Request('https://x.test/telegram/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'hook' },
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

const say = (text, from = USER, type = 'private') => ({ message: { text, from: { id: from }, chat: { id: from, type } } });
const press = (data, from = USER) => ({
  callback_query: { id: 'q', data, from: { id: from }, message: { message_id: 9, chat: { id: from } } },
});
const pendingSeries = async () => (await (await api('GET', '/api/series/pending')).json()).requests;
const texts = () => sent.map((s) => s.body.text ?? s.body.caption ?? '');
const keyboard = () => sent.find((s) => s.body.reply_markup?.inline_keyboard?.flat().length)?.body.reply_markup.inline_keyboard.flat();

test('/help lists /series and keeps the TMDB attribution', async () => {
  await hook(say('/help'));
  assert.match(sent[0].body.text, /\/series/);
  assert.match(sent[0].body.text, /no está respaldado, certificado ni aprobado por TMDB/);
});

test('/series searches TV with poster, year and escaped overview', async () => {
  await hook(say('/series Dark'));
  assert.equal(sent[0].method, 'sendPhoto');
  assert.match(sent[0].body.caption, /Dark \(2017\)/);
  assert.match(sent[0].body.caption, /Un &lt;pueblo&gt;/);
  assert.equal(sent[0].body.reply_markup.inline_keyboard[0][0].callback_data, 'sr:70523');
});

test('/series without a name asks for one, the old Spanish command is unknown', async () => {
  await hook(say('/series'));
  assert.match(sent[0].body.text, /Escribí el nombre/);
  sent = [];
  await hook(say('/serie Dark'));
  assert.match(sent[0].body.text, /No conozco/);
});

test('series commands and buttons ignore strangers and group chats', async () => {
  await hook(say('/series Dark', 222));
  await hook(say('/series Dark', USER, 'group'));
  await hook(press('sr:70523', 222));
  await hook(press('ss:70523:1', 222));
  assert.equal(sent.length, 0);
  assert.equal((await pendingSeries()).length, 0);
});

test('a result with no TVDB id says so and offers no button', async () => {
  await hook(say('/series Dark'));
  const message = sent[1];
  assert.match(message.body.text, /no se puede pedir automáticamente/);
  assert.equal(message.body.reply_markup, undefined);
});

test('a stale button for a series with no TVDB id queues nothing', async () => {
  await hook(press('sr:999'));
  assert.ok(texts().some((t) => /no se puede pedir automáticamente/.test(t)));
  sent = [];
  await hook(press('ss:999:1'));
  assert.ok(texts().some((t) => /no se puede pedir automáticamente/.test(t)));
  assert.equal((await pendingSeries()).length, 0);
});

test('the season step has one button per real season plus Todas, within 64 bytes', async () => {
  await hook(press('sr:70523'));
  const buttons = keyboard();
  assert.deepEqual(buttons.map((b) => b.callback_data), ['ss:70523:1', 'ss:70523:2', 'ss:70523:3', 'ss:70523:all']);
  assert.equal(buttons.at(-1).text, 'Todas');
  assert.ok(texts().some((t) => /puede pesar mucho/.test(t)));
  for (const b of buttons) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
  assert.ok(Buffer.byteLength('ss:2147483647:all') <= 64);
});

test('choosing a season queues it once with the TMDB data', async () => {
  await hook(press('ss:70523:2'));
  await hook(press('ss:70523:2'));
  const requests = await pendingSeries();
  assert.equal(requests.length, 1);
  assert.deepEqual(
    { tmdb: requests[0].tmdb_id, tvdb: requests[0].tvdb_id, title: requests[0].title, year: requests[0].year, seasons: requests[0].seasons },
    { tmdb: 70523, tvdb: 334824, title: 'Dark', year: 2017, seasons: '2' },
  );
  assert.ok(texts().some((t) => /ya estaba anotado/.test(t)));
  assert.ok(texts().some((t) => /cuando se prenda la PC/.test(t)));
});

test('different seasons of a series can wait at the same time', async () => {
  await hook(press('ss:70523:1'));
  await hook(press('ss:70523:all'));
  assert.deepEqual((await pendingSeries()).map((r) => r.seasons), ['1', 'all']);
});

test('broken or impossible season buttons queue nothing', async () => {
  for (const data of ['ss:70523:0', 'ss:70523:4', 'ss:70523:99', 'ss:abc:1', 'ss:70523:1;drop', 'sr:abc']) {
    await hook(press(data));
  }
  assert.equal((await pendingSeries()).length, 0);
  assert.ok(sent.every((s) => s.method === 'answerCallbackQuery'));
});

test('the add message depends on whether the agent polled series recently', async () => {
  await api('GET', '/api/series/pending');
  await hook(press('ss:70523:1'));
  assert.ok(texts().some((t) => /en un minuto/.test(t)));
});

test('an old agent polling movies does not count as handling series', async () => {
  await api('GET', '/api/pending');
  await hook(press('ss:70523:1'));
  assert.ok(texts().some((t) => /cuando se prenda la PC/.test(t)));
});

test('/pending shows movies and series, with what the library already has', async () => {
  await hook(press('add:70523'));
  await hook(press('ss:70523:1'));
  await hook(press('ss:70523:2'));
  await hook(press('ss:70523:3'));
  await api('PUT', '/api/series/library', { series: [{ tvdbId: 334824, full: [1], partial: [2] }] });
  sent = [];
  await hook(say('/pending'));
  const text = sent[0].body.text;
  assert.match(text, /• Peli homónima \(2001\)/);
  assert.match(text, /• Dark \(2017\): temporada 1 \(ya la tenés\)/);
  assert.match(text, /• Dark \(2017\): temporada 2 \(ya está en Sonarr\)/);
});

test('search and the season step show the synced library, and it can still be requested', async () => {
  await api('PUT', '/api/series/library', { series: [{ tvdbId: 334824, full: [1], partial: [2] }] });
  await hook(say('/series Dark'));
  assert.match(sent[0].body.caption, /Ya está en Sonarr\. Temporadas completas: 1/);
  assert.ok(sent[0].body.reply_markup);
  sent = [];
  await hook(press('sr:70523'));
  assert.deepEqual(keyboard().map((b) => b.text), ['✅ Temporada 1', '🟡 Temporada 2', 'Temporada 3', 'Todas']);
});

test('without a series library the bot still works', async () => {
  await hook(say('/series Dark'));
  assert.doesNotMatch(sent[0].body.caption, /Sonarr/);
});

test('the library upload rejects bad bodies and needs the key', async () => {
  assert.equal((await api('PUT', '/api/series/library', { series: [{ tvdbId: 'a', full: [], partial: [] }] })).status, 400);
  assert.equal((await api('PUT', '/api/series/library', { tvdbIds: [1] })).status, 400);
  assert.equal((await api('PUT', '/api/series/library', { series: [] }, 'wrong')).status, 401);
  assert.equal((await api('GET', '/api/series/pending', null, 'wrong')).status, 401);
});

test('results notify once and leave the queue, and it can be asked again', async () => {
  await hook(press('ss:70523:1'));
  const [{ id }] = await pendingSeries();
  sent = [];
  const path = `/api/series/requests/${id}/result`;
  await api('POST', path, { status: 'added', text: 'hecho' });
  const repeat = await (await api('POST', path, { status: 'added', text: 'hecho' })).json();
  assert.equal(repeat.duplicate, true);
  assert.equal(sent.filter((s) => s.body.text === 'hecho').length, 1);
  assert.equal((await pendingSeries()).length, 0);
  await hook(press('ss:70523:1'));
  assert.equal((await pendingSeries()).length, 1);
  assert.equal((await api('POST', path, { status: 'nope', text: 'x' })).status, 400);
  assert.equal((await api('POST', '/api/series/requests/999/notify', { text: 'x' })).status, 404);
});

test('movies unaffected: a series and a movie with the same TMDB id both queue', async () => {
  await hook(press('add:70523'));
  await hook(press('ss:70523:1'));
  const movies = (await (await api('GET', '/api/pending')).json()).requests;
  assert.equal(movies.length, 1);
  assert.equal(movies[0].title, 'Peli homónima');
  assert.deepEqual(Object.keys(movies[0]).sort(), ['id', 'latino', 'subtitles', 'title', 'tmdb_id', 'year'].sort());
  assert.equal((await pendingSeries()).length, 1);
});

test('movies unaffected: plain text and /movie still search movies, and old uploads work', async () => {
  await hook(say('Dark'));
  await hook(say('/movie Dark'));
  assert.equal(texts().filter((t) => /No encontré nada para "Dark"/.test(t)).length, 2);
  const res = await api('PUT', '/api/library', { tmdbIds: [1] });
  assert.equal(res.status, 200);
});

test('the migration is additive: old rows survive and are still served', async () => {
  env.DB = fakeD1(OLD_SCHEMA);
  env.DB.raw.exec(SCHEMA);
  env.DB.raw.exec(SCHEMA); // safe to run twice
  const { requests } = await (await api('GET', '/api/pending')).json();
  assert.equal(requests[0].title, 'Vieja');
  await hook(press('ss:70523:1'));
  assert.equal((await pendingSeries()).length, 1);
  sent = [];
  await hook(say('/pending'));
  assert.match(sent[0].body.text, /Vieja \(1999\)/);
  assert.match(sent[0].body.text, /Dark \(2017\): temporada 1/);
});

test('a worker deployed before the migration keeps serving movies', async () => {
  env.DB = fakeD1(OLD_SCHEMA);
  await hook(say('/pending'));
  assert.match(sent[0].body.text, /Vieja \(1999\)/);
  assert.equal((await (await api('GET', '/api/pending')).json()).requests.length, 1);
});

test('the subtitle choice carries from the series search to the season request', async () => {
  await hook(say('/series Dark'));
  const rows = sent[0].body.reply_markup.inline_keyboard.map((r) => r[0].callback_data);
  assert.deepEqual(rows, ['sr:70523', 'sr:70523:0', 'sr:70523:la']);
  sent = [];
  await hook(press('sr:70523:0'));
  const last = sent.at(-1).body;
  assert.match(last.text, /Sin subtítulos automáticos/);
  assert.equal(last.reply_markup.inline_keyboard[0][0].callback_data, 'ss:70523:1:0');
  assert.equal(last.reply_markup.inline_keyboard.at(-1)[0].callback_data, 'ss:70523:all:0');
  await hook(press('ss:70523:1:0'));
  await hook(press('ss:70523:2'));
  const requests = await pendingSeries();
  assert.deepEqual(requests.map((r) => [r.seasons, r.subtitles]), [['1', false], ['2', true]]);
});

test('the Latino choice carries from the series search to the season request', async () => {
  sent = [];
  await hook(press('sr:70523:la'));
  const last = sent.at(-1).body;
  assert.match(last.text, /español latino/);
  assert.equal(last.reply_markup.inline_keyboard[0][0].callback_data, 'ss:70523:1:la');
  assert.equal(last.reply_markup.inline_keyboard.at(-1)[0].callback_data, 'ss:70523:all:la');
  assert.ok(Buffer.byteLength('ss:2147483647:all:la') <= 64);
  await hook(press('ss:70523:1:la'));
  assert.match(texts().at(-1), /español latino/);
  assert.match(texts().at(-1), /Sin subtítulos automáticos/);
  await hook(press('ss:70523:2'));
  await hook(press('ss:70523:3:0'));
  const requests = await pendingSeries();
  assert.deepEqual(
    requests.map((r) => [r.seasons, r.latino, r.subtitles]),
    [['1', true, false], ['2', false, true], ['3', false, false]],
  );
});

test('a Latino series does not make a movie with the same request id Latino, nor the other way', async () => {
  await hook(press('ss:70523:1:la'));
  await hook(press('add:70523'));
  const movies = (await (await api('GET', '/api/pending')).json()).requests;
  assert.equal(movies[0].id, (await pendingSeries())[0].id);
  assert.equal(movies[0].latino, false);
  env.DB.raw.exec('DELETE FROM series_latino_audio');
  env.DB.raw.exec('INSERT INTO latino_audio (request_id) SELECT id FROM requests');
  assert.equal((await pendingSeries())[0].latino, false);
});

test('pressing a Latino season again does not change a request already queued', async () => {
  await hook(press('ss:70523:1'));
  await hook(press('ss:70523:1:la'));
  assert.ok(texts().some((t) => /ya estaba anotado/.test(t)));
  assert.equal((await pendingSeries())[0].latino, false);
});

test('a mailbox without the series Latino table still serves series, none Latino', async () => {
  await hook(press('ss:70523:1'));
  env.DB.raw.exec('DROP TABLE series_latino_audio');
  const requests = await pendingSeries();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].latino, false);
});

test('broken Latino buttons queue nothing', async () => {
  for (const data of ['sr:70523:lat', 'ss:70523:1:LA', 'ss:70523:1:la:0']) await hook(press(data));
  assert.equal((await pendingSeries()).length, 0);
});
