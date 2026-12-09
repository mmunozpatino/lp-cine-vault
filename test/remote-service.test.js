// "Fuera de casa" enchufado en el servicio: el módulo `remote` (no crítico), apagado por defecto, y lo que createAuth le da.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createAuth } from '../backend/server.js';
import { createModules } from '../backend/service.js';
import { createModuleRegistry } from '../backend/service-modules.js';
import { silent, startedRemote, tempDir } from './remote-fakes.js';

describe('módulo remote en el servicio', () => {
  it('se enchufa después de orders, no es crítico y sin él nada cambia', async () => {
    const world = await startedRemote({ start: false });
    const base = { createServer: () => ({}), host: '127.0.0.1', port: 0, bot: { module: { name: 'bot' } } };
    const modules = createModules({ ...base, orders: { module: { name: 'orders' } }, care: { module: { name: 'care' } }, remote: world });
    assert.deepEqual(modules.map((module) => module.name), ['http', 'bot', 'orders', 'care', 'remote']);
    assert.equal(modules.at(-1).critical, false);
    assert.equal(createModules(base).length, 2);
  });

  it('arranca y frena con el registro de módulos sin conectarse a nada si no está configurado', async () => {
    const world = await startedRemote({ start: false });
    const registry = createModuleRegistry({ log: silent, context: { log: silent, dataDir: world.dir } });
    registry.add(world.module);
    await registry.startAll();
    assert.equal(registry.status()[0].state, 'running');
    assert.equal(world.sockets.instances.length, 0);
    await registry.stopAll();
    assert.equal(registry.status()[0].state, 'stopped');
  });

  it('un módulo con el archivo roto arranca igual (no tira al servicio)', async () => {
    const world = await startedRemote({ start: false, config: '{roto' });
    const registry = createModuleRegistry({ log: silent, context: { log: silent, dataDir: world.dir } });
    registry.add(world.module);
    await registry.startAll();
    assert.equal(registry.status()[0].state, 'running');
  });
});

describe('createAuth para Fuera de casa', () => {
  it('hasDevice y deviceOf reconocen al celular emparejado y a su sesión, y dejan de hacerlo al quitarlo', async () => {
    const { createHmac, randomBytes } = await import('node:crypto');
    const auth = createAuth({ file: path.join(tempDir(), 'auth.json') });
    auth.setPassword({ user: 'm', password: 'una-clave-larga' });
    const key = auth.newPairing().code.replaceAll('-', '');
    const clientNonce = randomBytes(16).toString('hex');
    const [, start] = auth.pairStart({ clientNonce });
    const proof = createHmac('sha256', key).update(`device|${clientNonce}|${start.serverNonce}`).digest('hex');
    const [, paired] = auth.pairFinish({ clientNonce, serverNonce: start.serverNonce, proof, name: 'Celu de prueba' });
    const [, session] = auth.login({ deviceId: paired.deviceId, user: 'm', password: 'una-clave-larga' });
    assert.equal(auth.hasDevice(paired.deviceId), true);
    assert.equal(auth.hasDevice('inventado'), false);
    assert.equal(auth.hasDevice(undefined), false);
    assert.deepEqual(auth.deviceOf(session.token), { id: paired.deviceId, name: 'Celu de prueba' });
    assert.equal(auth.deviceOf('otro'), null);
    assert.equal(auth.deviceOf(undefined), null);
    auth.removeDevice(paired.deviceId);
    assert.equal(auth.hasDevice(paired.deviceId), false);
    assert.equal(auth.deviceOf(session.token), null);
  });
});
