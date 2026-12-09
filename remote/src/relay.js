// Relay: one Durable Object per house. The PC of the house keeps a WebSocket open to it (it only connects outwards); a phone sends
// an encrypted envelope by HTTPS and the Relay hands it to the PC and waits for its answer. Everything that travels is encrypted end to
// end: this code only sees the house id, the device id, a counter and bytes it cannot read. It never stores or logs a body.
//
// Uses the Hibernation WebSocket API (acceptWebSocket, auto response for ping/pong), so an idle house costs nothing. What must
// survive hibernation lives in the WebSocket attachment ({ houseId, sid, auth }) or in storage ({ pcHash }); what is only for the
// requests in flight (pending, rate limit) lives in memory, because a request in flight keeps the object awake.
import {
  MAX_PENDING,
  MAX_SOCKET_MESSAGE,
  PROOF,
  PROTOCOL_VERSION,
  RATE_LIMIT,
  REQUEST_TIMEOUT_MS,
  json,
  parseEnvelope,
  randomId,
  readCapped,
  sameText,
  sha256Url,
} from './common.js';

/** What the Workers runtime provides; tests pass fakes (Node has no WebSocketPair and its Response refuses status 101). */
export const runtimePlatform = {
  pair() {
    const pair = new WebSocketPair();
    return [pair[0], pair[1]];
  },
  upgrade: (client) => new Response(null, { status: 101, webSocket: client }),
  autoResponse: () => new WebSocketRequestResponsePair('ping', 'pong'),
};

const hash = (value) => sha256Url(value);

export class Relay {
  constructor(ctx, env, deps = {}) {
    this.ctx = ctx;
    this.env = env;
    this.platform = deps.platform ?? runtimePlatform;
    this.timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.now = deps.now ?? (() => Date.now());
    this.pending = new Map();
    this.nextId = 1;
    this.hits = new Map();
    // The PC sends the text "ping" every 30 s: the runtime answers "pong" without waking this object up.
    ctx.setWebSocketAutoResponse(this.platform.autoResponse());
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    const houseId = request.headers.get('x-lpcv-house') ?? '';
    if (pathname === '/pc') return this.#connect(request, houseId);
    if (pathname === '/r' && request.method === 'POST') return this.#fromPhone(request);
    return json(404, { code: 'not-found' });
  }

  // --- The PC ---

