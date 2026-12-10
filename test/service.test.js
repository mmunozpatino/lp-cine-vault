// The background service: modules, log, lock, supervisor, stop request and GET /api/service. All with temp folders, fake
// children, free ports and a fake script as the "service": never the real programs, the real folder or the real port.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createApp, listen } from '../backend/server.js';
import { createHttpModule, createModules, createService, readVersion } from '../backend/service.js';
import { createLogger, MAX_LOG_BYTES, redact } from '../backend/service-log.js';
import { createModuleRegistry } from '../backend/service-modules.js';
import { BACKOFF_STEPS_MS, EXIT_PORT_BUSY, backoffDelay, createLock, createSupervisor, requestStop, spawnServiceChild } from '../backend/supervisor.js';

const require = createRequire(import.meta.url);
const paths = require('../backend/paths.cjs');
const electronBackend = require('../electron/backend.cjs');

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lp-svc-'));
const silent = { info() {}, warn() {}, error() {} };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, ms = 5000) => {
  const limit = Date.now() + ms;
  while (Date.now() < limit) {
    if (await check()) return true;
    await wait(20);
  }
  return false;
};

describe('identidad propia', () => {
  test('puerto 8797 y carpeta .lp-cine-vault-2, con cambios solo desde el entorno', () => {
    assert.equal(paths.servicePort({}), 8797);
    assert.equal(paths.servicePort({ LP_CINE_VAULT_PORT: '18797' }), 18797, 'un puerto válido se puede pedir para pruebas');
    assert.equal(paths.servicePort({ LP_CINE_VAULT_PORT: 'abc' }), 8797);
    assert.equal(paths.servicePort({ LP_CINE_VAULT_PORT: '80' }), 8797);
    assert.equal(path.basename(paths.dataDir({})), '.lp-cine-vault-2');
    assert.equal(paths.dataDir({ LP_CINE_VAULT_DATA: tempDir() }).startsWith(os.tmpdir()), true);
    assert.equal(paths.serviceHost({}), '0.0.0.0');
    assert.equal(paths.serviceHost({ LP_CINE_VAULT_HOST: '127.0.0.1' }), '127.0.0.1');
    assert.equal(paths.serviceHost({ LP_CINE_VAULT_HOST: 'evil.example' }), '0.0.0.0');
  });
});

describe('módulos del servicio', () => {
  test('arranca en orden, frena al revés y informa el estado de cada uno', async () => {
    const events = [];
    const registry = createModuleRegistry({ log: silent });
    for (const name of ['uno', 'dos']) registry.add({ name, start: async () => events.push(`start ${name}`), stop: async () => events.push(`stop ${name}`) });
    assert.deepEqual(registry.status().map((item) => item.state), ['idle', 'idle']);
    await registry.startAll();
    assert.deepEqual(registry.status().map((item) => item.state), ['running', 'running']);
    await registry.stopAll();
    assert.deepEqual(events, ['start uno', 'start dos', 'stop dos', 'stop uno']);
    assert.deepEqual(registry.status().map((item) => item.state), ['stopped', 'stopped']);
  });

  test('un módulo que falla no tira a los demás, y el error queda a la vista', async () => {
    const registry = createModuleRegistry({ log: silent });
    let started = false;
    registry.add({ name: 'roto', start: async () => { throw Object.assign(new Error('no anda'), { code: 'EBOOM' }); }, stop: async () => {} });
    registry.add({ name: 'sano', start: async () => { started = true; }, stop: async () => {} });
    await registry.startAll();
    assert.equal(started, true);
    const [roto, sano] = registry.status();
    assert.equal(roto.state, 'failed');
    assert.equal(roto.error, 'no anda');
    assert.equal(sano.state, 'running');
    await registry.stopAll();
    assert.equal(registry.status()[0].state, 'failed', 'uno que nunca arrancó no se frena');
  });

  test('un módulo que se cuelga al frenar no impide cerrar a los otros', async () => {
    const registry = createModuleRegistry({ log: silent, stopTimeoutMs: 30 });
    const stopped = [];
    registry.add({ name: 'primero', start: async () => {}, stop: async () => stopped.push('primero') });
    registry.add({ name: 'colgado', start: async () => {}, stop: () => new Promise(() => {}) });
    await registry.startAll();
    await registry.stopAll();
    assert.deepEqual(stopped, ['primero']);
    assert.equal(registry.status()[1].state, 'failed');
  });

  test('un módulo crítico que falla se informa con su código', async () => {
    const registry = createModuleRegistry({ log: silent });
    registry.add({ name: 'http', critical: true, start: async () => { throw Object.assign(new Error('busy'), { code: 'EADDRINUSE' }); }, stop: async () => {} });
    registry.add({ name: 'otro', start: async () => { throw new Error('x'); }, stop: async () => {} });
    await registry.startAll();
    assert.deepEqual(registry.failedCritical(), [{ name: 'http', code: 'EADDRINUSE' }]);
  });

  test('rechaza módulos mal armados o repetidos', () => {
    const registry = createModuleRegistry({ log: silent });
    assert.throws(() => registry.add({ name: 'Mal Nombre', start() {}, stop() {} }));
    assert.throws(() => registry.add({ name: 'sin-stop', start() {} }));
    registry.add({ name: 'ok', start() {}, stop() {} });
    assert.throws(() => registry.add({ name: 'ok', start() {}, stop() {} }), /already/);
  });

  test('el módulo http escucha y cierra de verdad, y avisa si el puerto está ocupado', async () => {
    const make = () => http.createServer((_req, res) => res.end('ok'));
    const first = createHttpModule({ createServer: make, host: '127.0.0.1', port: 0 });
    // Port 0 picks a free one; to know it, listen once by hand.
    const probe = make();
    await listen(probe, '127.0.0.1', 0);
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    const real = createHttpModule({ createServer: make, host: '127.0.0.1', port });
    await real.start();
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
    const second = createHttpModule({ createServer: make, host: '127.0.0.1', port });
    await assert.rejects(second.start(), (error) => error.code === 'EADDRINUSE');
    await real.stop();
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
    assert.equal(first.name, 'http');
    assert.equal(createModules({ createServer: make, host: '127.0.0.1', port })[0].critical, true);
  });
});

