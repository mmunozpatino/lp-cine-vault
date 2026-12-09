// Centro de control: memoria, "frenar todo" / "arrancar todo" y claves. Todo con programas simulados y carpetas
// temporales: ningún controlador real, ningún programa de esta PC.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { INCLUDED_BOT, createControl, groupMemory, readControlState } from '../backend/control.js';
import { createApp, createAuth, listen } from '../backend/server.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-control-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let counter = 0;
const newFile = () => path.join(tmp, `control-${counter++}.json`);

const ALL_ON = { enabled: { servers: {}, functions: { control: true } } };
const MB = 1024 * 1024;

/** A controller that records what it was asked and answers like the real one. */
function fakeAct({ down = [], fail = [], log = [] } = {}) {
  const state = new Set(down);
  const act = async (id, action) => {
    log.push(`${action} ${id}`);
    if (fail.includes(`${action} ${id}`)) return { status: 200, ok: false, message: `${id}: Windows no pudo hacerlo` };
    if (action === 'stop') state.add(id);
    else state.delete(id);
    return { status: 200, ok: true, message: `${id} listo` };
  };
  return { act, log, state };
}

const parts = (...downIds) => async () => ({
  parts: ['bot', 'seerr', 'bazarr', 'prowlarr', 'radarr', 'sonarr', 'qbittorrent', 'jellyfin', 'tailscale'].map((id) => ({ id, state: downIds.includes(id) ? 'down' : 'ok' })),
});

function fakeBot({ enabled = true } = {}) {
  const calls = [];
  return {
    calls,
    info: () => [200, { enabled }],
    setEnabled: async (value) => {
      calls.push(value);
      enabled = value;
      return [200, { enabled }];
    },
  };
}

