// Ajustes avanzados (solo en la PC): una tarjeta por programa con su estado, para qué sirve, el puerto y hace cuánto anda;
// frenar y prender, entrar a su pantalla de administración, ver su clave, actualizarlo y arreglar lo que avise. Más abajo, las
// herramientas que ya existían: Biblioteca, Jellyfin y qué programas y funciones usa la app.

let advancedNodes = null;

function createServiceCard(id) {
  const info = PART_INFO[id];
  const logo = h('img', { src: info.logo, alt: '', width: 32, height: 32 });
  const name = h('h2', { text: info.name });
  const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
  const stateText = h('span');
  const state = h('span', { class: 'svc-state' }, dot, stateText);
  const flip = h('button', { type: 'button', class: 'btn small' }, h('span', { class: 'btn-label' }));
  const what = h('span', { class: 'svc-what', text: info.what });
  const meta = h('span', { class: 'svc-meta' });
  const admin = h('button', { type: 'button', class: 'btn primary admin-btn' }, h('span', { class: 'btn-label', text: 'Entrar al admin' }), icon('external', 16));
  const key = button('Ver clave', null, 'ghost');
  const noWeb = h('span', { class: 'svc-noweb', text: info.noWeb ?? '' });
  const update = button('Actualizar', null, 'small');
  const fix = button('Solucionar', null, 'small');
  const result = h('p', { class: 'svc-result', role: 'status' });
  const issues = h('ul', { class: 'svc-issues' });
  const node = h(
    'article',
    { class: 'svc-card', 'aria-labelledby': `svc-${id}-name` },
    h('div', { class: 'svc-top' }, h('span', { class: 'svc-logo' }, logo), h('div', { class: 'svc-title' }, name, state), flip),
    h('div', { class: 'svc-info' }, what, meta),
    issues,
    result,
    h('div', { class: 'svc-actions' }, HAS_ADMIN_WEB.includes(id) ? admin : null, HAS_ADMIN_WEB.includes(id) ? null : noWeb, update, fix),
  );
  name.id = `svc-${id}-name`;
  if (['radarr', 'sonarr', 'prowlarr', 'bazarr'].includes(id)) node.querySelector('.svc-actions').append(key);
  node.refs = { dot, stateText, flip, meta, admin, key, update, fix, result, issues, id };
  admin.addEventListener('click', () => {
    const part = partById(id);
    if (part?.port) openInBrowser(serviceUrl(part.port));
  });
  key.addEventListener('click', () => {
    const part = partById(id);
    if (part) openKeyDialog(part);
  });
  flip.addEventListener('click', () => {
    const part = partById(id);
    if (part) runPartAction(part, part.state === 'down' ? 'start' : 'stop');
  });
  update.addEventListener('click', () => {
    const part = partById(id);
    if (part) runPartUpdate(part);
  });
  fix.addEventListener('click', () => {
    const part = partById(id);
    if (part) openFolderFixDialog(part);
  });
  return node;
}

function partActionLabel(part, busyAction) {
  const connection = part.control?.kind === 'connection';
  const action = busyAction ?? (part.state === 'down' ? 'start' : 'stop');
  if (connection) return busyAction ? (action === 'stop' ? 'Desconectando…' : 'Conectando…') : action === 'stop' ? 'Desconectar' : 'Conectar';
  if (busyAction) return action === 'stop' ? 'Frenando…' : 'Prendiendo…';
  return action === 'stop' ? 'Frenar' : 'Prender';
}

function updateServiceCard(node, part) {
  const r = node.refs;
  const busy = app.busyParts.get(part.id) ?? null;
  const job = updateJobOf(part);
  const updating = isUpdateRunning(job);
  const level = part.state === 'ok' ? 'ok' : part.state === 'warning' ? 'warn' : part.state === 'error' ? 'bad' : 'off';
  r.dot.className = `dot lvl-${level}`;
  r.dot.parentElement.className = `svc-state lvl-${level}-text`;
  setText(r.stateText, partStateLabel(part));
  setText(r.meta, [part.port ? `Puerto ${part.port}` : null, uptimeText(part)].filter(Boolean).join(' · '));
  setHidden(r.flip, !part.control);
  setText(r.flip.querySelector('.btn-label'), partActionLabel(part, busy));
  r.flip.disabled = Boolean(busy) || updating;
  r.flip.classList.toggle('primary', part.state !== 'down' && !busy);
  if (HAS_ADMIN_WEB.includes(part.id)) {
    r.admin.disabled = part.state === 'down' || !part.port;
    r.admin.setAttribute('aria-label', `Entrar al admin de ${part.name}`);
  }
  setHidden(r.key, !(app.control?.keys ?? []).includes(part.id));
  const canUpdate = Boolean(part.update?.canInstall) || updating;
  setHidden(r.update, !canUpdate);
  if (canUpdate) {
    setText(r.update.querySelector('.btn-label'), updating ? updateButtonLabel(part.update ?? { latest: '' }, true) : updateButtonLabel(part.update));
    r.update.disabled = updating || Boolean(busy) || part.state === 'down';
  }
  const { folderFix } = splitPartIssues(part.issues);
  setHidden(r.fix, !folderFix);
  r.fix.disabled = part.state === 'down';
  // Avisos del programa y resultado de la última acción.
  const lines = [];
  const plain = splitPartIssues(part.issues).plain.filter((message) => message);
  for (const message of plain.slice(0, 3)) lines.push(message);
  if (folderFix) lines.push(folderFix.message);
  const note = !updating && part.update ? updateNote(part.update) : null;
  if (note) lines.push(note);
  syncList(r.issues, lines.map((text, index) => ({ text, index })), (item) => item.index, () => h('li'), (li, item) => setText(li, item.text));
  const result = app.results.get(part.id);
  const shown = job && (updating || job.message) ? { ok: updating || job.ok, message: job.message } : result && Date.now() < result.until ? result : null;
  setText(r.result, shown?.message ?? '');
  r.result.className = `svc-result ${shown ? (shown.ok ? 'ok-text' : 'bad-text') : ''}`;
}

