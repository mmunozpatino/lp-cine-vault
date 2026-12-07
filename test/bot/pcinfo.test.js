import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, test } from 'node:test';
import { localIps, readInfo, runTailscaleOnce } from '../../backend/bot/agent/tailscale.js';
import { TAILSCALE_TTL_MS } from '../../backend/bot/worker/src/pcinfo.js';
import worker from '../../backend/bot/worker/src/index.js';

const interfaces = {
  Ethernet: [
    { family: 'IPv4', address: '192.168.77.20', internal: false },
    { family: 'IPv6', address: '2800:810:5ef:1::5', internal: false },
  ],
  Tailscale: [{ family: 'IPv4', address: '100.64.0.10', internal: false }],
  Loopback: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  Public: [{ family: 'IPv4', address: '203.0.113.7', internal: false }],
};
const running = JSON.stringify({ BackendState: 'Running', Self: { TailscaleIPs: ['100.64.0.10', 'fd7a:115c:a1e0::1'] } });
const stopped = JSON.stringify({ BackendState: 'Stopped', Self: { TailscaleIPs: [] } });

describe('agent info and tailscale', () => {
  test('only private LAN addresses count as local', () => {
    assert.deepEqual(localIps(interfaces), ['192.168.77.20']);
  });

  test('reads the state and the Tailscale address', async () => {
    assert.deepEqual(await readInfo({ exec: async () => running, interfaces }), { localIps: ['192.168.77.20'], tailscaleIp: '100.64.0.10', tailscale: 'connected' });
    assert.equal((await readInfo({ exec: async () => stopped, interfaces })).tailscale, 'disconnected');
    const missing = await readInfo({
      exec: async () => {
        throw new Error('ENOENT secret');
      },
      interfaces,
    });
    assert.deepEqual(missing, { localIps: ['192.168.77.20'], tailscaleIp: null, tailscale: 'missing' });
  });

  function setup(command, statusAfter) {
    const calls = [];
    const sent = [];
    let status = running;
    const exec = async (args) => {
      calls.push(args.join(' '));
      if (args[0] === 'status') return status;
      status = statusAfter;
      return '';
    };
    const mailbox = async (method, path, body) => {
      if (method === 'GET') return { command };
      sent.push({ method, path, body });
      return { ok: true };
    };
    return { deps: { mailbox, exec, interfaces, state: {} }, calls, sent };
  }

  test('disconnect runs only "tailscale down" and checks the result', async () => {
    const { deps, calls, sent } = setup({ id: 'a', action: 'down' }, stopped);
    await runTailscaleOnce(deps);
    assert.deepEqual(calls, ['down', 'status --json']);
    assert.deepEqual(sent[0].body, { id: 'a', ok: true, info: { localIps: ['192.168.77.20'], tailscaleIp: null, tailscale: 'disconnected' } });
  });

  test('connect that ends up needing a login says so', async () => {
    const { deps, calls, sent } = setup({ id: 'b', action: 'up' }, JSON.stringify({ BackendState: 'NeedsLogin' }));
    await runTailscaleOnce(deps);
    assert.equal(calls[0], 'up --timeout=30s');
    assert.equal(sent[0].body.ok, false);
    assert.equal(sent[0].body.reason, 'needs_login');
  });

  test('unknown actions never run, and info is sent without repeating itself', async () => {
    const { deps, calls, sent } = setup({ id: 'c', action: 'logout' }, stopped);
    await runTailscaleOnce(deps);
    await runTailscaleOnce(deps);
    assert.deepEqual(calls, ['status --json', 'status --json']);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].path, '/api/info');
  });
});

