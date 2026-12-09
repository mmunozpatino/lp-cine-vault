// Lógica pura de la interfaz: textos, formatos y reglas a partir de los datos del servicio. Sin DOM ni red, para poder
// probarla solo con Node (test/ui.test.js la carga como texto). Los scripts de la interfaz la comparten como globales.

const NO_DATA = '—';


// Programs and functions the user can choose (first-run wizard and Settings). The rules for what is actually on
// live in the backend (FUNCTIONS in backend/server.js); `needs` here is only for the hint next to each option.
const SERVER_CHOICES = [
  { id: 'jellyfin', name: 'Jellyfin' },
  { id: 'radarr', name: 'Radarr' },
  { id: 'sonarr', name: 'Sonarr' },
  { id: 'prowlarr', name: 'Prowlarr' },
  { id: 'qbittorrent', name: 'qBittorrent' },
  { id: 'bazarr', name: 'Bazarr' },
  { id: 'seerr', name: 'Seerr' },
  { id: 'bot', name: 'Bot de Telegram' },
  { id: 'tailscale', name: 'Tailscale' },
];

const FUNCTION_CHOICES = [
  { id: 'control', name: 'Prender y apagar programas', text: 'Los botones de cada programa y "Frenar todo" / "Prender todo".', needs: [], anyServer: true },
  { id: 'downloads', name: 'Descargas', text: 'Qué se está bajando, en Pedidos.', needs: ['radarr', 'sonarr'] },
  { id: 'pauseDownloads', name: 'Pausar y reanudar descargas', text: 'El botón de Pedidos que pausa las descargas.', needs: ['qbittorrent'], requires: ['downloads'] },
  { id: 'manualImport', name: 'Importar a mano', text: 'Para descargas trabadas, solo en la app de la PC.', needs: ['radarr', 'sonarr'], requires: ['downloads'] },
  { id: 'requests', name: 'Pedidos', text: 'Lo pedido que todavía no llegó, en Pedidos.', needs: ['seerr', 'radarr', 'sonarr', 'bot'] },
  { id: 'order', name: 'Pedir', text: 'Buscar y pedir películas y series desde la app, en la PC y en el celular.', needs: ['radarr', 'sonarr'] },
  { id: 'sources', name: 'Fuentes', text: 'Ver, probar, pausar y agregar las fuentes de Prowlarr, en la PC y en el celular.', needs: ['prowlarr'] },
  { id: 'deleteRequests', name: 'Borrar pedidos', text: 'La papelera, con la contraseña de administrador.', needs: ['radarr', 'sonarr'] },
  { id: 'library', name: 'Biblioteca', text: 'Lo que ya llegó, en Inicio y en Pedidos.', needs: ['radarr', 'sonarr'] },
  { id: 'jellyfin', name: 'Sección Jellyfin', text: 'Usuarios, dispositivos y acceso rápido, en Ajustes avanzados.', needs: ['jellyfin'] },
  { id: 'storage', name: 'Discos', text: 'Cuánto espacio queda, en Inicio.', needs: [] },
  { id: 'network', name: 'Red', text: 'La IP de la PC, en Inicio.', needs: [] },
];

// Without `features` (a PC backend older than this), everything counts as on.
const functionOn = (features, id) => features?.enabled?.functions?.[id] !== false;
const serverOn = (features, id) => features?.enabled?.servers?.[id] !== false;

/** Why a chosen function stays off with this choice, or null. `choice` is { servers, functions } of booleans. */
function functionBlockedReason(choice, id) {
  const rule = FUNCTION_CHOICES.find((option) => option.id === id);
  if (!rule) return null;
  const missing = (rule.requires ?? []).filter((other) => choice.functions[other] === false || functionBlockedReason(choice, other));
  if (missing.length) {
    const names = missing.map((other) => FUNCTION_CHOICES.find((option) => option.id === other)?.name ?? other);
    return 'Necesita ' + names.join(' y ');
  }
  if (rule.anyServer) return SERVER_CHOICES.some((server) => choice.servers[server.id] !== false) ? null : 'Necesita algún programa';
  if (!rule.needs.length || rule.needs.some((server) => choice.servers[server] !== false)) return null;
  const names = rule.needs.map((server) => SERVER_CHOICES.find((option) => option.id === server)?.name ?? server);
  return 'Necesita ' + (names.length > 1 ? names.slice(0, -1).join(', ') + ' o ' + names.at(-1) : names[0]);
}

function featuresSummary(features) {
  const servers = SERVER_CHOICES.filter((server) => serverOn(features, server.id)).length;
  const functions = FUNCTION_CHOICES.filter((option) => functionOn(features, option.id)).length;
  return `${servers} de ${SERVER_CHOICES.length} programas · ${functions} de ${FUNCTION_CHOICES.length} funciones`;
}

/** The choice as it was saved, or everything on. */
function featureChoiceOf(features) {
  const choice = { servers: {}, functions: {} };
  for (const server of SERVER_CHOICES) choice.servers[server.id] = features?.selected?.servers?.[server.id] !== false;
  for (const option of FUNCTION_CHOICES) choice.functions[option.id] = features?.selected?.functions?.[option.id] !== false;
  return choice;
}

/**
 * The wizard's starting choice from what the PC found: only the programs that are up, and every function except
 * those left without what they need. Without a detection (it failed), everything on, as before.
 */
function featureChoiceFromDetection(features, detection) {
  const choice = featureChoiceOf(features);
  if (!detection?.servers) return choice;
  for (const server of SERVER_CHOICES) choice.servers[server.id] = detection.servers[server.id]?.running === true;
  // In order: a function that requires another comes after it.
  for (const option of FUNCTION_CHOICES) if (functionBlockedReason(choice, option.id)) choice.functions[option.id] = false;
  return choice;
}

/** Label next to each program in the wizard: { text, state }, or null without a detection. */
function detectionTag(detection, id) {
  const entry = detection?.servers?.[id];
  if (!entry) return null;
  if (entry.running) return { text: 'Encontrado', state: 'found' };
  if (entry.installed) return { text: 'Instalado, no está corriendo', state: 'idle' };
  return { text: 'No está corriendo', state: 'missing' };
}

/**
 * What the PC app shows before anything else: 'features' (the wizard) while the choice was never saved, even with
 * an administrator, then 'admin' if it is missing. Never on the phone, and not without `features` (older backend).
 */
function firstRunStep(status, mobile) {
  if (mobile || !status) return null;
  if (status.features && !status.features.configured) return 'features';
  if (status.admin && !status.admin.configured) return 'admin';
  return null;
}

const number = (value, digits) =>
  value.toLocaleString('es-AR', { minimumFractionDigits: digits, maximumFractionDigits: digits });

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || bytes < 0) return '?';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${number(value, unit === 0 || value >= 100 ? 0 : 1)} ${units[unit]}`;
}

/** Radarr y Sonarr mandan el tiempo como `hh:mm:ss` o `d.hh:mm:ss`. */
function formatTimeLeft(text) {
  const match = /^(?:(\d+)\.)?(\d{1,2}):(\d{2}):(\d{2})/.exec(text ?? '');
  if (!match) return null;
  const [days, hours, minutes] = match.slice(1, 4).map((value) => Number(value ?? 0));
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes} min`;
  if (minutes > 0) return `${minutes} min`;
  return 'menos de 1 min';
}

function isNewerVersion(latest, current) {
  const parts = (text) => String(text ?? '').replace(/^v/, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(latest), parts(current)];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0);
  }
  return false;
}

/** Descarga a mano de un archivo de una versión ("Descargar" o "Bajarla a mano"): se abre en el navegador. */
function releaseDownloadUrl(tag, mobile) {
  return `https://github.com/mmunozpatino/lp-cine-vault-2.0/releases/download/${tag}/${mobile ? 'LP-Cine-Vault-2.apk' : 'LP-Cine-Vault-2-Setup.exe'}`;
}

/** changelog.json (lo arma scripts/changelog.mjs) limpio: versiones válidas, de la más nueva a la más vieja. */
function changelogVersions(data) {
  const versions = Array.isArray(data?.versions) ? data.versions : [];
  return versions
    .filter((entry) => /^\d+\.\d+\.\d+$/.test(String(entry?.version)))
    .map((entry) => ({
      version: entry.version,
      date: typeof entry.date === 'string' ? entry.date : null,
      changes: (Array.isArray(entry.changes) ? entry.changes : [])
        .filter((change) => typeof change?.title === 'string' && change.title.trim())
        .map((change) => ({ title: change.title.trim(), body: typeof change.body === 'string' ? change.body.trim() : '' })),
    }))
    .sort((a, b) => (isNewerVersion(a.version, b.version) ? -1 : isNewerVersion(b.version, a.version) ? 1 : 0));
}

