// Fuentes: las fuentes (indexadores) de Prowlarr, sin abrir Prowlarr. En la PC, dos columnas: "Tus fuentes" (probar, pausar, quitar) y
// "Agregar una fuente" (catálogo con buscador y filtros). En el celular, la lista con un menú por fuente y el catálogo que se abre
// con un botón; las que piden cuenta se agregan desde la PC (el servicio también lo exige).
// La app no recomienda, no preselecciona y no ordena por popularidad: el catálogo sale en orden alfabético. Lo que se ve viene
// del servicio y entra siempre por textContent. Las contraseñas viven solo en los campos del formulario abierto: se borran del
// DOM al terminar o cancelar, y nunca se guardan en el estado, en el almacenamiento del navegador ni en un registro.

const SOURCES_TIMEOUT_MS = 120000;
const CATALOG_TIMEOUT_MS = 60000;
const SOURCES_SEARCH_DEBOUNCE_MS = 300;

const fuentes = {
  list: null, // GET /api/sources: [{ id, name, state, since, retryAt, grabsWeek, lastTest }]
  warnings: [],
  listState: 'loading', // loading, done o error
  problem: null, // { kind, text, canStart } si la lista no se pudo leer
  listLoading: null,
  busy: new Map(), // id -> 'test' | 'pause' | 'resume' | 'remove'
  catalog: {
    q: '', // lo último que se buscó
    kind: 'all',
    items: [],
    total: 0,
    next: null, // desde dónde seguir con "Ver más", o null si no hay más
    state: 'idle', // idle, loading, done o error
    loadingMore: false,
    problem: null,
    seq: 0, // cada búsqueda lleva su número: una respuesta vieja no pisa a la última
  },
  open: null, // la clave de la fuente del catálogo cuyo formulario está abierto
  adding: new Set(), // claves que se están probando y agregando
  formError: null, // { key, text }
  catalogOpen: false, // en el celular: el catálogo se abre con un botón
  searchTimer: null,
};
let fuentesNodes = null;

// --- Leer la lista ---

/** Pide "Tus fuentes". Una consulta a la vez; con `force` espera a la que está en curso y vuelve a pedir. */
function loadSources({ force = false } = {}) {
  if (fuentes.listLoading) return force ? fuentes.listLoading.then(() => loadSources()) : fuentes.listLoading;
  fuentes.listLoading = (async () => {
    let reply;
    try {
      reply = await apiJson('/api/sources');
    } catch {
      reply = { status: 0, json: {} };
    }
    if (reply.status === 200) {
      fuentes.list = reply.json.sources ?? [];
      fuentes.warnings = reply.json.warnings ?? [];
      fuentes.listState = 'done';
      fuentes.problem = null;
    } else if (reply.status !== 0 || !fuentes.list) {
      // Sin respuesta pero con una lista ya a la vista, se sigue con esa; en cualquier otro caso se dice qué pasó.
      fuentes.list = null;
      fuentes.warnings = [];
      fuentes.listState = 'error';
      fuentes.problem = sourcesProblem(reply.status, reply.json);
    }
  })().finally(() => {
    fuentes.listLoading = null;
  });
  return fuentes.listLoading;
}

/** Al entrar a Fuentes (y no antes): la lista y, en la PC, el catálogo. */
function enterSources() {
  loadSources().then(() => app.view === 'fuentes' && renderAll());
  ensureSourcesCatalog();
}

/** Al salir de Fuentes: no queda nada escrito en un formulario. */
function leaveSources() {
  closeSourceForm();
  fuentes.formError = null;
}

// --- Catálogo ---

function ensureSourcesCatalog() {
  if (app.view !== 'fuentes' || fuentes.catalog.state !== 'idle') return;
  if (isMobile && !fuentes.catalogOpen) return;
  runSourcesCatalog();
}