describe('agent sends the Jellyfin port', () => {
  const recorder = (rejectExtra = false) => {
    const sent = [];
    const mailbox = async (method, path, body) => {
      if (method === 'GET') return { command: null };
      sent.push({ method, path, body });
      const extra = body?.jellyfinPort !== undefined || body?.info?.jellyfinPort !== undefined;
      if (rejectExtra && extra) throw Object.assign(new Error('400'), { status: 400 });
      return { ok: true };
    };
    return { mailbox, sent };
  };
  const exec = async () => running;

  test('only when it is not the usual 8096, so an older mailbox sees the same body as before', async () => {
    const usual = recorder();
    await runTailscaleOnce({ mailbox: usual.mailbox, exec, interfaces, state: {}, jellyfinPort: () => 8096 });
    assert.ok(!('jellyfinPort' in usual.sent[0].body));
    const old = recorder();
    await runTailscaleOnce({ mailbox: old.mailbox, exec, interfaces, state: {} });
    assert.ok(!('jellyfinPort' in old.sent[0].body));
    const chosen = recorder();
    await runTailscaleOnce({ mailbox: chosen.mailbox, exec, interfaces, state: {}, jellyfinPort: () => 18096 });
    assert.equal(chosen.sent[0].body.jellyfinPort, 18096);
  });

  test('an older mailbox that rejects the field still gets the addresses', async () => {
    const { mailbox, sent } = recorder(true);
    await runTailscaleOnce({ mailbox, exec, interfaces, state: {}, jellyfinPort: () => 18096 });
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].body, { localIps: ['192.168.77.20'], tailscaleIp: '100.64.0.10', tailscale: 'connected' });

    const sentResult = [];
    let status = running;
    const withCommand = async (method, path, body) => {
      if (method === 'GET') return { command: { id: 'z', action: 'down' } };
      sentResult.push(body);
      if (body.info?.jellyfinPort) throw Object.assign(new Error('400'), { status: 400 });
      return { ok: true };
    };
    const execDown = async (args) => {
      if (args[0] === 'status') return status;
      status = stopped;
      return '';
    };
    await runTailscaleOnce({ mailbox: withCommand, exec: execDown, interfaces, state: {}, jellyfinPort: () => 18096 });
    assert.equal(sentResult.length, 2);
    assert.equal(sentResult[1].ok, true);
    assert.ok(!('jellyfinPort' in sentResult[1].info));
  });
});