  async #connect(request, houseId) {
    // A house that does not exist yet needs room in the registry. Nothing is written here: the house enters with its first valid hello.
    if ((await this.ctx.storage.get('pcHash')) === undefined && (await this.#registry('check', houseId)) !== 'ok') {
      return json(403, { code: 'full', error: 'El relevo no admite más casas.' });
    }
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return json(426, { code: 'upgrade-required' });
    // A connection that never said hello is a leftover: only the newest one counts.
    for (const old of this.ctx.getWebSockets('pc')) if (!this.#attachment(old).auth) this.#close(old, 1000, 'reemplazada');
    const [client, server] = this.platform.pair();
    this.ctx.acceptWebSocket(server, ['pc']);
    server.serializeAttachment({ houseId, sid: randomId(), auth: false });
    return this.platform.upgrade(client);
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_SOCKET_MESSAGE) return;
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }
    const attachment = this.#attachment(ws);
    if (!attachment.auth) {
      if (data?.t === 'hello') await this.#hello(ws, attachment, data);
      return;
    }
    if (data?.t === 'res') this.#answer(attachment.sid, data);
  }

  async #hello(ws, attachment, data) {
    const { proof } = data;
    if (typeof proof !== 'string' || !PROOF.test(proof)) return this.#reject(ws, 'bad-key');
    const proofHash = await hash(proof);
    const stored = await this.ctx.storage.get('pcHash');
    if (stored !== undefined) {
      // Trust on first use: the key the house started with is the only one that gets in from then on.
      if (!sameText(stored, proofHash)) return this.#reject(ws, 'bad-key');
    } else {
      const answer = await this.#registry('register', attachment.houseId);
      if (answer !== 'ok') return this.#reject(ws, answer === 'full' ? 'full' : 'error');
      // Two first hellos at the same time: whoever saves first wins, the other one is checked against it.
      const winner = await this.ctx.storage.get('pcHash');
      if (winner !== undefined && !sameText(winner, proofHash)) return this.#reject(ws, 'bad-key');
      if (winner === undefined) await this.ctx.storage.put('pcHash', proofHash);
    }
    // One PC per house: a valid new connection closes the previous one (and what it was still answering).
    for (const other of this.ctx.getWebSockets('pc')) {
      if (other === ws) continue;
      const otherAttachment = this.#attachment(other);
      if (!otherAttachment.auth) continue;
      this.#failPending(otherAttachment.sid, 503, { code: 'pc-offline' });
      this.#close(other, 1000, 'reemplazada');
    }
    ws.serializeAttachment({ ...attachment, auth: true });
    ws.send(JSON.stringify({ t: 'ready', v: PROTOCOL_VERSION }));
  }

  #reject(ws, code) {
    try {
      ws.send(JSON.stringify({ t: 'error', code }));
    } catch {
      // Already closed.
    }
    this.#close(ws, 1008, 'rechazada');
  }

  #close(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  async webSocketClose(ws, code) {
    this.#failPending(this.#attachment(ws).sid, 503, { code: 'pc-offline' });
    // Answer the close frame (1005, 1006 and similar cannot be sent back).
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) this.#close(ws, code, '');
    else this.#close(ws, undefined, undefined);
  }

  async webSocketError(ws) {
    this.#failPending(this.#attachment(ws).sid, 503, { code: 'pc-offline' });
    this.#close(ws, 1011, 'error');
  }

  #attachment(ws) {
    try {
      const value = ws.deserializeAttachment();
      return value && typeof value === 'object' ? value : {};
    } catch {
      return {};
    }
  }

  /** The connected PC (the one that said hello), or null. */
  #pc() {
    return this.ctx.getWebSockets('pc').find((ws) => this.#attachment(ws).auth) ?? null;
  }

  async #registry(action, houseId) {
    try {
      const stub = this.env.REGISTRY.get(this.env.REGISTRY.idFromName('registry'));
      const response = await stub.fetch(`https://registry.invalid/${action}`, { method: 'POST', body: JSON.stringify({ houseId }) });
      if (response.status === 200) return 'ok';
      return response.status === 403 ? 'full' : 'error';
    } catch {
      return 'error';
    }
  }

  // --- The phone ---

  #allowed(ip) {
    const now = this.now();
    if (this.hits.size > 500) for (const [key, entry] of this.hits) if (now - entry.start >= RATE_LIMIT.windowMs) this.hits.delete(key);
    const entry = this.hits.get(ip);
    if (!entry || now - entry.start >= RATE_LIMIT.windowMs) {
      this.hits.set(ip, { start: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= RATE_LIMIT.perMinute;
  }

  async #fromPhone(request) {
    if (!this.#allowed(request.headers.get('x-lpcv-ip') ?? 'unknown')) return json(429, { code: 'rate-limit' }, { 'retry-after': '30' });
    const text = await readCapped(request);
    if (text === null) return json(413, { code: 'too-big' });
    const envelope = parseEnvelope(text);
    if (!envelope) return json(400, { code: 'bad' });
    const pc = this.#pc();
    if (!pc) return json(503, { code: 'pc-offline' });
    if (this.pending.size >= MAX_PENDING) return json(429, { code: 'busy' });

    const id = String(this.nextId++);
    const waiting = new Promise((resolve) => {
      const timer = setTimeout(() => this.#settle(id, 504, { code: 'timeout' }), this.timeoutMs);
      this.pending.set(id, { sid: this.#attachment(pc).sid, resolve, timer });
    });
    try {
      pc.send(JSON.stringify({ t: 'req', id, ...envelope }));
    } catch {
      this.#settle(id, 503, { code: 'pc-offline' });
    }
    return waiting;
  }

  #settle(id, status, body) {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(json(status, body));
  }

  #failPending(sid, status, body) {
    if (!sid) return;
    for (const [id, entry] of [...this.pending]) if (entry.sid === sid) this.#settle(id, status, body);
  }

  /** What the PC answers: encrypted ({ iv, c }) or "I could not read it" ({ bad: true }). Nothing else comes out of here. */
  #answer(sid, data) {
    const entry = this.pending.get(String(data.id));
    if (!entry || entry.sid !== sid) return;
    if (data.bad === true) return this.#settle(String(data.id), 400, { code: 'bad' });
    if (typeof data.iv === 'string' && /^[A-Za-z0-9_-]{16}$/.test(data.iv) && typeof data.c === 'string' && /^[A-Za-z0-9_-]{22,}$/.test(data.c)) {
      return this.#settle(String(data.id), 200, { iv: data.iv, c: data.c });
    }
    return this.#settle(String(data.id), 502, { code: 'bad' });
  }
}
