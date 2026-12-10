// Lo único que la interfaz puede pedirle a la app de Windows: cuál es la última versión publicada y sus novedades,
// instalarla, volver a levantar el servicio de fondo y abrir el desinstalador. Y escuchar que la bandeja pide buscar
// actualizaciones.
// Qué bajar lo decide el proceso principal; la interfaz no pasa ninguna dirección.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lpDesktop', {
  /**
   * { tag: "v0.1.15", notes } de la última versión publicada. notes trae las novedades solo si es más nueva que la
   * instalada (puede venir vacío). Falla si GitHub no informó la versión.
   */
  async latestRelease() {
    const result = await ipcRenderer.invoke('lp:latest-release');
    if (!result.ok) throw new Error(result.message);
    return { tag: result.tag, notes: typeof result.notes === 'string' ? result.notes : '' };
  },
  /** El menú de la bandeja pidió "Buscar actualizaciones": la interfaz abre Ajustes y busca. Devuelve cómo dejar de escuchar. */
  onCheckUpdates(callback) {
    const listener = () => callback();
    ipcRenderer.on('lp:check-updates', listener);
    return () => ipcRenderer.removeListener('lp:check-updates', listener);
  },
  /** Tocaron el aviso de Windows de un pedido de vinculación: la interfaz lo busca y abre su diálogo. Devuelve cómo dejar de escuchar. */
  onPairRequest(callback) {
    const listener = () => callback();
    ipcRenderer.on('lp:pair-request', listener);
    return () => ipcRenderer.removeListener('lp:pair-request', listener);
  },
  /** Abre el desinstalador de Windows (pregunta antes de tocar nada). La ruta la fija la app, no la interfaz. */
  async uninstall() {
    const result = await ipcRenderer.invoke('lp:uninstall');
    if (!result.ok) throw new Error(result.message);
  },
  /** Vuelve a lanzar el servicio de fondo (si ya anda, no pasa nada). Se resuelve cuando se lo pidió. */
  async startService() {
    const result = await ipcRenderer.invoke('lp:start-service');
    if (!result.ok) throw new Error(result.message);
  },
  /** onProgress recibe { received, total } en bytes. Se resuelve con { version } cuando arrancó el instalador. */
  installUpdate(onProgress) {
    const listener = (_event, progress) => onProgress?.(progress);
    ipcRenderer.on('lp:update-progress', listener);
    return ipcRenderer
      .invoke('lp:install-update')
      .finally(() => ipcRenderer.removeListener('lp:update-progress', listener))
      .then((result) => {
        if (!result.ok) throw new Error(result.message);
        return { version: result.version };
      });
  },
});
