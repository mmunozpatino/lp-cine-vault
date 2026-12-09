// Las ventanas del instalador único: el asistente de instalación y la ventana de desinstalación. Cada una es una página
// de ui/setup/ servida por app://lp-cine-vault-2/setup/, con su preload mínimo (setup-preload.cjs). Hablan con el motor
// (backend/setup/cli.js) por acá, con una lista fija de comandos por ventana y solo si el pedido sale de esa ventana.

const fs = require('node:fs');
const path = require('node:path');
const { BrowserWindow, clipboard, dialog, ipcMain } = require('electron');
const { engineScriptPath, runEngine } = require('./engine.cjs');
const { SETUP_COMMANDS, UNINSTALL_COMMANDS } = require('./launch.cjs');

const hardened = { contextIsolation: true, sandbox: true, nodeIntegration: false };
const MAX_REQUEST_BYTES = 64 * 1024;

const DENIED = { type: 'result', ok: false, error: { code: 'denied', title: 'Pedido no permitido', text: '', step: null, detail: '' } };

/**
 * `deps`: { app, host, iconPath, preloadPath, currentVersion(), latestRelease(), installUpdate(sender, options), onFinish({ open }) }.
 * Se llama una vez y devuelve { openSetup, openUninstall }.
 */
function createSetupWindows(deps) {
  const { app, host, iconPath, preloadPath } = deps;
  const windows = new Map(); // webContents.id -> { win, kind, run, finished, allowClose }

  function engineScript() {
    const override = process.env.LP_CINE_VAULT_TEST === '1' ? process.env.LP_CINE_VAULT_ENGINE : '';
    if (override && path.isAbsolute(override) && fs.existsSync(override)) return override;
    return engineScriptPath(app.getAppPath());
  }

  /** Solo la página del asistente (o de desinstalar) de esa ventana: ni la interfaz principal ni otra ventana. */
  function senderInfo(event) {
    const info = windows.get(event.sender.id);
    const url = event.senderFrame?.url ?? '';
    return info && url.startsWith(`app://${host}/setup/`) ? info : null;
  }

  function createWindow(kind, page, size) {
    const win = new BrowserWindow({
      width: size.width,
      height: size.height,
      minWidth: size.width,
      minHeight: size.height,
      useContentSize: true,
      show: false,
      icon: iconPath,
      title: kind === 'setup' ? 'Instalador de LP Cine Vault 2.0' : 'Desinstalar LP Cine Vault 2.0',
      backgroundColor: '#08090d',
      autoHideMenuBar: true,
      fullscreenable: false,
      webPreferences: { ...hardened, preload: preloadPath },
    });
    const info = { win, kind, run: null, finished: false, finishHandled: false, allowClose: false };
    const id = win.webContents.id;
    windows.set(id, info);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.once('ready-to-show', () => win.show());
    win.on('close', (event) => onClose(event, info));
    win.on('closed', () => windows.delete(id));
    win.loadURL(`app://${host}/setup/${page}`);
    return info;
  }

  function onClose(event, info) {
    if (info.allowClose) return;
    if (info.kind === 'setup') {
      // Terminado bien: la X es "Cerrar" (arranca el servicio y deja la app en la bandeja). Si no, la X pregunta.
      if (info.finished && !info.run) {
        if (!info.finishHandled) {
          info.finishHandled = true;
          deps.onFinish({ open: false });
        }
        return;
      }
      event.preventDefault();
      const busy = Boolean(info.run);
      const choice = dialog.showMessageBoxSync(info.win, {
        type: 'question',
        title: 'Instalador de LP Cine Vault 2.0',
        message: busy ? '¿Cortar la instalación?' : '¿Salir del instalador?',
        detail: busy
          ? 'Lo que ya se hizo queda hecho, y la próxima vez que abras LP Cine Vault 2.0 sigue desde donde quedó.'
          : 'No se instaló nada todavía. Podés volver a abrir LP Cine Vault 2.0 cuando quieras.',
        buttons: [busy ? 'Cortar la instalación' : 'Salir', 'Seguir acá'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (choice === 0) {
        info.run?.kill();
        info.allowClose = true;
        info.win.close();
      }
      return;
    }
    // Desinstalar: sin tocar nada todavía, la X es "Cancelar" (código 1); ya hecho, es "Terminar" (código 0).
    event.preventDefault();
    if (info.run) {
      dialog.showMessageBoxSync(info.win, { type: 'info', title: 'Desinstalar LP Cine Vault 2.0', message: 'Todavía se está desinstalando.', detail: 'Esperá a que termine.', buttons: ['Entendido'], noLink: true });
      return;
    }
    info.allowClose = true;
    app.exit(info.finished ? 0 : 1);
  }

  function register() {
    ipcMain.handle('setup:info', (event) => {
      const info = senderInfo(event);
      if (!info) return null;
      return { version: deps.currentVersion(), packaged: app.isPackaged, kind: info.kind };
    });

    ipcMain.handle('setup:run', async (event, command, payload) => {
      const info = senderInfo(event);
      if (!info) return DENIED;
      const allowed = info.kind === 'setup' ? SETUP_COMMANDS : UNINSTALL_COMMANDS;
      if (!allowed.includes(command) || info.run) return DENIED;
      const input = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      if (JSON.stringify(input).length > MAX_REQUEST_BYTES) return DENIED;
      const run = runEngine({
        script: engineScript(),
        command,
        input,
        onEvent: (message) => {
          if (!event.sender.isDestroyed()) event.sender.send('setup:event', message);
        },
      });
      info.run = run;
      try {
        return await run.promise;
      } finally {
        info.run = null;
      }
    });

    ipcMain.handle('setup:cancel', (event) => {
      const info = senderInfo(event);
      // Desinstalar no se corta a mitad: dejaría programas a medio quitar.
      if (info?.kind === 'setup') info.run?.kill();
    });

    ipcMain.handle('setup:pick-folder', async (event, current) => {
      const info = senderInfo(event);
      if (!info) return null;
      const result = await dialog.showOpenDialog(info.win, {
        properties: ['openDirectory', 'createDirectory'],
        ...(typeof current === 'string' && current.length > 0 && current.length < 500 ? { defaultPath: current } : {}),
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    });

    ipcMain.handle('setup:copy', (event, text) => {
      if (!senderInfo(event) || typeof text !== 'string') return false;
      clipboard.writeText(text.slice(0, 20000));
      return true;
    });

    ipcMain.handle('setup:latest', async (event) => {
      if (senderInfo(event)?.kind !== 'setup') return { ok: false, message: 'Pedido no permitido.' };
      return deps.latestRelease();
    });

    // Bajar la versión nueva desde el asistente. El instalador se corre sin --updated: así, al reabrir, el asistente sigue pendiente.
    ipcMain.handle('setup:download-update', async (event) => {
      if (senderInfo(event)?.kind !== 'setup') return { ok: false, message: 'Pedido no permitido.' };
      return deps.installUpdate(event.sender, { installerArgs: ['/S', '--force-run'], progressChannel: 'setup:update-progress' });
    });

    // Terminó bien: arranca el servicio y el inicio con Windows y, si se pidió, abre el panel en Fuentes.
    ipcMain.handle('setup:finish', async (event, open) => {
      const info = senderInfo(event);
      if (info?.kind !== 'setup') return { ok: false };
      info.finished = true;
      if (!info.finishHandled) {
        info.finishHandled = true;
        await deps.onFinish({ open: open === true });
      }
      info.allowClose = true;
      info.win.close();
      return { ok: true };
    });

    // La ventana de desinstalar le dice al desinstalador de Windows qué hacer: 0 sigue, otro número lo cancela.
    ipcMain.handle('setup:exit', (event, code) => {
      const info = senderInfo(event);
      if (info?.kind !== 'uninstall' || info.run) return;
      info.allowClose = true;
      app.exit(code === 0 ? 0 : 1);
    });

    ipcMain.handle('setup:mark-finished', (event) => {
      const info = senderInfo(event);
      if (info) info.finished = true;
    });
  }

  register();
  return {
    openSetup: () => createWindow('setup', 'index.html', { width: 800, height: 600 }).win,
    openUninstall: () => createWindow('uninstall', 'uninstall.html', { width: 720, height: 560 }).win,
  };
}

module.exports = { createSetupWindows };
