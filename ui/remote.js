// "Fuera de casa" en el celular: cuando no se encuentra la PC en la red y el celular tiene credenciales, los pedidos de Pedir y
// Pedidos viajan cifrados por el relevo de Cloudflare. Las reglas puras (mensaje, AAD, validaciones) están en remote-logic.js.
// Este archivo guarda las credenciales en el almacenamiento de la app (clave propia, aparte del emparejamiento y del estado
// general), manda los pedidos de a uno y decide cuándo se está "fuera de casa". Depende de conn.js y de remote-logic.js.

const REMOTE_KEY = 'lp-cine-vault-2:fuera';
const REMOTE_TIMEOUT_MS = 30000;
const REMOTE_HOME_FULL_EVERY = 8; // cada tantas consultas (unos 2 minutos) se recorre también la red de casa
const REMOTE_REPO_URL = 'https://github.com/mmunozpatino/lp-cine-vault-2.0/tree/main/remote';

const remoteOptions = () => ({ allowLoopback: isPreview });

let remoteMode = false;
let remoteProblem = null; // { code, message } del último pedido por el relevo que falló; null si el último salió bien
let remoteQueue = Promise.resolve();
let remoteTicks = 0;
let remoteCreds = loadRemoteCreds();

function loadRemoteCreds() {
  try {
    return parseRemoteCredentials(JSON.parse(localStorage.getItem(REMOTE_KEY)), remoteOptions());
  } catch {
    return null;
  }
}

/** Guarda las credenciales y el contador. Devuelve false si no se pudo guardar (entonces no se manda nada). */
function saveRemoteCreds(creds) {
  try {
    if (creds) localStorage.setItem(REMOTE_KEY, JSON.stringify(creds));
    else localStorage.removeItem(REMOTE_KEY);
    remoteCreds = creds;
    return true;
  } catch {
    return false;
  }
}

const remoteCredsReady = () => isMobile && Boolean(remoteCreds);

/**
 * Guarda lo que devolvió /api/remote/my-phone. Tira si no tiene el formato. Si la PC devolvió la misma clave, el contador sigue
 * donde estaba (la PC solo acepta números más altos que el último); con una clave nueva, empieza de cero.
 */
function activateRemote(json) {
  const creds = parseRemoteCredentials({ ...json, n: 0 }, remoteOptions());
  if (!creds) throw new Error('La PC devolvió datos que no se pueden usar. Probá de nuevo.');
  const same = remoteCreds && remoteCreds.d === creds.d && remoteCreds.k === creds.k;
  if (!saveRemoteCreds({ ...creds, n: same ? remoteCreds.n : 0 })) throw new Error('No se pudo guardar en este celular.');
}

function deactivateRemote() {
  saveRemoteCreds(null);
  if (remoteMode) leaveRemoteMode();
}

// --- Mandar un pedido ---

function remoteResponse(status, json) {
  return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
}

function remoteFailure(code) {
  remoteProblem = { code, message: remoteMessage(code) };
  return remoteResponse(code === 'timeout' ? 504 : 503, { error: remoteProblem.message, code, remote: true });
}

async function remoteSend(call) {
  const creds = remoteCreds;
  if (!creds) return remoteFailure('bad');
  // El contador se guarda ANTES de mandar: si la app se cierra a mitad de camino, nunca se repite un número.
  const n = creds.n + 1;
  if (!saveRemoteCreds({ ...creds, n })) return remoteFailure('bad');
  let reply;
  try {
    const body = await buildRemoteRequest(creds, n, call);
    const response = await fetch(`${creds.u}/h/${creds.h}/r`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
    });
    let json = {};
    try {
      json = await response.json();
    } catch {
      json = {};
    }
    if (!response.ok) return remoteFailure(remoteFailureCode(response.status, json));
    reply = await openRemoteReply(creds, n, json);
  } catch (error) {
    return remoteFailure(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : error instanceof TypeError ? 'relay-down' : 'bad');
  }
  remoteProblem = null;
  return remoteResponse(reply.status, reply.body);
}

