// A simulated Cloudflare for the relay tests: Durable Object namespaces, per-object storage, hibernatable WebSockets and a PC and
// a phone that talk to the Worker's own `route`. Nothing here opens a socket or touches the network. Ids and addresses are invented.
import { Registry } from '../src/registry.js';
import { Relay } from '../src/relay.js';
import { route } from '../src/index.js';

export const HOUSE = 'AAAAAAAAAAAAAAAAAAAAAA';
export const HOUSE_B = 'BBBBBBBBBBBBBBBBBBBBBB';
export const HOUSE_C = 'CCCCCCCCCCCCCCCCCCCCCC';
export const DEVICE = 'DDDDDDDDDDDDDDDDDDDDDD';
export const KEY_A = 'a'.repeat(43);
export const KEY_B = 'b'.repeat(43);
export const IV = 'iiiiiiiiiiiiiiii';
export const CIPHER = 'c'.repeat(40);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const tick = () => wait(5);

/** The server end of a WebSocket as the Durable Object sees it. */
class ServerSocket {
  constructor() {
    this.attachment = null;
    this.closed = null;
    this.client = null;
  }

  serializeAttachment(value) {
    this.attachment = JSON.parse(JSON.stringify(value));
  }

  deserializeAttachment() {
    return this.attachment;
  }

  send(text) {
    if (this.closed) throw new Error('closed');
    this.client.inbox.push(text);
    this.client.listener?.(text);
  }

  close(code, reason) {
    if (this.closed) throw new Error('already closed');
    this.closed = { code, reason };
    this.client.closeListener?.();
  }
}

/** The end the PC holds. */
class ClientSocket {
  constructor(server, owner) {
    this.server = server;
    this.owner = owner;
    this.inbox = [];
  }

  /** Sends a text to the Relay. "ping" is answered by the runtime itself, as with setWebSocketAutoResponse. */
  async send(text) {
    if (text === 'ping') {
      this.inbox.push('pong');
      return;
    }
    await this.owner.webSocketMessage(this.server, text);
  }

  async close(code = 1000) {
    await this.owner.webSocketClose(this.server, code, '', true);
  }

  get messages() {
    return this.inbox.map((text) => {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    });
  }

  get closed() {
    return this.server.closed;
  }
}

class FakeState {
  constructor() {
    this.data = new Map();
    this.sockets = [];
    this.autoResponse = null;
    this.storage = {
      get: async (key) => this.data.get(key),
      put: async (key, value) => void this.data.set(key, value),
      list: async ({ prefix = '', limit = Infinity } = {}) => new Map([...this.data].filter(([key]) => key.startsWith(prefix)).slice(0, limit)),
    };
  }

  acceptWebSocket(ws, tags = []) {
    this.sockets.push({ ws, tags });
  }

  getWebSockets(tag) {
    return this.sockets.filter((entry) => !entry.ws.closed && (tag === undefined || entry.tags.includes(tag))).map((entry) => entry.ws);
  }

  setWebSocketAutoResponse(pair) {
    this.autoResponse = pair;
  }
}

class FakeNamespace {
  constructor(factory) {
    this.factory = factory;
    this.objects = new Map();
  }

  idFromName(name) {
    return name;
  }

  object(id) {
    if (!this.objects.has(id)) this.objects.set(id, this.factory(id));
    return this.objects.get(id);
  }

  get(id) {
    return { fetch: (input, init) => this.object(id).instance.fetch(input instanceof Request ? input : new Request(input, init)) };
  }
}

/**
 * The environment of the Worker: RELAY, REGISTRY and the MAX_HOUSES variable. `timeoutMs` is the wait for a PC's answer (25 s for
 * real); `clock` replaces the time of the rate limit.
 */
export function makeEnv({ maxHouses = '5', timeoutMs = 80, clock = () => Date.now() } = {}) {
  const env = { MAX_HOUSES: maxHouses };
  env.REGISTRY = new FakeNamespace(() => ({ instance: new Registry(new FakeState(), env) }));
  env.RELAY = new FakeNamespace(() => {
    const state = new FakeState();
    const holder = { instance: null, state };
    const platform = {
      pair() {
        const server = new ServerSocket();
        const client = new ClientSocket(server, holder.instance);
        server.client = client;
        return [client, server];
      },
      upgrade: (client) => ({ status: 101, webSocket: client }),
      autoResponse: () => ({ request: 'ping', response: 'pong' }),
    };
    holder.instance = new Relay(state, env, { platform, timeoutMs, now: clock });
    return holder;
  });
  return env;
}

/** A PC that connects to the Worker (route) and says hello with its key. */
export async function connectPc(env, { houseId = HOUSE, key = KEY_A, hello = true } = {}) {
  const response = await route(new Request(`https://relay.example/h/${houseId}/pc`, { headers: { upgrade: 'websocket' } }), env);
  if (response.status !== 101) return { response, socket: null };
  const socket = response.webSocket;
  if (hello) await socket.send(JSON.stringify({ t: 'hello', proof: key }));
  return { response, socket };
}

/** A phone: POST to the Worker. Returns { status, body, headers }. */
export async function phone(env, { houseId = HOUSE, envelope, raw, ip = '203.0.113.7', method = 'POST', headers = {} } = {}) {
  const payload = raw ?? JSON.stringify(envelope ?? { d: DEVICE, n: 1, iv: IV, c: CIPHER });
  const response = await route(new Request(`https://relay.example/h/${houseId}/r`, { method, headers: { 'cf-connecting-ip': ip, ...headers }, ...(method === 'POST' ? { body: payload } : {}) }), env);
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

export { route };