describe('registro del servicio', () => {
  test('saca claves, tokens y cadenas largas antes de escribir', () => {
    assert.equal(redact('Authorization: Bearer abcdefghijkl1234'), 'Authorization: Bearer [oculto]');
    assert.match(redact('GET /x?apikey=SECRETO123&b=1'), /apikey=\[oculto\]&b=1/);
    assert.match(redact('{"password":"hunter2"}'), /\[oculto\]/);
    assert.doesNotMatch(redact('hash 0123456789abcdef0123456789abcdef0123'), /0123456789abcdef/);
    assert.equal(redact('El servicio arrancó en el puerto 8797'), 'El servicio arrancó en el puerto 8797');
  });

  test('escribe una línea por mensaje y rota al llegar al tope', () => {
    const dir = tempDir();
    const file = path.join(dir, 'sub', 'service.log');
    const log = createLogger({ file, maxBytes: 300, now: () => new Date('2026-01-02T03:04:05Z') });
    log.info('hola\ncon varias líneas');
    assert.equal(fs.readFileSync(file, 'utf8'), '2026-01-02T03:04:05.000Z INFO  hola | con varias líneas\n');
    for (let index = 0; index < 20; index += 1) log.warn(`mensaje número ${index} con algo de relleno`);
    assert.equal(fs.existsSync(`${file}.1`), true);
    assert.equal(fs.statSync(file).size < 300 + 120, true, 'el archivo actual no pasa del tope por mucho');
    assert.equal(MAX_LOG_BYTES > 0, true);
  });

  test('un registro que no se puede escribir no tira al servicio', () => {
    const log = createLogger({ file: path.join(tempDir(), 'x', 'service.log'), fsImpl: { ...fs, mkdirSync() { throw new Error('sin permiso'); } } });
    assert.doesNotThrow(() => log.error('algo'));
  });
});

