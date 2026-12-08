import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { createLineReader, needsSetup, normalizeMessage, parseLaunch, startupMode, validatePassword, validateUser } = require('../electron/launch.cjs');
const { engineScriptPath, headlessPlan, runEngine, runHeadless } = require('../electron/engine.cjs');

const FAKE_ENGINE = fileURLToPath(new URL('../scripts/fake-engine.mjs', import.meta.url));
const FAST = { LP_CINE_VAULT_FAKE_DELAY: '0' };

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lpcv-setup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (name, value) => writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));

describe('needsSetup: cuándo se abre el asistente', () => {
  it('con setup.json terminado, no', () => {
    write('setup.json', { state: 'done' });
    assert.equal(needsSetup({ packaged: true, argv: [], dataDir: dir }), false);
  });

  it('con setup.json empezado, sí (se retoma)', () => {
    write('setup.json', { state: 'started' });
    assert.equal(needsSetup({ packaged: true, argv: [], dataDir: dir }), true);
  });

  it('sin setup.json pero con auth.json y features.json ya configurados, no (una app de antes del asistente)', () => {
    write('auth.json', { admin: { salt: 'a', hash: 'b' } });
    write('features.json', { order: true });
    assert.equal(needsSetup({ packaged: true, argv: [], dataDir: dir }), false);
  });

  it('con uno solo de los dos, o vacíos o dañados, sí', () => {
    write('auth.json', { admin: { salt: 'a' } });
    assert.equal(needsSetup({ packaged: true, argv: [], dataDir: dir }), true);
    write('features.json', {});
    assert.equal(needsSetup({ packaged: true, argv: [], dataDir: dir }), true);
    write('features.json', '{ esto no es json');
    assert.equal(needsSetup({ packaged: true, argv: [], dataDir: dir }), true);
  });

  it('sin nada de nada, sí', () => {
    assert.equal(needsSetup({ packaged: true, argv: [], dataDir: path.join(dir, 'no-existe') }), true);
  });

  it('en desarrollo (sin instalar) no, salvo con --setup', () => {
    assert.equal(needsSetup({ packaged: false, argv: [], dataDir: dir }), false);
    assert.equal(needsSetup({ packaged: false, argv: ['--setup'], dataDir: dir }), true);
    write('setup.json', { state: 'done' });
    assert.equal(needsSetup({ packaged: true, argv: ['--setup'], dataDir: dir }), true);
  });

  it('al actualizar (--updated) nunca, aunque no haya nada guardado', () => {
    assert.equal(needsSetup({ packaged: true, argv: ['--updated'], dataDir: dir }), false);
    write('setup.json', { state: 'started' });
    assert.equal(needsSetup({ packaged: true, argv: ['--updated'], dataDir: dir }), false);
  });
});

describe('qué hace cada arranque', () => {
  it('lee los argumentos; --setup-headless solo con la variable de pruebas', () => {
    assert.deepEqual(parseLaunch(['x', '--hidden', '--updated', '--force-run']), { setup: false, uninstall: false, headless: false, hidden: true, updated: true, forceRun: true });
    assert.equal(parseLaunch(['--setup-headless'], {}).headless, false);
    assert.equal(parseLaunch(['--setup-headless'], { LP_CINE_VAULT_TEST: '0' }).headless, false);
    assert.equal(parseLaunch(['--setup-headless'], { LP_CINE_VAULT_TEST: '1' }).headless, true);
    assert.equal(parseLaunch(['--uninstall']).uninstall, true);
  });

  it('con el asistente pendiente, el inicio de Windows no muestra nada ni arranca el servicio', () => {
    assert.equal(startupMode(parseLaunch(['--hidden']), true), 'quiet');
    assert.equal(startupMode(parseLaunch(['--hidden']), false), 'app');
    assert.equal(startupMode(parseLaunch([]), true), 'setup');
    assert.equal(startupMode(parseLaunch([]), false), 'app');
    // Forzado a mano, el asistente se muestra aunque venga con --hidden.
    assert.equal(startupMode(parseLaunch(['--hidden', '--setup']), true), 'setup');
  });

  it('desinstalar y la corrida sin ventanas van aparte del resto', () => {
    assert.equal(startupMode(parseLaunch(['--uninstall']), true), 'uninstall');
    assert.equal(startupMode(parseLaunch(['--uninstall', '--hidden']), false), 'uninstall');
    assert.equal(startupMode(parseLaunch(['--setup-headless'], { LP_CINE_VAULT_TEST: '1' }), true), 'headless');
  });
});