describe('memoria', () => {
  const paths = { radarr: ['C:\\ProgramData\\Radarr\\bin\\Radarr.exe'], seerr: ['C:\\Seerr\\node\\node.exe'], qbittorrent: ['C:\\Program Files\\qBittorrent\\qbittorrent.exe'] };
  const APP = 'C:\\Users\\alguien\\AppData\\Local\\Programs\\LP Cine Vault 2.0\\LP Cine Vault 2.0.exe';

  it('suma por ruta exacta de ejecutable y separa el servicio de la app', () => {
    const list = [
      { ProcessId: 10, ParentProcessId: 1, ExecutablePath: APP, WorkingSetSize: 90 * MB }, // El supervisor (padre del servicio).
      { ProcessId: 11, ParentProcessId: 10, ExecutablePath: APP, WorkingSetSize: 60 * MB }, // El servicio.
      { ProcessId: 20, ParentProcessId: 1, ExecutablePath: APP, WorkingSetSize: 200 * MB }, // La ventana.
      { ProcessId: 21, ParentProcessId: 20, ExecutablePath: APP, WorkingSetSize: 100 * MB }, // Un proceso de la ventana.
      { ProcessId: 30, ParentProcessId: 1, ExecutablePath: 'c:\\programdata\\radarr\\bin\\RADARR.exe', WorkingSetSize: 300 * MB },
      { ProcessId: 31, ParentProcessId: 1, ExecutablePath: 'C:\\Seerr\\node\\node.exe', WorkingSetSize: 150 * MB },
      { ProcessId: 32, ParentProcessId: 1, ExecutablePath: 'C:\\Otro\\Seerr\\node\\node.exe', WorkingSetSize: 999 * MB }, // Otra ruta: no cuenta.
      { ProcessId: 33, ParentProcessId: 1, ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe', WorkingSetSize: 999 * MB },
      { ProcessId: 34, ParentProcessId: 1, ExecutablePath: 'C:\\ProgramData\\Radarr\\bin\\Radarr.exe.bak', WorkingSetSize: 999 * MB },
      { ProcessId: 35, ParentProcessId: 1, ExecutablePath: null, WorkingSetSize: 999 * MB },
      { ProcessId: 36, ParentProcessId: 1, ExecutablePath: 'C:\\Program Files\\qBittorrent\\qbittorrent.exe', WorkingSetSize: 'raro' },
    ];
    const grouped = groupMemory(list, { exePaths: paths, pid: 11, ppid: 10, execPath: APP });
    assert.equal(grouped.service, 150 * MB);
    assert.equal(grouped.app, 300 * MB);
    assert.deepEqual(
      grouped.programs.sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: 'radarr', name: 'Radarr', bytes: 300 * MB },
        { id: 'seerr', name: 'Seerr', bytes: 150 * MB },
      ],
    );
  });

  it('cuenta los programas que son servicios de Windows aunque no se vea su ruta, con lo que abrieron', () => {
    const grouped = groupMemory(
      [
        { ProcessId: 51, ParentProcessId: 50, ExecutablePath: null, WorkingSetSize: 70 * MB, Service: null },
        { ProcessId: 50, ParentProcessId: 4, ExecutablePath: null, WorkingSetSize: 5 * MB, Service: 'Radarr' },
        { ProcessId: 60, ParentProcessId: 4, ExecutablePath: null, WorkingSetSize: 900 * MB, Service: null },
      ],
      { exePaths: paths, pid: 11, ppid: 10, execPath: 'C:\\x\\node.exe' },
    );
    assert.deepEqual(grouped.programs, [{ id: 'radarr', name: 'Radarr', bytes: 75 * MB }]);
  });

  it('sin la app empaquetada (desarrollo), nada cuenta como "app"', () => {
    const node = 'C:\\Program Files\\nodejs\\node.exe';
    const grouped = groupMemory([{ ProcessId: 5, ParentProcessId: 1, ExecutablePath: node, WorkingSetSize: 80 * MB }], { exePaths: paths, pid: 5, ppid: 1, execPath: node });
    assert.equal(grouped.app, 0);
    assert.equal(grouped.service, 0);
  });

  it('hace una sola consulta de PowerShell, de solo lectura, y la guarda unos segundos', async () => {
    let clock = 1_000;
    const asked = [];
    const run = async (file, args) => {
      asked.push([file, args.at(-1)]);
      return JSON.stringify([{ ProcessId: 30, ParentProcessId: 1, ExecutablePath: 'C:\\ProgramData\\Radarr\\bin\\Radarr.exe', WorkingSetSize: 256 * MB }]);
    };
    const control = createControl({ act: fakeAct().act, collect: parts(), file: newFile(), run, exePaths: paths, now: () => clock, memoryUsage: () => 50 * MB, totalMemory: () => 16 * 1024 * MB, pid: 99, ppid: 98, execPath: 'C:\\x\\node.exe', cacheMs: 5000 });
    const [status, body] = await control.info();
    assert.equal(status, 200);
    assert.equal(body.ram.totalBytes, 16 * 1024 * MB);
    assert.equal(body.ram.serviceBytes, 50 * MB); // No estaba en la lista: usa la suya.
    assert.equal(body.ram.programsBytes, 256 * MB);
    assert.equal(body.ram.usedBytes, 306 * MB);
    assert.equal(body.ram.items[0].name, 'Radarr');
    await Promise.all([control.info(), control.info()]);
    clock += 4_000;
    await control.info();
    assert.equal(asked.length, 1);
    assert.equal(asked[0][0], 'powershell.exe');
    assert.match(asked[0][1], /Get-CimInstance Win32_Process/);
    assert.doesNotMatch(asked[0][1], /Stop-|Start-|Remove-|Set-|Kill|taskkill/i, 'solo lectura');
    clock += 2_000;
    await control.info();
    assert.equal(asked.length, 2);
  });

  it('si PowerShell falla, igual informa la memoria del servicio y no se cae', async () => {
    const control = createControl({ act: fakeAct().act, collect: parts(), file: newFile(), run: async () => Promise.reject(new Error('sin permiso')), memoryUsage: () => 40 * MB, totalMemory: () => 8 * 1024 * MB });
    const [status, body] = await control.info();
    assert.equal(status, 200);
    assert.equal(body.ram.complete, false);
    assert.equal(body.ram.serviceBytes, 40 * MB);
    assert.equal(body.allStopped, false);
  });
});

