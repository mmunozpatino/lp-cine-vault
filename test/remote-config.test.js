// "Fuera de casa": la dirección del relevo y remote.json (roto, protegido, escrito entero).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { cleanConfig, lockToUser, readRemoteConfig, validateRelayUrl, writeRemoteConfig } from '../backend/remote/config.js';
import { newId, newKey } from '../backend/remote/crypto.js';
import { startedRemote, tempDir } from './remote-fakes.js';

describe('dirección del relevo', () => {
  it('acepta https con workers.dev o un dominio propio, y la deja normalizada', () => {
    assert.deepEqual(validateRelayUrl('https://ejemplo.workers.dev'), { ok: true, url: 'https://ejemplo.workers.dev' });
    assert.deepEqual(validateRelayUrl('  https://lp-cine-vault-2-remoto.ejemplo.workers.dev/ '), { ok: true, url: 'https://lp-cine-vault-2-remoto.ejemplo.workers.dev' });
    assert.deepEqual(validateRelayUrl('HTTPS://Relevo.Ejemplo.INVALID'), { ok: true, url: 'https://relevo.ejemplo.invalid' });
  });

  it('rechaza http, IP, puerto, ruta y otro esquema', () => {
    for (const bad of [
      'http://ejemplo.workers.dev',
      'https://192.168.1.10',
      'https://127.0.0.1',
      'https://10.0.0.1/',
      'https://0x7f.1',
      'https://2130706433',
      'https://[::1]',
      'https://[2001:db8::1]',
      'https://ejemplo.workers.dev:8443',
      'https://ejemplo.workers.dev:443',
      'https://ejemplo.workers.dev/ruta',
      'https://ejemplo.workers.dev//',
      'https://ejemplo.workers.dev/?x=1',
      'https://ejemplo.workers.dev/#x',
      'https://usuario@ejemplo.workers.dev',
      'https://usuario:clave@ejemplo.workers.dev',
      'wss://ejemplo.workers.dev',
      'ws://ejemplo.workers.dev',
      'ftp://ejemplo.workers.dev',
      'file:///C:/x',
      'javascript:alert(1)',
      '//ejemplo.workers.dev',
      'ejemplo.workers.dev',
      'https://localhost',
      'https://relevo.localhost',
      'https://intranet',
      'https://ejemplo..workers.dev',
      'https://-ejemplo.workers.dev',
      'https://ejemplo.workers.dev\\@otro.invalid',
      'https://ejemplo.workers.dev otro',
      '',
      null,
      42,
      {},
      'https://' + 'a'.repeat(300) + '.dev',
    ]) assert.equal(validateRelayUrl(bad).ok, false, String(bad));
  });
});

describe('remote.json', () => {
  it('sin archivo: apagado y sin error', () => {
    const { config, broken } = readRemoteConfig(path.join(tempDir(), 'remote.json'));
    assert.equal(broken, false);
    assert.equal(config.enabled, false);
    assert.deepEqual(config.devices, []);
  });

  it('un archivo roto queda como apagado y marcado como roto', () => {
    const dir = tempDir();
    for (const text of ['{no es json', '', '[]', 'null', '"texto"', '\u0000\u0001']) {
      writeFileSync(path.join(dir, 'remote.json'), text);
      const { config, broken } = readRemoteConfig(path.join(dir, 'remote.json'));
      assert.equal(broken, true, JSON.stringify(text));
      assert.equal(config.enabled, false);
    }
  });

  it('prendido sin lo necesario no cuenta como prendido, y un dispositivo dañado se descarta sin tirar al resto', () => {
    const good = { id: newId(), pairedDeviceId: 'aa11', name: 'Celular de prueba', key: newKey(), createdAt: '2026-12-09T10:00:00.000Z', lastSeenAt: null, counter: 3 };
    const config = cleanConfig({
      enabled: true,
      relayUrl: 'http://malo.workers.dev',
      houseId: newId(),
      pcKey: newKey(),
      devices: [good, { ...good, id: 'corto' }, { ...good, id: newId(), key: 'x' }, { ...good, id: newId(), pairedDeviceId: 'XYZ!' }, { ...good }, null, 5],
    });
    assert.equal(config.enabled, false, 'con una dirección inválida no se prende');
    assert.equal(config.relayUrl, '');
    assert.equal(config.devices.length, 1);
    assert.equal(config.devices[0].counter, 3);
    assert.equal(cleanConfig({ devices: [{ ...good, counter: -4 }] }).devices[0].counter, 0);
  });

  it('se escribe entero, por un archivo temporal que se protege antes de renombrar', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'remote.json');
    const locked = [];
    await writeRemoteConfig(file, { enabled: false, devices: [] }, { lock: async (target) => void locked.push({ target, existed: existsSync(target) }) });
    assert.deepEqual(locked, [{ target: `${file}.tmp`, existed: true }], 'se protege el temporal, ya escrito, antes de renombrarlo');
    assert.equal(existsSync(`${file}.tmp`), false);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { enabled: false, devices: [] });
  });

  it('si la escritura falla, queda el archivo anterior', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'remote.json');
    writeFileSync(file, '{"enabled":false}');
    await assert.rejects(writeRemoteConfig(file, { enabled: true }, { lock: async () => {}, rename: () => { throw new Error('disco lleno'); } }));
    assert.equal(readFileSync(file, 'utf8'), '{"enabled":false}');
  });

  it('el módulo guarda con protección (como programs.json) y sin dejar temporales', async () => {
    const world = await startedRemote({ start: false });
    await world.control.setup({ relayUrl: 'https://ejemplo.workers.dev' });
    assert.deepEqual(world.locks, [path.join(world.dir, 'remote.json.tmp')]);
    assert.deepEqual(readdirSync(world.dir), ['remote.json']);
  });
});

describe('protección con icacls', () => {
  it('en Windows da permiso solo al usuario actual y corta la herencia', async () => {
    const calls = [];
    const run = async (program, args) => {
      calls.push([program, ...args]);
      return program === 'whoami.exe' ? '"pc-ejemplo\\usuario","S-1-5-21-111-222-333-1001"\r\n' : '';
    };
    await lockToUser('C:\\datos\\remote.json.tmp', { platform: 'win32', run });
    const icacls = calls.find((call) => call[0] === 'icacls.exe');
    assert.deepEqual(icacls, ['icacls.exe', 'C:\\datos\\remote.json.tmp', '/inheritance:r', '/grant:r', '*S-1-5-21-111-222-333-1001:F']);
  });

  it('si no se puede, sigue sin romper nada', async () => {
    await lockToUser('x', { platform: 'win32', run: async () => { throw new Error('no'); } });
  });
});
