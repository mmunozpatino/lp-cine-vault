// Solo para `npm run preview`: reemplaza a window.lpSetup (el preload de Electron) en el navegador, hablando con el motor
// simulado de scripts/fake-engine.mjs. Lo inyecta scripts/preview.mjs en /setup/*.html; la app instalada no lo trae.
(() => {
  const params = new URLSearchParams(location.search);
  const scenario = params.get('scenario') || 'ok';
  const kind = location.pathname.endsWith('uninstall.html') ? 'uninstall' : 'setup';
  const newer = params.get('update') === '1';

  /** Un cartel fijo abajo que dice lo que la app de verdad haría. */
  function note(text) {
    let box = document.getElementById('preview-note');
    if (!box) {
      box = document.createElement('div');
      box.id = 'preview-note';
      box.setAttribute('role', 'status');
      const style = box.style;
      style.setProperty('position', 'fixed');
      style.setProperty('left', '12px');
      style.setProperty('bottom', '12px');
      style.setProperty('right', '12px');
      style.setProperty('padding', '8px 12px');
      style.setProperty('border-radius', '8px');
      style.setProperty('background', '#38a9ff');
      style.setProperty('color', '#06121c');
      style.setProperty('font', '13px system-ui, sans-serif');
      style.setProperty('z-index', '1000');
      document.body.append(box);
    }
    box.textContent = `Vista previa: ${text}`;
  }

  async function run(command, payload, onEvent) {
    const response = await fetch('/__preview/run', { method: 'POST', body: JSON.stringify({ scenario, command, payload }) });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let result = null;
    const take = (line) => {
      if (!line.trim()) return;
      const message = JSON.parse(line);
      if (message.type === 'result') result = message;
      else onEvent?.(message);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        take(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    }
    take(buffer);
    return result;
  }

  window.lpSetup = {
    info: async () => ({ version: '0.1.99', packaged: false, kind }),
    run,
    cancel: () => fetch('/__preview/cancel', { method: 'POST' }),
    pickFolder: async () => 'D:\\Carpeta elegida (ejemplo)',
    copy: async (text) => {
      note(`se copiarían ${String(text).length} caracteres al portapapeles.`);
      return true;
    },
    latest: async () => ({ ok: true, tag: newer ? 'v0.1.100' : 'v0.1.99' }),
    downloadUpdate: async (onProgress) => {
      for (let received = 0; received <= 100; received += 20) {
        onProgress?.({ received, total: 100 });
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      note('se correría el instalador de la versión nueva y el asistente se volvería a abrir.');
    },
    finish: async (open) => note(`el asistente se cierra y la app se abre ${open ? 'en Fuentes' : 'en la bandeja'}, con el servicio andando.`),
    markFinished: async () => {},
    exit: async (code) => note(kind === 'uninstall' ? `la ventana se cierra con código ${code}: ${code === 0 ? 'el desinstalador sigue con la app' : 'la desinstalación se cancela sin tocar nada'}.` : `salida ${code}`),
  };
})();