describe('las líneas del motor', () => {
  it('arma cada línea completa aunque lleguen en pedazos y descarta lo que no es del contrato', () => {
    const seen = [];
    const reader = createLineReader((message) => seen.push(message));
    reader.push('{"type":"step","id":"download","status":"running","text":"Baj');
    reader.push('ando","percent":40}\nesto no es json\n{"type":"admin"}\n{"type":"otra-cosa"}\n');
    reader.push('{"type":"result","ok":true,"data":{"a":1}}');
    assert.equal(seen.length, 2);
    reader.end();
    assert.deepEqual(seen, [
      { type: 'step', id: 'download', status: 'running', text: 'Bajando', percent: 40 },
      { type: 'admin' },
      { type: 'result', ok: true, data: { a: 1 } },
    ]);
  });

  it('recorta y valida: porcentaje en rango, estados conocidos, error con todos sus campos', () => {
    assert.equal(normalizeMessage({ type: 'step', id: 'x', status: 'raro' }), null);
    assert.equal(normalizeMessage({ type: 'step', id: '../malo', status: 'done' }), null);
    assert.equal(normalizeMessage({ type: 'step', id: 'a', status: 'running', percent: 250 }).percent, 100);
    assert.equal(normalizeMessage({ type: 'step', id: 'a', status: 'running', percent: 'mucho' }).percent, null);
    const error = normalizeMessage({ type: 'result', ok: false, error: { title: 'T', detail: 'd'.repeat(20000) } }).error;
    assert.equal(error.code, 'unknown');
    assert.equal(error.detail.length, 8000);
    assert.equal(error.step, null);
  });
});

describe('usuario y contraseña (las reglas del contrato)', () => {
  it('usuario de 3 a 40 letras, números o . _ - @', () => {
    for (const ok of ['admin', 'ana.perez', 'a_b-c@d', 'abc', 'x'.repeat(40)]) assert.equal(validateUser(ok), null, ok);
    for (const bad of ['', 'ab', 'x'.repeat(41), 'con espacio', 'ñandú', 'a/b', 'a:b']) assert.notEqual(validateUser(bad), null, bad);
  });

  it('contraseña de 8 a 128', () => {
    assert.equal(validatePassword('ocho8888'), null);
    assert.equal(validatePassword('x'.repeat(128)), null);
    assert.notEqual(validatePassword('siete77'), null);
    assert.notEqual(validatePassword('x'.repeat(129)), null);
  });
});

describe('correr el motor', () => {
  const input = { folders: { movies: 'D:\\P', series: 'D:\\S', downloads: 'D:\\D' }, user: 'admin', password: 'clave-de-prueba', telegram: null, tailscale: false, acceptLicenses: true };

  it('con el motor simulado: pasos, aviso admin y un solo resultado', async () => {
    const events = [];
    const run = runEngine({ script: FAKE_ENGINE, command: 'install', input, env: { ...process.env, ...FAST }, onEvent: (message) => events.push(message) });
    const result = await run.promise;
    assert.equal(result.ok, true);
    assert.equal(result.data.jellyfinUser, 'admin');
    const ids = [...new Set(events.filter((e) => e.type === 'step').map((e) => e.id))];
    assert.deepEqual(ids, ['download', 'install', 'connect', 'quality', 'check']);
  });

  it('los escenarios de error llegan como resultado con su paso', async () => {
    const failure = await runEngine({ script: FAKE_ENGINE, command: 'install', input, env: { ...process.env, ...FAST, LP_CINE_VAULT_FAKE: 'admin-denied' } }).promise;
    assert.equal(failure.ok, false);
    assert.equal(failure.error.step, 'install');
    assert.match(failure.error.code, /admin/);
    const events = [];
    await runEngine({ script: FAKE_ENGINE, command: 'install', input, env: { ...process.env, ...FAST, LP_CINE_VAULT_FAKE: 'admin-denied' }, onEvent: (m) => events.push(m) }).promise;
    assert.ok(events.some((e) => e.type === 'admin'));
  });

  it('solo corre comandos de la lista fija', () => {
    assert.throws(() => runEngine({ script: FAKE_ENGINE, command: 'format-c' }), /no permitido/);
    assert.throws(() => runEngine({ script: FAKE_ENGINE, command: '../x' }), /no permitido/);
  });

  it('la contraseña viaja por stdin y nunca en los argumentos ni en el entorno', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const written = [];
    stdin.on('data', (chunk) => written.push(chunk.toString()));
    const calls = [];
    const child = Object.assign(new (require('node:events').EventEmitter)(), { stdin, stdout, stderr: new PassThrough(), kill() {} });
    const run = runEngine({
      script: '/motor/cli.js',
      command: 'install',
      input,
      env: { USERPROFILE: 'C:\\Users\\prueba' },
      spawnImpl: (exe, args, options) => {
        calls.push({ exe, args, options });
        setImmediate(() => {
          stdout.end('{"type":"result","ok":true,"data":{}}\n');
          child.emit('close', 0);
        });
        return child;
      },
    });
    await run.promise;
    assert.deepEqual(calls[0].args, ['/motor/cli.js', 'install']);
    assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(calls[0].options.windowsHide, true);
    assert.ok(!JSON.stringify(calls[0]).includes('clave-de-prueba'));
    assert.equal(JSON.parse(written.join('')).password, 'clave-de-prueba');
  });

  it('si el motor se cae sin contestar, igual hay un resultado de error con detalle', async () => {
    const dead = path.join(dir, 'muerto.cjs');
    writeFileSync(dead, "process.stderr.write('se rompio todo'); process.exit(7);");
    const result = await runEngine({ script: dead, command: 'inspect' }).promise;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'engine-crashed');
    assert.match(result.error.detail, /7/);
    const missing = await runEngine({ script: dead, command: 'inspect', execPath: path.join(dir, 'no-hay-exe') }).promise;
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'engine-missing');
  });

  it('cortar el motor devuelve "cancelled"', async () => {
    const slow = path.join(dir, 'lento.cjs');
    writeFileSync(slow, 'setInterval(() => {}, 1000);');
    const run = runEngine({ script: slow, command: 'inspect' });
    setTimeout(() => run.kill(), 100);
    const result = await run.promise;
    assert.equal(result.error.code, 'cancelled');
  });

  it('el motor va desempaquetado al lado del asar', () => {
    const unpacked = engineScriptPath(path.join('C:', 'Apps', 'LP', 'resources', 'app.asar'));
    assert.ok(unpacked.endsWith(path.join('app.asar.unpacked', 'backend', 'setup', 'cli.js')));
    assert.ok(engineScriptPath(path.join(dir, 'repo')).endsWith(path.join('repo', 'backend', 'setup', 'cli.js')));
  });
});

