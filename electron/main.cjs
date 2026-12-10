const fs = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const http = require('node:http');
const { app, BrowserWindow, ipcMain, Menu, nativeImage, net, Notification, protocol, shell, Tray } = require('electron');
const { startBackend, stopBackend } = require('./backend.cjs');
const { isReleaseUrl, isSeerrUrl, isServiceUrl } = require('./seerr-url.cjs');
const { closeAction, isHiddenStart, loginItemSettings } = require('./startup.cjs');
const { installLatest, latestRelease, latestTagWithNet, launchInstaller } = require('./updater.cjs');
const paths = require('../backend/paths.cjs');
const { runHeadless, engineScriptPath } = require('./engine.cjs');
const { needsSetup, parseLaunch, startupMode } = require('./launch.cjs');
const { createSetupWindows } = require('./setup.cjs');
const { createPairNotifier, notificationText } = require('./pair-notify.cjs');

// La interfaz se sirve como app://lp-cine-vault-2, el único origen que acepta el backend. No se marca
// como `secure`: la app va a pedirle datos por HTTP a la IP de LAN, y un origen seguro lo bloquearía.
const APP_HOST = 'lp-cine-vault-2';
const APP_URL = `app://${APP_HOST}/index.html`;
const UI_DIR = path.join(__dirname, '..', 'ui');
const ICON_PATH = path.join(__dirname, '..', 'build', 'icon.png');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, supportFetchAPI: true } },
]);

// Si se abrió desde una consola que ya se cerró, anotar algo ahí falla: sin esto, Electron muestra un error y se traba.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});

const hardened = { contextIsolation: true, sandbox: true, nodeIntegration: false };

let mainWindow = null;
let seerrWindow = null;
let tray = null;
// True once the app is really quitting (tray "Salir", an update, Windows shutting down): the X stops hiding.
let quitting = false;

function serveUi(request) {
  const url = new URL(request.url);
  // Una carpeta (app://…/setup/) sirve su index.html.
  const pathname = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;
  const file = path.normalize(path.join(UI_DIR, decodeURIComponent(pathname)));
  if (url.host !== APP_HOST || !file.startsWith(UI_DIR + path.sep)) {
    return new Response('No existe', { status: 404 });
  }
  // Sin versión publicada falta ui/version.json: es un "no existe", no un error.
  return net.fetch(pathToFileURL(file).toString()).catch(() => new Response('No existe', { status: 404 }));
}

function openExternally(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

/** Seerr va en su propia ventana y sesión, con su login. Lo que salga de Seerr se abre en el navegador. */
function openSeerr(url) {
  if (seerrWindow) {
    seerrWindow.loadURL(url);
    seerrWindow.show();
    seerrWindow.focus();
    return;
  }
  const origin = new URL(url).origin;
  const isSameOrigin = (target) => {
    try {
      return new URL(target).origin === origin;
    } catch {
      return false;
    }
  };
  seerrWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Seerr',
    autoHideMenuBar: true,
    webPreferences: { ...hardened, partition: 'persist:seerr' },
  });
  seerrWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isSameOrigin(target)) seerrWindow.loadURL(target);
    else openExternally(target);
    return { action: 'deny' };
  });
  seerrWindow.webContents.on('will-navigate', (event, target) => {
    if (!isSameOrigin(target)) {
      event.preventDefault();
      openExternally(target);
    }
  });
  seerrWindow.on('closed', () => {
    seerrWindow = null;
  });
  seerrWindow.loadURL(url);
}

