// Conexión con la PC. Único lugar de la interfaz que conoce su dirección. En Windows siempre es esta misma PC. En el celular se
// busca: la última IP que funcionó y Tailscale, y si no, la subred propia. Depende de protocol.js (sin DOM).

const BACKEND_PORT_DEFAULT = 8797;
const REQUEST_TIMEOUT_MS = 20000;
const ACTION_TIMEOUT_MS = 90000;
const LONG_TIMEOUT_MS = 600000;
const PROBE_TIMEOUT_MS = 1500;
const SCAN_TIMEOUT_MS = 2000;
const SCAN_CONCURRENCY = 24;
const MOBILE_KEY = 'lp-cine-vault-2:celular';
const RELEASES_PAGE = 'https://github.com/mmunozpatino/lp-cine-vault-2.0/releases';
const APK_DOWNLOAD_URL = 'https://github.com/mmunozpatino/lp-cine-vault-2.0/releases/latest/download/LP-Cine-Vault-2.apk';

const pageParams = new URLSearchParams(location.search);
// Solo la vista previa de desarrollo (scripts/preview.mjs) abre la interfaz por http en 127.0.0.1 sin Capacitor ni Electron, y
// ahí `?port=` apunta al servicio simulado. En la app instalada (app://) y en el celular (Capacitor) este parámetro no existe.
const previewPort = (() => {
  if (location.protocol !== 'http:' || window.Capacitor || !/^(127\.0\.0\.1|localhost)$/.test(location.hostname)) return null;
  const port = Number(pageParams.get('port') ?? location.port);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
})();
const isPreview = previewPort !== null;
const BACKEND_PORT = previewPort ?? BACKEND_PORT_DEFAULT;
const isMobile = Boolean(window.Capacitor?.isNativePlatform?.()) || pageParams.has('celular') || pageParams.get('mobile') === '1';
document.documentElement.classList.toggle('is-mobile', isMobile);

let pcHost = isMobile && !isPreview ? null : '127.0.0.1';
let mobile = loadMobile();

function loadMobile() {
  const empty = { deviceId: null, secret: null, token: null, lastIp: null, tailscaleIp: null, subnets: [], name: '' };
  try {
    return { ...empty, ...JSON.parse(localStorage.getItem(MOBILE_KEY)) };
  } catch {
    return empty;
  }
}

function saveMobile() {
  try {
    localStorage.setItem(MOBILE_KEY, JSON.stringify(mobile));
  } catch {
    // Sin dónde guardar: se pierde el emparejamiento al cerrar, pero la app sigue andando.
  }
}

const addressOf = (port, host = pcHost) => {
  if (!isAllowedPcHost(host)) throw new Error('Dirección no permitida');
  return 'http://' + host + ':' + port;
};

/** La dirección de otro programa de la PC (su pantalla web), con la misma IP que está usando la app. */
const serviceUrl = (port) => addressOf(port);

/** Abre una web en el navegador. En Android lo hace la parte nativa, que solo acepta http y https. */
function openInBrowser(url) {
  if (window.Capacitor?.nativePromise) window.Capacitor.nativePromise('LpNetwork', 'openUrl', { url });
  else window.open(url, 'navegador');
}

/** La IP del celular en su Wi-Fi. El JavaScript no puede verla: se la pide a la parte nativa. */
async function localIpv4() {
  if (pageParams.has('ip')) return pageParams.get('ip');
  try {
    return (await window.Capacitor.nativePromise('LpNetwork', 'getLocalIpv4', {})).ip ?? null;
  } catch {
    return null;
  }
}

/** reachable: si llegó al servicio. unauthorized: si hace falta iniciar sesión. */
class BackendError extends Error {
  constructor(reachable, unauthorized = false) {
    super(reachable ? 'El servicio respondió con un error' : 'No se llegó al servicio');
    this.reachable = reachable;
    this.unauthorized = unauthorized;
  }
}

