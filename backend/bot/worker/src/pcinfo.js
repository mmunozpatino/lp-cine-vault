// /info and /tailscale. The PC reports its own addresses; the Worker can never reach it.
// Only private LAN addresses and Tailscale's own range are accepted, never a public address.
import { STALE_AFTER_MS } from './status.js';

const INFO = 'pc_info';
const COMMAND = 'tailscale_command';
export const TAILSCALE_TTL_MS = 5 * 60 * 1000;
// The PC may send its Jellyfin port (an older agent doesn't): anything missing or invalid means 8096.
const DEFAULT_JELLYFIN_PORT = 8096;
const INFO_KEYS = ['localIps', 'tailscaleIp', 'tailscale', 'jellyfinPort'];
const isPort = (value) => Number.isInteger(value) && value >= 1024 && value <= 65535;
export const jellyfinPortOf = (info) => (isPort(info?.jellyfinPort) ? info.jellyfinPort : DEFAULT_JELLYFIN_PORT);
const MAX_LOCAL = 4;

const STATES = {
  connected: '🔒 Tailscale: conectado',
  disconnected: '⏸ Tailscale: desconectado',
  needs_login: '🔑 Tailscale: pide iniciar sesión en la PC',
  missing: '❌ Tailscale: no responde en la PC',
};

const FAILURES = {
  needs_login: '🔑 Tailscale pide iniciar sesión. Hacelo desde el ícono de Tailscale en la PC.',
  missing: '❌ Tailscale no responde en la PC.',
};

const octets = (ip) => {
  const m = typeof ip === 'string' && ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
};

export function isPrivateLan(ip) {
  const o = octets(ip);
  return Boolean(o) && (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168));
}

// 100.64.0.0/10, the range Tailscale hands out.
export function isTailscale(ip) {
  const o = octets(ip);
  return Boolean(o) && o[0] === 100 && o[1] >= 64 && o[1] <= 127;
}

export function parseInfo(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const { localIps, tailscaleIp, tailscale, jellyfinPort } = body;
  const keys = Object.keys(body);
  if (!['localIps', 'tailscaleIp', 'tailscale'].every((k) => keys.includes(k))) return null;
  if (!keys.every((k) => INFO_KEYS.includes(k))) return null;
  if (!Array.isArray(localIps) || localIps.length > MAX_LOCAL || !localIps.every(isPrivateLan)) return null;
  if (!Object.hasOwn(STATES, tailscale)) return null;
  if (tailscaleIp !== null && !isTailscale(tailscaleIp)) return null;
  // An invalid port is dropped, not rejected: /info then falls back to 8096.
  return { localIps: [...localIps], tailscaleIp, tailscale, ...(isPort(jellyfinPort) ? { jellyfinPort } : {}) };
}

async function meta(env, key) {
  return (await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first())?.value ?? null;
}

