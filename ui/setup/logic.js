// Reglas puras del asistente de instalación y de la ventana de desinstalar: sin DOM ni red. Es lo único que prueban los tests de
// estas pantallas (test/setup-logic.test.js lo carga como texto). Scripts clásicos: los nombres son globales de esta página.

const SETUP_NAV = [
  { id: 'welcome', label: 'Bienvenida' },
  { id: 'folders', label: 'Carpetas' },
  { id: 'password', label: 'Contraseña' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'permissions', label: 'Permisos' },
  { id: 'progress', label: 'Instalación' },
  { id: 'done', label: 'Listo' },
];

/** Los cinco pasos que informa el motor, con los textos del diseño. */
const INSTALL_STEPS = [
  { id: 'download', label: 'Bajar los programas' },
  { id: 'install', label: 'Instalarlos' },
  { id: 'connect', label: 'Conectarlos entre sí' },
  { id: 'quality', label: 'Crear los perfiles de calidad' },
  { id: 'check', label: 'Comprobar que todo ande' },
];

/** Al usar el servidor que ya está hay una sola cosa que hacer. */
const ADOPT_STEPS = [{ id: 'adopt', label: 'Conectar con el servidor que ya está' }];

const DEFAULT_PROGRAMS = ['Jellyfin', 'Radarr', 'Sonarr', 'Prowlarr', 'qBittorrent', 'Bazarr'];
const USER_PATTERN = /^[A-Za-z0-9._@-]{3,40}$/;

/** Qué pantalla del menú de la izquierda se marca (la de error cuenta como la de instalación). */
function navIndex(screen) {
  const id = screen === 'error' ? 'progress' : screen;
  return Math.max(0, SETUP_NAV.findIndex((item) => item.id === id));
}

function validateUser(user) {
  return USER_PATTERN.test(String(user ?? '')) ? null : 'El usuario lleva de 3 a 40 letras, números o . _ - @';
}

function validatePassword(password) {
  const length = String(password ?? '').length;
  if (length < 8) return 'La contraseña lleva al menos 8 caracteres.';
  if (length > 128) return 'La contraseña lleva como mucho 128 caracteres.';
  return null;
}

/** El estado de las dos casillas de contraseña: { ok, text }. Vacías no dicen nada. */
function passwordMatch(first, second) {
  if (!first && !second) return { ok: false, text: '' };
  if (first === second) return { ok: true, text: 'Las dos coinciden' };
  return { ok: false, text: 'Todavía no coinciden' };
}

/** Un problema del motor por casilla: { movies: texto, … }. Lo que no es de una casilla conocida va a `general`. */
// Solo lo que impide seguir: lo que no trae `level` cuenta como error. Los avisos (folderWarnings) no bloquean.
function folderProblems(problems) {
  const result = { movies: '', series: '', downloads: '', general: '' };
  for (const problem of Array.isArray(problems) ? problems : []) {
    if (problem?.level === 'info' || problem?.level === 'warn') continue;
    const role = Object.hasOwn(result, problem?.role) ? problem.role : 'general';
    const text = String(problem?.text ?? '').trim();
    if (text) result[role] = result[role] ? `${result[role]} ${text}` : text;
  }
  return result;
}

/** Los avisos del motor sobre las carpetas (poco espacio, disco de red…): se preguntan una vez, sin impedir seguir. */
function folderWarnings(problems) {
  const names = { movies: 'Películas', series: 'Series', downloads: 'Descargas' };
  return (Array.isArray(problems) ? problems : []).filter((problem) => problem?.level === 'warn' && problem.text).map((problem) => `${names[problem.role] ? `${names[problem.role]}: ` : ''}${problem.text}`);
}

// --- Los pasos de la instalación ---

/** Estado de cada paso: { id: { status: 'todo'|'running'|'done'|'failed', text, percent } }. */
function freshSteps(list) {
  return Object.fromEntries(list.map((step) => [step.id, { status: 'todo', text: '', percent: null }]));
}

/** Aplica una línea `step` del motor. Un paso que el asistente no conoce cuenta sobre el primero (el motor puede tener más detalle). */
function applyStep(steps, event, list) {
  const known = list.some((step) => step.id === event.id);
  const id = known ? event.id : list[0].id;
  const status = event.status === 'running' ? 'running' : event.status === 'failed' ? 'failed' : 'done';
  // En el servidor que ya está, un paso que termina sigue "en curso" hasta que llegue el resultado.
  const next = !known && status === 'done' ? 'running' : status;
  return { ...steps, [id]: { status: next, text: String(event.text ?? ''), percent: Number.isFinite(event.percent) ? event.percent : null } };
}

/** Marca como falló un paso: el que dijo el motor o, si no lo dijo, el que estaba en curso. */
function failStep(steps, stepId, list) {
  const target = list.some((step) => step.id === stepId) ? stepId : (list.find((step) => steps[step.id]?.status === 'running') ?? list.find((step) => steps[step.id]?.status === 'todo') ?? list[0]).id;
  return { ...steps, [target]: { ...steps[target], status: 'failed' } };
}

/** Cuánto va, de 0 a 100, y "Paso 3 de 5". */
function progressSummary(steps, list) {
  let done = 0;
  let current = null;
  for (const step of list) {
    const state = steps[step.id];
    if (state.status === 'done') done += 1;
    else if (!current && (state.status === 'running' || state.status === 'failed')) current = state;
  }
  const fraction = current?.status === 'running' && Number.isFinite(current.percent) ? current.percent / 100 : current?.status === 'running' ? 0.5 : 0;
  const percent = Math.min(100, Math.round(((done + fraction) / list.length) * 100));
  return { percent, stepNumber: Math.min(list.length, done + 1), total: list.length, done };
}