/**
 * Qué versiones contar al abrir la app. Sin versión propia (desarrollo), ninguna. Sin versión vista, solo la
 * actual: no se distingue una instalación nueva de una actualización desde una versión sin novedades, y una
 * sola versión es corta. Si no, las posteriores a la última vista, hasta la propia. Las sin cambios no cuentan.
 */
function newsToShow(versions, current, lastSeen) {
  if (!current) return [];
  if (lastSeen && !isNewerVersion(current, lastSeen)) return [];
  return versions.filter(
    (entry) =>
      entry.changes.length &&
      !isNewerVersion(entry.version, current) &&
      (lastSeen ? isNewerVersion(entry.version, lastSeen) : entry.version === current),
  );
}

/** Título del diálogo según cuántas versiones junta. */
function newsTitle(versions) {
  if (versions.length === 1) return 'Novedades de la versión ' + versions[0].version;
  return 'Novedades desde la versión ' + versions[versions.length - 1].version;
}

const changeCount = (count) => (count === 1 ? '1 cambio' : count + ' cambios');

/** "2026-11-07" -> "7 de nov de 2026", como el reloj. La fecha es del commit, sin hora: se lee en UTC para no correrla un día. */
function changelogDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? '');
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toLocaleDateString('es-AR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** Los títulos de los cambios en el texto de una release de GitHub: las líneas que empiezan con "- ". */
function releaseTitles(body, max = 4) {
  const titles = String(body ?? '')
    .split(/\r?\n/)
    .filter((line) => /^[-*] \S/.test(line))
    .map((line) => line.slice(2).replace(/\*\*|__|`/g, '').trim())
    .filter(Boolean);
  return { titles: titles.slice(0, max), more: Math.max(0, titles.length - max) };
}

/** Qué ícono lleva un dispositivo emparejado. El backend solo guarda el nombre: se adivina por él, y si no dice nada, genérico. */
function deviceKind(name) {
  const text = String(name ?? '').toLowerCase();
  if (/tablet|tableta|\btab\b|ipad/.test(text)) return 'tablet';
  if (/android|\bcelu|\bcel\b|tel[eé]fono|phone|pixel|samsung|galaxy|motorola|\bmoto\b|xiaomi|redmi/.test(text)) return 'android';
  return 'other';
}

// Library: idiomas como los mandan Radarr, Sonarr y Bazarr (nombre en inglés o código ISO de 2 o 3 letras).
const LANGUAGE_NAMES = {
  english: 'Inglés', eng: 'Inglés', en: 'Inglés',
  spanish: 'Español', spa: 'Español', es: 'Español',
  latino: 'Español latino', 'spanish (latino)': 'Español latino', 'spanish latino': 'Español latino', lat: 'Español latino',
  french: 'Francés', fre: 'Francés', fra: 'Francés', fr: 'Francés',
  german: 'Alemán', ger: 'Alemán', deu: 'Alemán', de: 'Alemán',
  italian: 'Italiano', ita: 'Italiano', it: 'Italiano',
  portuguese: 'Portugués', por: 'Portugués', pt: 'Portugués', 'portuguese (brazil)': 'Portugués de Brasil', pob: 'Portugués de Brasil',
  japanese: 'Japonés', jpn: 'Japonés', ja: 'Japonés',
  korean: 'Coreano', kor: 'Coreano', ko: 'Coreano',
  chinese: 'Chino', chi: 'Chino', zho: 'Chino', zh: 'Chino',
  russian: 'Ruso', rus: 'Ruso', ru: 'Ruso',
  dutch: 'Neerlandés', dut: 'Neerlandés', nld: 'Neerlandés', nl: 'Neerlandés',
  swedish: 'Sueco', swe: 'Sueco', danish: 'Danés', dan: 'Danés', norwegian: 'Noruego', nor: 'Noruego',
  finnish: 'Finés', fin: 'Finés', polish: 'Polaco', pol: 'Polaco', turkish: 'Turco', tur: 'Turco',
  arabic: 'Árabe', ara: 'Árabe', hindi: 'Hindi', hin: 'Hindi', catalan: 'Catalán', cat: 'Catalán',
};

/** "Inglés" para "English", "eng" o "en". Lo que no se conoce queda como vino; "und" o vacío, null. */
function languageName(value) {
  const text = String(value ?? '').trim();
  if (!text || /^(und|unknown|original)$/i.test(text)) return null;
  return LANGUAGE_NAMES[text.toLowerCase()] ?? text;
}

/** Una lista de idiomas sin repetir, ya en español. */
const languageList = (values) => [...new Set((values ?? []).map(languageName).filter(Boolean))];

/** Para buscar sin importar mayúsculas ni tildes: "Amélie" se encuentra con "amelie". */
const searchText = (text) =>
  String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();

/** Si un título de Library coincide con lo que se busca: cada palabra tiene que estar en el título o el año. */
function matchesLibrarySearch(entry, query) {
  const words = searchText(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const haystack = searchText(`${entry.title} ${entry.year ?? ''}`);
  return words.every((word) => haystack.includes(word));
}

const episodeCode = (episode) => `T${String(episode.season ?? 0).padStart(2, '0')}E${String(episode.episode ?? 0).padStart(2, '0')}`;

/** "T01E01 y T01E02", "T02 · 6 capítulos" o "3 temporadas · 50 capítulos". */
function episodesLabel(entry) {
  const list = entry.episodeList ?? [];
  if (list.length && list.length <= 2) return list.map(episodeCode).join(' y ');
  const count = entry.episodes ?? list.length;
  const chapters = count === 1 ? '1 capítulo' : `${count} capítulos`;
  const seasons = entry.seasons ?? [];
  if (seasons.length === 1) return `T${String(seasons[0]).padStart(2, '0')} · ${chapters}`;
  if (seasons.length > 1) return `${seasons.length} temporadas · ${chapters}`;
  return chapters;
}

/** "18 nov", o "18 de nov de 2025" si es de otro año. */
function arrivalDate(iso, now = Date.now()) {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return NO_DATA;
  const options = { day: 'numeric', month: 'short' };
  if (date.getFullYear() !== new Date(now).getFullYear()) options.year = 'numeric';
  return date.toLocaleDateString('es-AR', options);
}

/** Lo que dice la tarjeta debajo del título: tipo, capítulos, llegada, tamaño, calidad e idioma. */
function libraryFacts(entry, recent = false, now = Date.now()) {
  const facts = [entry.kind === 'tv' ? 'Serie' : 'Película'];
  if (entry.kind === 'tv') facts.push(episodesLabel(entry));
  facts.push(`llegó ${arrivalDate(recent ? entry.arrivedAt : entry.addedAt, now)}`);
  if (typeof entry.sizeBytes === 'number' && entry.sizeBytes > 0) facts.push(formatBytes(entry.sizeBytes));
  if (entry.quality) facts.push(entry.quality);
  const languages = languageList(entry.languages);
  if (languages.length) facts.push(languages.join(', '));
  return facts.join(' · ');
}

/**
 * La web de Jellyfin para ese título, en la dirección `base` que esté usando la app. Si Jellyfin no lo tiene o no hay
 * clave para buscarlo, abre su búsqueda con el título.
 */
function jellyfinItemUrl(base, entry, serverId) {
  const id = /^[a-f0-9]{32}$/i.test(entry.jellyfinId ?? '') ? entry.jellyfinId : null;
  if (id && serverId) return `${base}/web/#/details?id=${id}&serverId=${encodeURIComponent(serverId)}`;
  return `${base}/web/#/search?query=${encodeURIComponent(entry.title ?? '')}`;
}

/** Subtítulos de Bazarr en una línea: "Español (externo), Inglés (en 2 de 3)". */
function subtitlesText(subtitles) {
  if (!subtitles) return null;
  if (!subtitles.ok) return subtitles.error ?? 'Bazarr no respondió: no se pueden ver los subtítulos';
  if (!subtitles.languages?.length) return 'Ninguno según Bazarr';
  return subtitles.languages
    .map((language) => {
      const notes = [];
      if (language.forced) notes.push('forzados');
      if (subtitles.of > 1 && language.count < subtitles.of) notes.push(`en ${language.count} de ${subtitles.of}`);
      if (!language.external) notes.push('dentro del archivo');
      const name = languageName(language.code) ?? languageName(language.name) ?? '?';
      return notes.length ? `${name} (${notes.join(', ')})` : name;
    })
    .join(', ');
}

// Updating Radarr, Sonarr and Prowlarr with their own updater: the PC asks for it and follows it.
const UPDATE_RUNNING = ['checking', 'updating', 'restarting', 'starting'];


/** Short version for the button: 7.0.3.10918 → 7.0.3. */
const shortVersion = (version) => String(version ?? '').split('.').slice(0, 3).join('.');

const isUpdateRunning = (job) => Boolean(job) && UPDATE_RUNNING.includes(job.phase);

const updateButtonLabel = (update, running = false) => (running ? 'Actualizando…' : `Actualizar a ${shortVersion(update.latest)}`);

/** The line on the card about the new version. */
function updateNote(update) {
  if (!update) return null;
  const note = `Versión nueva: ${update.latest} (tenés ${update.current})`;
  return update.canInstall ? note : `${note}. ${update.reason}`;
}

/** The confirmation before updating. A new major version can change things, so it says so. */
function updateQuestion(part) {
  const { current, latest, major } = part.update;
  const lines = [
    `¿Actualizar ${part.name} a la versión ${latest}?`,
    `Se va a frenar ${part.name} un momento, se actualiza y vuelve a prender solo. Tenés la ${current}.`,
  ];
  if (major) {
    const from = String(current).split('.')[0];
    const to = String(latest).split('.')[0];
    lines.push(`Es una versión grande (de la ${from} a la ${to}): puede traer cambios en su pantalla o su configuración. Por eso ${part.name} no la instala solo.`);
  }
  return lines.join('\n\n');
}

/** Color of the update line: still going, done or failed. */
const updateTone = (job) => (isUpdateRunning(job) ? 'progress' : job?.ok ? 'ok' : 'failed');

/** The notices of a part: the plain ones, and the one with a "Solucionar" button (download folder), if any. */
function splitPartIssues(issues) {
  const list = Array.isArray(issues) ? issues : [];
  return {
    plain: list.filter((issue) => issue.fix !== 'downloadFolder').map((issue) => issue.message),
    folderFix: list.find((issue) => issue.fix === 'downloadFolder') ?? null,
  };
}

/** What "Solucionar" does, said before doing it. On the phone, the permission is left for the PC. */
function folderFixIntro(name, mobile) {
  const steps = [
    `Le pido a ${name} que revise de nuevo: después de prender o actualizar, el aviso suele ser pasajero.`,
    'Si sigue y falta la carpeta de descargas de qBittorrent, la creo (solo dentro de la carpeta de descargas).',
    mobile
      ? 'Si todavía sigue, hay que darle permiso a la carpeta desde la app de la PC, porque Windows pide permiso de administrador.'
      : `Si todavía sigue, te explico qué permiso falta y, si aceptás, se lo doy a la cuenta del servicio ${name} solo sobre esa carpeta (Windows pide permiso de administrador).`,
  ];
  return { title: `${name} no ve la carpeta de descargas`, steps, note: 'Nunca se toca la biblioteca.' };
}

// --- Programas: qué hace cada uno, su logo y cómo se cuenta su estado ---

/** Las tarjetas de Ajustes avanzados, en orden. El logo es un archivo de ui/logos. */
const PART_INFO = {
  jellyfin: { name: 'Jellyfin', what: 'Reproduce tus películas y series', logo: 'logos/jellyfin.svg' },
  radarr: { name: 'Radarr', what: 'Busca y baja películas', logo: 'logos/radarr.svg' },
  sonarr: { name: 'Sonarr', what: 'Busca y baja series', logo: 'logos/sonarr.svg' },
  prowlarr: { name: 'Prowlarr', what: 'Busca en las fuentes que elegiste', logo: 'logos/prowlarr.svg' },
  qbittorrent: { name: 'qBittorrent', what: 'Hace las descargas', logo: 'logos/qbittorrent.svg' },
  bazarr: { name: 'Bazarr', what: 'Agrega los subtítulos', logo: 'logos/bazarr.png' },
  bot: { name: 'Bot de Telegram', what: 'Recibe pedidos por Telegram', logo: 'logos/bot.svg', noWeb: 'No tiene admin: se maneja desde Ajustes.' },
  tailscale: { name: 'Tailscale', what: 'Te conecta cuando estás fuera de casa', logo: 'logos/tailscale.svg', noWeb: 'Se maneja desde su propio programa.' },
};
const ADVANCED_ORDER = ['jellyfin', 'radarr', 'sonarr', 'prowlarr', 'qbittorrent', 'bazarr', 'bot', 'tailscale'];

/** Los que tienen su propia pantalla web (los demás no). */
const HAS_ADMIN_WEB = ['jellyfin', 'radarr', 'sonarr', 'prowlarr', 'qbittorrent', 'bazarr'];

const BOT_STATE_TEXT = {
  ok: 'Bot conectado, funciona mientras la PC está prendida',
  starting: 'Conectando con Telegram…',
  offline: 'El bot no llega a Telegram. Sigue intentando solo.',
  'other-pc': 'Otro programa está usando este mismo bot. Apagá el otro para que este funcione.',
  webhook: 'Ese bot ya usa un buzón (webhook). Creá uno nuevo con @BotFather.',
  token: 'Telegram no acepta el token del bot. Cargalo de nuevo.',
  failed: 'El bot no pudo prenderse.',
  off: 'Bot apagado',
};

/** 'ok', 'warning', 'error' o 'down' para el estado del bot incluido. */
function botLevel(state) {
  if (state === 'ok' || state === 'starting') return 'ok';
  if (state === 'offline' || state === 'other-pc') return 'warning';
  if (state === 'webhook' || state === 'token' || state === 'failed') return 'error';
  return 'down';
}

/** True si el bot incluido en la app es el que está en uso (configurado y prendido). */
const includedBotOn = (bot) => Boolean(bot?.enabled);

/**
 * Los programas tal como los ve la interfaz. Con el bot incluido prendido, la tarjeta del bot es la de ese bot (y no la del
 * programa instalado, que lo vería apagado aunque ande); si no, es la de siempre. `service` trae desde cuándo anda.
 */
function effectiveParts(parts, { bot = null, service = null, features = null } = {}) {
  const list = Array.isArray(parts) ? parts : [];
  if (!includedBotOn(bot) || !serverOn(features, 'bot')) return list;
  const original = list.find((part) => part.id === 'bot');
  const module = service?.modules?.find((item) => item.name === 'bot');
  const control = original ? original.control : functionOn(features, 'control') ? { kind: 'program', bulk: true } : null;
  const included = {
    id: 'bot',
    name: 'Bot de Telegram',
    state: botLevel(bot.state),
    port: null,
    startedAt: module?.since ?? null,
    version: null,
    detail: BOT_STATE_TEXT[bot.state] ?? null,
    issues: [],
    included: true,
    control: control ? { ...control, stopWarning: 'El bot de Telegram deja de atender pedidos hasta que lo prendas.' } : null,
  };
  return original ? list.map((part) => (part.id === 'bot' ? included : part)) : [...list, included];
}

/** Lo que se frenó a propósito y sigue frenado: "Todo frenado" solo si de verdad no anda nada de lo que se frenó. */
function isAllStopped(control, parts, bot) {
  if (!control?.allStopped) return false;
  return (control.stoppedIds ?? []).every((id) => {
    if (id === 'bot-included') return !includedBotOn(bot);
    const part = (parts ?? []).find((item) => item.id === id);
    return !part || part.state === 'down';
  });
}

/** "prendido hace 3 días", "prendido hace unos minutos" o "sin actividad". */
function uptimeText(part, now = Date.now()) {
  if (part.state === 'down') return 'sin actividad';
  const started = part.startedAt ? new Date(part.startedAt).getTime() : NaN;
  if (!Number.isFinite(started) || started > now) return 'prendido';
  const minutes = Math.floor((now - started) / 60000);
  if (minutes < 2) return 'prendido hace un momento';
  if (minutes < 60) return `prendido hace ${minutes} minutos`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? 'prendido hace 1 hora' : `prendido hace ${hours} horas`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'prendido hace 1 día' : `prendido hace ${days} días`;
}

/** Resumen de Ajustes avanzados: "Todo prendido", "Todo frenado" o "5 de 8 prendidos". */
function advancedSummary(parts) {
  const shown = parts.filter((part) => ADVANCED_ORDER.includes(part.id));
  const on = shown.filter((part) => part.state !== 'down').length;
  if (!shown.length) return '';
  if (on === shown.length) return 'Todo prendido';
  if (on === 0) return 'Todo frenado';
  return `${on} de ${shown.length} prendidos`;
}

/** Estado en palabras para la tarjeta: Prendido, Frenado o con avisos. */
function partStateLabel(part) {
  if (part.state === 'down') return part.id === 'tailscale' ? 'Desconectado' : 'Frenado';
  if (part.state === 'warning') return 'Prendido, con avisos';
  if (part.state === 'error') return 'Sin datos';
  return part.id === 'tailscale' ? 'Conectado' : 'Prendido';
}

// --- Semáforo de Inicio ---
// Una sola regla, sin DOM: de los datos que ya trae la app sale un nivel (ok, warning, down, stopped o wait), el texto y, si
// hay algo útil para hacer, qué hace "Solucionar" (`fix`). Un programa que no se eligió no está en la lista, y uno que se
// frenó a propósito (desde la app) no es un problema.

const DOWNLOAD_FOLDER_TEXT = {
  radarr: 'Las películas no se pueden guardar',
  sonarr: 'Las series no se pueden guardar',
};

// Qué hace cada programa, en una oración y sin jerga: la persona no tiene por qué saber qué es Radarr.
const PROGRAM_HELP = {
  jellyfin: 'Es el programa donde mirás tus películas y series.',
  radarr: 'Es el programa que busca y baja las películas.',
  sonarr: 'Es el programa que busca y baja las series.',
  prowlarr: 'Es el programa que busca en las fuentes que elegiste.',
  qbittorrent: 'Es el programa que hace las descargas.',
  bazarr: 'Es el programa que agrega los subtítulos.',
  seerr: 'Es la página donde se pueden pedir películas y series.',
  bot: 'Es el que recibe los pedidos por Telegram.',
};
const programHelp = (id) => PROGRAM_HELP[id] ?? 'Es uno de los programas del servidor.';

// Los que el autocuidado vigila (el servicio manda solo estos en `care.programs`).
const CARE_PROGRAMS = ['jellyfin', 'radarr', 'sonarr', 'prowlarr', 'qbittorrent', 'bazarr'];

const CARE_FOLDER_NAME = { movies: 'películas', series: 'series', downloads: 'descargas' };
const timesText = (count) => (count === 1 ? '1 vez' : `${count} veces`);

/** Los problemas que cuenta el autocuidado (`care`: GET /api/care): programas caídos, carpetas que faltan y configuración. */
function careProblems(care, nameOf, onPurpose) {
  const found = [];
  const working = care.enabled !== false;
  for (const program of care.programs ?? []) {
    if (!CARE_PROGRAMS.includes(program.id) || onPurpose.has(program.id)) continue;
    if (!['down', 'restarting', 'gave-up'].includes(program.state) || program.reason === 'not-installed') continue;
    const name = program.name ?? nameOf(program.id);
    const key = `part:${program.id}`;
    const what = programHelp(program.id);
    if (program.reason === 'permission') {
      found.push({ key, text: `${name} no arranca`, help: `Windows no me deja prenderlo. Reiniciá la PC. ${what}`, fix: null });
    } else if (program.state === 'gave-up') {
      found.push({ key, text: `${name} no arranca`, help: `Lo intenté ${timesText(program.attempts ?? 0)} y no arranca. ${what}`, fix: { kind: 'care', target: program.id } });
    } else if (program.reason === 'not-responding' && ['jellyfin', 'qbittorrent'].includes(program.id)) {
      // A estos dos el servicio nunca los fuerza solo: puede haber alguien mirando o algo bajando.
      found.push({ key, text: `${name} no responde`, help: `Está prendido pero trabado. Solucionar lo reinicia. ${what}`, fix: { kind: 'care', target: program.id } });
    } else if (working) {
      found.push({ key, text: `${name} se cerró. Lo estoy prendiendo…`, help: what, fix: null });
    } else {
      found.push({ key, text: `${name} no responde`, help: what, fix: { kind: 'care', target: program.id } });
    }
  }
  for (const folder of care.folders ?? []) {
    if (folder.ok !== false || !CARE_FOLDER_NAME[folder.role]) continue;
    found.push({ key: `folder:${folder.role}`, text: `No encuentro la carpeta de ${CARE_FOLDER_NAME[folder.role]}`, help: 'Fijate si el disco está conectado.', fix: null });
  }
  if (care.config?.state === 'problem') {
    for (const problem of care.config.problems ?? []) {
      found.push({ key: `config:${problem.id}`, text: String(problem.text ?? 'Hay algo mal en la configuración'), help: 'Reviso la configuración y la arreglo. No toco tus películas ni tus carpetas.', fix: { kind: 'care', target: 'config' } });
    }
  }
  return found;
}

/**
 * Los problemas, del más urgente al menos. Cada uno es { key, text, help, fix }: `help` es una oración que explica qué es y fix = null o
 * { kind: 'folder-fix' | 'start-part' | 'bot-restart' | 'open-settings' | 'care', id?, target? }. Con `care` (opcional), los programas
 * que vigila el autocuidado salen de ahí, sin repetirse con `status.parts`.
 */
function homeProblems({ status, control = null, bot = null, service = null, features = null, care = null }) {
  const problems = [];
  const parts = effectiveParts(status?.parts, { bot, service, features });
  const onPurpose = new Set(control?.stoppedIds ?? []);
  const nameOf = (id) => PART_INFO[id]?.name ?? id;
  const covered = new Set((care?.programs ?? []).filter((program) => program.state !== 'unknown').map((program) => program.id));
  for (const part of parts) {
    if (part.state === 'down' || part.id === 'tailscale') continue;
    if ((part.issues ?? []).some((issue) => issue.fix === 'downloadFolder') && DOWNLOAD_FOLDER_TEXT[part.id]) {
      problems.push({
        key: `folder-fix:${part.id}`,
        text: DOWNLOAD_FOLDER_TEXT[part.id],
        help: `${part.name ?? nameOf(part.id)} no llega a la carpeta de descargas. Solucionar lo revisa y, si hace falta, la arregla.`,
        fix: { kind: 'folder-fix', id: part.id },
      });
    }
  }
  const careList = care ? careProblems(care, nameOf, onPurpose) : [];
  for (const entry of careList) if (entry.key.startsWith('part:')) problems.push(entry);
  for (const part of parts) {
    if (part.id === 'tailscale') continue; // Desconectado no es una falla: puede ser a propósito.
    if (part.state !== 'down' && part.state !== 'error') continue;
    if (part.included) continue; // Lo del bot incluido se cuenta abajo, con su propio texto.
    if (onPurpose.has(part.id)) continue;
    if (covered.has(part.id)) continue; // Ya lo cuenta el autocuidado.
    const name = part.name ?? nameOf(part.id);
    if (part.state === 'error') {
      problems.push({ key: `part:${part.id}`, text: `No pude comprobar ${name}`, help: 'No logré preguntarle si anda. Probá de nuevo en un rato.', fix: null });
    } else {
      const fix = !part.control ? null : care && CARE_PROGRAMS.includes(part.id) ? { kind: 'care', target: part.id } : { kind: 'start-part', id: part.id };
      problems.push({ key: `part:${part.id}`, text: `${name} no responde`, help: programHelp(part.id), fix });
    }
  }
  if (includedBotOn(bot) && serverOn(features, 'bot') && !onPurpose.has('bot-included')) {
    const moduleFailed = service?.modules?.find((item) => item.name === 'bot')?.state === 'failed';
    const botHelp = programHelp('bot');
    if (bot.state === 'failed' || moduleFailed) problems.push({ key: 'bot', text: 'El bot de Telegram no pudo arrancar', help: `${botHelp} Solucionar prueba prenderlo de nuevo.`, fix: { kind: 'bot-restart' } });
    else if (bot.state === 'token') problems.push({ key: 'bot', text: 'Telegram no acepta el token del bot', help: 'El token es la clave que Telegram le dio al bot. Hay que cargarlo de nuevo en Ajustes.', fix: { kind: 'open-settings' } });
    else if (bot.state === 'webhook') problems.push({ key: 'bot', text: 'El bot de Telegram ya usa otro buzón', help: 'Ese bot está conectado a otro lado. Creá uno nuevo con @BotFather y cargalo en Ajustes.', fix: { kind: 'open-settings' } });
    else if (bot.state === 'other-pc') problems.push({ key: 'bot', text: 'Otro programa está usando el bot de Telegram', help: 'Dos programas no pueden usar el mismo bot a la vez. Apagá el otro.', fix: { kind: 'open-settings' } });
  }
  for (const entry of careList) if (!entry.key.startsWith('part:')) problems.push(entry);
  const low = (status?.disks?.items ?? []).filter((disk) => disk.low);
  for (const disk of low) problems.push({ key: `disk:${disk.id}`, text: `Queda poco espacio en ${disk.id}`, help: 'Si el disco se llena, las descargas se cortan.', fix: null });
  return problems;
}

/** Los problemas que se listan en la tarjeta "Qué está pasando": ninguno si no hay conexión, no hay datos o está todo frenado. */
function homeProblemList({ reachable = true, status = null, control = null, bot = null, service = null, features = null, care = null } = {}) {
  if (!reachable || !status) return [];
  if (isAllStopped(control, effectiveParts(status.parts, { bot, service, features }), bot)) return [];
  return homeProblems({ status, control, bot, service, features, care });
}

/**
 * { level, text, fix }. `reachable` es si el servicio respondió la última vez. Con `status` nulo y `reachable` verdadero, todavía
 * se está conectando.
 */
function homeStatus({ reachable = true, status = null, control = null, bot = null, service = null, features = null, care = null } = {}) {
  if (!reachable) return { level: 'down', text: 'El servidor no responde', fix: { kind: 'retry-server' } };
  if (!status) return { level: 'wait', text: 'Conectando con la PC…', fix: null };
  const parts = effectiveParts(status.parts, { bot, service, features });
  if (isAllStopped(control, parts, bot)) return { level: 'stopped', text: 'Todo frenado', fix: null };
  const problems = homeProblems({ status, control, bot, service, features, care });
  if (!problems.length) return { level: 'ok', text: 'Todo anda', fix: null };
  const [first, ...rest] = problems;
  const more = rest.length ? ` · y ${rest.length === 1 ? '1 más' : `${rest.length} más`}` : '';
  return { level: 'warning', text: first.text + more, fix: first.fix };
}

// --- Autocuidado: lo que la app hizo sola, para Ajustes ---

/** "hace un momento", "hace 5 minutos", "hace 2 horas", "hace 3 días". */
function agoText(iso, now = Date.now()) {
  const time = iso ? new Date(iso).getTime() : NaN;
  if (!Number.isFinite(time)) return '';
  const minutes = Math.max(0, Math.floor((now - time) / 60000));
  if (minutes < 2) return 'hace un momento';
  if (minutes < 60) return `hace ${minutes} minutos`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? 'hace 1 hora' : `hace ${hours} horas`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'hace 1 día' : `hace ${days} días`;
}

/** Lo último que hizo el autocuidado (hasta `max`, el más nuevo primero), con su "hace…". */
function careHistoryRows(care, max = 5, now = Date.now()) {
  return (Array.isArray(care?.history) ? care.history : [])
    .filter((entry) => typeof entry?.text === 'string' && entry.text)
    .slice(0, max)
    .map((entry, index) => ({ key: `${entry.at}|${entry.id}|${entry.kind}|${index}`, text: entry.text, when: agoText(entry.at, now) }));
}

/** El estado del autocuidado en palabras para Ajustes: { on, text, note }. null sin `care` (servicio viejo). */
function careSettingsView(care) {
  if (!care) return null;
  const on = care.enabled === true;
  return {
    on,
    text: on ? 'Prendido' : 'Apagado',
    note: on && care.canRepair === false ? 'En esta PC solo prendo los programas que se cierran. No puedo revisar su configuración.' : null,
  };
}

// --- Pedidos ---

const ORDER_TABS = [
  ['all', 'Todos'],
  ['pend', 'Pendientes'],
  ['down', 'Bajando'],
  ['ready', 'Listas'],
  ['bad', 'Con problema'],
];

const GROUP_COLOR = { pend: 'gold', down: 'blue', ready: 'green', bad: 'yellow', paused: 'grey' };

const kindLabel = (kind) => (kind === 'tv' ? 'Serie' : 'Película');

/** "hoy", "ayer" o "hace 4 días", y vacío si no hay fecha. */
function agoDays(iso, now = Date.now()) {
  const time = iso ? new Date(iso).getTime() : NaN;
  if (!Number.isFinite(time)) return '';
  const days = Math.floor((startOfDay(now) - startOfDay(time)) / 86400000);
  if (days <= 0) return 'hoy';
  if (days === 1) return 'ayer';
  return `hace ${days} días`;
}

function startOfDay(time) {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

const capitalize = (text) => (text ? text[0].toUpperCase() + text.slice(1) : text);

/** Cuánto hace que llegó algo: "Hoy", "Ayer", "Hace 3 días". */
const arrivedLabel = (iso, now = Date.now()) => capitalize(agoDays(iso, now));

function downloadRow(item, { paused, canImport, canDelete }) {
  const pct = item.progress === null || item.progress === undefined ? null : Math.round(item.progress * 100);
  const title = item.subtitle ? `${item.title} · ${item.subtitle}` : item.title;
  const meta = [kindLabel(item.mediaType), item.quality].filter(Boolean).join(' · ');
  const left = formatTimeLeft(item.timeLeft);
  const problem = item.problems?.[0] ?? null;
  const actions = [];
  const blocked = item.trackedState === 'importBlocked';
  if (blocked && canImport && item.downloadId) actions.push({ type: 'import', label: 'Importar…', item });
  if (canDelete && item.tmdbId) actions.push({ type: 'cancel', label: 'Cancelar', id: `cola-${item.mediaType}-${item.tmdbId}`, title });
  const row = { key: `d-${item.id}`, title, meta, progress: item.progress ?? null, actions, source: 'download' };
  const failed = item.status === 'failed' || ['failed', 'failedPending'].includes(item.trackedState) || item.trackedStatus === 'error';
  if (blocked) return { ...row, group: 'bad', color: GROUP_COLOR.bad, state: 'Importación trabada', note: problem ?? 'No se pudo pasar a la biblioteca: hay que importarla a mano.' };
  if (failed) return { ...row, group: 'bad', color: GROUP_COLOR.bad, state: 'Falló', note: problem ?? 'La descarga falló.' };
  if (item.trackedStatus === 'warning' && problem) return { ...row, group: 'bad', color: GROUP_COLOR.bad, state: 'Con problema', note: problem };
  if (paused || item.status === 'paused') return { ...row, group: 'down', color: GROUP_COLOR.paused, state: 'En pausa', note: 'Sigue cuando reanudes las descargas.' };
  if (item.status === 'queued' || item.status === 'delay') return { ...row, group: 'down', color: GROUP_COLOR.down, state: 'En cola', note: 'Espera su turno.' };
  if (['importPending', 'importing'].includes(item.trackedState)) return { ...row, group: 'down', color: GROUP_COLOR.down, state: 'Pasando a la biblioteca', note: 'Ya se bajó, falta importarla.' };
  const note = left ? `Faltan ${left}` : typeof item.leftBytes === 'number' ? `Faltan ${formatBytes(item.leftBytes)}` : 'Bajando';
  return { ...row, group: 'down', color: GROUP_COLOR.down, state: pct === null ? 'Bajando' : `Bajando ${pct}%`, note };
}

const REQUEST_STATE = {
  approval: { group: 'pend', state: 'Espera aprobación', note: 'Todavía no se aprobó el pedido.' },
  approved: { group: 'pend', state: 'Pendiente', note: 'Todavía no empezó a bajar.' },
  notGrabbed: { group: 'pend', state: 'Pendiente', note: 'Todavía no está en tus fuentes. Se vuelve a buscar solo.' },
  notReleased: { group: 'pend', state: 'Pendiente', note: 'Todavía no salió.' },
  waiting: { group: 'pend', state: 'En el buzón', note: 'Espera que la PC lo tome.' },
  failed: { group: 'bad', state: 'Falló', note: 'No se pudo pedir. Probá cancelarlo y pedirlo de nuevo.' },
};

function requestRow(request, { canDelete, now }) {
  const known = REQUEST_STATE[request.status] ?? { group: 'pend', state: 'Pendiente', note: 'En proceso.' };
  const origin = request.origin === 'seerr' ? 'Seerr' : 'Telegram';
  const when = agoDays(request.createdAt, now);
  const title = request.year ? `${request.title} (${request.year})` : request.title;
  const seasons = request.seasons?.length ? ` · ${request.seasons.length === 1 ? 'temporada' : 'temporadas'} ${request.seasons.join(', ')}` : '';
  return {
    key: `r-${request.id}`,
    group: known.group,
    color: GROUP_COLOR[known.group],
    title,
    meta: [`${kindLabel(request.kind)}${seasons}`, `pedida por ${origin}`, when].filter(Boolean).join(' · '),
    state: known.state,
    progress: known.group === 'bad' ? 1 : 0,
    note: known.note,
    actions: canDelete ? [{ type: 'cancel', label: 'Cancelar', id: String(request.id), title }] : [],
    source: 'request',
  };
}

function readyRow(entry, { canDelete, now }) {
  const seasons = entry.kind === 'tv' && entry.seasons?.length === 1 ? ` · T${String(entry.seasons[0]).padStart(2, '0')}` : '';
  const title = `${entry.title}${entry.year ? ` (${entry.year})` : ''}${seasons}`;
  return {
    key: `l-${entry.key}`,
    group: 'ready',
    color: GROUP_COLOR.ready,
    title,
    meta: [kindLabel(entry.kind), entry.quality, `llegó ${agoDays(entry.arrivedAt, now) || arrivalDate(entry.arrivedAt, now)}`].filter(Boolean).join(' · '),
    state: 'Lista',
    progress: 1,
    note: 'Ya está en Jellyfin',
    actions: canDelete && entry.deletable && entry.deleteId ? [{ type: 'delete', label: 'Borrar', id: entry.deleteId, title }] : [],
    source: 'library',
    posterPath: entry.posterPath ?? null,
  };
}

/** Todas las filas de Pedidos con lo que hoy sirve el servicio: descargas, esperas, buzón y lo que ya llegó. */
function buildOrderRows({ status = null, library = null, features = null, isMobile = false, now = Date.now() } = {}) {
  const canDelete = functionOn(features, 'deleteRequests');
  const canImport = !isMobile && functionOn(features, 'manualImport');
  const rows = [];
  for (const item of status?.downloads?.items ?? []) rows.push(downloadRow(item, { paused: Boolean(status?.paused), canImport, canDelete }));
  if (status?.requests && !status.requests.error) for (const request of status.requests.items ?? []) rows.push(requestRow(request, { canDelete, now }));
  for (const entry of library?.recent ?? []) rows.push(readyRow(entry, { canDelete, now }));
  return rows;
}

function orderCounts(rows) {
  const counts = { all: rows.length, pend: 0, down: 0, ready: 0, bad: 0 };
  for (const row of rows) counts[row.group] += 1;
  return counts;
}

const filterOrders = (rows, tab) => (tab === 'all' ? rows : rows.filter((row) => row.group === tab));

/** Lo que se ve en "Pedidos en curso" de Inicio: lo que baja, espera o tiene problema, no lo que ya llegó. */
const ongoingOrders = (rows, max) => rows.filter((row) => row.group !== 'ready').slice(0, max);

/** "Llegó a Jellyfin": los más nuevos, con cuándo llegaron. */
function recentArrivals(library, max, now = Date.now()) {
  return (library?.recent ?? []).slice(0, max).map((entry) => {
    const season = entry.kind === 'tv' && entry.seasons?.length === 1 ? ` · T${entry.seasons[0]}` : '';
    return { key: entry.key, title: `${entry.title}${entry.year && entry.kind !== 'tv' ? ` (${entry.year})` : ''}${season}`, when: arrivedLabel(entry.arrivedAt, now), posterPath: entry.posterPath ?? null };
  });
}

/** Un afiche de TMDB, solo si la ruta tiene la forma esperada. Sin eso, la interfaz dibuja un marcador. */
const POSTER_URL = /^https:\/\/(image\.tmdb\.org|artworks\.thetvdb\.com)\/[\w./~%-]{1,300}$/;
/** Una ruta de TMDB ("/abc.jpg") o una dirección completa de uno de los dos sitios de imágenes conocidos. Todo lo demás, nada. */
const posterUrl = (path) => (/^\/[\w.-]+$/.test(path ?? '') ? `https://image.tmdb.org/t/p/w185${path}` : POSTER_URL.test(path ?? '') ? path : null);

// --- Centro de control: memoria y discos ---

/** "1,8 GB" (o "620 MB" si es menos de 1 GB). */
function formatGb(bytes) {
  if (typeof bytes !== 'number' || !(bytes >= 0)) return NO_DATA;
  if (bytes < 1024 ** 3) return `${number(bytes / 1024 ** 2, 0)} MB`;
  return `${number(bytes / 1024 ** 3, 1)} GB`;
}

function ramView(ram) {
  if (!ram) return null;
  const total = ram.totalBytes > 0 ? `de ${number(Math.round(ram.totalBytes / 1024 ** 3), 0)} GB, app y programas` : 'app y programas';
  const parts = [`Servicio ${formatGb(ram.serviceBytes)}`];
  if (ram.complete) parts.push(`app ${formatGb(ram.appBytes)}`, `programas ${formatGb(ram.programsBytes)}`);
  return { used: formatGb(ram.usedBytes), total, detail: parts.join(' · '), complete: Boolean(ram.complete) };
}

/** "C: Windows", o "Disco C:" si no tiene nombre. */
const diskName = (disk) => (disk.label ? `${disk.id} ${disk.label}` : `Disco ${disk.id}`);

const diskPercent = (disk) => (disk.totalBytes > 0 ? Math.round((1 - disk.freeBytes / disk.totalBytes) * 100) : 0);

function diskRows(disks) {
  return (disks?.items ?? []).map((disk) => ({ id: disk.id, name: diskName(disk), percent: diskPercent(disk), low: Boolean(disk.low), free: `${formatBytes(disk.freeBytes)} libres` }));
}

// --- Telegram ---

const BOTFATHER_STEPS = [
  'Abrí Telegram y buscá @BotFather (tiene la tilde azul).',
  'Escribile /newbot y respondé las dos preguntas: un nombre para el bot y un usuario que termine en "bot".',
  'BotFather te contesta con un texto largo con números, dos puntos y letras: ese es el token. Copialo entero.',
  'Pegalo acá abajo. También hace falta la clave gratuita de TMDB (themoviedb.org → tu cuenta → Ajustes → API): es la que busca los títulos.',
  'Tocá "Validar y guardar". Después abrí tu bot en Telegram y escribile: acá vas a poder aceptarte.',
];

/** Estado del bot en palabras, para Ajustes. */
function botSettingsText(bot) {
  if (!bot) return { level: 'down', text: 'No se pudo leer el estado del bot' };
  if (!bot.configured) return { level: 'down', text: 'Sin configurar' };
  if (!bot.enabled) return { level: 'down', text: 'Bot apagado' };
  return { level: botLevel(bot.state), text: BOT_STATE_TEXT[bot.state] ?? 'Bot prendido' };
}

// --- Versión: el último cartel de novedades que se muestra ---

/** Novedades de la versión instalada, solo esa. null si no hay. */
/** "Última comprobación: hace 5 minutos". `at` es un timestamp en ms, o null si todavía no se buscó. */
function lastCheckText(at, now = Date.now()) {
  if (!Number.isFinite(at)) return 'Todavía no se buscó en esta sesión.';
  const minutes = Math.max(0, Math.floor((now - at) / 60000));
  if (minutes < 1) return 'Última comprobación: hace un momento.';
  if (minutes < 60) return `Última comprobación: hace ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}.`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Última comprobación: hace ${hours} ${hours === 1 ? 'hora' : 'horas'}.`;
  const days = Math.floor(hours / 24);
  return `Última comprobación: hace ${days} ${days === 1 ? 'día' : 'días'}.`;
}

function currentNews(versions, info) {
  const entry = versions.find((item) => item.version === info?.version);
  return entry?.changes.length ? entry : null;
}

// --- Pedir: lo que se ve de una búsqueda y cómo queda un pedido. Reglas puras; el servicio decide qué se puede pedir. ---

const ORDER_STATUS_COLOR = { available: 'green', library: 'violet', ordered: 'gold' };

/** 166 -> "2 h 46 min"; 45 -> "45 min"; sin dato, vacío. */
function runtimeText(minutes) {
  if (!Number.isInteger(minutes) || minutes <= 0) return '';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** "Película · 2024 · 2 h 46 min" o "Serie · 2024 · 2 temporadas". */
function orderResultMeta(result) {
  const parts = [result.type === 'tv' ? 'Serie' : 'Película'];
  if (result.year) parts.push(String(result.year));
  if (result.type === 'tv') {
    const count = result.seasons?.length ?? 0;
    if (count) parts.push(count === 1 ? '1 temporada' : `${count} temporadas`);
  } else if (runtimeText(result.runtime)) {
    parts.push(runtimeText(result.runtime));
  }
  return parts.join(' · ');
}

/** Las temporadas que se pueden pedir: las que faltan si la serie ya está en Sonarr, y si no todas menos los especiales. */
function orderableSeasons(result) {
  if (result.type !== 'tv') return [];
  const all = (result.seasons ?? []).map((season) => season.number).filter((number) => number > 0);
  if (result.status === 'available') return all;
  const missing = result.missingSeasons ?? [];
  return all.length ? all.filter((number) => missing.includes(number)) : missing;
}

/** Se ofrece pedir lo disponible, y de una serie que ya está, lo que le falta. Nunca lo que ya está completo o ya pedido. */
function canOrderResult(result) {
  if (result.status === 'available') return true;
  return result.type === 'tv' && orderableSeasons(result).length > 0;
}

/** El perfil que queda elegido: el que se recordó en este dispositivo si todavía se ofrece, si no el del servicio. */
function pickOrderProfile(choices, remembered) {
  const list = choices?.profiles ?? [];
  if (remembered && list.some((profile) => profile.key === remembered)) return remembered;
  if (choices?.default && list.some((profile) => profile.key === choices.default)) return choices.default;
  return list[0]?.key ?? null;
}

const orderButtonLabel = (profileName) => (profileName ? `Pedir en ${profileName}` : 'Pedir');

/** Lo que se le dice a la persona cuando la búsqueda no pudo ir bien. `missing` son los programas que no respondieron. */
function orderSearchProblem(body, status) {
  const warnings = body?.warnings ?? [];
  const down = warnings.filter((warning) => warning.code === 'down').map((warning) => warning.source);
  if (status === 502 && warnings.length) {
    const names = warnings.map((warning) => (warning.source === 'radarr' ? 'Radarr' : 'Sonarr'));
    const all = [...new Set(names)].join(' y ');
    return { kind: 'down', text: `${all} ${names.length > 1 ? 'no responden' : 'no responde'}. Sin eso no se puede buscar.`, canStart: down };
  }
  // Fuera de casa (remote.js): el mensaje ya dice qué pasó (PC apagada, tiempo agotado, relevo caído).
  if (body?.remote && body.error) return { kind: 'error', text: body.error, canStart: [] };
  if (status === 429 || status >= 500 || !status) return { kind: 'error', text: 'No se pudo buscar ahora. Probá de nuevo en un momento.', canStart: [] };
  return { kind: 'error', text: body?.error ?? 'No se pudo buscar.', canStart: [] };
}

/** Aviso de una búsqueda que sí trajo resultados pero sin uno de los dos programas. */
function orderPartialNotice(warnings) {
  const list = warnings ?? [];
  if (!list.length) return null;
  const named = list.map((warning) => (warning.source === 'radarr' ? 'las películas' : 'las series'));
  return { text: `Solo se muestra una parte: no se pudo buscar ${[...new Set(named)].join(' ni ')}. ${list[0].message}`, canStart: list.filter((warning) => warning.code === 'down').map((warning) => warning.source) };
}

/** Qué se muestra después de pedir, con la respuesta del servicio. */
function orderResultMessage(status, body) {
  const order = body?.order;
  if (status === 201) return { kind: 'ok', text: 'Pedida. Ya la está buscando.', done: true };
  if (status === 200 && body?.duplicate) return { kind: 'info', text: 'Ya estaba pedida. No se volvió a pedir.', done: true };
  if (status === 202) return { kind: 'info', text: `Quedó en espera: ${order?.reason ?? 'se manda sola cuando vuelva el programa'}`, done: true };
  if (status === 422) return { kind: 'bad', text: body?.error ?? 'Radarr o Sonarr no aceptaron el pedido.', done: false };
  if (status === 401) return { kind: 'bad', text: 'Hace falta volver a iniciar sesión.', done: false };
  if (status === 403) return { kind: 'bad', text: body?.error ?? 'Pedir está apagado en Ajustes.', done: false };
  return { kind: 'bad', text: body?.error ?? 'No se pudo pedir.', done: false };
}

/** Cómo queda el resultado después de pedir: ya no se ofrece lo que quedó pedido. */
function resultAfterOrder(result, requestedSeasons) {
  if (result.type === 'tv' && result.status !== 'available') {
    const left = orderableSeasons(result).filter((number) => !(requestedSeasons ?? []).includes(number));
    if (left.length) return { ...result, missingSeasons: left };
  } else if (result.type === 'tv' && requestedSeasons?.length) {
    const all = orderableSeasons(result);
    if (requestedSeasons.length < all.length) return { ...result, status: 'ordered', statusText: 'Ya pedida: pendiente', missingSeasons: all.filter((number) => !requestedSeasons.includes(number)), partial: true };
  }
  return { ...result, status: 'ordered', statusText: 'Ya pedida: pendiente', missingSeasons: [] };
}

// --- Pedidos unificado: las filas salen del listado del servicio (GET /api/orders), que ya junta todo sin duplicados. ---

const ORDER_ORIGIN_TEXT = { app: 'pedida desde la app', celular: 'pedida desde el celular', telegram: 'pedida por Telegram', seerr: 'pedida por Seerr', remoto: 'Pedido desde afuera' };

function unifiedRow(item, { canDelete, canCancelLocal, canOptions, now, isMobile = false }) {
  const seasons = item.seasons?.length ? ` · ${item.seasons.length === 1 ? 'temporada' : 'temporadas'} ${item.seasons.join(', ')}` : '';
  const origin = ORDER_ORIGIN_TEXT[item.requestedBy];
  const when = item.group === 'ready' ? (item.arrivedAt ? `llegó ${agoDays(item.arrivedAt, now) || arrivalDate(item.arrivedAt, now)}` : '') : agoDays(item.createdAt, now);
  const meta = [`${kindLabel(item.kind)}${item.kind === 'tv' && item.seasons?.length ? seasons : ''}`, item.profile ?? item.quality, origin ?? null, when].filter(Boolean).join(' · ');
  const actions = [];
  if (item.group === 'bad') {
    if ((canOptions || item.importItem) && (item.searchRef || item.canChangeProfile || item.reorderRef || item.importItem || item.localId || item.cancelId)) actions.push({ type: 'options', label: isMobile ? 'Opciones' : 'Ver opciones', item });
  } else if (item.group === 'ready') {
    if (canDelete && item.deleteId) actions.push({ type: 'delete', label: 'Borrar', id: item.deleteId, title: item.title });
  } else if (item.localId && item.state === 'Pendiente' && !item.cancelId && canCancelLocal) {
    actions.push({ type: 'cancel-local', label: 'Cancelar', id: item.localId, title: item.title });
  } else if (item.cancelId && canDelete) {
    actions.push({ type: 'cancel', label: 'Cancelar', id: item.cancelId, title: item.title });
  }
  return {
    key: item.key,
    group: item.group,
    color: GROUP_COLOR[item.group] ?? 'grey',
    title: item.title,
    meta,
    state: item.state,
    progress: item.progress ?? (item.group === 'bad' ? 1 : 0),
    note: item.note,
    actions,
    source: item.source,
    posterPath: item.poster ?? item.posterPath ?? null,
  };
}

/** Todas las filas de Pedidos con el listado del servicio. Sin él (servicio viejo), se arma como antes. */
function buildUnifiedRows({ orders, features = null, isMobile = false, remote = false, now = Date.now() } = {}) {
  // Fuera de casa solo se puede cancelar lo que espera (sin contraseña): nada de borrar, importar ni cambiar el perfil.
  const canDelete = !remote && functionOn(features, 'deleteRequests');
  const canCancelLocal = functionOn(features, 'order');
  const canOptions = !remote && (functionOn(features, 'order') || functionOn(features, 'deleteRequests') || (!isMobile && functionOn(features, 'manualImport')));
  return (orders?.items ?? []).map((item) => unifiedRow(item, { canDelete, canCancelLocal, canOptions, now, isMobile }));
}

/** Qué ofrece "Ver opciones" para esta fila, según lo que el servicio dice que se puede y lo que la persona tiene encendido. */
function orderOptionsFor(item, { features = null, isMobile = false } = {}) {
  const orderOn = functionOn(features, 'order');
  const options = [];
  if (orderOn && item.searchRef) options.push('search');
  if (orderOn && (item.canChangeProfile || item.reorderRef)) options.push('profile');
  if (!isMobile && functionOn(features, 'manualImport') && item.importItem) options.push('import');
  if (item.localId && orderOn) options.push('cancel-local');
  else if (item.cancelId && functionOn(features, 'deleteRequests')) options.push('cancel');
  return options;
}

// --- Fuentes: reglas de la pantalla. El servicio decide qué se puede (pide cuenta, captcha, ya agregada); acá solo se dice. ---

const SOURCE_FILTERS = [
  ['all', 'Todas'],
  ['open', 'Abiertas'],
  ['account', 'Piden cuenta'],
];
const SOURCES_EMPTY = 'Todavía no elegiste ninguna fuente. Sin fuentes, los pedidos quedan esperando.';
const SOURCES_NOTICE = 'Con más fuentes, más pedidos se encuentran. Usá solo las que tengas derecho a usar.';
const SOURCE_COLOR = { ok: 'green', failing: 'yellow', paused: 'grey' };

/** "hace 5 min", "hace 3 horas", "ayer", "hace 4 días". Sin fecha, vacío. */
function sourceAgo(iso, now = Date.now()) {
  const time = Date.parse(iso ?? '');
  if (Number.isNaN(time)) return '';
  const minutes = Math.max(0, Math.floor((now - time) / 60000));
  if (minutes < 1) return 'hace un momento';
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? 'hace 1 hora' : `hace ${hours} horas`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'ayer' : `hace ${days} días`;
}

/** Una fuente de "Tus fuentes": luz (green, yellow o grey), lo que se dice de ella y qué dice el botón de pausa. Sin inventar datos. */
function sourceRow(source, { now = Date.now(), isMobile = false } = {}) {
  const grabs = Number.isInteger(source.grabsWeek) ? source.grabsWeek : 0;
  let note;
  if (source.state === 'paused') note = isMobile ? 'En pausa' : 'En pausa. No se usa para buscar.';
  else if (source.state === 'failing') {
    const since = sourceAgo(source.since, now);
    note = since ? `No responde desde ${since}` : 'No responde ahora';
    if (!isMobile) note += '. Se vuelve a probar sola.';
  } else {
    const parts = ['Responde'];
    if (grabs > 0) parts.push(isMobile ? `${grabs} ${grabs === 1 ? 'pedido' : 'pedidos'} esta semana` : `encontró ${grabs} ${grabs === 1 ? 'pedido' : 'pedidos'} esta semana`);
    if (source.lastTest?.ok) parts.push(`probada ${sourceAgo(source.lastTest.at, now)}`);
    note = parts.join(' · ');
  }
  return {
    key: source.id,
    name: source.name,
    color: SOURCE_COLOR[source.state] ?? 'grey',
    note,
    paused: source.state === 'paused',
    pauseLabel: source.state === 'paused' ? 'Reanudar' : 'Pausar',
  };
}

/** "Abierta · películas y series", "Pide cuenta · películas". */
function sourceKindText(entry) {
  const what = entry.movies && entry.tv ? 'películas y series' : entry.movies ? 'películas' : 'series';
  return `${entry.account ? 'Pide cuenta' : 'Abierta'} · ${what}`;
}

/**
 * Qué se ofrece en el catálogo para una fuente: 'add' (botón Agregar), 'added' (ya la tiene), 'captcha' (no se agrega desde la app)
 * o 'pc-only' (pide cuenta y esto es el celular). `notes` son avisos que se escriben debajo.
 */
function sourceCatalogAction(entry, { isMobile = false } = {}) {
  const notes = [];
  if (entry.note === 'flaresolverr') notes.push('Puede necesitar FlareSolverr, que se configura en Prowlarr.');
  if (entry.added) return { kind: 'added', label: 'Ya la tenés', notes: [] };
  if (entry.blocked === 'captcha') return { kind: 'captcha', label: 'Agregar', notes: ['Pide un captcha; se agrega desde Prowlarr, en Ajustes avanzados.'] };
  if (entry.account && isMobile) return { kind: 'pc-only', label: 'Agregar', notes: ['Se agrega desde la PC'] };
  return { kind: 'add', label: 'Agregar', notes };
}

/** El nombre del campo en el formulario: los dos más comunes, como en el diseño; los demás, tal cual los llama Prowlarr. */
function sourceFieldLabel(field) {
  const name = String(field.name).toLowerCase();
  if (name === 'username') return 'Usuario en esa fuente';
  if (name === 'password') return 'Contraseña o clave de esa fuente';
  return field.label || field.name;
}

/** Lo que dice el formulario cuando la fuente no tiene campos que pedir. */
function sourceFormHint(entry) {
  if (entry.fields?.length) return null;
  return entry.account
    ? 'Esta fuente pide una cuenta, pero la app no sabe qué datos. La app la prueba antes de agregarla; si falla, agregala desde Prowlarr.'
    : 'Esta fuente no pide datos. La app la prueba antes de agregarla.';
}

/** Solo lo que escribió la persona, sin vacíos: nunca se manda un campo que no completó. */
function sourceFieldValues(entries) {
  const values = {};
  for (const [name, value] of entries) if (typeof value === 'string' && value !== '') values[name] = value;
  return values;
}

/** La dirección de una consulta al catálogo. */
function sourcesCatalogPath({ q = '', kind = 'all', offset = 0 } = {}) {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  params.set('kind', ['all', 'open', 'account'].includes(kind) ? kind : 'all');
  params.set('offset', String(Math.max(0, Number(offset) || 0)));
  return `/api/sources/catalog?${params}`;
}

/** Suma una página de resultados a lo que ya se ve, sin repetir. */
function mergeSourceCatalog(current, page) {
  const seen = new Set(current.map((entry) => entry.key));
  return [...current, ...page.filter((entry) => !seen.has(entry.key))];
}

/** Lo que se le dice cuando no se pudo leer la lista o el catálogo. `canStart`: se ofrece "Prender Prowlarr". */
function sourcesProblem(status, body) {
  if (status === 503 && body?.code === 'down') {
    return body.stopped ? { kind: 'stopped', text: body.error, canStart: false } : { kind: 'down', text: 'Prowlarr está apagado. Sin eso no se pueden ver ni agregar fuentes.', canStart: true };
  }
  if (status === 403 && body?.code === 'feature-off') return { kind: 'off', text: 'Fuentes está apagado en Ajustes.', canStart: false };
  if (status === 401) return { kind: 'login', text: 'Hace falta volver a iniciar sesión.', canStart: false };
  return { kind: 'error', text: 'No se pudieron leer las fuentes. Probá de nuevo en un momento.', canStart: false };
}

/** El aviso después de una acción, con lo que respondió el servicio. `action`: add, test, pause, resume o remove. */
function sourceActionMessage(action, status, body, name = 'La fuente') {
  const error = body?.error;
  if (status === 0) return { kind: 'bad', text: action === 'add' ? 'No llegó la respuesta de la PC. Mirá tu lista por si quedó agregada.' : 'No llegó la respuesta de la PC.' };
  if (action === 'add') {
    if (status === 201) return { kind: 'ok', text: body?.recovered ? `Se agregó ${name}, aunque tardó en responder.` : `Se agregó ${name}. Ya se usa para buscar.` };
    if (status === 409 && body?.code === 'already-added') return { kind: 'info', text: 'Esa fuente ya está agregada.' };
    return { kind: 'bad', text: error ?? 'No se pudo agregar la fuente.' };
  }
  if (status === 404) return { kind: 'bad', text: error ?? 'Esa fuente ya no está en Prowlarr.' };
  if (status !== 200) return { kind: 'bad', text: action === 'test' && status === 422 ? `${name} no respondió. ${error ?? ''}`.trim() : error ?? 'No se pudo.' };
  if (action === 'test') return { kind: 'ok', text: `${name} responde bien.` };
  if (action === 'pause') return { kind: 'ok', text: `${name} quedó en pausa. No se usa para buscar.` };
  if (action === 'resume') return { kind: 'ok', text: `${name} volvió a usarse para buscar.` };
  return { kind: 'ok', text: `Se quitó ${name}. No se tocó nada de tus descargas ni de tu biblioteca.` };
}

/** Lo que dice el catálogo cuando no hay nada que mostrar. */
function sourcesCatalogEmpty(q, kind) {
  if (q) return `No encontramos fuentes para “${q}”. Probá con otro nombre.`;
  return kind === 'all' ? 'No hay fuentes en el catálogo.' : 'No hay fuentes de ese tipo en el catálogo.';
}
