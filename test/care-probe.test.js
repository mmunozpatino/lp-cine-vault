// What the care sees of each program, with Windows replaced by a fake: the state of its service (in any language of Windows), its own
// updater at work, and Jellyfin both as a Windows service and as a tray program. Nothing real is asked or touched.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCareProbe, createController } from '../backend/server.js';

const keyFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'lp-probe-')), 'config.xml');
writeFileSync(keyFile, '<Config><ApiKey>clave-de-prueba-inventada</ApiKey></Config>');
const dead = { url: 'http://127.0.0.1:9', port: 9, keyFile };
const config = { services: { radarr: dead, jellyfin: dead, qbittorrent: dead }, httpTimeoutMs: 300, commandTimeoutMs: 300, actionCommandTimeoutMs: 300, serviceRetryMs: 1 };
// The programs' ports are closed here: their fetch fails, so they read as "down".
const withDeadNetwork = async (task) => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  };
  try {
    return await task();
  } finally {
    globalThis.fetch = original;
  }
};
const sc = (label, text) => `\r\nSERVICE_NAME: X\r\n        TYPE               : 10  WIN32_OWN_PROCESS\r\n        ${label}             : ${text}\r\n        WIN32_EXIT_CODE    : 0  (0x0)\r\n`;

test('the state of a service is read in any language of Windows', () =>
  withDeadNetwork(async () => {
    for (const [label, text, wanted] of [['STATE', '4  RUNNING', true], ['ESTADO', '4  RUNNING', true], ['ESTADO', '1  STOPPED', false], ['ESTADO', '2  START_PENDING', 'transition']]) {
      const probe = createCareProbe(config, { run: async (file) => (file === 'sc.exe' ? sc(label, text) : 'INFORMACIÓN: no hay tareas') });
      assert.equal((await probe('jellyfin')).running, wanted, `${label} ${text}`);
    }
  }));

test('a program that is updating itself is left alone', () =>
  withDeadNetwork(async () => {
    const run = async (file) => (file === 'sc.exe' ? sc('STATE', '1  STOPPED') : '"Radarr.Update.exe","123","Services","0","20 K"');
    const look = await createCareProbe(config, { run })('radarr');
    assert.deepEqual([look.state, look.running], ['down', 'transition']);
  }));

test('Jellyfin starts as a service when it is one, and as a tray program when it is not', () =>
  withDeadNetwork(async () => {
    for (const isService of [true, false]) {
      const calls = [];
      const run = async (file, args) => {
        calls.push([file, args[0]].join(' '));
        if (file === 'sc.exe' && !isService) throw Object.assign(new Error('no existe'), { code: 1060 });
        return file === 'sc.exe' && args[0] === 'query' ? sc('ESTADO', '1  STOPPED') : '';
      };
      await createController(config, { run, waitMs: 1, pollMs: 1 })('jellyfin', 'start');
      assert.equal(calls.some((call) => call === 'sc.exe start'), isService);
      assert.equal(calls.some((call) => call.startsWith('explorer.exe')), !isService);
    }
  }));

test('a service that is still closing is waited for, not taken as running', () =>
  withDeadNetwork(async () => {
    let starts = 0;
    let stopping = true;
    const run = async (file, args) => {
      if (args[0] === 'query') return sc('ESTADO', stopping ? '3  STOP_PENDING' : '1  STOPPED');
      starts += 1;
      if (starts < 3) throw Object.assign(new Error('1056'), { code: 1056 });
      stopping = false;
      return '';
    };
    const result = await createController(config, { run, waitMs: 1, pollMs: 1 })('radarr', 'start');
    assert.equal(starts, 3);
    assert.equal(result.code, 'not-responding');
  }));
