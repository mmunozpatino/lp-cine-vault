// Acciones que cambian algo en la PC y los diálogos que las acompañan: pedir la contraseña de administrador, cancelar o borrar
// un pedido, importar a mano, arreglar la carpeta de descargas, ver la clave de un programa, frenar y prender, actualizar.
// Qué se puede hacer lo decide siempre el servicio: la interfaz solo pregunta, muestra el plan y espera la confirmación.

const UPDATE_POLL_MS = 3000;
const UPDATE_WATCH_MS = 20 * 60 * 1000;

const watchingUpdates = new Set();

/**
 * Pide la contraseña de administrador antes de algo delicado. `send(password)` devuelve { status, json }; con 200 se cierra y
 * se llama a `onDone(json)`. Cualquier otro estado muestra el error del servicio (contraseña mala, bloqueo con segundos).
 */
function askAdmin({ kicker, title, intro, confirmLabel, danger = false, send, onDone = null }) {
  const dialog = openDialog({ title, kicker, danger });
  const password = field(adminPasswordLabel(), 'password');
  password.input.autocomplete = 'current-password';
  const error = h('p', { class: 'form-error', role: 'alert' });
  const confirm = button(confirmLabel, async () => {
    await runForm(confirm, error, async () => {
      const { status, json } = await send(password.input.value);
      if (status !== 200) throw new Error(json.error ?? 'No se pudo');
      dialog.close();
      if (json.message) notify(json.message, 'ok');
      onDone?.(json);
    }, 'Un momento…');
  }, danger ? 'danger' : 'primary');
  password.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') confirm.click();
  });
  dialog.setBody(h('p', { text: intro }), password.node, error);
  dialog.setActions(button('Cancelar', () => dialog.close()), confirm);
  password.input.focus();
}

/**
 * Cancelar o borrar un pedido, en tres pasos: contraseña de administrador, lo que se va a hacer (plan) y el resultado de cada
 * paso. `verb` es "Cancelar" o "Borrar". Qué se puede borrar lo decide el servicio.
 */
function openDeleteDialog(id, title, verb = 'Cancelar') {
  const dialog = openDialog({ title, kicker: `${verb} pedido`, danger: true });
  const route = '/api/requests/' + encodeURIComponent(id);
  const password = field(adminPasswordLabel(), 'password');
  password.input.autocomplete = 'current-password';
  const error = h('p', { class: 'form-error', role: 'alert' });
  const next = button('Continuar', async () => {
    await runForm(next, error, async () => {
      const { status, json } = await apiJson(route + '/plan', { method: 'POST', body: { password: password.input.value }, timeoutMs: LONG_TIMEOUT_MS });
      if (status !== 200) throw new Error(json.error ?? 'No se pudo revisar el pedido');
      showPlan(json);
    }, 'Revisando…');
  }, 'primary');
  password.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') next.click();
  });
  dialog.setBody(
    h('p', { text: 'Se saca de todos los pasos a los que llegó y no se puede deshacer. Para seguir, escribí la contraseña de administrador de LP Cine Vault.' }),
    password.node,
    error,
  );
  dialog.setActions(button('Cancelar', () => dialog.close()), next);
  password.input.focus();

  function showPlan({ token, plan }) {
    const parts = [h('p', { text: 'Esto es lo que se va a hacer:' }), h('ul', { class: 'steps' }, plan.steps.map((step) => h('li', { text: step })))];
    if (plan.files.length) {
      parts.push(
        h(
          'div',
          { class: 'file-list' },
          h('strong', { text: plan.files.length === 1 ? 'Se borra este archivo del disco, sin vuelta atrás:' : `Se borran estos ${plan.files.length} archivos del disco, sin vuelta atrás:` }),
          plan.files.map((file) => h('code', { text: file })),
        ),
      );
    } else {
      parts.push(h('p', { class: 'muted', text: 'No se borra ningún archivo del disco.' }));
    }
    for (const note of plan.notes) parts.push(h('p', { class: 'muted', text: note }));
    const failure = h('p', { class: 'form-error', role: 'alert' });
    parts.push(failure);
    dialog.setBody(...parts);
    const confirm = button(verb === 'Borrar' ? 'Borrar definitivamente' : 'Sí, cancelar el pedido', async () => {
      await runForm(confirm, failure, async () => {
        const { status, json } = await apiJson(route + '/delete', { method: 'POST', body: { token }, timeoutMs: LONG_TIMEOUT_MS });
        if (status !== 200) throw new Error(json.error ?? 'No se pudo borrar');
        showResult(json);
      }, 'Un momento…');
    }, 'danger');
    confirm.disabled = !plan.steps.length;
    dialog.setActions(button('No, dejarlo', () => dialog.close()), confirm);
  }

  function showResult({ ok, results }) {
    dialog.setBody(
      h('p', { text: ok ? 'Listo: el pedido ya no está.' : 'No se completó todo. Esto es lo que pasó:' }),
      h('ul', { class: 'steps' }, results.map((result) => h('li', { class: result.ok ? '' : 'bad', text: (result.ok ? '✓ ' : '✗ ') + result.message }))),
    );
    dialog.setActions(button('Listo', () => dialog.close(), 'primary'));
    app.libraryAt = 0;
    refresh({ force: true });
  }
}

