import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, test } from 'node:test';
import { createControllers, runServiceCommands, STOP_QBITTORRENT } from '../../backend/bot/agent/services.js';
import { runOnce } from '../../backend/bot/agent/core.js';
import worker from '../../backend/bot/worker/src/index.js';
import { COMMAND_TTL_MS, CONTROLLABLE } from '../../backend/bot/worker/src/services.js';

function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../backend/bot/worker/schema.sql', import.meta.url), 'utf8'));
  return {
    raw: db,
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
const snapshot = (seerr, others = {}) => ({
  services: { jellyfin: true, seerr, radarr: true, sonarr: true, prowlarr: true, bazarr: true, qbittorrent: true, ...others },
  downloads: { radarr: 0, sonarr: 0 },
  warnings: { radarr: 0, sonarr: 0, prowlarr: 0 },
  freeGb: { D: 400, F: 3000 },
});

describe('worker service commands', () => {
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
    callback_query: { id: 'q', data, from: { id: from }, message: { message_id: 9, chat: { id: USER } } },
  });
  const commands = async () => (await (await api('GET', '/api/service-commands')).json()).commands;
  const report = (seerr, others) => api('PUT', '/api/status', snapshot(seerr, others));
  const buttons = (message) => message.body.reply_markup.inline_keyboard.flat();
  const finish = async (ok, extra) => {
    const [command] = await commands();
    return api('POST', `/api/service-commands/${command.id}/result`, { ok, ...extra });
  };

  test('offers to turn off a running service and on a stopped one', async () => {
    await report(true);
    await hook(say('/services'));
    assert.ok(buttons(sent[0]).some((b) => b.callback_data === 'svc:seerr:stop'));
    sent = [];
    await report(false);
    await hook(say('/services'));
    assert.ok(buttons(sent[0]).some((b) => b.callback_data === 'svc:seerr:start'));
  });

  test('strangers and group chats get nothing', async () => {
    await report(true);
    await hook(say('/services', 222));
    await hook(say('/services', USER, 'group'));
    await hook(press('svc:seerr:stop', 222));
    assert.equal(sent.length, 0);
    assert.deepEqual(await commands(), []);
  });

  test('only known services and actions are accepted', async () => {
    await report(true);
    for (const data of ['svc:plex:stop', 'svc:seerr:restart', 'svc:seerr:stop;calc', 'svc:__proto__:stop', 'svc:constructor:stop', 'svc:toString:stop:yes', 'svc:radarr:start:yes', 'svc:radarr:stop:no', 'svc:radarr:stop:yes:calc', 'svc:cmd.exe:start']) {
      await hook(press(data));
    }
    assert.deepEqual(await commands(), []);
  });

  test('with the PC off, nothing is queued', async () => {
    await hook(say('/services'));
    assert.match(sent[0].body.text, /parece apagada/);
    assert.equal(sent[0].body.reply_markup, undefined);
    await hook(press('svc:seerr:stop'));
    assert.deepEqual(await commands(), []);
  });

  test('a new command replaces the waiting one', async () => {
    await report(true);
    await hook(press('svc:seerr:stop'));
    await hook(press('svc:seerr:start'));
    const list = await commands();
    assert.equal(list.length, 1);
    assert.equal(list[0].action, 'start');
  });

  test('old commands expire instead of running late', async () => {
    await report(true);
    await hook(press('svc:seerr:stop'));
    const old = new Date(Date.now() - COMMAND_TTL_MS - 1000).toISOString();
    env.DB.raw.prepare('UPDATE service_commands SET created_at = ?').run(old);
    assert.deepEqual(await commands(), []);
  });

  test('the mailbox key is required', async () => {
    assert.equal((await api('GET', '/api/service-commands', null, 'wrong')).status, 401);
    assert.equal((await api('POST', '/api/service-commands/1/result', { ok: true }, 'wrong')).status, 401);
  });

  test('/status marks a service stopped on purpose, and a real failure stays a failure', async () => {
    await report(false);
    await hook(say('/status'));
    assert.match(sent[0].body.text, /❌ Seerr/);

    await report(true);
    await hook(press('svc:seerr:stop'));
    const [command] = await commands();
    await api('POST', `/api/service-commands/${command.id}/result`, { ok: true });
    assert.match(sent.at(-1).body.text, /Seerr apagado/);
    await report(false);
    sent = [];
    await hook(say('/status'));
    assert.match(sent[0].body.text, /⏸ Seerr: apagado a propósito/);

    // Back up after a reboot: it shows as running even without a "start" command.
    await report(true);
    sent = [];
    await hook(say('/status'));
    assert.match(sent[0].body.text, /✅ Seerr/);
  });

  test('starting clears the "on purpose" mark, and failures are reported', async () => {
    await report(false);
    await hook(press('svc:seerr:start'));
    let [command] = await commands();
    await api('POST', `/api/service-commands/${command.id}/result`, { ok: false });
    assert.match(sent.at(-1).body.text, /No pude prender Seerr/);
    assert.deepEqual(await commands(), []);

    await hook(press('svc:seerr:start'));
    [command] = await commands();
    await api('POST', `/api/service-commands/${command.id}/result`, { ok: true });
    assert.match(sent.at(-1).body.text, /Seerr prendido/);
    assert.equal((await api('POST', '/api/service-commands/9999/result', { ok: true })).status, 404);
    assert.equal((await api('POST', `/api/service-commands/${command.id}/result`, { nope: 1 })).status, 400);
  });
  test('the menu lists every service with short buttons that fit the callback limit', async () => {
    await report(true);
    await hook(say('/services'));
    const menu = sent[0].body;
    const all = menu.reply_markup.inline_keyboard.flat();
    assert.deepEqual(all.map((b) => b.callback_data), Object.keys(CONTROLLABLE).map((s) => 'svc:' + s + ':stop'));
    assert.ok(menu.reply_markup.inline_keyboard.every((row) => row.length <= 2));
    assert.ok(menu.text.split('\n').length <= 10);
    for (const service of Object.keys(CONTROLLABLE)) {
      assert.ok(Buffer.byteLength('svc:' + service + ':stop:yes') <= 64);
    }
  });

  test('stopping asks first, explains why, and only the second button queues it', async () => {
    const warnings = {
      radarr: /bot y Seerr no pueden hacer pedidos/,
      sonarr: /bot y Seerr no pueden hacer pedidos/,
      prowlarr: /no se encuentran versiones nuevas/,
      qbittorrent: /se frenan las descargas/,
      jellyfin: /no se pueden ver películas ni series/,
      bazarr: /no bajan subtítulos/,
    };
    await report(true);
    for (const [service, warning] of Object.entries(warnings)) {
      sent = [];
      await hook(press('svc:' + service + ':stop'));
      assert.deepEqual(await commands(), []);
      const ask = sent.at(-1).body;
      assert.match(ask.text, warning);
      const [yes, cancel] = ask.reply_markup.inline_keyboard.flat();
      assert.equal(yes.callback_data, 'svc:' + service + ':stop:yes');
      assert.equal(cancel.callback_data, 'svc:cancel');
    }
    await hook(press('svc:radarr:stop:yes'));
    assert.deepEqual((await commands()).map((c) => [c.service, c.action]), [['radarr', 'stop']]);
  });

  test('cancelling queues nothing and shows the menu again', async () => {
    await report(true);
    await hook(press('svc:bazarr:stop'));
    sent = [];
    await hook(press('svc:cancel'));
    assert.deepEqual(await commands(), []);
    assert.ok(buttons(sent.at(-1)).some((b) => b.callback_data === 'svc:bazarr:stop'));
  });

  test('Seerr and starting anything need no confirmation', async () => {
    await report(true, { qbittorrent: false });
    await hook(press('svc:seerr:stop'));
    await hook(press('svc:qbittorrent:start'));
    assert.deepEqual((await commands()).map((c) => c.service), ['seerr', 'qbittorrent']);
  });

  test('a denied permission explains what is needed and shows no raw error', async () => {
    await report(true);
    await hook(press('svc:bazarr:stop:yes'));
    await finish(false, { reason: 'permission' });
    assert.match(sent.at(-1).body.text, /No pude apagar Bazarr/);
    assert.match(sent.at(-1).body.text, /permiso para iniciar y detener/);
    assert.equal(await env.DB.prepare("SELECT value FROM meta WHERE key = 'service_off_bazarr'").first(), null);
  });

  test('qBittorrent that will not close explains why, without forcing it', async () => {
    await report(true);
    await hook(press('svc:qbittorrent:stop:yes'));
    await finish(false, { reason: 'needs_confirmation' });
    assert.match(sent.at(-1).body.text, /confirmación en la pantalla/);
  });

  test('an unknown reason falls back to the plain message and is never repeated', async () => {
    for (const reason of ['__proto__', 'constructor', 'Acceso denegado C:\\secreto', 5]) {
      await report(true);
      await hook(press('svc:seerr:stop'));
      await finish(false, { reason });
      assert.equal(sent.at(-1).body.text, '❌ No pude apagar Seerr. Revisá la PC.');
    }
  });

  test('/status marks every service stopped on purpose', async () => {
    await report(true);
    for (const service of Object.keys(CONTROLLABLE)) {
      await hook(press('svc:' + service + ':stop:yes'));
      await finish(true);
    }
    await api('PUT', '/api/status', snapshot(false, Object.fromEntries(Object.keys(CONTROLLABLE).map((s) => [s, false]))));
    sent = [];
    await hook(say('/status'));
    for (const name of Object.values(CONTROLLABLE)) assert.match(sent[0].body.text, new RegExp('⏸ ' + name + ': apagado a propósito'));
  });

  test('once seen running again, a later failure is a failure', async () => {
    await report(true);
    await hook(press('svc:prowlarr:stop:yes'));
    await finish(true);
    await report(true, { prowlarr: false });
    await report(true); // the PC restarted and it came back by itself
    await report(true, { prowlarr: false });
    sent = [];
    await hook(say('/status'));
    assert.match(sent[0].body.text, /❌ Prowlarr/);
  });

  describe('requests while Radarr or Sonarr are off on purpose', () => {
    const stop = async (service, others) => {
      await report(true);
      await hook(press('svc:' + service + ':stop:yes'));
      await finish(true);
      await report(true, others);
    };

    test('the answer to stopping says requests are kept', async () => {
      await report(true);
      await hook(press('svc:radarr:stop:yes'));
      await finish(true);
      assert.match(sent.at(-1).body.text, /Radarr apagado.*quedan pendientes, no se pierden/);
    });

    test('a new movie stays pending and says why', async () => {
      await stop('radarr', { radarr: false });
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) =>
        String(input).includes('themoviedb') ? Response.json({ title: 'Dune', release_date: '2021-09-15' }) : realFetch(input, init);
      await hook(press('add:438631'));
      assert.match(sent.at(-1).body.text, /Dune \(2021\).*Radarr está apagado a propósito: queda pendiente/);
      const { requests } = await (await api('GET', '/api/pending')).json();
      assert.deepEqual(requests.map((r) => r.tmdb_id), [438631]);

      sent = [];
      await hook(say('/pending'));
      assert.match(sent[0].body.text, /Dune \(2021\)/);
      assert.match(sent[0].body.text, /Radarr está apagado a propósito/);
    });

    test('nothing is said about it once Radarr runs again', async () => {
      await stop('radarr', { radarr: false });
      await report(true);
      env.DB.raw.prepare("INSERT INTO requests (tmdb_id, title, chat_id, created_at, updated_at) VALUES (1, 'Dune', 1, 'x', 'x')").run();
      sent = [];
      await hook(say('/pending'));
      assert.doesNotMatch(sent[0].body.text, /apagado a propósito/);
    });

    test('the agent keeps a request waiting while Radarr does not answer', async () => {
      const posted = [];
      const deps = {
        state: { watch: [], librarySignature: null },
        now: () => 0,
        saveState: () => {},
        mailbox: async (method, path, body) => {
          if (method === 'GET') return { requests: [{ id: 1, tmdb_id: 5, title: 'Dune', year: 2021, subtitles: true }] };
          posted.push({ path, body });
          return { ok: true };
        },
        radarr: async () => {
          throw new Error('fetch failed');
        },
      };
      await assert.rejects(runOnce(deps));
      assert.deepEqual(posted, []);
    });
  });
});