async function storedInfo(env) {
  const raw = await meta(env, INFO);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const isFresh = (stored, now = Date.now()) => Boolean(stored) && now - Date.parse(stored.receivedAt) <= STALE_AFTER_MS;

export function createPcInfo({ telegram, setMeta, json }) {
  const save = (env, info) => setMeta(env, INFO, JSON.stringify({ ...info, receivedAt: new Date().toISOString() }));

  async function info(env, chatId) {
    const stored = await storedInfo(env);
    if (!stored) {
      await telegram(env, 'sendMessage', { chat_id: chatId, text: '🔴 Todavía no tengo datos de la PC. ¿Está prendida?' });
      return;
    }
    const lines = [];
    if (!isFresh(stored)) lines.push('🔴 La PC parece apagada. Esto es lo último que mandó:', '');
    lines.push(stored.localIps.length ? `🏠 IP local: ${stored.localIps.join(', ')}` : '🏠 IP local: sin red local');
    const connected = stored.tailscale === 'connected' && stored.tailscaleIp;
    lines.push(connected ? `${STATES.connected}, ${stored.tailscaleIp}` : STATES[stored.tailscale]);
    lines.push('');
    const port = jellyfinPortOf(stored);
    if (stored.localIps.length) lines.push(`Jellyfin en casa: http://${stored.localIps[0]}:${port}`);
    if (connected) lines.push(`Jellyfin con Tailscale: http://${stored.tailscaleIp}:${port}`);
    await telegram(env, 'sendMessage', { chat_id: chatId, text: lines.join('\n').trim(), link_preview_options: { is_disabled: true } });
  }

  async function menu(env, chatId) {
    const say = (text, extra = {}) => telegram(env, 'sendMessage', { chat_id: chatId, text, ...extra });
    const stored = await storedInfo(env);
    if (!isFresh(stored)) {
      await say('🔴 La PC parece apagada: ahora no puedo cambiar Tailscale.');
      return;
    }
    if (stored.tailscale === 'connected') {
      await say(`${STATES.connected}${stored.tailscaleIp ? `, ${stored.tailscaleIp}` : ''}.`, {
        reply_markup: { inline_keyboard: [[{ text: '⏸ Desconectar', callback_data: 'ts:down' }]] },
      });
    } else if (stored.tailscale === 'disconnected') {
      await say(`${STATES.disconnected}.`, { reply_markup: { inline_keyboard: [[{ text: '▶️ Conectar', callback_data: 'ts:up' }]] } });
    } else {
      await say(`${STATES[stored.tailscale]}. Desde acá no lo puedo arreglar.`);
    }
  }

  const isCallback = (data) => /^ts:/.test(String(data ?? ''));

  async function handleCallback(env, query) {
    const chatId = query.message.chat.id;
    const answer = (text) => telegram(env, 'answerCallbackQuery', { callback_query_id: query.id, ...(text ? { text } : {}) });
    const say = (text, extra = {}) => telegram(env, 'sendMessage', { chat_id: chatId, text, ...extra });
    await telegram(env, 'editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: query.message.message_id,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => {});

    if (query.data === 'ts:no') return answer('No cambié nada');
    const match = query.data.match(/^ts:(up|down)(:yes)?$/);
    if (!match || (match[2] && match[1] !== 'down')) return answer('Pedido inválido');
    const [, action, confirmed] = match;

    if (!isFresh(await storedInfo(env))) {
      await answer('La PC parece apagada');
      await say('🔴 La PC parece apagada: no anoté el cambio.');
      return;
    }
    if (action === 'down' && !confirmed) {
      await answer();
      await say(
        '⚠️ Si desconectás Tailscale, desde fuera de casa no vas a poder entrar a Jellyfin ni a Radarr hasta que lo vuelvas a conectar. El bot sigue funcionando, así que lo podés reconectar con /tailscale.\n¿Lo desconecto?',
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: '⏸ Sí, desconectar', callback_data: 'ts:down:yes' }],
              [{ text: 'No', callback_data: 'ts:no' }],
            ],
          },
        },
      );
      return;
    }
    // A newer choice replaces one the PC hasn't run yet.
    await setMeta(env, COMMAND, JSON.stringify({ id: crypto.randomUUID(), action, chatId, at: new Date().toISOString() }));
    await answer('Anotado');
    await say(action === 'up' ? '⏳ Conectando Tailscale. Te aviso cuando termine.' : '⏳ Desconectando Tailscale. Te aviso cuando termine.');
  }

  async function pendingCommand(env) {
    const raw = await meta(env, COMMAND);
    if (!raw) return null;
    let command = null;
    try {
      command = JSON.parse(raw);
    } catch {
      command = null;
    }
    // A change must not happen hours later, when the PC comes back.
    if (!command || Date.now() - Date.parse(command.at) > TAILSCALE_TTL_MS) {
      await env.DB.prepare('DELETE FROM meta WHERE key = ?').bind(COMMAND).run();
      return null;
    }
    return command;
  }

  function resultText(command, body, info) {
    if (body.ok) {
      if (command.action === 'down') return '⏸ Tailscale desconectado. Para volver a conectarlo usá /tailscale.';
      return info?.tailscaleIp ? `🔒 Tailscale conectado: ${info.tailscaleIp}` : '🔒 Tailscale conectado.';
    }
    const reason = typeof body.reason === 'string' && Object.hasOwn(FAILURES, body.reason) ? FAILURES[body.reason] : null;
    return reason ?? `❌ No pude ${command.action === 'up' ? 'conectar' : 'desconectar'} Tailscale. Revisá la PC.`;
  }

  // Returns a Response for /api/info and /api/tailscale*, and null for anything else. Auth is the caller's.
  async function handleApi(request, env, url) {
    const path = url.pathname;
    if (request.method === 'PUT' && path === '/api/info') {
      const parsed = parseInfo(await request.json().catch(() => null));
      if (!parsed) return json({ error: 'bad body' }, 400);
      await save(env, parsed);
      return json({ ok: true });
    }
    if (request.method === 'GET' && path === '/api/tailscale') {
      const command = await pendingCommand(env);
      return json({ command: command ? { id: command.id, action: command.action } : null });
    }
    if (request.method === 'POST' && path === '/api/tailscale/result') {
      const body = await request.json().catch(() => null);
      if (typeof body?.id !== 'string' || typeof body?.ok !== 'boolean') return json({ error: 'bad body' }, 400);
      const info = body.info === undefined ? null : parseInfo(body.info);
      if (body.info !== undefined && !info) return json({ error: 'bad body' }, 400);
      if (info) await save(env, info);
      const command = await pendingCommand(env);
      // An answer about a command that was replaced: the PC runs the new one next.
      if (!command || command.id !== body.id) return json({ ok: true, duplicate: true });
      await env.DB.prepare('DELETE FROM meta WHERE key = ?').bind(COMMAND).run();
      await telegram(env, 'sendMessage', { chat_id: command.chatId, text: resultText(command, body, info) });
      return json({ ok: true });
    }
    return null;
  }

  return { info, menu, isCallback, handleCallback, handleApi };
}