/** Importar a mano una descarga que Radarr o Sonarr frenaron (lo mismo que su "Manual Import"). Solo en la app de la PC. */
async function openImportDialog(item) {
  const dialog = openDialog({ title: item.title, kicker: 'Importar a mano' });
  dialog.setBody(h('p', { text: 'Revisando qué hay para importar…' }));
  dialog.setActions(button('Cancelar', () => dialog.close()));
  const route = `/api/imports/${item.source}/${encodeURIComponent(item.downloadId)}`;
  try {
    const plan = await apiJson(route + '/plan', { method: 'POST', body: {}, timeoutMs: LONG_TIMEOUT_MS });
    if (plan.status !== 200) throw new Error(plan.json.error ?? 'No se pudo revisar');
    const { program, title, files } = plan.json;
    const error = h('p', { class: 'form-error', role: 'alert' });
    const run = button('Importar', async () => {
      await runForm(run, error, async () => {
        const result = await apiJson(route + '/run', { method: 'POST', body: {}, timeoutMs: LONG_TIMEOUT_MS });
        if (result.status !== 200) throw new Error(result.json.error ?? 'No se pudo importar');
        dialog.close();
        notify(result.json.message ?? 'Importación pedida', 'ok');
        setTimeout(() => refresh({ force: true }), 4000);
      }, 'Importando…');
    }, 'primary');
    dialog.setBody(
      h('p', { text: `¿Importar como ${title}?` }),
      h('ul', { class: 'steps' }, files.map((file) => h('li', { text: file.name + (file.size ? ` (${formatBytes(file.size)})` : '') }))),
      h('p', { class: 'muted', text: `${program} la pasa a la biblioteca, igual que con su Manual Import. No se borra nada.` }),
      error,
    );
    dialog.setActions(button('Cancelar', () => dialog.close()), run);
    run.focus();
  } catch (error) {
    dialog.setBody(h('p', { class: 'form-error', role: 'alert', text: error.message || 'No se pudo revisar' }));
    dialog.setActions(button('Cerrar', () => dialog.close(), 'primary'));
  }
}