describe('--setup-headless', () => {
  const answers = { mode: 'install', folders: { movies: 'D:\\P', series: 'D:\\S', downloads: 'D:\\D' }, user: 'admin', password: 'clave-de-prueba', telegram: { token: 'tok-ejemplo' }, tailscale: false };

  it('arma las llamadas en orden', () => {
    assert.deepEqual(headlessPlan(answers).map(([command]) => command), ['inspect', 'check-folders', 'check-telegram', 'install']);
    assert.deepEqual(headlessPlan({ ...answers, telegram: null }).map(([command]) => command), ['inspect', 'check-folders', 'install']);
    assert.deepEqual(headlessPlan({ mode: 'adopt', user: 'admin', password: 'x'.repeat(8) }).map(([command]) => command), ['inspect', 'adopt']);
    const install = headlessPlan(answers).at(-1)[1];
    assert.equal(install.acceptLicenses, true);
    assert.deepEqual(install.telegram, { token: 'tok-ejemplo' });
  });

  it('escribe las líneas del motor y devuelve 0; el archivo nunca lleva la contraseña ni el token', async () => {
    const answersFile = path.join(dir, 'respuestas.json');
    const out = path.join(dir, 'salida.jsonl');
    writeFileSync(answersFile, JSON.stringify(answers));
    const code = await runHeadless({ script: FAKE_ENGINE, env: { ...process.env, ...FAST, LP_CINE_VAULT_ANSWERS: answersFile, LP_CINE_VAULT_OUT: out } });
    assert.equal(code, 0);
    const text = readFileSync(out, 'utf8');
    const lines = text.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.at(-1).type, 'result');
    assert.equal(lines.at(-1).ok, true);
    assert.deepEqual(lines.filter((l) => l.type === 'command').map((l) => l.command), ['inspect', 'check-folders', 'check-telegram', 'install']);
    assert.ok(!text.includes('clave-de-prueba'));
    assert.ok(!text.includes('tok-ejemplo'));
  });

  it('frena y devuelve 1 si algo falla, o si las respuestas no se pueden leer', async () => {
    const answersFile = path.join(dir, 'respuestas.json');
    const out = path.join(dir, 'salida.jsonl');
    writeFileSync(answersFile, JSON.stringify({ ...answers, telegram: { token: 'bad-token' } }));
    const code = await runHeadless({ script: FAKE_ENGINE, env: { ...process.env, ...FAST, LP_CINE_VAULT_ANSWERS: answersFile, LP_CINE_VAULT_OUT: out } });
    assert.equal(code, 1);
    assert.ok(!readFileSync(out, 'utf8').includes('"install"'));
    const none = await runHeadless({ script: FAKE_ENGINE, env: { ...process.env, LP_CINE_VAULT_ANSWERS: path.join(dir, 'no-hay.json'), LP_CINE_VAULT_OUT: path.join(dir, 'o2.jsonl') } });
    assert.equal(none, 1);
  });
});

it('el cableado de main.cjs: el headless solo existe con la variable de pruebas y no toca el candado de instancia', () => {
  const main = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');
  // Desinstalar y headless se resuelven ANTES de pedir el candado de una sola instancia.
  const before = main.indexOf("mode === 'uninstall' || mode === 'headless'");
  const lock = main.indexOf('app.requestSingleInstanceLock()');
  assert.ok(before > 0 && lock > before);
  assert.equal(main.match(/requestSingleInstanceLock/g).length, 1);
});
