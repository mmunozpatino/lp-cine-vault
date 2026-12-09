// The quality profiles Radarr and Sonarr get, in the names the app (backend/orders-search.js) looks for:
//   "1080 and up"     the base the app falls back to: WEB and Bluray in 1080p, no 4K, no HDTV, no Remux, upgrades off.
//   "1080 Latino"     only Latin American Spanish audio: format "Audio latino", score 1000, minFormatScore 1000. The minimum is
//                     NEVER lowered: with 0 it would also download versions in English.
//   "1080 Subtitulado", "1080 Cualquiera"   copies of the base (any language; Bazarr adds the subtitles).
// The 4K profiles ("4K Latino", "4K Subtitulado") are NOT created yet: the app offers any 4K profile as soon as it exists,
// and they must stay off until the person turns them on.
// Size caps: 15 GB per movie (a custom format scored far below the minimum) and 4 GB per 45-minute episode (Sonarr's own
// per-minute limits). Safe to run again: a profile that is already there is left as it is (the only change allowed is
// raising the Latino minimum to 1000); caps are only put on profiles created here, and on Sonarr only if this engine installed it.
import { APPS, AppError, outcome, servarr, withFields } from './apps.js';

export const PROFILE = '1080 and up';
export const LATINO_PROFILE = '1080 Latino';
export const SUBS_PROFILE = '1080 Subtitulado';
export const ANY_PROFILE = '1080 Cualquiera';
export const LATINO_FORMAT = 'Audio latino';
export const LATINO_MIN_SCORE = 1000;
export const MOVIE_MAX_GB = 15;
export const EPISODE_MAX_GB = 4;
const LATINO_TITLE = '\\b(latino|latam|lat|es[ ._-]?419|spa[ ._-]?la)\\b';
const REJECT = -10000;
const HD = ['WEB 1080p', 'Bluray-1080p'];
const SONARR_SIZED = ['WEBRip-1080p', 'WEBDL-1080p', 'Bluray-1080p', 'WEBRip-2160p', 'WEBDL-2160p', 'Bluray-2160p'];
const SIZE_FORMAT = /^Mas de \d+(\.\d+)? GB$/;
const clone = (o) => JSON.parse(JSON.stringify(o));
const itemName = (item) => item.name ?? item.quality?.name;
const idOf = (item) => item.id ?? item.quality?.id;

// Sonarr counts MB per minute; the person thinks of a 45-minute episode.
export const perMinute = (gbPer45) => Math.floor((gbPer45 * 1024) / 45);

/** 1080p WEB and Bluray on, every other row off (no 4K here). */
export function shapeProfile(profile) {
  const items = profile.items.map((item) => ({ ...item, allowed: HD.includes(itemName(item)) }));
  const cutoffItem = items.find((i) => itemName(i) === 'WEB 1080p') ?? items.find((i) => i.allowed);
  const cutoffAllowed = items.some((i) => i.allowed && idOf(i) === profile.cutoff);
  return { ...profile, items, cutoff: cutoffAllowed ? profile.cutoff : idOf(cutoffItem) };
}

/** The base profile as it is, or created from the program's own template with upgrades off. */
export async function findOrCreateBase(api) {
  const found = (await api('GET', '/qualityprofile')).find((p) => p.name === PROFILE);
  if (found) return { profile: found, created: false };
  const schema = await api('GET', '/qualityprofile/schema');
  return { profile: await api('POST', '/qualityprofile', shapeProfile({ ...schema, name: PROFILE, upgradeAllowed: false })), created: true };
}