/** "Solucionar" la carpeta de descargas de Radarr o Sonarr: revisar, crear la carpeta y, si hace falta, dar el permiso. */
function openFolderFixDialog(part) {
  const dialog = openDialog({ title: folderFixIntro(part.name, isMobile).title, kicker: 'Solucionar' });
  const route = '/api/parts/' + encodeURIComponent(part.id) + '/fix-download-folder';
  const intro = folderFixIntro(part.name, isMobile);
  const close = () => {
    dialog.close();
    refresh({ force: true });
  };
  const error = h('p', { class: 'form-error', role: 'alert' });
  const start = button('Revisar', async () => {
    await runForm(start, error, async () => {
      const { status, json } = await apiJson(route, { method: 'POST', body: { step: 'check' }, timeoutMs: LONG_TIMEOUT_MS });
      if (status !== 200) throw new Error(json.error ?? 'No se pudo revisar');
      showResult(json);
    }, 'Revisando…');
  }, 'primary');
  dialog.setBody(
    h('p', { text: 'Esto es lo que voy a hacer, en orden, y paro apenas el aviso desaparece:' }),
    h('ul', { class: 'steps' }, intro.steps.map((step) => h('li', { text: step }))),
    h('p', { class: 'muted', text: intro.note }),
    error,
  );
  dialog.setActions(button('Cancelar', () => dialog.close()), start);

  const doneList = (done) => (done?.length ? h('ul', { class: 'steps' }, done.map((line) => h('li', { text: '✓ ' + line }))) : null);

  function showResult(result) {
    const nodes = [doneList(result.done), h('p', { class: result.fixed ? 'ok-text' : '', text: result.message })];
    if (!result.canGrant || result.fixed) {
      dialog.setBody(...nodes);
      dialog.setActions(button('Listo', close, 'primary'));
      return;
    }
    if (isMobile) {
      nodes.push(h('p', { class: 'muted', text: `Abrí LP Cine Vault en la PC y tocá "Solucionar" en Inicio.` }));
      dialog.setBody(...nodes);
      dialog.setActions(button('Listo', close, 'primary'));
      return;
    }
    const password = field(adminPasswordLabel(), 'password');
    password.input.autocomplete = 'current-password';
    const failure = h('p', { class: 'form-error', role: 'alert' });
    nodes.push(
      h('p', { text: `Si aceptás, se le da permiso de Modificar a ${result.account} solo sobre esta carpeta, sin tocar ninguna otra:` }),
      h('div', { class: 'file-list' }, h('code', { text: result.folder })),
      h('p', { class: 'muted', text: `Windows va a mostrar su cartel de permiso de administrador. Después le pido a ${part.name} que revise de nuevo.` }),
      password.node,
      failure,
    );
    dialog.setBody(...nodes);
    const grant = button('Dar permiso', async () => {
      await runForm(grant, failure, async () => {
        const { status, json } = await apiJson(route, { method: 'POST', body: { step: 'grant', password: password.input.value }, timeoutMs: LONG_TIMEOUT_MS });
        if (status !== 200) throw new Error(json.error ?? 'No se pudo dar el permiso');
        dialog.setBody(doneList(json.done), h('p', { class: json.fixed ? 'ok-text' : '', text: json.message }));
        dialog.setActions(button('Listo', close, 'primary'));
      }, 'Esperando a Windows…');
    }, 'primary');
    password.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') grant.click();
    });
    dialog.setActions(button('Cancelar', close), grant);
    password.input.focus();
  }
}

