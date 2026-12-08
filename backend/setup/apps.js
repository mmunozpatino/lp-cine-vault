// What the account, connection and quality steps share: a small HTTP client whose errors are already short Spanish text,
// and where each program keeps its API key. Everything goes to 127.0.0.1 on each program's port (ports.js). API keys are
// read from each program's own settings file and never leave this process; passwords are never part of an error.
import path from 'node:path';
import { CONFIG_FILES } from './programs.js';
import { localUrl } from './ports.js';

export const APPS = {
  jellyfin: { name: 'Jellyfin' },
  radarr: { name: 'Radarr', api: '/api/v3' },
  sonarr: { name: 'Sonarr', api: '/api/v3' },
  prowlarr: { name: 'Prowlarr', api: '/api/v1' },
  bazarr: { name: 'Bazarr' },
  qbittorrent: { name: 'qBittorrent' },
};

export const appUrl = (id, ctx) => localUrl(id, ctx?.ports);

/** An error whose message can be shown as is: never with a password or a key in it. */
export class AppError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** One line of a step's answer. ok is false only for "failed": kept and skipped things are not errors. */
export const outcome = (id, status, text) => ({ id, ok: status !== 'failed', status, text });

export const xmlApiKey = (xml) => /<ApiKey>([^<]+)<\/ApiKey>/.exec(String(xml))?.[1]?.trim() || null;

// Bazarr's config.yaml: the "apikey" inside the top-level "auth:" block.
export function yamlApiKey(yaml) {
  const lines = String(yaml).split(/\r?\n/);
  const start = lines.findIndex((l) => /^auth:\s*$/.test(l));
  if (start < 0) return null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const m = /^\s+apikey:\s*['"]?([^'"\s]+)['"]?\s*$/.exec(line);
    if (m) return m[1];
  }
  return null;
}

/** The API key of Radarr, Sonarr, Prowlarr or Bazarr, from its settings file. */
export async function readApiKey(id, { read }) {
  const file = CONFIG_FILES[id];
  if (!file) throw new AppError('no sé dónde guarda su configuración');
  let text;
  try {
    text = await read(file, 'utf8');
  } catch (err) {
    throw new AppError(err.code === 'ENOENT' ? `no encontré su configuración (${file}): ¿terminó de instalarse y arrancó?` : `no pude leer su configuración (${file})`);
  }
  const key = id === 'bazarr' ? yamlApiKey(text) : xmlApiKey(text);
  if (!key) throw new AppError('no encontré su clave en su configuración');
  return key;
}

const formBody = (form) => new URLSearchParams(Array.isArray(form) ? form : Object.entries(form)).toString();

// The reason an API gives, if it gives one: Servarr validation lists, { message } or { error }.
function reason(text) {
  try {
    const data = JSON.parse(text);
    const list = Array.isArray(data) ? data : [data];
    const first = list.map((d) => d?.errorMessage ?? d?.message ?? d?.error).find((m) => typeof m === 'string' && m.trim());
    return first ? first.trim().slice(0, 200) : '';
  } catch {
    return '';
  }
}

/**
 * A client for one program: (method, path, body, { form, headers, raw }) -> parsed JSON (or text). A body is sent as
 * JSON; `form` as a form. `raw` returns the Response itself. Connection and HTTP errors become AppError with a short reason.
 */
export function client(fetchImpl, base, defaults = {}) {
  return async (method, urlPath, body, { form, headers, raw } = {}) => {
    let res;
    try {
      res = await fetchImpl(`${base}${urlPath}`, {
        method,
        headers: {
          ...defaults,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : form ? formBody(form) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new AppError('no responde: revisá que esté prendido y probá de nuevo');
    }
    if (raw) return res;
    const text = await res.text();
    if (!res.ok) {
      const why = reason(text);
      throw new AppError(res.status === 401 || res.status === 403 ? `no me dejó entrar (${res.status})${why ? `: ${why}` : ''}` : `respondió ${res.status} a ${method} ${urlPath.split('?')[0]}${why ? `: ${why}` : ''}`, res.status);
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
}

/** Radarr, Sonarr or Prowlarr through its API, with the key from its config.xml. */
export async function servarr(id, ctx) {
  return client(ctx.fetchImpl, `${appUrl(id, ctx)}${APPS[id].api}`, { 'X-Api-Key': await readApiKey(id, ctx) });
}

/** The same folder? Windows ignores case and a trailing backslash. */
export function samePath(a, b) {
  if (!a || !b) return false;
  const clean = (p) => {
    const n = path.win32.normalize(String(p));
    return (n.length > path.win32.parse(n).root.length ? n.replace(/[\\/]+$/, '') : n).toLowerCase();
  };
  return clean(a) === clean(b);
}

/** A field of a Servarr resource (download client, application, format spec). */
export const fieldValue = (resource, name) => resource?.fields?.find((f) => f.name === name)?.value;
export function withFields(resource, values) {
  return { ...resource, fields: (resource.fields ?? []).map((f) => (Object.hasOwn(values, f.name) ? { ...f, value: values[f.name] } : f)) };
}

/** Same address as 127.0.0.1:<port> (or localhost). */
export const isLocal = (host) => ['127.0.0.1', 'localhost', '::1'].includes(String(host ?? '').toLowerCase());
export function isLocalUrl(url, port) {
  const m = /^(?:https?:\/\/)?([^/:]+):(\d+)\/?$/i.exec(String(url ?? '').trim());
  return Boolean(m && isLocal(m[1]) && Number(m[2]) === port);
}