const STATUS_LABELS = { done: 'Listo', running: 'En curso', todo: 'Falta' };

/** El texto a la derecha de cada paso. Un paso de bajada que falla "se cortó"; los demás "fallaron". */
function stepStatusLabel(stepId, status) {
  if (status === 'failed') return stepId === 'download' ? 'Se cortó' : 'Falló';
  return STATUS_LABELS[status] ?? 'Falta';
}

/** "Qué hacer" ante un error, según su código. Lo que ya se hizo no se pierde. */
function whatToDo(error, { appControl = false } = {}) {
  const code = String(error?.code ?? '');
  if (appControl && error?.step === 'install' && !/admin|denied/i.test(code)) {
    return 'El Control inteligente de aplicaciones de Windows está activado y puede ser lo que frenó la instalación. Lo que ya se hizo no se pierde. Podés tocar Reintentar o instalar en otra PC.';
  }
  if (/download|network|internet|offline|timeout/i.test(code)) {
    return 'Fijate que la PC tenga internet y tocá Reintentar. Lo que ya se hizo no se pierde.';
  }
  if (/admin|permission|uac|denied|elevat/i.test(code)) {
    return 'Windows pidió permiso y no se aceptó. Tocá Reintentar y, cuando aparezca el cartel de Windows, aceptalo. Lo que ya se hizo no se pierde.';
  }
  if (/space|disk/i.test(code)) {
    return 'No alcanza el espacio en el disco. Liberá lugar y tocá Reintentar. Lo que ya se hizo no se pierde.';
  }
  return 'Tocá Reintentar. Lo que ya se hizo no se pierde. Si vuelve a fallar, tocá "Copiar el detalle" y guardalo para pedir ayuda.';
}

// --- Bienvenida ---

/** Qué le contamos en la bienvenida según lo que encontró el motor. */
function welcomeNotice(inspect) {
  const programs = Array.isArray(inspect?.programs) ? inspect.programs : [];
  const found = programs.filter((program) => program.installed).map((program) => program.name);
  const blockers = (Array.isArray(inspect?.blockers) ? inspect.blockers : []).map(String).filter(Boolean);
  return {
    blockers,
    // Retomando, lo instalado es nuestro: no se anuncia como si ya hubiera estado.
    kind: blockers.length ? 'blockers' : inspect?.resume === true ? 'new' : inspect?.mode === 'existing' ? 'existing' : inspect?.mode === 'partial' ? 'partial' : 'new',
    resume: inspect?.resume === true,
    // Usar el servidor que ya está no instala programas: ahí no hace falta avisar.
    appControl: inspect?.appControl === true && inspect?.mode !== 'existing',
    found,
  };
}

/** Los programas que falta instalar, para pedir las licencias: nombres de la lista del motor, o los de siempre. Tailscale va aparte: es opcional. */
function programsToInstall(inspect) {
  const programs = Array.isArray(inspect?.programs) ? inspect.programs : null;
  if (!programs || programs.length === 0) return DEFAULT_PROGRAMS.slice();
  return programs.filter((program) => !program.installed && program.id !== 'tailscale').map((program) => String(program.name));
}

/** "A, B y C". */
function joinNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
}

/** La dirección de Jellyfin para la tele: solo http(s) hacia la red de la casa o el mismo equipo; si no, nada. */
function jellyfinAddress(data) {
  const raw = String(data?.jellyfinUrl ?? '');
  return /^https?:\/\/[A-Za-z0-9._:\-[\]]+(\/.*)?$/.test(raw) ? raw : '';
}

// --- Versiones ---

function versionParts(text) {
  return String(text ?? '')
    .replace(/^v/, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

/** Si `candidate` es más nueva que `current`, número por número. */
function isNewerVersion(candidate, current) {
  const a = versionParts(candidate);
  const b = versionParts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

/** El aviso de versión nueva del asistente. Null si no hay nada que ofrecer (desarrollo, sin internet, sin versiones, al día). */
function newerVersionOffer(info, latest) {
  if (!info?.version || !latest?.ok || !latest.tag) return null;
  return isNewerVersion(latest.tag, info.version) ? { version: String(latest.tag).replace(/^v/, '') } : null;
}

function versionLabel(info) {
  return info?.version ? `Versión ${info.version}` : 'Versión de desarrollo';
}

// --- Desinstalar ---

/** Lo que se va a hacer, para la confirmación final. */
function uninstallSummary({ choice, programs, wipeSettings }) {
  if (choice !== 'all') return ['Se desinstala la app. El servidor (Jellyfin, Radarr y los demás) sigue andando.'];
  const lines = [`Se desinstala la app y estos programas: ${joinNames(programs.map((program) => program.name))}.`];
  if (wipeSettings) lines.push('También se borra la configuración.');
  return lines;
}

/** El texto de un programa que no se pudo quitar; `programs` es la lista del plan, para poner el nombre en vez del id. */
function failedProgramText(item, programs = []) {
  const name = programs.find((program) => program.id === item?.id)?.name ?? String(item?.id ?? 'Un programa');
  const text = String(item?.text ?? '').trim();
  return `${name}: ${text || 'no se pudo quitar. Se puede quitar desde Aplicaciones de Windows.'}`;
}