/** Busca desde el principio (`more` falso) o trae la página que sigue. Una respuesta vieja no pisa a la nueva. */
async function runSourcesCatalog({ more = false } = {}) {
  const catalog = fuentes.catalog;
  if (more && (catalog.state === 'loading' || catalog.next === null)) return;
  const seq = more ? catalog.seq : (catalog.seq += 1);
  catalog.state = 'loading';
  catalog.loadingMore = more;
  catalog.problem = null;
  updateSources();
  let reply;
  try {
    reply = await apiJson(sourcesCatalogPath({ q: catalog.q, kind: catalog.kind, offset: more ? catalog.next : 0 }), { timeoutMs: CATALOG_TIMEOUT_MS });
  } catch {
    reply = { status: 0, json: {} };
  }
  if (seq !== catalog.seq) return;
  catalog.loadingMore = false;
  if (reply.status === 200) {
    const page = reply.json.items ?? [];
    const items = more ? mergeSourceCatalog(catalog.items, page) : page;
    if (fuentes.open && !items.some((entry) => entry.key === fuentes.open)) closeSourceForm();
    catalog.items = items;
    catalog.total = reply.json.total ?? items.length;
    catalog.next = reply.json.nextOffset ?? null;
    catalog.state = 'done';
  } else if (more) {
    catalog.state = 'done';
    notify('No se pudieron traer más fuentes. Probá de nuevo.', 'bad');
  } else {
    closeSourceForm();
    catalog.items = [];
    catalog.total = 0;
    catalog.next = null;
    catalog.state = 'error';
    catalog.problem = sourcesProblem(reply.status, reply.json);
  }
  updateSources();
}

function searchSourcesNow() {
  clearTimeout(fuentes.searchTimer);
  const typed = fuentesNodes.input.value.trim().replace(/\s+/g, ' ');
  if (typed === fuentes.catalog.q && fuentes.catalog.state !== 'error' && fuentes.catalog.state !== 'idle') return;
  fuentes.catalog.q = typed;
  runSourcesCatalog();
}

function chooseSourceFilter(kind) {
  if (fuentes.catalog.kind === kind) return;
  fuentes.catalog.kind = kind;
  runSourcesCatalog();
}

// --- Acciones sobre "Tus fuentes" ---

async function sendSourceAction(path, body) {
  try {
    const { status, json } = await apiJson(path, { method: 'POST', body: body ?? {}, timeoutMs: SOURCES_TIMEOUT_MS });
    return { status, json };
  } catch {
    return { status: 0, json: {} };
  }
}

async function runSourceAction(source, action) {
  if (fuentes.busy.has(source.id)) return; // Doble toque: el segundo no hace nada.
  if (action === 'remove') {
    const sure = await confirmDialog({
      title: `¿Quitar ${source.name}?`,
      text: 'Se saca de Prowlarr y deja de usarse para buscar. No se borra nada de tus descargas ni de tu biblioteca.',
      confirmLabel: 'Quitar',
      danger: true,
      cancelLabel: 'No, dejarla',
    });
    if (!sure || fuentes.busy.has(source.id)) return;
  }
  fuentes.busy.set(source.id, action);
  updateSources();
  const reply = await sendSourceAction(`/api/sources/${encodeURIComponent(source.id)}/${action}`);
  fuentes.busy.delete(source.id);
  const message = sourceActionMessage(action, reply.status, reply.json, source.name);
  notify(message.text, message.kind === 'ok' ? 'ok' : message.kind === 'bad' ? 'bad' : 'info');
  // Quitar una la deja de nuevo disponible: el catálogo se vuelve a pedir para que no siga diciendo "Ya la tenés".
  if (action === 'remove' && reply.status === 200 && fuentes.catalog.state === 'done') fuentes.catalog.state = 'idle';
  await loadSources({ force: true });
  if (app.view === 'fuentes') renderAll();
}

function openSourceMenu(source) {
  const dialog = openDialog({ title: source.name, kicker: 'Fuente' });
  const row = sourceRow(source, { isMobile });
  const choose = (action) => () => {
    dialog.close();
    runSourceAction(source, action);
  };
  dialog.setBody(h('p', { class: 'muted', text: row.note }));
  dialog.setActions(
    button('Probar', choose('test')),
    button(row.pauseLabel, choose(source.state === 'paused' ? 'resume' : 'pause')),
    button('Quitar', choose('remove'), 'danger-outline'),
    button('Cerrar', () => dialog.close()),
  );
}

// --- Agregar ---

function sourceCard(key) {
  for (const child of fuentesNodes?.catalogList.children ?? []) if (child.dataset.key === key) return child;
  return null;
}

