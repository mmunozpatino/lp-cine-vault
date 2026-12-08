// Lo único que las páginas del asistente y de la desinstalación pueden pedirle a la app. El proceso principal revisa de
// qué ventana viene cada pedido y qué comandos le tocan; acá no hay rutas, direcciones ni nada que elegir de afuera.
const { contextBridge, ipcRenderer } = require('electron');

function withListener(channel, onMessage, invoke) {
  const listener = (_event, message) => onMessage?.(message);
  ipcRenderer.on(channel, listener);
  return invoke().finally(() => ipcRenderer.removeListener(channel, listener));
}

contextBridge.exposeInMainWorld('lpSetup', {
  /** { version, packaged, kind } de esta app; version es null en desarrollo. */
  info: () => ipcRenderer.invoke('setup:info'),
  /** Corre un comando del motor. onEvent recibe los pasos y el aviso "admin". Se resuelve con el mensaje `result`. */
  run: (command, payload, onEvent) => withListener('setup:event', onEvent, () => ipcRenderer.invoke('setup:run', String(command), payload ?? {})),
  /** Corta el motor (solo el asistente; la desinstalación no se corta a mitad). */
  cancel: () => ipcRenderer.invoke('setup:cancel'),
  /** El diálogo de Windows para elegir una carpeta. Devuelve la ruta o null. */
  pickFolder: (current) => ipcRenderer.invoke('setup:pick-folder', typeof current === 'string' ? current : ''),
  /** Copia un texto al portapapeles. */
  copy: (text) => ipcRenderer.invoke('setup:copy', String(text ?? '')),
  /** { ok, tag } de la última versión publicada. */
  latest: () => ipcRenderer.invoke('setup:latest'),
  /** Baja e instala la versión nueva (verificada). onProgress recibe { received, total }. */
  downloadUpdate: (onProgress) => withListener('setup:update-progress', onProgress, () => ipcRenderer.invoke('setup:download-update')),
  /** Terminó: arranca el servicio y abre el panel (en Fuentes si open es true) y cierra el asistente. */
  finish: (open) => ipcRenderer.invoke('setup:finish', open === true),
  /** Desinstalar: marca que ya se hizo lo que había que hacer (la X pasa a ser "Terminar"). */
  markFinished: () => ipcRenderer.invoke('setup:mark-finished'),
  /** Desinstalar: cierra la ventana. 0 sigue con la desinstalación de la app; otro número la cancela. */
  exit: (code) => ipcRenderer.invoke('setup:exit', code === 0 ? 0 : 1),
});
