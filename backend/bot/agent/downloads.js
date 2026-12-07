// Pauses and resumes downloads when asked from Telegram, to free up bandwidth. Uses qBittorrent's
// own API key, kept in the local config file; its password is never read. Only torrents paused
// here are resumed, so anything the user stopped by hand stays stopped.
import { DEFAULT_PORTS, localUrl } from './ports.js';

const TIMEOUT_MS = 10_000;

const isStopped = (t) => /^(stopped|paused)/.test(t.state ?? '');
const isDownloading = (t) => t.progress < 1 && !isStopped(t) && t.state !== 'error' && t.state !== 'missingFiles';

// Returns null without a key. Errors carry a fixed reason word: those are all that leave the PC.
export function createQbit(getKey, fetchImpl = fetch, port = DEFAULT_PORTS.qbittorrent) {
  const key = getKey();
  if (!key) return null;
  const base = localUrl(port, '/api/v2');
  return async (method, path, form) => {
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
        body: form ? new URLSearchParams(form).toString() : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw Object.assign(new Error('qBittorrent not reachable'), { reason: 'down' });
    }
    if (res.status === 401 || res.status === 403) throw Object.assign(new Error('qBittorrent rejected the key'), { reason: 'no_key' });
    if (!res.ok) throw Object.assign(new Error(`qBittorrent answered ${res.status}`), { reason: 'failed' });
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  };
}

// Keeps qBittorrent as requested: new torrents grabbed during a pause get stopped too.
export async function runDownloadsOnce({ mailbox, getQbit, state, saveState }) {
  state.pausedHashes ??= [];
  const { paused, pendingAck } = await mailbox('GET', '/api/downloads');
  const report = async (body) => {
    if (pendingAck) await mailbox('POST', '/api/downloads/result', { paused, ...body });
  };
  // Nothing to do, and no question from the user to answer.
  if (!paused && !state.pausedHashes.length && !pendingAck) return;

  const qbit = getQbit();
  if (!qbit) {
    await report({ ok: false, reason: 'no_key' });
    return;
  }
  try {
    if (paused) {
      const torrents = await qbit('GET', '/torrents/info');
      const hashes = torrents.filter(isDownloading).map((t) => t.hash);
      if (hashes.length) {
        await qbit('POST', '/torrents/stop', { hashes: hashes.join('|') });
        state.pausedHashes = [...new Set([...state.pausedHashes, ...hashes])];
        saveState(state);
      }
      await report({ ok: true, count: state.pausedHashes.length });
    } else {
      const count = state.pausedHashes.length;
      if (count) {
        await qbit('POST', '/torrents/start', { hashes: state.pausedHashes.join('|') });
        state.pausedHashes = [];
        saveState(state);
      }
      await report({ ok: true, count });
    }
  } catch (err) {
    await report({ ok: false, reason: err.reason ?? 'failed' });
    throw err;
  }
}