function buildAdvanced() {
  const summary = h('span', { class: 'muted', role: 'status' });
  const stopAllButton = button('Frenar todo', async () => {
    const sure = await confirmDialog({
      title: '¿Frenar todo?',
      text: 'Se pausan las descargas y se corta Jellyfin. También se frenan Radarr, Sonarr, Prowlarr, Bazarr, Seerr y el bot de Telegram.\n\nLa app y el acceso desde el celular siguen andando, para que puedas prender todo de nuevo.',
      confirmLabel: 'Sí, frenar',
      danger: true,
    });
    if (sure) stopEverything();
  });
  const startAllButton = button('Prender todo', () => (app.control?.allStopped ? startEverything() : startDownParts()));
  const grid = h('div', { class: 'svc-grid' });
  const mailbox = h(
    'article',
    { class: 'svc-card dashed', 'aria-labelledby': 'mailbox-name' },
    h('h2', { id: 'mailbox-name', text: 'Modo buzón de Telegram' }),
    h('span', { class: 'svc-what', text: 'Recibe pedidos aunque la PC esté apagada. Necesita una cuenta de Cloudflare.' }),
    h('span', { class: 'muted small-text', text: 'Todavía no se configura desde esta app: hoy se arma con el instalador del bot, fuera de acá.' }),
  );
  const tools = h(
    'section',
    { class: 'tools', 'aria-labelledby': 'tools-title' },
    h('h2', { id: 'tools-title', text: 'Más herramientas' }),
    h('div', { class: 'tool-grid' }, [
      h('button', { type: 'button', class: 'card tool', 'data-tool': 'library', on: { click: () => openLibraryDialog() } }, h('strong', { text: 'Biblioteca' }), h('span', { text: 'Lo que ya llegó: recientes y todo lo que tiene archivo, con sus detalles.' })),
      h('button', { type: 'button', class: 'card tool', 'data-tool': 'jellyfin', on: { click: () => openJellyfinDialog() } }, h('strong', { text: 'Jellyfin' }), h('span', { text: 'Quién está mirando, dispositivos y acceso rápido con código.' })),
      h('button', { type: 'button', class: 'card tool', on: { click: () => openFeaturesDialog() } }, h('strong', { text: 'Programas y funciones' }), h('span', { text: 'Elegir qué programas vigila la app y qué funciones se ven.' })),
    ]),
  );
  advancedNodes = { summary, stopAllButton, startAllButton, grid, mailbox, tools };
  grid.append(mailbox);
  return h(
    'div',
    { class: 'view-inner' },
    h(
      'div',
      { class: 'page-head col' },
      h('a', { class: 'back-link', href: '#ajustes' }, icon('chevron-left', 18), h('span', { text: 'Ajustes' })),
      h('div', { class: 'head-row' }, h('div', { class: 'title-inline' }, h('h1', { text: 'Ajustes avanzados' }), summary), h('div', { class: 'row' }, stopAllButton, startAllButton)),
      h('p', { class: 'muted', text: 'Para el uso diario no hace falta tocar nada acá. Si un admin te pide usuario y clave, tocá “Ver clave”: la app te pide tu contraseña y te los muestra.' }),
    ),
    grid,
    tools,
  );
}

function updateAdvanced() {
  const n = advancedNodes;
  const parts = shownParts().filter((part) => ADVANCED_ORDER.includes(part.id));
  const ordered = ADVANCED_ORDER.map((id) => parts.find((part) => part.id === id)).filter(Boolean);
  // El buzón queda siempre al final: las tarjetas de programas se acomodan antes.
  const known = new Set(ordered.map((part) => part.id));
  for (const card of [...n.grid.children]) if (card !== n.mailbox && card.dataset.key && !known.has(card.dataset.key)) card.remove();
  let previous = null;
  for (const part of ordered) {
    let card = [...n.grid.children].find((child) => child.dataset.key === part.id);
    if (!card) {
      card = createServiceCard(part.id);
      card.dataset.key = part.id;
    }
    updateServiceCard(card, part);
    const expected = previous ? previous.nextElementSibling : n.grid.firstElementChild;
    if (card !== expected) n.grid.insertBefore(card, expected);
    previous = card;
  }
  if (n.grid.lastElementChild !== n.mailbox) n.grid.append(n.mailbox);
  setText(n.summary, advancedSummary(parts));
  const busy = app.power === 'busy' || app.busyParts.size > 0;
  const control = canDo('control');
  setHidden(n.stopAllButton, !control);
  setHidden(n.startAllButton, !control);
  const anyUp = parts.some((part) => part.control && part.control.bulk !== false && part.state !== 'down');
  const anyDown = parts.some((part) => part.control && part.control.bulk !== false && part.state === 'down') || Boolean(app.control?.allStopped);
  n.stopAllButton.disabled = busy || !anyUp;
  n.startAllButton.disabled = busy || !anyDown;
  setText(n.stopAllButton.querySelector('.btn-label'), app.power === 'busy' ? 'Un momento…' : 'Frenar todo');
  setHidden(n.tools.querySelector('[data-tool="library"]'), !(canDo('library') && programOn('radarr') || canDo('library') && programOn('sonarr')));
  setHidden(n.tools.querySelector('[data-tool="jellyfin"]'), !(canDo('jellyfin') && programOn('jellyfin')));
}