describe('frenar todo', () => {
  it('frena en orden razonable, sigue si uno falla, no toca Tailscale y cuenta el resultado por programa', async () => {
    const world = fakeAct({ fail: ['stop radarr'] });
    const bot = fakeBot();
    const file = newFile();
    const control = createControl({ act: world.act, collect: parts(), bot, features: () => ALL_ON, file });
    const [status, body] = await control.stopAll({ remoteAddress: '127.0.0.1' });
    assert.equal(status, 200);
    assert.equal(body.ok, false);
    assert.deepEqual(
      body.results.map((item) => item.id),
      [INCLUDED_BOT, 'bot', 'seerr', 'bazarr', 'prowlarr', 'radarr', 'sonarr', 'qbittorrent', 'jellyfin'],
    );
    assert.equal(body.results.find((item) => item.id === 'radarr').ok, false);
    assert.equal(body.results.find((item) => item.id === 'sonarr').ok, true);
    assert.deepEqual(bot.calls, [false]);
    assert.equal(world.log.some((line) => /tailscale/.test(line)), false);
    assert.deepEqual(world.log, ['stop bot', 'stop seerr', 'stop bazarr', 'stop prowlarr', 'stop radarr', 'stop sonarr', 'stop qbittorrent', 'stop jellyfin']);
    // Lo que no se pudo frenar no queda anotado como frenado.
    assert.equal(body.allStopped, true);
    assert.equal(body.stoppedIds.includes('radarr'), false);
    assert.equal(body.stoppedIds.includes('jellyfin'), true);
    assert.equal(body.stoppedIds.includes(INCLUDED_BOT), true);
  });

  it('respeta lo que la usuaria no eligió y lo que ya estaba frenado', async () => {
    const world = fakeAct();
    const control = createControl({
      act: world.act,
      collect: parts('bazarr'),
      bot: null,
      features: () => ({ enabled: { servers: { jellyfin: false, seerr: false, bot: false }, functions: { control: true } } }),
      file: newFile(),
    });
    const [, body] = await control.stopAll();
    assert.deepEqual(world.log, ['stop prowlarr', 'stop radarr', 'stop sonarr', 'stop qbittorrent']);
    assert.equal(body.results.find((item) => item.id === 'bazarr').skipped, true);
    assert.equal(body.stoppedIds.includes('bazarr'), false);
  });

  it('con la función de control apagada no hace nada', async () => {
    const world = fakeAct();
    const control = createControl({ act: world.act, collect: parts(), features: () => ({ enabled: { servers: {}, functions: { control: false } } }), file: newFile() });
    assert.equal((await control.stopAll())[0], 403);
    assert.equal((await control.startAll())[0], 403);
    assert.deepEqual(world.log, []);
  });

  it('dos a la vez: el segundo espera su turno con un 409', async () => {
    let release;
    const slow = new Promise((resolve) => (release = resolve));
    const control = createControl({ act: async () => (await slow, { status: 200, ok: true, message: 'ok' }), collect: parts(), file: newFile(), features: () => ALL_ON });
    const first = control.stopAll();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await control.stopAll();
    assert.equal(second[0], 409);
    assert.equal(second[1].code, 'busy');
    release();
    assert.equal((await first)[0], 200);
  });

  it('queda guardado en la carpeta de datos y sobrevive a un reinicio', async () => {
    const file = newFile();
    const first = createControl({ act: fakeAct().act, collect: parts(), bot: fakeBot(), features: () => ALL_ON, file });
    await first.stopAll();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(saved.all.ids.includes('jellyfin'));
    assert.doesNotMatch(JSON.stringify(saved), /key|token|password/i);
    // Otro proceso del servicio, mismo archivo.
    const again = createControl({ act: fakeAct().act, collect: parts(), file, features: () => ALL_ON });
    const [, body] = await again.info();
    assert.equal(body.allStopped, true);
    assert.ok(body.stoppedIds.includes('qbittorrent'));
  });
});

