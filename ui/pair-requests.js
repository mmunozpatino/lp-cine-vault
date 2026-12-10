// La app de la PC: los pedidos de vinculación que llegan de un celular con "Pedir permiso a la PC". Mientras haya alguno esperando, la
// PC lo consulta cada 2 segundos (si no, vale la consulta de 15 s de main.js) y muestra un diálogo con el nombre y el código de
// comprobación. Nunca se aprueba solo: hace falta tocar "Permitir". Si la ventana está oculta en la bandeja, el aviso de Windows lo
// manda la parte nativa (electron/pair-notify.cjs) y al tocarlo se abre la app en este diálogo.

const PAIR_FAST_POLL_MS = 2000;
let pairPollTimer = null;
let pairCurrent = null; // { id, dialog, settled }: el diálogo abierto

/** Un pedido como lo manda el servicio, o null si algo no cierra. */
function cleanPairRequest(item) {
  if (!item || typeof item.id !== 'string' || !/^[a-f0-9]{32}$/.test(item.id) || typeof item.code !== 'string' || !/^\d{6}$/.test(item.code)) return null;
  return { id: item.id, name: typeof item.name === 'string' && item.name ? item.name : 'Celular', code: item.code };
}

/** Recibe la lista de pedidos esperando (de la consulta normal o de la rápida) y deja el diálogo y el ritmo de consulta como corresponde. */
function applyPairRequests(list) {
  clearTimeout(pairPollTimer);
  pairPollTimer = null;
  const requests = (Array.isArray(list) ? list : []).map(cleanPairRequest).filter(Boolean);
  // El pedido que se estaba mostrando ya no está (venció o lo contestaron en otro lado): el diálogo se cierra sin decidir nada.
  if (pairCurrent && !requests.some((request) => request.id === pairCurrent.id)) {
    pairCurrent.settled = true;
    pairCurrent.dialog.close();
  }
  if (!requests.length) return;
  if (!pairCurrent && !app.gateOpen) showPairRequest(requests[0]);
  pairPollTimer = setTimeout(pollPairRequests, PAIR_FAST_POLL_MS);
}

async function pollPairRequests() {
  clearTimeout(pairPollTimer);
  pairPollTimer = null;
  if (isMobile || remoteMode) return;
  let json = null;
  try {
    json = await fetchOptional('/api/pair/requests', 4000);
  } catch {
    json = null;
  }
  applyPairRequests(json?.requests ?? []);
}

/** Decide un pedido: 'allow' o 'deny'. Avisa si salió mal. */
async function decidePairRequest(request, decision) {
  try {
    await apiOk('/api/pair/requests/' + request.id + '/' + decision, { method: 'POST', body: {} });
    if (decision === 'allow') {
      notify('Permitido. El celular se vincula en unos segundos.', 'ok');
      setTimeout(() => loadDevices(), 3000);
    }
  } catch (error) {
    // 404: ya había vencido o lo había contestado otra ventana; no hay nada más que hacer.
    if (error.status !== 404) notify(error.message || 'No se pudo contestar el pedido', 'bad');
  }
}

function showPairRequest(request) {
  const dialog = openDialog({ title: 'Pedido de vinculación', kicker: 'Un celular quiere entrar' });
  const current = { id: request.id, dialog, settled: false };
  pairCurrent = current;
  const decide = async (decision) => {
    if (current.settled) return;
    current.settled = true;
    for (const node of dialog.actions.querySelectorAll('button')) node.disabled = true;
    dialog.close();
    await decidePairRequest(request, decision);
    pollPairRequests();
  };
  const allow = button('Permitir', () => decide('allow'), 'primary');
  dialog.setBody(
    h('p', { class: 'pair-ask', text: '«' + request.name + '» quiere vincularse.' }),
    h('div', { class: 'pair-box' }, h('span', { class: 'muted', text: 'Código' }), h('span', { class: 'pair-code pair-code-big', text: formatPairCode(request.code) })),
    h('p', { class: 'muted', text: 'Fijate que el celular muestre el mismo código. Si no lo pediste vos o el código no coincide, tocá "Rechazar". Cerrar este cartel también rechaza el pedido.' }),
  );
  dialog.setActions(button('Rechazar', () => decide('deny')), allow);
  // Escape o la X cuentan como "Rechazar": un pedido que nadie contesta no se aprueba nunca por sí solo.
  dialog.closed.then(() => {
    if (pairCurrent === current) pairCurrent = null;
    if (!current.settled) {
      current.settled = true;
      decidePairRequest(request, 'deny').then(() => pollPairRequests());
    }
  });
}
