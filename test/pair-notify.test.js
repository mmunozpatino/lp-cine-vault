// El aviso de Windows de un pedido de vinculación (electron/pair-notify.cjs), con la ventana, el servicio y los temporizadores de mentira.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { createPairNotifier, notificationText } = require('../electron/pair-notify.cjs');

const id = (n) => String(n).padStart(32, 'a');
const pending = (...ids) => ids.map((n) => ({ id: id(n), name: `Celu ${n}`, code: '123456' }));

function notifier({ shown = false } = {}) {
  const state = { list: [], shown, told: [], fail: false, ticks: 0 };
  const instance = createPairNotifier({
    fetchRequests: async () => {
      state.ticks += 1;
      if (state.fail) throw new Error('sin servicio');
      return state.list;
    },
    isWindowShown: () => state.shown,
    show: (request) => state.told.push(request),
    schedule: () => ({ unref() {} }),
    unschedule: () => {},
  });
  return { state, instance };
}

describe('aviso de Windows de un pedido de vinculación', () => {
  it('con la ventana oculta avisa una sola vez por pedido', async () => {
    const { state, instance } = notifier();
    state.list = pending(1);
    await instance.tick();
    await instance.tick();
    assert.deepEqual(state.told, [{ id: id(1), name: 'Celu 1' }]);
    state.list = pending(1, 2);
    await instance.tick();
    assert.deepEqual(state.told.map((item) => item.name), ['Celu 1', 'Celu 2']);
  });

  it('con la ventana a la vista no consulta ni avisa: el diálogo lo muestra la interfaz', async () => {
    const { state, instance } = notifier({ shown: true });
    state.list = pending(1);
    await instance.tick();
    assert.equal(state.ticks, 0);
    assert.deepEqual(state.told, []);
    state.shown = false;
    await instance.tick();
    assert.equal(state.told.length, 1);
  });

  it('sin servicio o con datos raros no avisa nada ni se rompe', async () => {
    const { state, instance } = notifier();
    state.fail = true;
    await instance.tick();
    state.fail = false;
    state.list = [null, {}, { id: 'corto', name: 'x' }, { id: id(3), name: 5 }, 'texto'];
    await instance.tick();
    assert.deepEqual(state.told, [{ id: id(3), name: 'Celular' }]);
    state.list = 'no es una lista';
    await instance.tick();
  });

  it('el aviso nunca lleva el código y el nombre sale entre comillas', () => {
    const text = notificationText({ id: id(1), name: 'Tablet del living' });
    assert.match(text.body, /«Tablet del living»/);
    assert.doesNotMatch(`${text.title} ${text.body}`, /\d{3}/);
  });

  it('el proceso principal no abre la ventana por su cuenta: solo al tocar el aviso', () => {
    const main = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');
    const show = /show: \(request\) => \{[\s\S]*?\n  \},\n\}\);/.exec(main.replace(/\r\n/g, '\n'))?.[0] ?? '';
    assert.match(show, /notification\.on\('click', openPairRequestsFromNotice\)/);
    assert.doesNotMatch(show, /showMainWindow|mainWindow\.show/);
  });
});