/** "Ver clave": pide la contraseña de administrador y muestra la clave de API un momento. No se guarda en ningún lado. */
function openKeyDialog(part) {
  const info = PART_INFO[part.id];
  const dialog = openDialog({ title: `Clave de ${info?.name ?? part.name}`, kicker: 'Ver clave' });
  const password = field(adminPasswordLabel(), 'password');
  password.input.autocomplete = 'current-password';
  const error = h('p', { class: 'form-error', role: 'alert' });
  const show = button('Mostrar la clave', async () => {
    await runForm(show, error, async () => {
      const { status, json } = await apiJson(`/api/parts/${encodeURIComponent(part.id)}/key`, { method: 'POST', body: { password: password.input.value } });
      if (status !== 200) throw new Error(json.error ?? 'No se pudo leer la clave');
      reveal(json.key);
    }, 'Un momento…');
  }, 'primary');
  password.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') show.click();
  });
  dialog.setBody(
    h('p', { text: `Si ${info?.name ?? part.name} te pide una clave de API, es esta. Para mostrarla, escribí la contraseña de administrador de LP Cine Vault.` }),
    password.node,
    error,
  );
  dialog.setActions(button('Cancelar', () => dialog.close()), show);
  password.input.focus();

  function reveal(key) {
    const copy = button('Copiar', () => copyText(copy, key, 'Clave copiada'));
    dialog.setBody(h('p', { text: 'Clave de API:' }), h('code', { class: 'secret', text: key }), h('p', { class: 'muted', text: 'Se muestra solo ahora: cuando cierres esto, la app no la guarda.' }));
    dialog.setActions(copy, button('Cerrar', () => dialog.close(), 'primary'));
    copy.focus();
  }
}

// --- Frenar y prender un programa ---

/** Frena o prende un programa. El bot incluido en la app se maneja con su propia API; los demás, con la acción de siempre. */
async function performPartAction(part, action) {
  app.busyParts.set(part.id, action);
  app.results.delete(part.id);
  renderAll();
  let result;
  try {
    if (part.included) {
      const { status, json } = await apiJson(action === 'stop' ? '/api/bot/disable' : '/api/bot/enable', { method: 'POST', body: {}, timeoutMs: ACTION_TIMEOUT_MS });
      result = status === 200 ? { ok: true, message: action === 'stop' ? 'Bot de Telegram frenado' : 'Bot de Telegram prendido' } : { ok: false, message: json.error ?? 'No se pudo' };
    } else {
      const { json } = await apiJson(`/api/parts/${part.id}/${action}`, { method: 'POST', timeoutMs: ACTION_TIMEOUT_MS });
      result = json;
    }
  } catch {
    result = { ok: false, message: 'No llegó la respuesta de la PC' };
  }
  app.busyParts.delete(part.id);
  app.results.set(part.id, { ok: Boolean(result.ok), message: result.message ?? result.error ?? 'No se pudo', until: Date.now() + ACTION_RESULT_MS });
  if (!result.ok) notify(result.message ?? result.error ?? 'No se pudo', 'bad');
  await refresh({ force: true });
}

async function runPartAction(part, action) {
  if (action === 'stop') {
    const verb = part.control?.kind === 'connection' ? 'Desconectar' : 'Frenar';
    const sure = await confirmDialog({ title: `¿${verb} ${part.name}?`, text: part.control?.stopWarning ?? 'Deja de andar hasta que lo vuelvas a prender.', confirmLabel: verb, danger: true });
    if (!sure) return;
  }
  await performPartAction(part, action);
}

/** Prende todos los programas que están caídos, uno por uno (los que no se frenaron con "Frenar todo"). */
async function startDownParts() {
  const parts = shownParts().filter((part) => ADVANCED_ORDER.includes(part.id) && part.control && part.control.bulk !== false && part.state === 'down');
  for (const part of parts) await performPartAction(part, 'start');
}

// --- Frenar todo y arrancar todo ---

/** Resumen de un frenar/arrancar todo, para un aviso. */
function bulkSummary(json, verb) {
  const failed = (json.results ?? []).filter((item) => !item.ok);
  if (!failed.length) return { text: verb === 'stop' ? 'Se frenó todo' : 'Se arrancó todo', kind: 'ok' };
  const names = failed.map((item) => item.name).join(', ');
  return { text: `${verb === 'stop' ? 'No se pudo frenar' : 'No se pudo arrancar'}: ${names}. Lo demás quedó hecho.`, kind: 'bad' };
}