/** El pedido tal cual, con la sesión del celular si la hay. `token: null` lo manda sin sesión. */
function rawRequest(host, path, { method = 'GET', body, timeoutMs = REQUEST_TIMEOUT_MS, token = mobile.token } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (isMobile && token) headers.Authorization = 'Bearer ' + token;
  return fetch(addressOf(BACKEND_PORT, host) + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// Rutas que no llevan sesión: si una de estas da 401 no tiene sentido renovarla.
const NO_RENEW_PATHS = ['/api/session/', '/api/login', '/api/identify', '/api/pair/'];

async function apiRequest(host, path, options = {}) {
  // Fuera de casa (remote.js) no hay dirección de la PC: lo que se pide sin una pasa por el relevo, y solo si es una de las cinco
  // operaciones del contrato. Las pruebas de red con una IP concreta (buscar la PC) siguen yendo por la red local.
  if (remoteMode && !host) return remoteFetch(path, { method: options.method, body: options.body });
  const response = await rawRequest(host, path, options);
  // Sesión vencida en un celular vinculado: pide una nueva demostrando su secreto, sin contraseña, y repite el pedido una vez.
  if (response.status !== 401 || !isMobile || !mobile.deviceId || !mobile.secret || NO_RENEW_PATHS.some((prefix) => path.startsWith(prefix))) return response;
  if ((await renewSession(host)) !== 'ok') return response;
  return rawRequest(host, path, options);
}

/** Cómo salió la última renovación de sesión: 'ok', 'unknown' (la PC ya no lo conoce), 'unsupported' (PC vieja), 'failed' o 'none'. */
let lastRenewal = 'none';
let renewing = null;

function renewSession(host = pcHost) {
  renewing ??= doRenewSession(host)
    .then((outcome) => {
      lastRenewal = outcome;
      return outcome;
    })
    .finally(() => {
      renewing = null;
    });
  return renewing;
}

async function doRenewSession(host) {
  if (!host || !mobile.deviceId || !mobile.secret) return 'none';
  try {
    const asked = await rawRequest(host, '/api/session/challenge', { method: 'POST', body: { deviceId: mobile.deviceId }, token: null });
    const first = await asked.json().catch(() => ({}));
    if (asked.status === 403 && first.code === 'unknown-device') return 'unknown';
    if (asked.status === 404) return 'unsupported';
    if (!asked.ok || typeof first.challenge !== 'string') return 'failed';
    const proof = await hmacHex(mobile.secret, 'session|' + first.challenge);
    const answered = await rawRequest(host, '/api/session/renew', { method: 'POST', body: { deviceId: mobile.deviceId, challenge: first.challenge, proof }, token: null });
    const second = await answered.json().catch(() => ({}));
    if (answered.status === 403 && second.code === 'unknown-device') return 'unknown';
    if (!answered.ok || typeof second.token !== 'string') return 'failed';
    mobile.token = second.token;
    saveMobile();
    return 'ok';
  } catch {
    return 'failed';
  }
}

/** { status, json } sin tirar por un error HTTP: lo decide quien llama. Tira solo si no se llegó a la PC. */
async function apiJson(path, options = {}) {
  const response = await apiRequest(pcHost, path, options);
  let json = {};
  try {
    json = await response.json();
  } catch {
    json = {};
  }
  return { status: response.status, json };
}

/** El JSON de un pedido que tiene que salir bien, o un error con el mensaje del servicio. */
async function apiOk(path, options = {}) {
  const { status, json } = await apiJson(path, options);
  if (status < 200 || status >= 300) throw Object.assign(new Error(json.error ?? json.message ?? 'No se pudo'), { status, body: json });
  return json;
}

async function fetchStatus() {
  if (!pcHost) throw new BackendError(false);
  let response;
  try {
    response = await apiRequest(pcHost, '/api/status');
  } catch {
    throw new BackendError(false);
  }
  if (response.status === 401) throw new BackendError(true, true);
  if (!response.ok) throw new BackendError(true);
  return response.json();
}

/** Un dato extra del servicio. Si no se puede leer, null: la pantalla sigue con lo que tiene. */
async function fetchOptional(path, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (!pcHost && !remoteMode) return null;
  try {
    const response = await apiRequest(pcHost, path, { timeoutMs });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/** Comprueba que en esa dirección esté nuestra PC: sin el secreto no puede responder bien. */
async function isOurPc(host, timeoutMs) {
  if (!isAllowedPcHost(host)) return false;
  try {
    const clientNonce = randomHex(16);
    const response = await apiRequest(host, '/api/identify', {
      method: 'POST',
      body: { deviceId: mobile.deviceId, clientNonce },
      timeoutMs,
    });
    if (!response.ok) return false;
    const { proof } = await response.json();
    return proof === (await hmacHex(mobile.secret, 'pc|' + clientNonce));
  } catch {
    return false;
  }
}

function usePc(host) {
  pcHost = host;
  if (isPrivateLan(host)) {
    mobile.lastIp = host;
    const subnet = subnetOf(host);
    if (subnet && !mobile.subnets.includes(subnet)) mobile.subnets.push(subnet);
  }
  saveMobile();
}

/**
 * Busca la PC. Prueba la última IP y Tailscale a la vez, y prefiere la LAN. La subred se recorre sola solo si ya encontró la
 * PC ahí: una red ajena se recorre únicamente con force, el botón "Buscar PC".
 */
async function findPc({ force = false } = {}) {
  const [lanOk, tailscaleOk] = await Promise.all(
    [mobile.lastIp, mobile.tailscaleIp].map((host) => (host ? isOurPc(host, PROBE_TIMEOUT_MS) : false)),
  );
  if (lanOk) return usePc(mobile.lastIp), mobile.lastIp;
  if (tailscaleOk) return usePc(mobile.tailscaleIp), mobile.tailscaleIp;
  const subnet = subnetOf(await localIpv4());
  if (!subnet || !(force || mobile.subnets.includes(subnet))) return null;
  const found = await findFirst(subnetHosts(subnet), (host) => isOurPc(host, SCAN_TIMEOUT_MS), SCAN_CONCURRENCY);
  if (found) usePc(found.host);
  return found?.host ?? null;
}

let pairProblem = '';

/** Primer paso del emparejamiento: solo vale el equipo que demuestre conocer el código. */
async function pairStart(host, code, timeoutMs) {
  try {
    const clientNonce = randomHex(16);
    const response = await apiRequest(host, '/api/pair/start', { method: 'POST', body: { clientNonce }, timeoutMs });
    if (!response.ok) {
      pairProblem = 'La PC responde, pero no tiene un código activo. Creá uno en la app de Windows: sirve una vez y vence en 10 minutos.';
      return null;
    }
    const { serverNonce, proof } = await response.json();
    if (proof !== (await hmacHex(code, 'pc|' + clientNonce + '|' + serverNonce))) {
      pairProblem = 'La PC responde, pero el código no coincide. Revisalo o creá uno nuevo.';
      return null;
    }
    return { host, clientNonce, serverNonce };
  } catch {
    pairProblem = 'No llegué a ' + host + '. Revisá la dirección, que la PC esté prendida y, si es de Tailscale (100.x), que esté conectado en este dispositivo.';
    return null;
  }
}

async function pairWithCode(rawCode, typedHost, rawName = '') {
  const name = String(rawName).trim().slice(0, 60);
  const manualHost = normalizeHost(typedHost);
  const code = normalizeCode(rawCode);
  if (code.length !== 12) throw new Error('El código tiene 12 caracteres');
  let found;
  if (manualHost) {
    if (!isAllowedPcHost(manualHost)) throw new Error('Esa dirección no es de una red privada ni de Tailscale');
    found = await pairStart(manualHost, code, REQUEST_TIMEOUT_MS);
    if (!found) throw new Error(pairProblem);
  } else {
    const subnet = subnetOf(await localIpv4());
    if (!subnet) throw new Error('No pude ver la red del celular. Escribí la dirección de la PC.');
    found = (await findFirst(subnetHosts(subnet), (host) => pairStart(host, code, SCAN_TIMEOUT_MS), SCAN_CONCURRENCY))?.value;
  }
  if (!found) throw new Error('No encontré la PC con ese código. Revisá el código, que esté en la misma red y la regla del firewall.');

  const { host, clientNonce, serverNonce } = found;
  const nonces = clientNonce + '|' + serverNonce;
  const response = await apiRequest(host, '/api/pair/finish', {
    method: 'POST',
    body: { clientNonce, serverNonce, proof: await hmacHex(code, 'device|' + nonces), name: name || 'Celular Android' },
  });
  if (!response.ok) throw new Error('La PC rechazó el emparejamiento');
  const { deviceId, sealedSecret, token } = await response.json();
  // Vincular alcanza: la PC ya manda la sesión, sin usuario ni contraseña.
  mobile = { ...mobile, deviceId, secret: xorHex(sealedSecret, await hmacHex(code, 'seal|' + nonces)), token: typeof token === 'string' ? token : null, name };
  usePc(host);
}

// --- Pedir permiso a la PC (red local, sin código) ---

/** Si en esa dirección hay una PC de LP Cine Vault 2.0: { accepting }, o null. */
async function pairHelloAt(host, timeoutMs) {
  if (!isAllowedPcHost(host)) return null;
  try {
    const response = await rawRequest(host, '/api/pair/hello', { timeoutMs, token: null });
    return response.ok ? parsePairHello(await response.json()) : null;
  } catch {
    return null;
  }
}

/** Busca PCs en la subred del celular (en la vista previa, solo el servicio simulado). `onFound({ host, value })` por cada una. */
async function pairDiscover({ onFound, isCancelled }) {
  let hosts;
  if (isPreview) hosts = ['127.0.0.1'];
  else {
    const subnet = subnetOf(await localIpv4());
    if (!subnet) throw new Error('No pude ver la red del celular. Conectalo al Wi-Fi de tu casa o escribí la dirección de la PC.');
    hosts = subnetHosts(subnet);
  }
  return findAll(hosts, (host) => pairHelloAt(host, SCAN_TIMEOUT_MS), SCAN_CONCURRENCY, onFound, isCancelled);
}

/**
 * Manda el pedido de permiso en dos pasos (compromiso y revelación): primero solo el hash de la clave pública, y recién con la clave de
 * la PC en mano se revela la propia. Devuelve lo que hace falta para seguirlo, con el código de comprobación que la PC también muestra.
 */
async function pairRequestStart(host, name) {
  const keys = await pairNewKeys();
  const response = await rawRequest(host, '/api/pair/request', { method: 'POST', body: { name, commit: await pairCommit(keys.pubRaw) }, token: null });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(json.error ?? 'La PC no aceptó el pedido');
  const pcPub = b64uDecode(json.pub);
  if (pcPub?.length !== 65 || pcPub[0] !== 4 || !/^[a-f0-9]{32}$/.test(json.requestId ?? '')) throw new Error('La PC respondió algo que no entiendo');
  const revealed = await rawRequest(host, '/api/pair/request/' + json.requestId + '/reveal', { method: 'POST', body: { pub: b64uEncode(keys.pubRaw) }, token: null });
  if (!revealed.ok) throw new Error('La PC no aceptó el pedido. Probá de nuevo.');
  const derived = await pairDeriveKeys(keys.privateKey, pcPub);
  return { host, requestId: json.requestId, code: await pairVerifyCode(keys.pubRaw, pcPub), ...derived };
}

/** Pregunta cómo va el pedido: 'pending', 'expired' (venció o la PC no lo permitió) o { deviceId, secret, token } si lo permitió. */
async function pairRequestPoll(session) {
  let response;
  try {
    const proof = await pairStatusProof(session.proofKey, session.requestId);
    response = await rawRequest(session.host, '/api/pair/request/' + session.requestId + '/status', { method: 'POST', body: { proof }, token: null, timeoutMs: 8000 });
  } catch {
    return 'pending'; // una falla de la red no es un "no": se sigue esperando hasta que venza
  }
  if (response.status === 404 || response.status === 403) return 'expired';
  if (!response.ok) return 'pending';
  const json = await response.json().catch(() => ({}));
  if (json.status !== 'approved') return 'pending';
  return pairOpenResult(session.sealKey, session.requestId, json);
}

/** La PC permitió el pedido: el celular queda vinculado igual que con el QR (mismo formato guardado). */
function pairComplete(session, result, name) {
  mobile = { ...mobile, deviceId: result.deviceId, secret: result.secret, token: result.token, name };
  usePc(session.host);
}

async function login(user, password) {
  const response = await apiRequest(pcHost, '/api/login', {
    method: 'POST',
    body: { deviceId: mobile.deviceId, user, password },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? 'No se pudo iniciar sesión');
  mobile.token = body.token;
  saveMobile();
}

async function logout() {
  try {
    await apiRequest(pcHost, '/api/logout', { method: 'POST' });
  } catch {
    // Sin conexión: igual se olvida la sesión de este lado.
  }
  mobile.token = null;
  saveMobile();
}

function forgetPc() {
  saveRemoteCreds(null); // sin emparejamiento no hay con quién hablar por el relevo
  mobile = { deviceId: null, secret: null, token: null, lastIp: null, tailscaleIp: null, subnets: [], name: mobile.name };
  pcHost = null;
  saveMobile();
}

/** Se llama con cada estado: guarda las IP actuales y vuelve a la LAN si se conectó por Tailscale. */
async function rememberNetwork(network) {
  if (!network) return;
  if (network.tailscaleIp) mobile.tailscaleIp = network.tailscaleIp;
  if (network.lanIp && network.lanIp !== mobile.lastIp) mobile.lastIp = network.lanIp;
  saveMobile();
  if (pcHost === mobile.tailscaleIp && mobile.lastIp && (await isOurPc(mobile.lastIp, PROBE_TIMEOUT_MS))) {
    usePc(mobile.lastIp);
  }
}

const canScanQr = () => isMobile && Boolean(window.Capacitor?.nativePromise);

/** Abre el lector de QR de Android. Devuelve el texto, o null si se canceló. */
async function scanQr() {
  const result = await window.Capacitor.nativePromise('LpNetwork', 'scanQr', {});
  return result.canceled ? null : result.text ?? null;
}

/** Si la cámara del celular abrió la app con el QR, trae el enlace, una sola vez. */
async function takePairLink() {
  if (!window.Capacitor?.nativePromise) return null;
  try {
    return parsePairLink((await window.Capacitor.nativePromise('LpNetwork', 'takePairLink', {})).url);
  } catch {
    return null;
  }
}
