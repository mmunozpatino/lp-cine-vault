// La app instalada lanza el servicio de fondo: un supervisor (backend/supervisor.js) que corre con el mismo .exe de
// Electron como Node, como proceso aparte y sin ventana. Sigue vivo al cerrar la ventana o salir desde la bandeja, y
// vuelve a levantar el servicio si se cae. Si ya hay un servicio andando, el supervisor nuevo termina solo.
//
// Para cerrarlo de verdad (actualizar, desinstalar) se usa stopBackend: deja un pedido de frenar y el supervisor cierra
// el servicio sin volver a levantarlo.

const { spawn } = require('node:child_process');
const path = require('node:path');
const paths = require('../backend/paths.cjs');
const lock = require('../backend/service-lock.cjs');

/** Node no ejecuta un script ESM desde dentro del asar: el servicio va desempaquetado al lado. */
function unpackedBackendDir(appPath) {
  return path.win32.join(appPath.replace(/app\.asar$/, 'app.asar.unpacked'), 'backend');
}

function supervisorScriptPath(appPath) {
  return path.win32.join(unpackedBackendDir(appPath), 'supervisor.js');
}

/** Arranca el supervisor, que arranca el servicio. `version` es la de la app instalada (para GET /api/service). */
function startBackend(appPath, { version = null, spawnImpl = spawn, execPath = process.execPath, env = process.env } = {}) {
  const child = spawnImpl(execPath, [supervisorScriptPath(appPath)], {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1', ...(version ? { LP_VERSION: String(version) } : {}) },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
}

/**
 * Cierra el servicio sin que el supervisor lo reviva. Devuelve true si ya no queda ninguno. Lo usa el actualizador antes
 * de correr el instalador; el instalador y el desinstalador hacen lo mismo desde build/installer.nsh.
 */
async function stopBackend({ dir = paths.dataDir(), waitMs = 15000, requestStop = lock.requestStop } = {}) {
  return requestStop({ dir, waitMs });
}

module.exports = { startBackend, stopBackend, supervisorScriptPath, unpackedBackendDir };