function createMainWindow({ hidden, hash = '' }) {
  mainWindow = new BrowserWindow({
    show: !hidden,
    icon: ICON_PATH,
    width: 1180,
    height: 860,
    minWidth: 380,
    minHeight: 500,
    title: 'LP Cine Vault 2.0',
    webPreferences: { ...hardened, preload: path.join(__dirname, 'preload.cjs') },
  });
  // La interfaz pide el navegador con window.open(url, 'navegador'); sin ese nombre, abre Seerr en su ventana.
  mainWindow.webContents.setWindowOpenHandler(({ url, frameName }) => {
    if (frameName === 'navegador') {
      if (isServiceUrl(url) || isReleaseUrl(url)) shell.openExternal(url);
    } else if (isSeerrUrl(url)) {
      openSeerr(url);
    }
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  // Installed, the X hides the window to the tray: the backend keeps serving the phone.
  mainWindow.on('close', (event) => {
    if (closeAction({ packaged: app.isPackaged, quitting }) === 'hide') {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  // Windows is logging off or shutting down: let the window close so it doesn't block it.
  mainWindow.on('session-end', () => {
    quitting = true;
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.loadURL(APP_URL + hash);
}

function showMainWindow() {
  if (!mainWindow) {
    createMainWindow({ hidden: false });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function quitApp() {
  quitting = true;
  app.quit();
}

/** Tray icon: click opens the window; its menu shows the version, looks for updates, opens it or really quits the app. */
function createTray() {
  if (tray) return;
  const source = nativeImage.createFromPath(ICON_PATH);
  const image = nativeImage.createEmpty();
  if (!source.isEmpty()) {
    for (const scaleFactor of [1, 2]) {
      const size = 16 * scaleFactor;
      image.addRepresentation({ scaleFactor, width: size, height: size, buffer: source.resize({ width: size, height: size, quality: 'best' }).toPNG() });
    }
  }
  tray = new Tray(image);
  tray.setToolTip('LP Cine Vault 2.0');
  const version = currentVersion();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Abrir LP Cine Vault 2.0', click: showMainWindow },
      { type: 'separator' },
      { label: version ? `Versión ${version}` : 'Versión de desarrollo', enabled: false },
      { label: 'Buscar actualizaciones', click: checkUpdatesFromTray },
      { type: 'separator' },
      { label: 'Salir', click: quitApp },
    ]),
  );
  tray.on('click', showMainWindow);
}

/** "Buscar actualizaciones" de la bandeja: abre Ajustes y la interfaz hace la misma búsqueda que su botón. */
function checkUpdatesFromTray() {
  showMainWindow();
  const send = () => mainWindow?.webContents.send('lp:check-updates');
  if (mainWindow?.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', () => setTimeout(send, 500));
  else send();
}

// --- Pedidos de vinculación de un celular ("Pedir permiso") ---
// Con la ventana a la vista, la interfaz muestra sola el diálogo. Con la ventana oculta en la bandeja, el proceso principal mira los
// pedidos cada pocos segundos y muestra un aviso de Windows; al tocarlo se abre la app en ese diálogo. Nunca se abre sola ni aprueba.

/** Los pedidos esperando, que el servicio da solo a la app de esta PC (mismo Origin que /api/setup). */
function fetchPairRequests() {
  return new Promise((resolve) => {
    const request = http.request(
      { host: '127.0.0.1', port: paths.servicePort(), path: '/api/pair/requests', method: 'GET', headers: { Origin: `app://${APP_HOST}` }, timeout: 3000 },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          if (text.length < 65536) text += chunk;
        });
        response.on('end', () => {
          try {
            resolve(response.statusCode === 200 ? JSON.parse(text).requests ?? [] : []);
          } catch {
            resolve([]);
          }
        });
      },
    );
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve([]));
    request.end();
  });
}

const pairNotifier = createPairNotifier({
  fetchRequests: fetchPairRequests,
  isWindowShown: () => Boolean(mainWindow && mainWindow.isVisible() && !mainWindow.isMinimized()),
  show: (request) => {
    if (!Notification.isSupported()) return;
    const notification = new Notification({ ...notificationText(request), icon: ICON_PATH });
    notification.on('click', openPairRequestsFromNotice);
    notification.show();
  },
});

/** Al tocar el aviso: muestra la ventana y le pide a la interfaz que busque el pedido y abra su diálogo. */
function openPairRequestsFromNotice() {
  showMainWindow();
  const send = () => mainWindow?.webContents.send('lp:pair-request');
  if (mainWindow?.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', () => setTimeout(send, 500));
  else send();
}

/** La versión de esta app, de build-info.json. Sin ese archivo es de desarrollo. */
function currentVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(UI_DIR, 'build-info.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

let updating = false;

/**
 * Baja e instala la última versión (verificada). `sender` es la página que lo pidió (para mostrarle el avance); quien llama ya
 * comprobó que sea de la app. `installerArgs`: por defecto `--updated /S --force-run`; el asistente usa otros para no saltarse
 * su propio paso al reabrir.
 */
async function runInstallUpdate(sender, { installerArgs, progressChannel = 'lp:update-progress' } = {}) {
  if (!app.isPackaged) return { ok: false, message: 'Sin instalar, la app no se actualiza sola.' };
  if (updating) return { ok: false, message: 'Ya se está actualizando.' };
  updating = true;
  try {
    const { version } = await installLatest({
      currentVersion: currentVersion(),
      tempDir: app.getPath('temp'),
      fetchImpl: (url, options) => net.fetch(url, options),
      latestTag: () => latestTagWithNet(net),
      installerArgs,
      // Antes del instalador se cierra el servicio de fondo de verdad: sin esto, el supervisor lo volvería a levantar con
      // la versión vieja. Si el instalador no arranca, el servicio se vuelve a levantar (si el asistente ya terminó).
      launch: async (file, args) => {
        await stopBackend();
        try {
          launchInstaller(file, args);
        } catch (error) {
          if (!setupRunning) startBackend(app.getAppPath(), { version: currentVersion() });
          throw error;
        }
      },
      onProgress: (progress) => {
        if (!sender.isDestroyed()) sender.send(progressChannel, progress);
      },
    });
    // El instalador igual cierra la app; salir antes evita que la mate a mitad de algo.
    setTimeout(() => app.quit(), 1500);
    return { ok: true, version };
  } catch (error) {
    updating = false;
    return { ok: false, message: error.message || 'No se pudo actualizar.' };
  }
}

/** "Actualizar ahora": solo desde la interfaz de la app y una vez por vez. */
async function handleInstallUpdate(event) {
  if (!event.senderFrame?.url?.startsWith(`app://${APP_HOST}/`) || event.senderFrame.url.startsWith(`app://${APP_HOST}/setup/`)) {
    return { ok: false, message: 'Pedido no permitido.' };
  }
  return runInstallUpdate(event.sender);
}

/** La última versión publicada y sus novedades, sin la API de GitHub. */
async function fetchLatestRelease() {
  try {
    const { tag, notes } = await latestRelease({
      currentVersion: currentVersion(),
      fetchImpl: (url, options) => net.fetch(url, options),
      latestTag: () => latestTagWithNet(net),
    });
    return { ok: true, tag, notes };
  } catch (error) {
    return { ok: false, message: error.message };
  }
}

/** El desinstalador de Windows queda al lado del .exe de la app instalada; la ruta es fija, nunca viene de la interfaz. */
function uninstallerPath() {
  return path.join(path.dirname(process.execPath), 'Uninstall LP Cine Vault 2.0.exe');
}

// --- Arranque ---

const launch = parseLaunch(process.argv, process.env);
const setupPending = needsSetup({ packaged: app.isPackaged, argv: process.argv, dataDir: paths.dataDir() });
const mode = startupMode(launch, setupPending);
// El asistente de instalación (null mientras no se abre) y la ventana de desinstalar o de pruebas, que corren aparte de la app.
let setupWindows = null;
let setupWindow = null;
// Mientras el asistente esté pendiente, no se arranca el servicio ni el inicio con Windows.
let setupRunning = setupPending && mode === 'setup';

/** La app de todos los días: servicio, inicio con Windows, bandeja y ventana. */
function startApp({ hidden, hash = '' }) {
  // Solo la app instalada se registra al iniciar Windows (en segundo plano) y lanza su propio backend.
  if (app.isPackaged) {
    app.setLoginItemSettings(loginItemSettings());
    startBackend(app.getAppPath(), { version: currentVersion() });
  }
  createTray();
  createMainWindow({ hidden, hash });
  pairNotifier.start();
}

/** Terminó el asistente: el panel en Fuentes si lo pidió, y recién ahí se arranca todo. */
async function finishSetup({ open }) {
  setupRunning = false;
  startApp({ hidden: !open, hash: open ? '#fuentes' : '' });
}

function registerCommonIpc() {
  protocol.handle('app', serveUi);
  setupWindows = createSetupWindows({
    app,
    host: APP_HOST,
    iconPath: ICON_PATH,
    preloadPath: path.join(__dirname, 'setup-preload.cjs'),
    currentVersion,
    latestRelease: fetchLatestRelease,
    installUpdate: runInstallUpdate,
    onFinish: finishSetup,
  });
}

function registerAppIpc() {
  ipcMain.handle('lp:install-update', handleInstallUpdate);
  // La última versión (redirección de github.com) y sus novedades (version.json), sin el límite de la API. Solo para
  // la interfaz de la app.
  ipcMain.handle('lp:latest-release', async (event) => {
    if (!event.senderFrame?.url?.startsWith(`app://${APP_HOST}/`)) return { ok: false, message: 'Pedido no permitido.' };
    return fetchLatestRelease();
  });
  // "Solucionar" cuando el servidor no responde: vuelve a lanzar el supervisor. Si ya hay un servicio, el nuevo termina
  // solo, así que pedirlo de más no hace daño. Solo en la app instalada y solo desde su interfaz.
  ipcMain.handle('lp:start-service', (event) => {
    if (!event.senderFrame?.url?.startsWith(`app://${APP_HOST}/`)) return { ok: false, message: 'Pedido no permitido.' };
    if (!app.isPackaged) return { ok: false, message: 'Sin instalar, el servicio se levanta con npm start.' };
    if (setupRunning) return { ok: false, message: 'Primero hay que terminar la instalación.' };
    try {
      startBackend(app.getAppPath(), { version: currentVersion() });
      return { ok: true };
    } catch {
      return { ok: false, message: 'No se pudo levantar el servicio.' };
    }
  });
  // "Desinstalar LP Cine Vault 2.0" de Ajustes: abre el desinstalador de Windows, que pregunta antes de tocar nada. La ruta la fija
  // este código; la interfaz no pasa nada.
  ipcMain.handle('lp:uninstall', (event) => {
    const url = event.senderFrame?.url ?? '';
    if (!url.startsWith(`app://${APP_HOST}/`) || url.startsWith(`app://${APP_HOST}/setup/`)) return { ok: false, message: 'Pedido no permitido.' };
    if (!app.isPackaged) return { ok: false, message: 'Sin instalar, no hay nada que desinstalar.' };
    const file = uninstallerPath();
    if (!fs.existsSync(file)) return { ok: false, message: 'No se encontró el desinstalador.' };
    try {
      const child = spawn(file, [], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return { ok: true };
    } catch {
      return { ok: false, message: 'No se pudo abrir el desinstalador.' };
    }
  });
}

if (mode === 'uninstall' || mode === 'headless') {
  // Estas ejecuciones no usan el candado de una sola instancia: la desinstalación tiene que poder abrirse con la app
  // andando, y la corrida sin ventanas no compite con nadie. Van con su propia carpeta de sesión.
  app.setPath('userData', path.join(app.getPath('temp'), `lp-cine-vault-2-${mode}`));
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    if (mode === 'headless') {
      const override = process.env.LP_CINE_VAULT_ENGINE;
      const script = override && path.isAbsolute(override) ? override : engineScriptPath(app.getAppPath());
      app.exit(await runHeadless({ script }));
      return;
    }
    registerCommonIpc();
    setupWindow = setupWindows.openUninstall();
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Opened again (Start menu, shortcut) while running, even hidden in the tray: show it. A second
  // background start from Windows does nothing.
  app.on('second-instance', (_event, argv) => {
    if (setupRunning) {
      if (setupWindow && !setupWindow.isDestroyed()) {
        if (setupWindow.isMinimized()) setupWindow.restore();
        setupWindow.focus();
      }
      return;
    }
    if (!parseLaunch(argv).hidden) showMainWindow();
  });
  // app.quit() (tray "Salir", or an update) closes the window for real.
  app.on('before-quit', () => {
    quitting = true;
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    registerCommonIpc();
    registerAppIpc();
    if (mode === 'quiet') {
      // Inicio de Windows con el asistente sin terminar: no se muestra nada ni se arranca el servicio.
      app.quit();
    } else if (mode === 'setup') {
      setupWindow = setupWindows.openSetup();
    } else {
      startApp({ hidden: isHiddenStart(process.argv, app.getLoginItemSettings(loginItemSettings())) });
    }
  });
  app.on('window-all-closed', () => app.quit());
}