/**
 * Lo que apiRequest (conn.js) usa en modo remoto. Solo pasan las cinco operaciones del contrato; cualquier otra llamada tira un
 * error antes de tocar la red, igual que si la PC no respondiera. Se manda de a un pedido por vez y en orden: la PC solo acepta
 * números de contador crecientes.
 */
function remoteFetch(path, { method = 'GET', body } = {}) {
  const call = remoteCallFor(method, path, body);
  if (!call) return Promise.reject(new Error(remoteMessage('not-allowed')));
  const job = remoteQueue.then(() => remoteSend(call));
  remoteQueue = job.catch(() => {});
  return job;
}

// --- Entrar y salir del modo "fuera de casa" ---

function enterRemoteMode() {
  if (remoteMode || !remoteCredsReady()) return;
  remoteMode = true;
  remoteProblem = null;
  remoteTicks = 0;
  pcHost = null;
  app.status = null;
  app.orders = null;
  app.reachable = true;
  document.documentElement.classList.add('remote-mode');
  closeGate();
  hideSplash();
  if (['pedir', 'pedidos', 'ajustes'].includes(app.view)) renderAll();
  else goTo('pedir');
  refresh({ force: true });
}

function leaveRemoteMode() {
  if (!remoteMode) return;
  remoteMode = false;
  remoteProblem = null;
  document.documentElement.classList.remove('remote-mode');
  app.orders = null;
  app.rows = [];
  failures = 0;
  if (!pcHost && isPreview) pcHost = '127.0.0.1';
  renderAll();
  refresh({ force: true });
}

/** ¿Volvió a estar al alcance la PC de casa? Prueba la última IP y la de Tailscale; de vez en cuando recorre también la red de casa. */
async function remoteHomeCheck({ full = false } = {}) {
  if (isPreview) {
    try {
      return (await apiRequest('127.0.0.1', '/api/status', { timeoutMs: PROBE_TIMEOUT_MS })).ok;
    } catch {
      return false;
    }
  }
  const hosts = [mobile.lastIp, mobile.tailscaleIp].filter(Boolean);
  const results = await Promise.all(hosts.map((host) => isOurPc(host, PROBE_TIMEOUT_MS)));
  const at = results.findIndex(Boolean);
  if (at >= 0) {
    usePc(hosts[at]);
    return true;
  }
  return full ? Boolean(await findPc()) : false;
}

/** La consulta periódica en modo remoto: primero mira si se volvió a casa y, si no, trae los pedidos (solo estando en Pedidos). */
async function refreshRemote() {
  hideSplash();
  remoteTicks += 1;
  if (await remoteHomeCheck({ full: remoteTicks % REMOTE_HOME_FULL_EVERY === 0 })) {
    leaveRemoteMode();
    return;
  }
  if (!remoteMode) return;
  if (app.view === 'pedidos' || !app.orders) {
    const orders = await fetchOptional('/api/orders', REMOTE_TIMEOUT_MS);
    if (orders && remoteMode) {
      app.orders = orders;
      app.ordersAt = Date.now();
    }
  }
  renderAll();
}

/** Botón "Estoy en casa": busca la PC en la red ahora mismo, recorriendo la subred. */
async function remoteLookForHome() {
  const found = isPreview ? await remoteHomeCheck() : await findPc({ force: true });
  if (found) leaveRemoteMode();
  return Boolean(found);
}

/** Solo la vista previa: los escenarios `remote*` cargan unas credenciales de mentira (con una clave inventada) del servicio simulado. */
async function seedPreviewRemote() {
  if (!isPreview || !/^remote/.test(pageParams.get('scenario') ?? '')) return;
  try {
    const response = await fetch(`http://127.0.0.1:${BACKEND_PORT}/__preview/remote.json`, { cache: 'no-store' });
    const creds = parseRemoteCredentials(await response.json(), remoteOptions());
    if (creds) saveRemoteCreds(creds);
  } catch {
    // Sin servicio simulado no hay nada que cargar.
  }
}