/** Cierra el formulario abierto y borra lo escrito: los campos se sacan del DOM. */
function closeSourceForm() {
  const key = fuentes.open;
  fuentes.open = null;
  if (fuentes.formError?.key === key) fuentes.formError = null;
  const card = key ? sourceCard(key) : null;
  if (card?.refs.form) {
    for (const input of card.refs.form.refs.inputs.values()) input.value = '';
    card.refs.form.remove();
    card.refs.form = null;
  }
}

function openSourceForm(entry) {
  closeSourceForm();
  fuentes.open = entry.key;
  const card = sourceCard(entry.key);
  if (!card) return;
  const form = buildSourceForm(entry);
  card.refs.form = form;
  card.refs.formHolder.replaceChildren(form);
  updateSources();
  (form.querySelector('input') ?? form.querySelector('.btn.primary'))?.focus();
}

function buildSourceForm(entry) {
  const inputs = new Map();
  const fieldNodes = entry.fields.map((item) => {
    const input = h('input', { type: item.secret ? 'password' : 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: '4000' });
    inputs.set(item.name, input);
    return h('label', { class: 'field' }, h('span', { text: sourceFieldLabel(item) }), input);
  });
  const hint = sourceFormHint(entry);
  const error = h('p', { class: 'form-error', role: 'alert' });
  const wait = h('p', { class: 'muted small-text', role: 'status', hidden: true, text: 'Probando la fuente… puede tardar hasta un minuto.' });
  const cancel = button('Cancelar', () => {
    if (!fuentes.adding.has(entry.key)) closeSourceForm();
    updateSources();
  });
  const submit = button('Probar y agregar', () => addSource(entry), 'primary');
  const form = h(
    'form',
    { class: 'src-form', autocomplete: 'off', on: { submit: (event) => { event.preventDefault(); submit.click(); } } },
    fieldNodes,
    hint ? h('p', { class: 'src-hint', text: hint }) : null,
    wait,
    error,
    h('div', { class: 'src-form-actions' }, cancel, submit),
  );
  form.refs = { inputs, error, wait, cancel, submit, submitLabel: submit.querySelector('.btn-label') };
  return form;
}

async function addSource(entry) {
  const key = entry.key;
  const form = sourceCard(key)?.refs.form;
  if (!form || fuentes.adding.has(key)) return; // Doble toque: el segundo no hace nada.
  const fields = sourceFieldValues([...form.refs.inputs].map(([name, input]) => [name, input.value]));
  fuentes.adding.add(key);
  fuentes.formError = null;
  updateSources();
  const reply = await sendSourceAction('/api/sources', { key, fields });
  fuentes.adding.delete(key);
  const message = sourceActionMessage('add', reply.status, reply.json, reply.json?.name ?? entry.name);
  if (reply.status === 201 || (reply.status === 409 && reply.json?.code === 'already-added')) {
    if (fuentes.open === key) closeSourceForm();
    const shown = fuentes.catalog.items.find((item) => item.key === key);
    if (shown) shown.added = true;
    notify(message.text, message.kind === 'ok' ? 'ok' : 'info');
  } else {
    fuentes.formError = { key, text: message.text };
    if (reply.status === 0) notify(message.text, 'bad');
  }
  await loadSources({ force: true });
  if (app.view === 'fuentes') renderAll();
  else updateSources();
}

// --- Armado (una sola vez) ---

