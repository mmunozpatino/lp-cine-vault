// /pause and /resume. The Worker only records what the user wants; the home agent applies it,
// and keeps applying it, so torrents added during a pause get stopped as well.
import { STALE_AFTER_MS } from './status.js';

const WANT = 'downloads_paused';
const CHAT = 'downloads_ack_chat';

const FAILURES = {
  no_key: '🔑 No pude cambiar las descargas: falta cargar la clave de qBittorrent en la PC. Ejecutá scripts/set-qbit-key.ps1.',
  down: '❌ No pude cambiar las descargas: qBittorrent no responde. Mirá /status.',
};

async function metaValue(env, key) {
  return (await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first())?.value ?? null;
}

export const downloadsPaused = async (env) => (await metaValue(env, WANT)) === '1';

export function createDownloads({ telegram, setMeta, json }) {
  async function request(env, chatId, paused) {
    const say = (text) => telegram(env, 'sendMessage', { chat_id: chatId, text });
    const row = await env.DB.prepare('SELECT received_at FROM status_snapshot WHERE id = 1').first();
    if (!row || Date.now() - Date.parse(row.received_at) > STALE_AFTER_MS) {
      await say('🔴 La PC parece apagada: no anoté el cambio.');
      return;
    }
    await setMeta(env, WANT, paused ? '1' : '0');
    await setMeta(env, CHAT, String(chatId));
    await say(paused ? '⏳ Pausando las descargas. Te aviso cuando termine.' : '⏳ Reanudando las descargas. Te aviso cuando termine.');
  }

  function resultText(paused, ok, count, reason) {
    if (!ok) return (typeof reason === 'string' && Object.hasOwn(FAILURES, reason) && FAILURES[reason]) || '❌ No pude cambiar las descargas. Revisá la PC.';
    if (paused) {
      return count
        ? `⏸ Descargas en pausa: ${count}. Las nuevas también quedan en pausa hasta que uses /resume.`
        : '⏸ Descargas en pausa. No había nada bajando, y lo nuevo espera hasta que uses /resume.';
    }
    return count ? `▶️ Reanudé ${count} ${count === 1 ? 'descarga' : 'descargas'}.` : '▶️ Descargas reanudadas. No había nada en pausa.';
  }

  // Returns a Response for /api/downloads* and null for anything else. Auth is the caller's.
  async function handleApi(httpRequest, env, url) {
    const path = url.pathname;
    if (httpRequest.method === 'GET' && path === '/api/downloads') {
      return json({ paused: await downloadsPaused(env), pendingAck: Boolean(await metaValue(env, CHAT)) });
    }
    if (httpRequest.method === 'POST' && path === '/api/downloads/result') {
      const body = await httpRequest.json().catch(() => null);
      if (typeof body?.ok !== 'boolean' || typeof body?.paused !== 'boolean') return json({ error: 'bad body' }, 400);
      const count = Number.isInteger(body.count) && body.count >= 0 ? body.count : 0;
      const chat = await metaValue(env, CHAT);
      // An answer about an older request: the agent will answer the new one next.
      if (chat && body.paused === (await downloadsPaused(env))) {
        await env.DB.prepare('DELETE FROM meta WHERE key = ?').bind(CHAT).run();
        await telegram(env, 'sendMessage', { chat_id: Number(chat), text: resultText(body.paused, body.ok, count, body.reason) });
      }
      return json({ ok: true });
    }
    return null;
  }

  return { request, handleApi };
}