/** Movies: Radarr's limits are per hour, so the cap is a custom format scored far below the profile's minimum. */
export async function capMovies(api, profile, maxGb = MOVIE_MAX_GB) {
  const name = `Mas de ${maxGb} GB`;
  const formats = await api('GET', '/customformat');
  let format = formats.find((f) => f.name === name);
  if (!format) {
    const spec = (await api('GET', '/customformat/schema')).find((s) => s.implementation === 'SizeSpecification');
    if (!spec) throw new AppError('no tiene el formato de tamaño para limitar el peso');
    const fields = spec.fields.map((f) => (f.name === 'min' ? { ...f, value: maxGb } : f.name === 'max' ? { ...f, value: 1_000_000 } : f));
    format = await api('POST', '/customformat', { name, includeCustomFormatWhenRenaming: false, specifications: [{ ...spec, name: `Tamano mayor a ${maxGb} GB`, negate: false, required: true, fields }] });
  }
  const current = await api('GET', `/qualityprofile/${profile.id}`);
  const byId = new Map(formats.concat(format).map((f) => [f.id, f.name]));
  const items = (current.formatItems ?? []).map((fi) => {
    if (fi.format === format.id) return { ...fi, score: REJECT };
    return SIZE_FORMAT.test(byId.get(fi.format) ?? fi.name ?? '') ? { ...fi, score: 0 } : fi;
  });
  if (!items.some((fi) => fi.format === format.id)) items.push({ format: format.id, name: format.name, score: REJECT });
  // The minimum is only ever kept or raised. Nothing is written when nothing changes. Returns whether it wrote.
  const minFormatScore = Math.max(0, current.minFormatScore ?? 0);
  if (JSON.stringify(current.formatItems ?? []) === JSON.stringify(items) && current.minFormatScore === minFormatScore) return false;
  await api('PUT', `/qualityprofile/${profile.id}`, { ...current, formatItems: items, minFormatScore });
  return true;
}

/** Series: Sonarr applies its per-minute limits to every episode, also inside season packs. */
export async function capEpisodes(api, gbPer45 = EPISODE_MAX_GB) {
  const max = perMinute(gbPer45);
  for (const def of await api('GET', '/qualitydefinition')) {
    if (!SONARR_SIZED.includes(def.quality.name)) continue;
    const preferred = def.preferredSize == null || def.preferredSize > max - 1 ? max - 1 : def.preferredSize;
    const minSize = Math.min(def.minSize ?? 0, preferred);
    // Already as wanted: nothing is written.
    if (def.maxSize === max && def.preferredSize === preferred && def.minSize === minSize) continue;
    await api('PUT', `/qualitydefinition/${def.id}`, { ...def, maxSize: max, preferredSize: preferred, minSize });
  }
}

/** A copy of the base under another name, with the same scores (the size cap among them). */
function copyOf(base, name, extra = {}) {
  const { id: _id, ...rest } = clone(base);
  return { ...rest, name, formatItems: (base.formatItems ?? []).map((fi) => ({ format: fi.format, name: fi.name, score: fi.score })), ...extra };
}