describe('arrancar todo', () => {
  it('levanta solo lo que se frenó, en el orden inverso, y vuelve a prender el bot', async () => {
    const stopWorld = fakeAct();
    const bot = fakeBot();
    const file = newFile();
    const stopper = createControl({ act: stopWorld.act, collect: parts('seerr'), bot, features: () => ALL_ON, file });
    await stopper.stopAll();
    const startWorld = fakeAct();
    const starter = createControl({ act: startWorld.act, collect: parts(), bot, features: () => ALL_ON, file });
    const [status, body] = await starter.startAll();
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    // Seerr estaba frenado desde antes: no se prende.
    assert.deepEqual(startWorld.log, ['start jellyfin', 'start qbittorrent', 'start sonarr', 'start radarr', 'start prowlarr', 'start bazarr', 'start bot']);
    assert.deepEqual(bot.calls, [false, true]);
    assert.equal(body.allStopped, false);
    assert.deepEqual(readControlState(file), { all: null, parts: {} });
  });

  it('sin nada frenado por "Frenar todo", no levanta nada', async () => {
    const world = fakeAct();
    const control = createControl({ act: world.act, collect: parts('radarr'), features: () => ALL_ON, file: newFile() });
    const [status, body] = await control.startAll();
    assert.equal(status, 409);
    assert.equal(body.code, 'nothing-stopped');
    assert.deepEqual(world.log, []);
  });

  it('lo que no arrancó queda anotado para reintentar', async () => {
    const file = newFile();
    await createControl({ act: fakeAct().act, collect: parts(), features: () => ALL_ON, file }).stopAll();
    const starter = createControl({ act: fakeAct({ fail: ['start radarr'] }).act, collect: parts(), features: () => ALL_ON, file });
    const [, body] = await starter.startAll();
    assert.equal(body.ok, false);
    assert.equal(body.allStopped, true);
    assert.deepEqual(body.stoppedIds, ['radarr']);
    assert.equal(body.results.find((item) => item.id === 'radarr').ok, false);
  });
});

describe('frenado a propósito, uno por uno', () => {
  it('el controlador anota lo que se frenó y se borra al prenderlo', async () => {
    const world = fakeAct();
    const file = newFile();
    const control = createControl({ act: world.act, collect: parts(), features: () => ALL_ON, file });
    await control.act('bazarr', 'stop');
    assert.deepEqual((await control.info())[1].stoppedIds, ['bazarr']);
    assert.equal((await control.info())[1].allStopped, false);
    await control.act('bazarr', 'start');
    assert.deepEqual((await control.info())[1].stoppedIds, []);
  });

  it('una acción que no se pudo no se anota', async () => {
    const control = createControl({ act: fakeAct({ fail: ['stop bazarr'] }).act, collect: parts(), features: () => ALL_ON, file: newFile() });
    await control.act('bazarr', 'stop');
    assert.deepEqual((await control.info())[1].stoppedIds, []);
  });

  it('un archivo roto o con datos raros cuenta como vacío', () => {
    const file = newFile();
    fs.writeFileSync(file, '{ no es json');
    assert.deepEqual(readControlState(file), { all: null, parts: {} });
    fs.writeFileSync(file, JSON.stringify({ all: { at: 'ayer', ids: ['radarr', '../../x', 7] }, parts: { evil: 'x', jellyfin: '2026-01-01T00:00:00.000Z' } }));
    assert.deepEqual(readControlState(file), { all: { at: null, ids: ['radarr'] }, parts: { jellyfin: '2026-01-01T00:00:00.000Z' } });
  });
});

describe('claves de los programas', () => {
  const readKey = async (id) => {
    if (id === 'prowlarr') throw new Error('sin archivo');
    return `CLAVE-${id}-0000`;
  };

  it('solo ofrece las que se pueden leer y devuelve la clave pedida', async () => {
    const control = createControl({ act: fakeAct().act, collect: parts(), features: () => ALL_ON, file: newFile(), readKey });
    assert.deepEqual((await control.info())[1].keys, ['radarr', 'sonarr', 'bazarr']);
    assert.deepEqual(await control.key('radarr'), [200, { key: 'CLAVE-radarr-0000', name: 'Radarr' }]);
    assert.equal((await control.key('prowlarr'))[0], 409);
    assert.equal((await control.key('jellyfin'))[0], 404);
    assert.equal((await control.key('../x'))[0], 404);
  });

  it('la clave no aparece en el estado general', async () => {
    const control = createControl({ act: fakeAct().act, collect: parts(), features: () => ALL_ON, file: newFile(), readKey });
    assert.doesNotMatch(JSON.stringify(await control.info()), /CLAVE-/);
  });
});

