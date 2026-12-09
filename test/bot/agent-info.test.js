// What the mailbox knows about the program that serves it: only the version of the app, in /status.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import worker from '../../backend/bot/worker/src/index.js';
import { agentInfoFrom } from '../../backend/bot/worker/src/agent.js';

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

let env;
let sent;

beforeEach(() => {
  sent = [];
  env = { DB: fakeD1(), TELEGRAM_TOKEN: 'tok', TMDB_KEY: 'key', WEBHOOK_SECRET: 'hook', MAILBOX_KEY: 'box', ALLOWED_USER_IDS: '111' };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://api.telegram.org/')) {
      sent.push({ method: url.split('/').pop(), body: JSON.parse(init.body) });
      return Response.json({ ok: true, result: {} });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
});

const api = (method, path, headers = {}, key = 'box') =>
  worker.fetch(new Request(`https://x.test${path}`, { method, headers: { authorization: `Bearer ${key}`, ...headers } }), env);

const hook = (update) =>
  worker.fetch(
    new Request('https://x.test/telegram/webhook', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'hook' }, body: JSON.stringify(update) }),
    env,
  );

const say = (text, from = 111, firstName = 'Ana') => ({ message: { text, from: { id: from, first_name: firstName }, chat: { id: from, type: 'private' } } });

test('only a well-formed version is kept', () => {
  const h = (o) => new Headers(o);
  assert.deepEqual(agentInfoFrom(h({ 'x-agent-version': '0.1.5' })), { version: '0.1.5' });
  assert.deepEqual(agentInfoFrom(h({ 'x-agent-version': '<b>1</b>', 'x-agent-id': 'Mi PC', 'x-agent-latest': 'https://evil' })), {});
  assert.deepEqual(agentInfoFrom(h({ 'x-agent-version': 'dev' })), { version: 'dev' });
  assert.deepEqual(agentInfoFrom(h({})), {});
});

test('the routes for the old installer no longer exist', async () => {
  assert.equal((await api('GET', '/api/agent')).status, 404);
  assert.equal((await api('GET', '/api/setup/last-user')).status, 404);
  assert.equal((await api('POST', '/api/setup-webhook')).status, 404, 'no webhook is ever set');
});

test('/status shows the version of the app', async () => {
  await api('GET', '/api/pending', { 'x-agent-version': '0.1.5' });
  await hook(say('/status'));
  assert.match(sent.at(-1).body.text, /LP Cine Vault 2.0: versión 0.1.5/);
  assert.doesNotMatch(sent.at(-1).body.text, /instalador|LP-CineVault-Bot|releases/i);

  await api('GET', '/api/pending', { 'x-agent-version': 'dev' });
  await hook(say('/status'));
  assert.match(sent.at(-1).body.text, /versión de desarrollo/);
});

test('/status says nothing about the version when the program does not send it', async () => {
  await api('GET', '/api/pending');
  await hook(say('/status'));
  assert.doesNotMatch(sent.at(-1).body.text, /LP Cine Vault 2.0: versión/);
});

test('/status explains what a PC that is off means, without Cloudflare or an installer', async () => {
  env.BOT_MODE = 'simple';
  await hook(say('/status'));
  assert.match(sent.at(-1).body.text, /dentro de LP Cine Vault 2.0/);
  assert.doesNotMatch(sent.at(-1).body.text, /Cloudflare|instalador/i);
});