/** The "1080 Latino" profile: only Latin American Spanish audio. Returns 'already', 'fixed' or 'created'. */
export async function ensureLatino(id, api) {
  const languages = await api('GET', '/language');
  const latin = languages.find((l) => l.name === 'Spanish (Latino)');
  if (!latin && id === 'radarr') throw new AppError('no tiene el idioma "Spanish (Latino)"');
  let format = (await api('GET', '/customformat')).find((f) => f.name === LATINO_FORMAT);
  if (!format) {
    const schema = await api('GET', '/customformat/schema');
    const specs = [];
    // Older Sonarr versions have no "Spanish (Latino)": then only the release name is looked at.
    if (latin) {
      const s = clone(schema.find((x) => x.implementation === 'LanguageSpecification'));
      specs.push({ ...withFields(s, { value: latin.id, exceptLanguage: false }), name: 'Idioma Spanish (Latino)', negate: false, required: false });
    }
    const t = clone(schema.find((x) => x.implementation === 'ReleaseTitleSpecification'));
    specs.push({ ...withFields(t, { value: LATINO_TITLE }), name: 'Latino en el nombre', negate: false, required: false });
    format = await api('POST', '/customformat', { name: LATINO_FORMAT, includeCustomFormatWhenRenaming: false, specifications: specs });
  }
  const profiles = await api('GET', '/qualityprofile');
  const base = profiles.find((p) => p.name === PROFILE);
  const existing = profiles.find((p) => p.name === LATINO_PROFILE);
  const requirement = { format: format.id, name: format.name, score: LATINO_MIN_SCORE };
  if (existing) {
    const item = (existing.formatItems ?? []).find((fi) => fi.format === format.id);
    if (item?.score >= LATINO_MIN_SCORE && existing.minFormatScore >= LATINO_MIN_SCORE) return 'already';
    // Without the 1000 minimum it would also take English versions. Raised, never lowered.
    const items = (existing.formatItems ?? []).filter((fi) => fi.format !== format.id).concat(requirement);
    await api('PUT', `/qualityprofile/${existing.id}`, { ...existing, formatItems: items, minFormatScore: Math.max(LATINO_MIN_SCORE, existing.minFormatScore ?? 0) });
    return 'fixed';
  }
  const profile = copyOf(base, LATINO_PROFILE, { minFormatScore: LATINO_MIN_SCORE });
  profile.formatItems = profile.formatItems.filter((fi) => fi.format !== format.id).concat(requirement);
  // Dubbed versions aren't the original language: any language passes (Radarr, and Sonarr versions with it).
  if (id === 'radarr' || 'language' in profile) profile.language = { id: -1, name: 'Any' };
  await api('POST', '/qualityprofile', profile);
  return 'created';
}

async function ensureCopy(api, name) {
  const profiles = await api('GET', '/qualityprofile');
  if (profiles.some((p) => p.name === name)) return false;
  const base = profiles.find((p) => p.name === PROFILE);
  await api('POST', '/qualityprofile', copyOf(base, name));
  return true;
}

/**
 * Creates the profiles and caps in Radarr and Sonarr (the ones in `available`). `ours`: ids this engine installed (Sonarr's
 * limits and the movie cap are settings of the program: only for those). Returns one outcome per program.
 */
export async function applyQuality({ available, ours }, ctx) {
  const results = [];
  for (const id of ['radarr', 'sonarr'].filter((i) => available.includes(i))) {
    const name = APPS[id].name;
    try {
      const api = await servarr(id, ctx);
      const parts = [];
      const made = [];
      const { profile: base, created } = await findOrCreateBase(api);
      if (created) parts.push(`perfil "${PROFILE}"`);
      if (id === 'radarr' && (created || ours.includes(id))) await capMovies(api, base);
      const latino = await ensureLatino(id, api);
      if (latino !== 'already') {
        parts.push(`perfil "${LATINO_PROFILE}"${latino === 'fixed' ? ' corregido (exige audio latino)' : ''}`);
        if (latino === 'created') made.push(LATINO_PROFILE);
      }
      for (const copy of [SUBS_PROFILE, ANY_PROFILE]) {
        if (await ensureCopy(api, copy)) {
          parts.push(`perfil "${copy}"`);
          made.push(copy);
        }
      }
      if (id === 'radarr') {
        // The cap also goes on the profiles just made (idempotent: a copy of a capped base already has it).
        for (const p of (await api('GET', '/qualityprofile')).filter((x) => made.includes(x.name))) await capMovies(api, p);
      } else if (ours.includes(id)) {
        await capEpisodes(api);
        parts.push(`tope de ${EPISODE_MAX_GB} GB por capítulo de 45 minutos`);
      }
      const cap = id === 'radarr' ? ` Tope de ${MOVIE_MAX_GB} GB por película.` : '';
      results.push(outcome(id, 'done', `${name}: ${parts.length ? `se crearon ${parts.join(', ')}.` : 'los perfiles ya estaban.'}${cap}`));
    } catch (err) {
      results.push(outcome(id, 'failed', `${name}: ${err instanceof AppError ? err.message : 'algo falló'}.`));
    }
  }
  return results;
}