describe('GET /api/service', () => {
  const service = createService({
    registry: { status: () => [{ name: 'http', state: 'running', since: '2026-01-01T00:00:00.000Z', error: null, critical: true }] },
    version: '0.1.7',
    now: () => Date.parse('2026-01-01T00:00:00Z'),
    pid: 4242,
    memoryUsage: () => 123456789,
  });

  test('informa versión, desde cuándo corre, pid, memoria y módulos', () => {
    assert.deepEqual(service.info(), {
      version: '0.1.7',
      startedAt: '2026-01-01T00:00:00.000Z',
      pid: 4242,
      memoryBytes: 123456789,
      modules: [{ name: 'http', state: 'running', since: '2026-01-01T00:00:00.000Z', error: null, critical: true }],
    });
    assert.equal(createService({ registry: { status: () => [] } }).info().version, 'dev');
  });

  test('sigue las reglas de /api/status: sin sesión desde la red no, desde la PC sí, solo GET', async () => {
    const server = createApp(async () => ({ parts: [] }), {
      allowedOrigins: ['app://lp-cine-vault-2'],
      auth: { isValidToken: () => false, adminInfo: () => null },
      service,
    });
    await listen(server, '127.0.0.1', 0);
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const answer = await fetch(`${base}/api/service`);
      assert.equal(answer.status, 200);
      const body = await answer.json();
      assert.equal(body.pid, 4242);
      assert.equal(body.modules[0].name, 'http');
      assert.equal((await fetch(`${base}/api/service`, { method: 'POST' })).status, 405);
      assert.equal((await fetch(`${base}/api/service`, { headers: { Origin: 'https://evil.example' } })).status, 403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('sin servicio (los otros tests del backend), la ruta no existe', async () => {
    const server = createApp(async () => ({ parts: [] }), { allowedOrigins: [] });
    await listen(server, '127.0.0.1', 0);
    try {
      assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/service`)).status, 404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('la versión sale de LP_VERSION, de build-info.json o queda vacía', () => {
    assert.equal(readVersion({ env: { LP_VERSION: '0.1.9' }, read: () => assert.fail('no hace falta') }), '0.1.9');
    assert.equal(readVersion({ env: {}, read: () => '{"version":"0.1.3"}' }), '0.1.3');
    assert.equal(readVersion({ env: { LP_VERSION: 'raro; rm' }, read: () => { throw new Error('no existe'); } }), null);
    assert.equal(readVersion({ env: {}, read: () => '{"version":"x"}' }), null);
  });
});

describe('candado de una sola instancia', () => {
  test('el segundo no entra; uno muerto o sin latido se reemplaza', () => {
    const dir = tempDir();
    let clock = 1_000_000;
    const make = (pid, alive = () => true) => createLock({ dir, pid, now: () => clock, isAlive: alive });
    const first = make(10);
    assert.equal(first.acquire(), true);
    assert.equal(make(11).acquire(), false, 'ocupado');
    assert.equal(make(11, (pid) => pid !== 10).acquire(), true, 'el dueño murió');
    const third = make(12);
    assert.equal(third.acquire(), false);
    fs.utimesSync(path.join(dir, 'service.lock'), new Date(clock - 60000), new Date(clock - 60000));
    assert.equal(third.acquire(), true, 'sin latido hace rato');
    third.release();
    assert.equal(fs.existsSync(path.join(dir, 'service.lock')), false);
  });

  test('no suelta el candado de otro y limpia un pedido de frenar viejo al tomarlo', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'service.stop'), 'viejo');
    const mine = createLock({ dir, pid: 1 });
    assert.equal(mine.acquire(), true);
    assert.equal(fs.existsSync(path.join(dir, 'service.stop')), false);
    createLock({ dir, pid: 2 }).release();
    assert.equal(fs.existsSync(path.join(dir, 'service.lock')), true);
  });
});

/** A child that looks like a ChildProcess, controlled by the test. */
function fakeChild() {
  const child = new EventEmitter();
  child.pid = 777;
  child.sent = [];
  child.killed = false;
  child.send = (message) => child.sent.push(message);
  child.kill = () => {
    child.killed = true;
    child.emit('exit', null, 'SIGKILL');
  };
  return child;
}

/** Timers the test moves by hand. */
function fakeClock() {
  let time = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: time + ms }); return id; },
    clearTimer: (id) => timers.delete(id),
    setRepeat: () => ({ unref() {} }),
    clearRepeat: () => {},
    pending: () => [...timers.values()].map((timer) => timer.at - time),
    advance(ms) {
      time += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= time) { timers.delete(id); timer.fn(); }
      }
    },
  };
}

describe('supervisor', () => {
  test('la espera crece 1, 2, 5 ... 60 s y vuelve a 1 s si el servicio anduvo estable', async () => {
    assert.deepEqual(BACKOFF_STEPS_MS, [1000, 2000, 5000, 10000, 20000, 40000, 60000]);
    assert.equal(backoffDelay(99), 60000);
    const dir = tempDir();
    const clock = fakeClock();
    const children = [];
    const supervisor = createSupervisor({ dir, log: silent, ...clock, pid: 1, spawnChild: () => children.push(fakeChild()) && children.at(-1) });
    const done = supervisor.run();
    const waits = [];
    for (let index = 0; index < 8; index += 1) {
      children.at(-1).emit('exit', 1, null);
      waits.push(clock.pending()[0]);
      clock.advance(waits.at(-1));
    }
    assert.deepEqual(waits, [1000, 2000, 5000, 10000, 20000, 40000, 60000, 60000]);
    assert.equal(children.length, 9);
    // Ran 3 minutes: healthy, so the next fall starts again from 1 s.
    clock.advance(3 * 60 * 1000);
    children.at(-1).emit('exit', 0, null);
    assert.equal(clock.pending()[0], 1000);
    supervisor.stop();
    assert.equal(await done, 'stopped');
  });

  test('un puerto ocupado (código 3) no da un bucle rápido: la espera crece igual', async () => {
    const clock = fakeClock();
    const children = [];
    const lines = [];
    const supervisor = createSupervisor({ dir: tempDir(), log: { ...silent, warn: (line) => lines.push(line) }, ...clock, pid: 1, spawnChild: () => children.push(fakeChild()) && children.at(-1) });
    supervisor.run();
    const waits = [];
    for (let index = 0; index < 4; index += 1) {
      children.at(-1).emit('exit', EXIT_PORT_BUSY, null);
      waits.push(clock.pending()[0]);
      clock.advance(waits.at(-1));
    }
    assert.deepEqual(waits, [1000, 2000, 5000, 10000]);
    assert.match(lines[0], /puerto/);
    supervisor.stop();
  });

  test('un pedido de frenar cierra el servicio, no lo levanta de nuevo y suelta el candado', async () => {
    const dir = tempDir();
    const clock = fakeClock();
    const children = [];
    const supervisor = createSupervisor({ dir, log: silent, ...clock, pid: 1, spawnChild: () => children.push(fakeChild()) && children.at(-1) });
    const done = supervisor.run();
    assert.equal(fs.existsSync(path.join(dir, 'service.lock')), true);
    supervisor.stop();
    assert.deepEqual(children[0].sent, [{ type: 'stop' }]);
    children[0].emit('exit', 0, null);
    assert.equal(await done, 'stopped');
    clock.advance(120000);
    assert.equal(children.length, 1, 'nadie lo revive');
    assert.equal(fs.existsSync(path.join(dir, 'service.lock')), false);
  });

  test('si el servicio no cierra a tiempo, lo fuerza', async () => {
    const clock = fakeClock();
    const children = [];
    const supervisor = createSupervisor({ dir: tempDir(), log: silent, ...clock, pid: 1, stopGraceMs: 5000, spawnChild: () => children.push(fakeChild()) && children.at(-1) });
    const done = supervisor.run();
    supervisor.stop();
    assert.equal(children[0].killed, false);
    clock.advance(5000);
    assert.equal(children[0].killed, true);
    assert.equal(await done, 'stopped');
  });

  test('frenar mientras espera para reintentar no lo levanta', async () => {
    const clock = fakeClock();
    const children = [];
    const supervisor = createSupervisor({ dir: tempDir(), log: silent, ...clock, pid: 1, spawnChild: () => children.push(fakeChild()) && children.at(-1) });
    const done = supervisor.run();
    children[0].emit('exit', 1, null);
    supervisor.stop();
    assert.equal(await done, 'stopped');
    clock.advance(120000);
    assert.equal(children.length, 1);
  });

  test('con otro supervisor andando, este termina sin levantar nada', async () => {
    const dir = tempDir();
    createLock({ dir, pid: process.pid }).acquire();
    let spawned = 0;
    const supervisor = createSupervisor({ dir, log: silent, ...fakeClock(), pid: process.pid + 1, spawnChild: () => (spawned += 1) && fakeChild() });
    assert.equal(await supervisor.run(), 'already-running');
    assert.equal(spawned, 0);
  });

  test('si no se puede ni arrancar el proceso, reintenta con espera', () => {
    const clock = fakeClock();
    let tries = 0;
    const supervisor = createSupervisor({ dir: tempDir(), log: silent, ...clock, pid: 1, spawnChild: () => { tries += 1; throw new Error('sin exe'); } });
    supervisor.run();
    assert.equal(clock.pending()[0], 1000);
    clock.advance(1000);
    assert.equal(tries, 2);
    assert.equal(clock.pending()[0], 2000);
    supervisor.stop();
  });

  test('escribe en el registro lo que el servicio le manda, sin claves', async () => {
    const lines = [];
    const clock = fakeClock();
    const children = [];
    const supervisor = createSupervisor({ dir: tempDir(), log: { ...silent, info: (line) => lines.push(line) }, ...clock, pid: 1, spawnChild: () => children.push(fakeChild()) && children.at(-1) });
    supervisor.run();
    children[0].emit('message', { type: 'log', level: 'info', message: 'andando' });
    assert.ok(lines.includes('[servicio] andando'));
    supervisor.stop();
  });
});

describe('con procesos de verdad (un servicio de mentira)', () => {
  /** A script that stands in for backend/service.js: stops on {type:'stop'} or when the channel closes. */
  function fakeService(dir, body = '') {
    const script = path.join(dir, 'fake-service.cjs');
    fs.writeFileSync(
      script,
      `${body}\nprocess.on('message', (m) => { if (m && m.type === 'stop') process.exit(0); });\nprocess.on('disconnect', () => process.exit(0));\nprocess.send({ type: 'log', level: 'info', message: 'listo token=SECRETO12345' });\nsetInterval(() => {}, 1000);\n`,
    );
    return script;
  }
  const realSupervisor = (dir, script, extra = {}) => {
    const log = createLogger({ file: path.join(dir, 'service.log') });
    return createSupervisor({
      dir,
      log,
      spawnChild: () => spawnServiceChild({ script, execPath: process.execPath }),
      steps: [30, 60],
      pollMs: 20,
      heartbeatMs: 50,
      ...extra,
    });
  };

  test('lo levanta si se cae, y un pedido de frenar lo cierra sin que vuelva', async () => {
    const dir = tempDir();
    const script = fakeService(dir, `require('node:fs').appendFileSync(${JSON.stringify(path.join(dir, 'arranques.txt'))}, 'x');`);
    const starts = () => (fs.existsSync(path.join(dir, 'arranques.txt')) ? fs.readFileSync(path.join(dir, 'arranques.txt'), 'utf8').length : 0);
    const supervisor = realSupervisor(dir, script);
    const done = supervisor.run();
    assert.equal(await until(() => starts() === 1), true);
    const lock = JSON.parse(fs.readFileSync(path.join(dir, 'service.lock'), 'utf8'));
    assert.equal(lock.pid, process.pid);
    // Kill the child from outside, as a crash would.
    const logText = () => fs.readFileSync(path.join(dir, 'service.log'), 'utf8');
    assert.equal(await until(() => /servicio\] listo/.test(logText())), true);
    const childPid = Number(/Servicio arrancado \(pid (\d+)\)/.exec(logText())[1]);
    process.kill(childPid);
    assert.equal(await until(() => starts() === 2), true, 'se volvió a levantar');
    assert.equal(await requestStop({ dir, waitMs: 5000, intervalMs: 20 }), true);
    assert.equal(await done, 'stopped');
    await wait(200);
    assert.equal(starts(), 2, 'después de frenar no vuelve');
    assert.equal(fs.existsSync(path.join(dir, 'service.lock')), false);
    assert.equal(fs.existsSync(path.join(dir, 'service.stop')), false);
    assert.doesNotMatch(logText(), /SECRETO12345/);
    assert.match(logText(), /token=\[oculto\]/);
  });

  test('con un servicio que se cae siempre, no entra en un bucle rápido', async () => {
    const dir = tempDir();
    const counter = path.join(dir, 'caidas.txt');
    const script = path.join(dir, 'crash.cjs');
    fs.writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.exit(3);\n`);
    const supervisor = realSupervisor(dir, script, { steps: [100, 300] });
    const done = supervisor.run();
    await wait(1000);
    supervisor.stop();
    await done;
    const falls = fs.readFileSync(counter, 'utf8').length;
    // 100 ms, then 300 ms each: in one second there cannot be more than about 5, and never dozens.
    assert.equal(falls >= 2 && falls <= 6, true, `caídas: ${falls}`);
  });

  test('un segundo supervisor sobre la misma carpeta no levanta un segundo servicio', async () => {
    const dir = tempDir();
    const script = fakeService(dir, `require('node:fs').appendFileSync(${JSON.stringify(path.join(dir, 'arranques.txt'))}, 'x');`);
    const first = realSupervisor(dir, script);
    const done = first.run();
    await until(() => fs.existsSync(path.join(dir, 'arranques.txt')));
    const second = realSupervisor(dir, script, {});
    assert.equal(await second.run(), 'already-running');
    first.stop();
    await done;
    assert.equal(fs.readFileSync(path.join(dir, 'arranques.txt'), 'utf8').length, 1);
  });

  test('frenar cuando no hay nada andando termina enseguida', async () => {
    assert.equal(await requestStop({ dir: tempDir(), waitMs: 100 }), true);
  });

  test('si el supervisor no contesta, frenar da false y deja el pedido', async () => {
    const dir = tempDir();
    assert.equal(createLock({ dir, pid: process.pid }).acquire(), true);
    assert.equal(await requestStop({ dir, waitMs: 100, intervalMs: 20 }), false);
    assert.equal(fs.existsSync(path.join(dir, 'service.stop')), true);
  });
});

describe('la app de Windows y el servicio', () => {
  test('lanza el supervisor suelto y sin ventana, con la versión', () => {
    const calls = [];
    const child = { on() {}, unref() { calls.push('unref'); } };
    electronBackend.startBackend(String.raw`C:\Apps\LP\resources\app.asar`, {
      version: '0.1.5',
      execPath: 'C:\\Apps\\LP Cine Vault 2.0.exe',
      env: { PATH: 'x' },
      spawnImpl: (exe, args, options) => { calls.push([exe, args, options]); return child; },
    });
    const [exe, args, options] = calls[0];
    assert.equal(exe, 'C:\\Apps\\LP Cine Vault 2.0.exe');
    assert.deepEqual(args, [String.raw`C:\Apps\LP\resources\app.asar.unpacked\backend\supervisor.js`]);
    assert.equal(options.detached, true);
    assert.equal(options.windowsHide, true);
    assert.equal(options.stdio, 'ignore');
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(options.env.LP_VERSION, '0.1.5');
    assert.equal(calls[1], 'unref');
  });

  test('stopBackend pide frenar en la carpeta de datos', async () => {
    const seen = [];
    const result = await electronBackend.stopBackend({ dir: 'C:\\datos', waitMs: 50, requestStop: async (options) => (seen.push(options), true) });
    assert.equal(result, true);
    assert.deepEqual(seen, [{ dir: 'C:\\datos', waitMs: 50 }]);
  });

  test('el instalador cierra el servicio antes y solo toca LP Cine Vault 2.0.exe', () => {
    const nsh = fs.readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8');
    const kills = nsh.match(/taskkill[^\r\n]*/g);
    assert.deepEqual(kills, ['taskkill /F /IM "LP Cine Vault 2.0.exe"\'']);
    assert.match(nsh, /service\.stop/);
    assert.match(nsh, /service\.lock/);
    assert.ok(nsh.indexOf('service.stop') < nsh.indexOf('taskkill /F'));
    assert.match(nsh, /customInit[\s\S]*lpStopService[\s\S]*customUnInit[\s\S]*lpStopService/);
  });
});

describe('publicación', () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/version.yml', import.meta.url), 'utf8');

  test('sin la clave de firma falla antes de compilar y de publicar, con un mensaje claro', () => {
    const check = workflow.indexOf('Comprobar la clave de firma');
    assert.ok(check > 0 && check < workflow.indexOf('actions/checkout@v4'), 'es el primer paso');
    assert.match(workflow, /ANDROID_KEYSTORE_BASE64/);
    assert.match(workflow, /ANDROID_KEYSTORE_PASSWORD/);
    assert.match(workflow, /Falta la clave de firma/);
    assert.doesNotMatch(workflow, /assembleDebug/);
  });

  test('publica v0.1.<corrida> con los tres archivos de siempre', () => {
    assert.match(workflow, /LP_VERSION: 0\.1\.\$\{\{ github\.run_number \}\}/);
    for (const name of ['LP-Cine-Vault-2.apk', 'LP-Cine-Vault-2-Setup.exe', 'version.json']) assert.ok(workflow.includes(name), name);
  });
});
