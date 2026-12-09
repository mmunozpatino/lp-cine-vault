// "Fuera de casa": the connection of this PC to the relay. It only connects OUTWARDS (a WebSocket over TLS); nothing listens.
//   wss://<relay>/h/<houseId>/pc  ->  { t: 'hello', proof: pcKey }  ->  { t: 'ready' }
//   relay -> { t: 'req', id, d, n, iv, c }     PC -> { t: 'res', id, iv, c } | { t: 'res', id, bad: true }
// Reconnects after 1, 2, 5, 10, 30 and 60 s (it stays at 60); a "ping" every 30 s keeps it open and detects a dead line.
// Everything outside comes in through `createConnection`'s options, so the tests run it with a fake WebSocket and fake timers.

export const BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10_000, 30_000, 60_000]);
export const PING_MS = 30_000;
export const PONG_WAIT_MS = 10_000;
const STOP_WAIT_MS = 1500;
const OPEN = 1;

/** The reason shown to the person for what the relay said (never the address). */
export const REJECTIONS = Object.freeze({
  'bad-key': 'El relevo ya tiene otra PC con esta casa (otra clave).',
  full: 'El relevo no admite más casas.',
  error: 'El relevo no pudo registrar esta PC.',
});

export function socketUrl(relayUrl, houseId) {
  return `${relayUrl.replace(/^https:/, 'wss:')}/h/${houseId}/pc`;
}

/**
 * `settings()` -> { relayUrl, houseId, pcKey } at the moment of connecting. `onRequest({ id, d, n, iv, c })` answers with
 * { iv, c } or null (null = "bad"). `onState({ connected, error })` is told each change.
 */
export function createConnection({
  settings,
  onRequest,
  onState = () => {},
  WebSocketImpl = globalThis.WebSocket,
  fetchImpl = (...args) => fetch(...args),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
  backoff = BACKOFF_MS,
}) {
  let socket = null;
  let generation = 0;
  let stopped = true;
  let attempt = 0;
  let retryTimer = null;
  let pingTimer = null;
  let pongTimer = null;
  let connected = false;
  let lastError = null;

  const publish = (nextConnected, error = null) => {
    connected = nextConnected;
    lastError = nextConnected ? null : error ?? lastError;
    onState({ connected, error: lastError });
  };

  function clearTimers() {
    for (const timer of [retryTimer, pingTimer, pongTimer]) if (timer) clearTimer(timer);
    retryTimer = pingTimer = pongTimer = null;
  }

  function schedule(slow = false) {
    if (stopped) return;
    const wait = slow ? backoff.at(-1) : backoff[Math.min(attempt, backoff.length - 1)];
    attempt += 1;
    retryTimer = setTimer(connect, wait);
    retryTimer?.unref?.();
  }

  /** After a failed connection, a plain GET tells if it was because the relay is full (403): the only case worth a better message. */
  async function diagnose(config) {
    try {
      const response = await fetchImpl(`${config.relayUrl}/h/${config.houseId}/pc`, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (response.status === 403 && (await response.json())?.code === 'full') return REJECTIONS.full;
    } catch {
      // No answer: it stays as "no conexión".
    }
    return null;
  }

  function connect() {
    retryTimer = null;
    if (stopped) return;
    const config = settings();
    if (!config?.relayUrl || !config.houseId || !config.pcKey) {
      publish(false, 'Falta configurar el relevo.');
      return;
    }
    const mine = ++generation;
    let ready = false;
    let rejected = false;
    let ws;
    try {
      ws = new WebSocketImpl(socketUrl(config.relayUrl, config.houseId));
    } catch {
      publish(false, 'No se pudo abrir la conexión con el relevo.');
      schedule();
      return;
    }
    socket = ws;

    const alive = () => !stopped && mine === generation;

    ws.addEventListener('open', () => {
      if (!alive()) return;
      ws.send(JSON.stringify({ t: 'hello', proof: config.pcKey }));
    });

    ws.addEventListener('message', (event) => {
      if (!alive() || typeof event.data !== 'string') return;
      if (event.data === 'pong') {
        if (pongTimer) clearTimer(pongTimer);
        pongTimer = null;
        return;
      }
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message?.t === 'ready') {
        ready = true;
        attempt = 0;
        publish(true);
        pingTimer = setTimer(function ping() {
          if (!alive() || ws.readyState !== OPEN) return;
          ws.send('ping');
          pongTimer = setTimer(() => {
            // No pong: the line is dead without saying so. Close it; the close handler reconnects.
            try {
              ws.close(4000, 'sin respuesta');
            } catch {
              // Already closed.
            }
          }, PONG_WAIT_MS);
          pongTimer?.unref?.();
          pingTimer = setTimer(ping, PING_MS);
          pingTimer?.unref?.();
        }, PING_MS);
        pingTimer?.unref?.();
      } else if (message?.t === 'error') {
        rejected = true;
        publish(false, REJECTIONS[message.code] ?? REJECTIONS.error);
      } else if (message?.t === 'req' && typeof message.id === 'string') {
        void answer(ws, message);
      }
    });

    const closed = async () => {
      if (!alive()) return;
      if (pingTimer) clearTimer(pingTimer);
      if (pongTimer) clearTimer(pongTimer);
      pingTimer = pongTimer = null;
      socket = null;
      if (!ready && !rejected) {
        const reason = await diagnose(config);
        if (!alive()) return;
        publish(false, reason ?? 'No hay conexión con el relevo.');
      } else if (!rejected) {
        publish(false, 'Se cortó la conexión con el relevo.');
      }
      schedule(rejected);
    };
    // "error" is always followed by "close" in the standard WebSocket: reconnecting from "close" alone avoids doing it twice.
    ws.addEventListener('close', closed);
    ws.addEventListener('error', () => {});
  }

  async function answer(ws, message) {
    let reply = null;
    try {
      reply = await onRequest({ id: message.id, d: message.d, n: message.n, iv: message.iv, c: message.c });
    } catch {
      reply = null;
    }
    if (stopped || ws.readyState !== OPEN) return;
    try {
      ws.send(JSON.stringify(reply ? { t: 'res', id: message.id, iv: reply.iv, c: reply.c } : { t: 'res', id: message.id, bad: true }));
    } catch {
      // The line fell while answering: the phone gets "pc-offline" from the relay.
    }
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      attempt = 0;
      connect();
    },
    /** Cuts everything and returns fast: it waits at most 1.5 s for the closing handshake, never the 8 s the registry allows. */
    async stop() {
      stopped = true;
      generation += 1;
      clearTimers();
      const ws = socket;
      socket = null;
      lastError = null;
      publish(false, null);
      if (!ws) return;
      await new Promise((resolve) => {
        const timer = setTimer(resolve, STOP_WAIT_MS);
        timer?.unref?.();
        ws.addEventListener('close', () => {
          clearTimer(timer);
          resolve();
        });
        try {
          ws.close(1000, 'apagado');
        } catch {
          clearTimer(timer);
          resolve();
        }
      });
    },
    get connected() {
      return connected;
    },
    get lastError() {
      return lastError;
    },
  };
}