function buildSources() {
  const stateText = h('p', { class: 'pedir-state-text' });
  const stateActions = h('div', { class: 'row' });
  const stateBox = h('div', { class: 'pedir-state', role: 'status' }, stateText, stateActions);
  const warnings = h('div', { class: 'notices' });

  // Tus fuentes
  const mineList = h('ul', { class: 'src-list', 'aria-label': 'Tus fuentes' });
  const mineEmpty = h('p', { class: 'empty', text: SOURCES_EMPTY });
  const notice = h('div', { class: 'src-info' }, icon('info', 18), h('span', { text: SOURCES_NOTICE }));
  const minePanel = h('section', { class: 'card src-panel', 'aria-labelledby': 'src-mine-title' }, h('h2', { id: 'src-mine-title', text: 'Tus fuentes' }), mineList, mineEmpty, notice);

  // Agregar una fuente
  const input = h('input', { type: 'search', id: 'src-q', maxlength: '60', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search', placeholder: 'Buscar por nombre en el catálogo' });
  input.addEventListener('input', () => {
    clearTimeout(fuentes.searchTimer);
    fuentes.searchTimer = setTimeout(searchSourcesNow, SOURCES_SEARCH_DEBOUNCE_MS);
  });
  const search = h('form', { class: 'src-search', role: 'search', on: { submit: (event) => { event.preventDefault(); searchSourcesNow(); } } }, h('label', { class: 'search-box' }, icon('search', 16), h('span', { class: 'sr-only', text: 'Buscar en el catálogo' }), input));
  const filterButtons = new Map();
  const filters = h('div', { class: 'src-filters', role: 'group', 'aria-label': 'Tipo de fuente' });
  for (const [id, label] of SOURCE_FILTERS) {
    const node = h('button', { type: 'button', class: 'tab', 'aria-pressed': 'false', text: label, on: { click: () => chooseSourceFilter(id) } });
    filterButtons.set(id, node);
    filters.append(node);
  }
  const catalogText = h('p', { class: 'empty' });
  const catalogRetry = button('Reintentar', () => runSourcesCatalog(), 'small');
  const catalogStart = button('Prender Prowlarr', () => startSourcesProwlarr(), 'small');
  const catalogActions = h('div', { class: 'row' }, catalogRetry, catalogStart);
  const catalogList = h('div', { class: 'src-catalog', role: 'list', 'aria-label': 'Catálogo de fuentes' });
  const moreCount = h('span', { class: 'muted small-text' });
  const moreButton = button('Ver más', () => runSourcesCatalog({ more: true }));
  const moreRow = h('div', { class: 'src-more row' }, moreButton, moreCount);
  const addBody = h('div', { class: 'src-add-body' }, search, isMobile ? null : filters, catalogText, catalogActions, catalogList, moreRow);
  const addToggle = h('button', { type: 'button', class: 'btn primary src-toggle', 'aria-expanded': 'false', on: { click: () => { fuentes.catalogOpen = !fuentes.catalogOpen; if (!fuentes.catalogOpen) closeSourceForm(); updateSources(); } } }, h('span', { class: 'btn-label', text: 'Agregar una fuente' }));
  const addPanel = h('section', { class: 'card src-panel', 'aria-labelledby': 'src-add-title' }, h('h2', { id: 'src-add-title', text: 'Agregar una fuente' }), addBody);

  const columns = h('div', { class: 'src-layout' }, minePanel, isMobile ? [addToggle, addPanel] : addPanel);
  fuentesNodes = { stateText, stateActions, stateBox, warnings, columns, mineList, mineEmpty, input, filterButtons, catalogText, catalogRetry, catalogStart, catalogActions, catalogList, moreRow, moreButton, moreCount, addToggle, addPanel, addBody, notice, moreLabel: moreButton.querySelector('.btn-label') };
  return h(
    'div',
    { class: 'view-inner fuentes' },
    h('div', { class: 'page-head' }, h('div', { class: 'title-stack' }, h('h1', { text: 'Fuentes' }), h('p', { class: 'muted', text: isMobile ? 'Vos elegís dónde buscar. La app no recomienda ninguna.' : 'Dónde se buscan las películas y series. Vos elegís cuáles: la app no recomienda ninguna.' }))),
    stateBox,
    warnings,
    columns,
  );
}

async function startSourcesProwlarr() {
  const part = partById('prowlarr');
  if (!part) return;
  await performPartAction(part, 'start');
  fuentes.catalog.state = 'idle';
  await loadSources({ force: true });
  if (app.view === 'fuentes') renderAll();
}

// --- Dibujar ---

function createSourceRow() {
  const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
  const name = h('strong', { class: 'src-name' });
  const note = h('span', { class: 'src-note' });
  const node = h('li', { class: 'src-row' }, dot, h('div', { class: 'src-main' }, name, note));
  node.refs = { dot, name, note };
  if (isMobile) {
    node.refs.more = h('button', { type: 'button', class: 'icon-btn src-more-btn', 'aria-label': 'Opciones de la fuente', on: { click: () => openSourceMenu(node.source) } }, icon('more', 18));
    node.append(node.refs.more);
  } else {
    node.refs.test = button('Probar', () => runSourceAction(node.source, 'test'));
    node.refs.testLabel = node.refs.test.querySelector('.btn-label');
    node.refs.pause = button('Pausar', () => runSourceAction(node.source, node.source.state === 'paused' ? 'resume' : 'pause'));
    node.refs.pauseLabel = node.refs.pause.querySelector('.btn-label');
    node.refs.remove = h('button', { type: 'button', class: 'btn icon-only danger-outline', 'aria-label': 'Quitar fuente', on: { click: () => runSourceAction(node.source, 'remove') } }, icon('trash', 16));
    node.append(h('div', { class: 'src-actions' }, node.refs.test, node.refs.pause, node.refs.remove));
  }
  return node;
}

function updateSourceRow(node, source) {
  node.source = source;
  const row = sourceRow(source, { isMobile });
  const busy = fuentes.busy.get(source.id) ?? null;
  const { dot, name, note } = node.refs;
  dot.className = `dot c-${row.color}-bg`;
  setText(name, row.name);
  setText(note, busy === 'test' ? 'Probando… puede tardar hasta un minuto.' : busy === 'remove' ? 'Quitando…' : row.note);
  setAttr(node, 'aria-busy', busy ? 'true' : null);
  if (node.refs.more) {
    node.refs.more.disabled = Boolean(busy);
    setAttr(node.refs.more, 'aria-label', `Opciones de ${row.name}`);
    return;
  }
  setText(node.refs.testLabel, busy === 'test' ? 'Probando…' : 'Probar');
  setText(node.refs.pauseLabel, busy === 'pause' ? 'Pausando…' : busy === 'resume' ? 'Reanudando…' : row.pauseLabel);
  for (const control of [node.refs.test, node.refs.pause, node.refs.remove]) control.disabled = Boolean(busy);
  setAttr(node.refs.remove, 'aria-label', `Quitar ${row.name}`);
}

function createCatalogCard() {
  const name = h('strong', { class: 'src-name' });
  const kind = h('span', { class: 'muted small-text' });
  const action = button('Agregar', () => {
    const entry = node.entry;
    if (fuentes.open === entry.key) {
      if (!fuentes.adding.has(entry.key)) closeSourceForm();
      updateSources();
    } else openSourceForm(entry);
  }, 'primary');
  const hint = h('p', { class: 'src-hint' });
  const formHolder = h('div', { class: 'src-form-holder' });
  const node = h('div', { class: 'src-item', role: 'listitem' }, h('div', { class: 'src-item-head' }, h('div', { class: 'src-main' }, name, kind), action), hint, formHolder);
  node.refs = { name, kind, action, actionLabel: action.querySelector('.btn-label'), hint, formHolder, form: null };
  return node;
}

function updateCatalogCard(node, entry) {
  node.entry = entry;
  const { name, kind, action, actionLabel, hint, formHolder, form } = node.refs;
  const offer = sourceCatalogAction(entry, { isMobile });
  const open = fuentes.open === entry.key;
  const adding = fuentes.adding.has(entry.key);
  node.className = `src-item${open ? ' open' : ''}`;
  setText(name, entry.name);
  setText(kind, sourceKindText(entry));
  setText(hint, offer.notes.join(' '));
  setHidden(hint, !offer.notes.length);
  const hasButton = offer.kind === 'add' || offer.kind === 'added';
  setHidden(action, !hasButton);
  setText(actionLabel, offer.kind === 'added' ? offer.label : adding ? 'Agregando…' : open ? 'Agregando' : offer.label);
  action.disabled = offer.kind === 'added' || adding;
  action.className = `btn ${open || offer.kind === 'added' ? '' : 'primary'}`.trim();
  setAttr(action, 'aria-expanded', hasButton && offer.kind === 'add' ? String(open) : null);
  setHidden(formHolder, !open || !form);
  if (open && form) {
    const { error, wait, cancel, submit, submitLabel } = form.refs;
    const mine = fuentes.formError?.key === entry.key ? fuentes.formError.text : '';
    setText(error, mine);
    setText(submitLabel, adding ? 'Probando…' : 'Probar y agregar');
    setHidden(wait, !adding);
    submit.disabled = adding;
    cancel.disabled = adding;
    for (const input of form.refs.inputs.values()) input.readOnly = adding;
    setAttr(submit, 'aria-busy', adding ? 'true' : null);
  }
}

function updateSources() {
  const n = fuentesNodes;
  if (!n) return;
  const catalog = fuentes.catalog;
  const hasList = Array.isArray(fuentes.list);

  // Estado general: cargando, Prowlarr apagado o error al leer la lista.
  let text = '';
  let actions = [];
  if (!hasList && fuentes.listState === 'loading') text = 'Cargando tus fuentes…';
  else if (!hasList) {
    text = fuentes.problem?.text ?? 'No se pudieron leer las fuentes.';
    actions = [...(fuentes.problem?.canStart ? ['start'] : []), ...(fuentes.problem?.kind === 'off' ? [] : ['retry'])];
  }
  setText(n.stateText, text);
  setHidden(n.stateText, !text);
  syncList(n.stateActions, actions.map((action) => ({ action })), (item) => item.action, (item) => {
    const node = button('', () => (item.action === 'retry' ? retrySources() : startSourcesProwlarr()), 'small');
    node.refs = { label: node.querySelector('.btn-label') };
    return node;
  }, (node, item) => {
    const busy = item.action === 'start' && app.busyParts.has('prowlarr');
    setText(node.refs.label, item.action === 'retry' ? 'Reintentar' : busy ? 'Prendiendo…' : 'Prender Prowlarr');
    node.disabled = busy;
    setHidden(node, item.action === 'start' && !(canDo('control') && partById('prowlarr')?.control));
  });
  setHidden(n.stateBox, !text && !actions.length);
  setHidden(n.columns, !hasList);

  syncList(n.warnings, hasList ? fuentes.warnings : [], (warning) => warning.code, () => h('p', { class: 'notice', role: 'note' }), (node, warning) => setText(node, warning.message));
  setHidden(n.warnings, !hasList || !fuentes.warnings.length);

  // Tus fuentes
  const rows = hasList ? fuentes.list : [];
  syncList(n.mineList, rows, (source) => source.id, createSourceRow, updateSourceRow);
  setHidden(n.mineList, !rows.length);
  setHidden(n.mineEmpty, !hasList || rows.length > 0);

  // Agregar una fuente
  setHidden(n.addPanel, isMobile && !fuentes.catalogOpen);
  if (isMobile) {
    setText(n.addToggle.querySelector('.btn-label'), fuentes.catalogOpen ? 'Cerrar el catálogo' : 'Agregar una fuente');
    setAttr(n.addToggle, 'aria-expanded', String(fuentes.catalogOpen));
  }
  for (const [id, node] of n.filterButtons) setAttr(node, 'aria-pressed', String(id === catalog.kind));
  let catalogMessage = '';
  let catalogButtons = [];
  if (catalog.state === 'loading' && !catalog.loadingMore) catalogMessage = catalog.items.length ? '' : 'Buscando…';
  else if (catalog.state === 'error') {
    catalogMessage = catalog.problem?.kind === 'error' || !catalog.problem ? 'No se pudo leer el catálogo de fuentes. Probá de nuevo en un momento.' : catalog.problem.text;
    catalogButtons = [...(catalog.problem?.canStart ? ['start'] : []), 'retry'];
  } else if (catalog.state === 'done' && !catalog.items.length) catalogMessage = sourcesCatalogEmpty(catalog.q, catalog.kind);
  setText(n.catalogText, catalogMessage);
  setHidden(n.catalogText, !catalogMessage);
  setHidden(n.catalogRetry, !catalogButtons.includes('retry'));
  setHidden(n.catalogStart, !catalogButtons.includes('start') || !(canDo('control') && partById('prowlarr')?.control));
  setHidden(n.catalogActions, !catalogButtons.length);
  setAttr(n.catalogList, 'aria-busy', String(catalog.state === 'loading'));
  syncList(n.catalogList, catalog.items, (entry) => entry.key, createCatalogCard, updateCatalogCard);
  const more = catalog.next !== null && catalog.state !== 'error';
  setHidden(n.moreRow, !more);
  if (more) {
    setText(n.moreLabel, catalog.loadingMore ? 'Cargando…' : 'Ver más');
    n.moreButton.disabled = catalog.loadingMore;
    setText(n.moreCount, `Mostrando ${catalog.items.length} de ${catalog.total}`);
  }
  ensureSourcesCatalog();
}

async function retrySources() {
  fuentes.catalog.state = fuentes.catalog.state === 'error' ? 'idle' : fuentes.catalog.state;
  await loadSources({ force: true });
  if (app.view === 'fuentes') renderAll();
}
