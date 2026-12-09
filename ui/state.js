// Lo que la interfaz sabe de la PC en este momento. Lo llena main.js con cada consulta y lo leen las pantallas.

const app = {
  status: null, // GET /api/status
  reachable: true, // si el servicio respondió la última vez
  receivedAt: 0,
  control: null, // GET /api/control (solo PC)
  bot: null, // GET /api/bot (el bot incluido)
  service: null, // GET /api/service
  care: null, // GET /api/care (autocuidado); null si el servicio es viejo (404) o falló
  library: null, // GET /api/library (lo que llegó)
  remote: null, // GET /api/remote (Fuera de casa); { unavailable: true } si el servicio es viejo o falló
  orders: null, // GET /api/orders: todo lo pedido en un listado sin duplicados (null si el servicio no lo tiene)
  libraryAt: 0,
  serverInfo: null, // GET /api/server-info (lo que usa el servidor)
  serverInfoAt: 0,
  candidate: null, // el último que le escribió al bot
  view: 'inicio',
  busyParts: new Map(), // id -> 'start' | 'stop' mientras la PC lo hace
  results: new Map(), // id -> { ok, message, until }
  updateJobs: new Map(), // id -> trabajo de actualización de Radarr, Sonarr o Prowlarr
  downloadsBusy: false,
  downloadsResult: null,
  power: 'idle', // Centro de control: 'idle', 'asking' o 'busy'
  update: null, // la actualización encontrada: { state, version, url, notes }
  lastUpdateCheck: null, // cuándo se buscó por última vez (ms), sin contar los errores de red
  gateOpen: false,
};

const ACTION_RESULT_MS = 60000;

const currentFeatures = () => app.status?.features ?? null;
// Fuera de casa (remote.js) solo se puede pedir: no hay estado de la PC, y lo demás no sale del celular.
const canDo = (id) => (remoteMode ? id === 'order' : functionOn(currentFeatures(), id));
const programOn = (id) => !remoteMode && serverOn(currentFeatures(), id);

/** Los programas como los ve la interfaz (con el bot incluido en lugar del instalado, si está prendido). */
const shownParts = () => effectiveParts(app.status?.parts, { bot: app.bot, service: app.service, features: currentFeatures() });
const partById = (id) => shownParts().find((part) => part.id === id) ?? null;

/** Está "todo frenado" de verdad: se frenó a propósito y nada de eso volvió a andar. */
const allStopped = () => !isMobile && isAllStopped(app.control, shownParts(), app.bot);

/** Quién es el administrador, para nombrarlo al pedir su contraseña. */
function adminPasswordLabel() {
  const user = app.status?.admin?.user;
  return user ? `Contraseña de administrador (${user})` : 'Contraseña de administrador';
}
