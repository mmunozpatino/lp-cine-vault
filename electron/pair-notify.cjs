// Aviso de Windows cuando un celular pide vincularse y la ventana de la app está oculta en la bandeja. Solo avisa: nunca abre la ventana
// ni aprueba nada. Al tocar el aviso, la app se abre en el diálogo del pedido y la persona decide ahí. Con la ventana a la vista no
// hace nada: el diálogo lo muestra la propia interfaz. Todo lo de afuera entra inyectado, así se prueba sin Electron.

const POLL_MS = 4000;

/** Un pedido como lo manda el servicio, o null si algo no cierra. */
function cleanRequest(item) {
  if (!item || typeof item.id !== 'string' || !/^[a-f0-9]{32}$/.test(item.id)) return null;
  const name = typeof item.name === 'string' ? item.name.slice(0, 60) : '';
  return { id: item.id, name: name || 'Celular' };
}

/**
 * `fetchRequests()` devuelve la lista de pedidos esperando (o lanza). `isWindowShown()` dice si la ventana se ve. `show(request)` muestra
 * el aviso (y al tocarlo abre la app). Cada pedido avisa una sola vez.
 */
function createPairNotifier({ fetchRequests, isWindowShown, show, schedule = setInterval, unschedule = clearInterval, intervalMs = POLL_MS }) {
  const told = new Set();
  let timer = null;
  let running = false;

  async function tick() {
    if (running || isWindowShown()) return;
    running = true;
    try {
      let list = [];
      try {
        list = await fetchRequests();
      } catch {
        list = [];
      }
      const pending = (Array.isArray(list) ? list : []).map(cleanRequest).filter(Boolean);
      const ids = new Set(pending.map((request) => request.id));
      for (const id of told) if (!ids.has(id)) told.delete(id); // lo ya resuelto no se recuerda
      for (const request of pending) {
        if (told.has(request.id)) continue;
        told.add(request.id);
        show(request);
      }
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = schedule(() => {
        tick();
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) unschedule(timer);
      timer = null;
    },
  };
}

/** El texto del aviso. No lleva el código: se compara en el diálogo de la app. */
function notificationText(request) {
  return { title: 'Pedido de vinculación', body: '«' + request.name + '» quiere vincular un celular. Tocá para ver el código y decidir.' };
}

module.exports = { createPairNotifier, notificationText, POLL_MS };