async function stopEverything() {
  app.power = 'busy';
  renderAll();
  try {
    const { status, json } = await apiJson('/api/control/stop-all', { method: 'POST', body: {}, timeoutMs: LONG_TIMEOUT_MS });
    if (status !== 200) throw new Error(json.error ?? 'No se pudo frenar todo');
    const summary = bulkSummary(json, 'stop');
    notify(summary.text, summary.kind);
  } catch (error) {
    notify(error.message || 'No llegó la respuesta de la PC', 'bad');
  }
  app.power = 'idle';
  await refresh({ force: true });
}

async function startEverything() {
  app.power = 'busy';
  renderAll();
  try {
    const { status, json } = await apiJson('/api/control/start-all', { method: 'POST', body: {}, timeoutMs: LONG_TIMEOUT_MS });
    if (status !== 200) throw new Error(json.error ?? 'No se pudo arrancar todo');
    const summary = bulkSummary(json, 'start');
    notify(summary.text, summary.kind);
  } catch (error) {
    notify(error.message || 'No llegó la respuesta de la PC', 'bad');
  }
  app.power = 'idle';
  await refresh({ force: true });
}

// --- Pausar y reanudar descargas ---

async function toggleDownloads() {
  const paused = Boolean(app.status?.paused);
  app.downloadsBusy = true;
  app.downloadsResult = null;
  renderAll();
  let result;
  try {
    const { json } = await apiJson('/api/downloads/' + (paused ? 'resume' : 'pause'), { method: 'POST' });
    result = json;
  } catch {
    result = { ok: false, message: 'No llegó la respuesta de la PC' };
  }
  app.downloadsBusy = false;
  app.downloadsResult = { ok: Boolean(result.ok), message: result.message ?? result.error ?? '', until: Date.now() + ACTION_RESULT_MS };
  if (result.message && !result.ok) notify(result.message, 'bad');
  await refresh({ force: true });
}

// --- Actualizar Radarr, Sonarr o Prowlarr con su propio actualizador ---

const updateJobOf = (part) => app.updateJobs.get(part.id) ?? part.updateJob ?? null;

async function runPartUpdate(part) {
  if (!part.update?.canInstall) return;
  const sure = await confirmDialog({ title: `Actualizar ${part.name}`, text: updateQuestion(part), confirmLabel: 'Actualizar' });
  if (!sure) return;
  app.results.delete(part.id);
  app.updateJobs.set(part.id, { phase: 'checking', message: `Revisando la actualización de ${part.name}…` });
  renderAll();
  let body;
  try {
    const response = await apiRequest(pcHost, '/api/parts/' + part.id + '/update', { method: 'POST', timeoutMs: ACTION_TIMEOUT_MS });
    body = await response.json();
  } catch {
    body = { ok: false, message: 'No llegó la respuesta de la PC' };
  }
  app.updateJobs.delete(part.id);
  if (!body.ok) {
    app.results.set(part.id, { ok: false, message: body.message ?? body.error ?? 'No se pudo actualizar', until: Date.now() + ACTION_RESULT_MS });
    renderAll();
    return;
  }
  app.updateJobs.set(part.id, body.job);
  renderAll();
  watchUpdate(part.id);
}

/** Lee el avance cada pocos segundos hasta que termina; también al reabrir la app en medio de una. */
async function watchUpdate(id) {
  if (watchingUpdates.has(id)) return;
  watchingUpdates.add(id);
  const until = Date.now() + UPDATE_WATCH_MS;
  try {
    while (Date.now() < until && pcHost) {
      await new Promise((resolve) => setTimeout(resolve, UPDATE_POLL_MS));
      try {
        const response = await apiRequest(pcHost, '/api/parts/' + id + '/update');
        if (response.ok) {
          const { job } = await response.json();
          if (job) app.updateJobs.set(id, job);
        }
      } catch {
        // La PC puede tardar un momento mientras el programa se reinicia: sigue probando.
      }
      renderAll();
      if (!isUpdateRunning(app.updateJobs.get(id))) break;
    }
  } finally {
    watchingUpdates.delete(id);
  }
  await refresh({ force: true });
  app.updateJobs.delete(id);
  renderAll();
}