describe('agent service commands', () => {
  function setup(commands, { up = true, failStop = false, stuck = false } = {}) {
    const calls = [];
    let running = up;
    const controllers = {
      seerr: {
        isUp: async () => running,
        stop: async () => {
          calls.push('stop');
          if (failStop) throw new Error('denied');
          if (!stuck) running = false;
        },
        start: async () => {
          calls.push('start');
          if (!stuck) running = true;
        },
      },
    };
    const results = [];
    const mailbox = async (method, path, body) => {
      if (method === 'GET') return { commands };
      results.push({ path, ok: body.ok });
      return { ok: true };
    };
    return { deps: { mailbox, controllers, wait: async () => {}, checks: 3 }, calls, results };
  }

  test('stops the service and confirms by checking it', async () => {
    const { deps, calls, results } = setup([{ id: 4, service: 'seerr', action: 'stop' }]);
    await runServiceCommands(deps);
    assert.deepEqual(calls, ['stop']);
    assert.deepEqual(results, [{ path: '/api/service-commands/4/result', ok: true }]);
  });

  test('already in the requested state: no action, still success', async () => {
    const { deps, calls, results } = setup([{ id: 4, service: 'seerr', action: 'start' }]);
    await runServiceCommands(deps);
    assert.deepEqual(calls, []);
    assert.equal(results[0].ok, true);
  });

  test('reports failure if the command errors or the service never changes', async () => {
    const denied = setup([{ id: 1, service: 'seerr', action: 'stop' }], { failStop: true });
    await runServiceCommands(denied.deps);
    assert.equal(denied.results[0].ok, false);
    const stuck = setup([{ id: 2, service: 'seerr', action: 'stop' }], { stuck: true });
    await runServiceCommands(stuck.deps);
    assert.equal(stuck.results[0].ok, false);
  });

  test('never runs anything for an unknown service or action', async () => {
    const { deps, calls, results } = setup([
      { id: 1, service: 'plex', action: 'stop' },
      { id: 2, service: 'seerr', action: 'isUp' },
      { id: 3, service: 'constructor', action: 'stop' },
    ]);
    await runServiceCommands(deps);
    assert.deepEqual(calls, []);
    assert.deepEqual(results.map((r) => r.ok), [false, false, false]);
  });

  test('a service that will not stop can say why', async () => {
    const { deps, results } = setup([{ id: 1, service: 'seerr', action: 'stop' }], { stuck: true });
    deps.controllers.seerr.stuckStopReason = 'needs_confirmation';
    const sentBodies = [];
    const mailbox = deps.mailbox;
    deps.mailbox = async (method, path, body) => {
      if (body) sentBodies.push(body);
      return mailbox(method, path, body);
    };
    await runServiceCommands(deps);
    assert.deepEqual(sentBodies, [{ ok: false, reason: 'needs_confirmation' }]);
    assert.equal(results[0].ok, false);
  });

  test('only a fixed word about the failure leaves the PC, never the error text', async () => {
    const { deps } = setup([{ id: 1, service: 'seerr', action: 'stop' }], { failStop: true });
    const sentBodies = [];
    const mailbox = deps.mailbox;
    deps.mailbox = async (method, path, body) => {
      if (body) sentBodies.push(body);
      return mailbox(method, path, body);
    };
    await runServiceCommands(deps);
    assert.deepEqual(sentBodies, [{ ok: false }]);
  });

  test('the status is refreshed before answering', async () => {
    const order = [];
    const { deps } = setup([{ id: 4, service: 'seerr', action: 'stop' }]);
    const mailbox = deps.mailbox;
    deps.mailbox = async (method, path, body) => {
      if (body) order.push('answer');
      return mailbox(method, path, body);
    };
    deps.refreshStatus = async () => order.push('status');
    await runServiceCommands(deps);
    assert.deepEqual(order, ['status', 'answer']);
  });

  describe('real controllers, with Windows faked', () => {
    function controllers({ fail } = {}) {
      const runs = [];
      const launched = [];
      const made = createControllers({
        exec: async (file, args) => {
          runs.push([file.split('\\').pop(), ...args]);
          if (fail) throw Object.assign(new Error('Acceso denegado'), { code: fail });
        },
        launch: async (path) => launched.push(path),
        isUp: async () => true,
      });
      return { made, runs, launched };
    }

    function setupWith(controller, service) {
      const results = [];
      const mailbox = async (method, path, body) => {
        if (method === 'GET') return { commands: [{ id: 1, service, action: 'stop' }] };
        results.push(body);
        return { ok: true };
      };
      return { results, deps: { mailbox, controllers: { [service]: controller }, wait: async () => {}, checks: 1 } };
    }

    test('there is one controller per service in the Worker, and no others', () => {
      assert.deepEqual(Object.keys(controllers().made).sort(), Object.keys(CONTROLLABLE).sort());
    });

    test('Windows services use their fixed name', async () => {
      const names = { radarr: 'Radarr', sonarr: 'Sonarr', prowlarr: 'Prowlarr', bazarr: 'Bazarr' };
      for (const [key, name] of Object.entries(names)) {
        const { made, runs } = controllers();
        await made[key].stop();
        await made[key].start();
        assert.deepEqual(runs, [['sc.exe', 'stop', name], ['sc.exe', 'start', name]]);
      }
    });

    test('access denied becomes the permission reason, without the error text', async () => {
      const { made } = controllers({ fail: 5 });
      await assert.rejects(made.bazarr.stop(), (err) => err.reason === 'permission');
      const { results, deps } = setupWith(made.bazarr, 'bazarr');
      await runServiceCommands(deps);
      assert.deepEqual(results, [{ ok: false, reason: 'permission' }]);
    });

    test('already stopped or already running is not an error', async () => {
      await controllers({ fail: 1062 }).made.radarr.stop();
      await controllers({ fail: 1056 }).made.radarr.start();
    });

    test('any other failure has no special reason', async () => {
      await assert.rejects(controllers({ fail: 1053 }).made.radarr.start(), (err) => err.reason === undefined);
    });

    test('qBittorrent is never force closed and starts from its exact path', async () => {
      assert.doesNotMatch(STOP_QBITTORRENT, /\/F\b|Stop-Process/i);
      assert.match(STOP_QBITTORRENT, /ExecutablePath -eq 'C:\\Program Files\\qBittorrent\\qbittorrent\.exe'/);
      const { made, launched } = controllers();
      await made.qbittorrent.start();
      assert.deepEqual(launched, ['C:\\Program Files\\qBittorrent\\qbittorrent.exe']);
    });

    test('Jellyfin starts from its tray, unless the server is already alive', async () => {
      const { made, launched } = controllers();
      await made.jellyfin.start();
      assert.deepEqual(launched, ['C:\\Program Files\\Jellyfin\\Server\\jellyfin-windows-tray\\Jellyfin.Windows.Tray.exe']);
      const alive = controllers({ fail: 3 });
      await alive.made.jellyfin.start();
      assert.deepEqual(alive.launched, []);
    });
  });
});