describe('rutas HTTP', () => {
  const ORIGIN = 'app://lp-cine-vault-2';

  async function start({ features = () => ALL_ON } = {}) {
    const auth = createAuth({ file: path.join(tmp, `auth-${counter++}.json`) });
    auth.setPassword({ user: 'admin', password: 'contraseña-buena' });
    const world = fakeAct();
    const control = createControl({ act: world.act, collect: parts(), features, file: newFile(), readKey: async (id) => `CLAVE-${id}-0000` });
    const server = createApp(async () => ({ parts: [] }), { allowedOrigins: [ORIGIN], auth, control, act: control.act, features: { read: features } });
    const { port } = await listen(server, '127.0.0.1', 0);
    const call = (pathname, { method = 'POST', body = {}, origin = ORIGIN } = {}) =>
      fetch(`http://127.0.0.1:${port}${pathname}`, {
        method,
        headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...(origin ? { Origin: origin } : {}) },
        body: method === 'POST' ? JSON.stringify(body) : undefined,
      });
    return { call, world, close: () => server.close() };
  }

  it('GET /api/control responde desde la PC; frenar y arrancar piden el origen de la app y POST', async () => {
    const app = await start();
    try {
      const info = await app.call('/api/control', { method: 'GET', origin: null });
      assert.equal(info.status, 200);
      assert.equal((await info.json()).allStopped, false);
      assert.equal((await app.call('/api/control/stop-all', { origin: null })).status, 403);
      assert.equal((await app.call('/api/control/stop-all', { method: 'GET' })).status, 405);
      assert.equal((await app.call('/api/control', { method: 'POST' })).status, 405);
      assert.deepEqual(app.world.log, []);
      const stopped = await app.call('/api/control/stop-all');
      assert.equal(stopped.status, 200);
      assert.equal((await stopped.json()).allStopped, true);
      assert.ok(app.world.log.includes('stop jellyfin'));
      const started = await app.call('/api/control/start-all');
      assert.equal((await started.json()).allStopped, false);
      assert.equal((await app.call('/api/control/start-all')).status, 409);
    } finally {
      app.close();
    }
  });

  it('la clave pide origen, contraseña de administrador y no se guarda en ningún caché', async () => {
    const app = await start();
    try {
      assert.equal((await app.call('/api/parts/radarr/key', { body: { password: 'contraseña-buena' }, origin: null })).status, 403);
      const wrong = await app.call('/api/parts/radarr/key', { body: { password: 'mala' } });
      assert.equal(wrong.status, 401);
      assert.doesNotMatch(await wrong.text(), /CLAVE-/);
      const ok = await app.call('/api/parts/radarr/key', { body: { password: 'contraseña-buena' } });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('cache-control'), 'no-store');
      assert.equal((await ok.json()).key, 'CLAVE-radarr-0000');
      assert.equal((await app.call('/api/parts/jellyfin/key', { body: { password: 'contraseña-buena' } })).status, 404);
      assert.equal((await app.call('/api/parts/radarr/key', { method: 'GET' })).status, 405);
    } finally {
      app.close();
    }
  });

  it('cinco contraseñas malas bloquean la clave, como en lo demás', async () => {
    const app = await start();
    try {
      for (let i = 0; i < 5; i++) await app.call('/api/parts/sonarr/key', { body: { password: 'mala' } });
      const locked = await app.call('/api/parts/sonarr/key', { body: { password: 'contraseña-buena' } });
      assert.equal(locked.status, 429);
    } finally {
      app.close();
    }
  });
});

describe('nada se escribe en el registro', () => {
  it('el módulo no usa console ni registro', () => {
    const source = fs.readFileSync(new URL('../backend/control.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /console\.|log\.(info|warn|error)/);
  });
});