describe('worker /info and /tailscale', () => {
  const USER = 111;
  let env;
  let sent;
  let db;

  function fakeD1() {
    db = new DatabaseSync(':memory:');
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

  beforeEach(() => {
    sent = [];
    env = { DB: fakeD1(), TELEGRAM_TOKEN: 'tok', TMDB_KEY: 'key', WEBHOOK_SECRET: 'hook', MAILBOX_KEY: 'box', ALLOWED_USER_IDS: String(USER) };
    globalThis.fetch = async (input, init) => {
      sent.push({ method: String(input).split('/').pop(), body: JSON.parse(init.body) });
      return Response.json({ ok: true, result: {} });
    };
  });

  const update = (payload) =>
    worker.fetch(
      new Request('https://x.test/telegram/webhook', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'hook' }, body: JSON.stringify(payload) }),
      env,
    );
  const hook = (text, from = USER) => update({ message: { text, from: { id: from }, chat: { id: from, type: 'private' } } });
  const tap = (data, from = USER) => update({ callback_query: { id: 'q', data, from: { id: from }, message: { message_id: 1, chat: { id: from } } } });
  const api = (method, path, body, key = 'box') =>
    worker.fetch(new Request(`https://x.test${path}`, { method, headers: { authorization: `Bearer ${key}` }, body: body ? JSON.stringify(body) : undefined }), env);
  const info = (over = {}) => ({ localIps: ['192.168.77.20'], tailscaleIp: '100.64.0.10', tailscale: 'connected', ...over });
  const messages = () => sent.filter((s) => s.method === 'sendMessage').map((s) => s.body.text);
  const pending = async () => (await (await api('GET', '/api/tailscale')).json()).command;

  test('/info shows both addresses and the Jellyfin links', async () => {
    await api('PUT', '/api/info', info());
    await hook('/info');
    const text = messages()[0];
    assert.match(text, /IP local: 192.168.77.20/);
    assert.match(text, /Tailscale: conectado, 100.64.0.10/);
    assert.match(text, /http:\/\/192.168.77.20:8096/);
    assert.match(text, /http:\/\/100.64.0.10:8096/);
  });

  test('/info uses the Jellyfin port the PC sends, and 8096 when it is missing or invalid', async () => {
    await api('PUT', '/api/info', info({ jellyfinPort: 18096 }));
    await hook('/info');
    assert.match(messages()[0], /http:\/\/192.168.77.20:18096/);
    assert.match(messages()[0], /http:\/\/100.64.0.10:18096/);
    for (const bad of [80, 70000, '18096', 18096.5, null]) {
      sent = [];
      assert.equal((await api('PUT', '/api/info', info({ jellyfinPort: bad }))).status, 200);
      await hook('/info');
      assert.match(messages()[0], /http:\/\/192.168.77.20:8096$/m);
    }
  });

  test('the Tailscale result can carry the Jellyfin port too', async () => {
    await api('PUT', '/api/info', info({ tailscale: 'disconnected', tailscaleIp: null }));
    await tap('ts:up');
    const command = await pending();
    const res = await api('POST', '/api/tailscale/result', { id: command.id, ok: true, info: info({ jellyfinPort: 18096 }) });
    assert.equal(res.status, 200);
    sent = [];
    await hook('/info');
    assert.match(messages()[0], /:18096/);
  });

  test('/info says when the data is old', async () => {
    await api('PUT', '/api/info', info());
    db.prepare("UPDATE meta SET value = json_set(value, '$.receivedAt', '2020-01-01T00:00:00Z') WHERE key = 'pc_info'").run();
    await hook('/info');
    assert.match(messages()[0], /parece apagada/);
  });

  test('public or malformed addresses are rejected', async () => {
    for (const bad of [
      info({ localIps: ['203.0.113.7'] }),
      info({ tailscaleIp: '198.51.100.9' }),
      info({ tailscale: 'hacked' }),
      info({ extra: 'x' }),
      info({ localIps: ['192.168.77.300'] }),
    ]) {
      assert.equal((await api('PUT', '/api/info', bad)).status, 400);
    }
    assert.equal((await api('PUT', '/api/info', info(), 'wrong')).status, 401);
  });

  test('disconnecting needs a second button; the result reaches the user once', async () => {
    await api('PUT', '/api/info', info());
    await hook('/tailscale');
    assert.equal(sent[0].body.reply_markup.inline_keyboard[0][0].callback_data, 'ts:down');
    await tap('ts:down');
    assert.equal(await pending(), null);
    assert.ok(messages().some((m) => /fuera de casa/.test(m)));
    await tap('ts:down:yes');
    const command = await pending();
    assert.equal(command.action, 'down');

    sent = [];
    const result = { id: command.id, ok: true, info: info({ tailscale: 'disconnected', tailscaleIp: null }) };
    await api('POST', '/api/tailscale/result', result);
    await api('POST', '/api/tailscale/result', result);
    assert.deepEqual(messages(), ['⏸ Tailscale desconectado. Para volver a conectarlo usá /tailscale.']);
    assert.equal(await pending(), null);

    sent = [];
    await hook('/tailscale');
    assert.equal(sent[0].body.reply_markup.inline_keyboard[0][0].callback_data, 'ts:up');
  });

  test('connecting needs no confirmation, and a failure stays generic', async () => {
    await api('PUT', '/api/info', info({ tailscale: 'disconnected', tailscaleIp: null }));
    await tap('ts:up');
    const command = await pending();
    assert.equal(command.action, 'up');
    sent = [];
    await api('POST', '/api/tailscale/result', { id: command.id, ok: false, reason: '<b>x</b>' });
    assert.match(messages()[0], /No pude conectar Tailscale/);
  });

  test('old commands expire; with the PC off nothing is queued; strangers get nothing', async () => {
    await tap('ts:up');
    assert.equal(await pending(), null);
    assert.ok(messages().some((m) => /parece apagada/.test(m)));
    await api('PUT', '/api/info', info({ tailscale: 'disconnected', tailscaleIp: null }));
    await tap('ts:up');
    db.prepare("UPDATE meta SET value = json_set(value, '$.at', ?) WHERE key = 'tailscale_command'").run(new Date(Date.now() - TAILSCALE_TTL_MS - 1000).toISOString());
    assert.equal(await pending(), null);
    sent = [];
    await tap('ts:up', 222);
    await hook('/info', 222);
    await tap('ts:up:yes');
    assert.equal(sent.filter((s) => s.method === 'sendMessage').length, 0);
    assert.equal(await pending(), null);
  });
});
