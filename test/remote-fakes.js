// Fakes for the tests of "Fuera de casa" on the PC: a WebSocket that does what the test says, timers that fire by hand, a pairing that
// can be changed, an ordering that records what it is asked and a phone that encrypts with WebCrypto (like the app does). Nothing opens
// a socket or touches the real data folder. Every address, id and key here is invented.
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRemote } from '../backend/remote/index.js';

export const RELAY = 'https://ejemplo.workers.dev';
export const silent = { info() {}, warn() {}, error() {} };
export const tempDir = () => mkdtempSync(path.join(os.tmpdir(), 'lp-remote-'));
export const until = async (check, ms = 2000) => {
  const limit = Date.now() + ms;
  while (Date.now() < limit) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
};

/** Timers that never fire alone: `fire()` runs the oldest pending one and reports the wait it had. */
export function manualTimers() {
  const list = [];
  return {
    list,
    setTimer(fn, ms) {
      const timer = { fn, ms, cleared: false, unref() {} };
      list.push(timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) timer.cleared = true;
    },
    pending: () => list.filter((timer) => !timer.cleared && !timer.fired),
    fire(match = () => true) {
      const timer = list.find((candidate) => !candidate.cleared && !candidate.fired && match(candidate));
      if (!timer) throw new Error('no pending timer');
      timer.fired = true;
      timer.fn();
      return timer.ms;
    },
  };
}

/** A WebSocket the test drives: it records what is sent and what is closed; `open()`, `receive()` and `drop()` play the relay's part. */
export function fakeWebSocketClass() {
  const instances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.listeners = {};
      this.closedWith = null;
      instances.push(this);
    }

    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    }

    emit(type, event = {}) {
      for (const fn of this.listeners[type] ?? []) fn(event);
    }

    open() {
      this.readyState = 1;
      this.emit('open');
    }

    receive(value) {
      this.emit('message', { data: typeof value === 'string' ? value : JSON.stringify(value) });
    }

    drop() {
      this.readyState = 3;
      this.emit('error');
      this.emit('close', { code: 1006 });
    }

    send(text) {
      this.sent.push(text);
    }

    get messages() {
      return this.sent.map((text) => {
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      });
    }

    close(code, reason) {
      this.closedWith = { code, reason };
      this.readyState = 3;
      queueMicrotask(() => this.emit('close', { code }));
    }
  }
  FakeWebSocket.instances = instances;
  return FakeWebSocket;
}

/** The pairing of the app, reduced to what the module asks: which ids exist. */
export function fakePairing(ids = []) {
  const set = new Set(ids);
  return { set, isPaired: (id) => set.has(id) };
}

/** An ordering that records each call and answers what the test sets. */
export function fakeOrdering() {
  const calls = [];
  const answers = {
    search: [200, { results: [{ type: 'movie', id: 101, title: 'La Isla Falsa' }], warnings: [] }],
    profiles: [200, { movie: { profiles: [], default: null }, tv: { profiles: [], default: null }, warnings: [] }],
    list: [200, { items: [], errors: { downloads: [], requests: null } }],
    create: [201, { order: { id: 'o0123456789ab' } }],
    cancel: [200, { ok: true }],
  };
  const record = (name, ...args) => {
    calls.push({ name, args });
    return answers[name];
  };
  return {
    calls,
    answers,
    search: { search: async (query) => record('search', query) },
    profiles: { list: async () => record('profiles') },
    orders: {
      list: async (options) => record('list', options),
      create: async (body, context) => record('create', body, context),
      cancel: (id) => record('cancel', id),
    },
  };
}

export const featuresOn = () => ({ enabled: { functions: { order: true }, servers: {} } });

/** A configured and running module with everything fake. Returns the module, its control and the fakes. */
export async function startedRemote({ pairing = fakePairing(['aa11']), ordering = fakeOrdering(), features = featuresOn, config = null, dir = tempDir(), fetchImpl = null, start = true, WebSocketImpl = null } = {}) {
  const sockets = WebSocketImpl ?? fakeWebSocketClass();
  const timers = manualTimers();
  const locks = [];
  const logs = [];
  const log = { info: (line) => logs.push(line), warn: (line) => logs.push(line), error: (line) => logs.push(line) };
  const clock = { now: Date.UTC(2026, 11, 9, 12, 0, 0) };
  const remote = createRemote({
    dataDir: dir,
    ordering,
    features: () => features(),
    isPaired: pairing.isPaired,
    log,
    fetchImpl: fetchImpl ?? (async (url) => ({ status: 200, json: async () => ({ ok: true, v: 1 }), url })),
    WebSocketImpl: sockets,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => clock.now,
    lock: async (file) => void locks.push(file),
  });
  if (config) (await import('node:fs')).writeFileSync(path.join(dir, 'remote.json'), typeof config === 'string' ? config : JSON.stringify(config));
  if (start) await remote.module.start({ log, dataDir: dir });
  return { ...remote, sockets, timers, locks, logs, dir, pairing, ordering, clock };
}

// --- The phone: WebCrypto, with the same AAD of the contract ---

const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const un64 = (text) => new Uint8Array(Buffer.from(text, 'base64url'));

export function phoneCrypto({ houseId, device, key }) {
  const aadOf = (direction, n) => new TextEncoder().encode(`lpcv1|${houseId}|${device}|${direction}|${n}`);
  const imported = crypto.subtle.importKey('raw', un64(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return {
    async seal(n, value, { direction = 'q', house = houseId, dev = device } = {}) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const additionalData = new TextEncoder().encode(`lpcv1|${house}|${dev}|${direction}|${n}`);
      const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, await imported, new TextEncoder().encode(JSON.stringify(value)));
      return { d: device, n, iv: b64(iv), c: b64(new Uint8Array(body)) };
    },
    async open(n, { iv, c }) {
      try {
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: un64(iv), additionalData: aadOf('r', n) }, await imported, un64(c));
        return JSON.parse(new TextDecoder().decode(plain));
      } catch {
        return null;
      }
    },
  };
}
