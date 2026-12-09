// Pedidos: lo que se baja, lo que espera (Seerr, Telegram y el buzón) y lo que ya llegó, con su estado y lo que se puede hacer:
// pausar y reanudar las descargas, cancelar o borrar con la contraseña de administrador, e importar a mano una descarga trabada.

let ordersNodes = null;
let ordersTab = 'all';
const ORDERS_TABS = isMobile ? ORDER_TABS.filter(([id]) => id !== 'bad') : ORDER_TABS;

function createOrderRow() {
  const poster = posterBox('thumb');
  const title = h('span', { class: 'order-title' });
  const meta = h('span', { class: 'order-meta' });
  const state = h('span', { class: 'order-state' });
  const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
  const stateText = h('span');
  state.append(dot, stateText);
  const bar = progressBar();
  const note = h('span', { class: 'order-note' });
  const actions = h('div', { class: 'order-actions' });
  const node = h(
    'div',
    { class: 'order-row' },
    poster.box,
    h('div', { class: 'order-main' }, title, meta),
    h('div', { class: 'order-status' }, state, bar.node, note),
    actions,
  );
  node.refs = { poster, title, meta, state, dot, stateText, bar, note, actions, signature: '' };
  return node;
}

function actionButton(action) {
  const onClick = () => {
    if (action.type === 'import') openImportDialog(action.item);
    else if (action.type === 'options') openOrderOptions(action.item);
    else if (action.type === 'cancel-local') cancelLocalOrder(action.id, action.title);
    else openDeleteDialog(action.id, action.title, action.type === 'delete' ? 'Borrar' : 'Cancelar');
  };
  return button(action.label, onClick, action.type === 'delete' ? 'danger-outline' : '');
}

function updateOrderRow(node, row) {
  const { poster, title, meta, state, dot, stateText, bar, note, actions } = node.refs;
  setText(title, row.title);
  setText(meta, row.meta);
  setText(stateText, row.state);
  state.className = `order-state c-${row.color}-text`;
  dot.className = `dot c-${row.color}-bg`;
  setProgress(bar, row.progress ?? 0, row.color);
  setText(note, row.note);
  setPoster(poster, row.posterPath ?? null);
  const signature = row.actions.map((action) => `${action.type}:${action.id ?? action.item?.key ?? action.item?.downloadId ?? ''}:${action.label}`).join('|');
  if (signature !== node.refs.signature) {
    node.refs.signature = signature;
    actions.replaceChildren(...row.actions.map(actionButton));
  }
}

function buildOrders() {
  const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Filtrar por estado' });
  const tabNodes = new Map();
  for (const [id, label] of ORDERS_TABS) {
    const count = h('span', { class: 'tab-count' });
    const tab = h('button', { type: 'button', role: 'tab', class: 'tab', id: `orders-tab-${id}`, 'aria-selected': 'false', 'aria-controls': 'orders-panel', tabindex: '-1' }, h('span', { text: label }), count);
    tab.addEventListener('click', () => selectOrdersTab(id));
    tab.addEventListener('keydown', (event) => {
      const index = ORDERS_TABS.findIndex(([key]) => key === id);
      const move = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (!move) return;
      event.preventDefault();
      const next = ORDERS_TABS[(index + move + ORDERS_TABS.length) % ORDERS_TABS.length][0];
      selectOrdersTab(next);
      tabNodes.get(next).tab.focus();
    });
    tabNodes.set(id, { tab, count });
    tabs.append(tab);
  }
  const notices = h('div', { class: 'notices' });
  const list = h('div', { class: 'order-list' });
  const empty = h('p', { class: 'empty big', text: 'No hay pedidos en este estado.' });
  const panel = h('section', { class: 'card flush', id: 'orders-panel', role: 'tabpanel' }, list, empty);
  const pauseButton = button('Pausar descargas', () => toggleDownloads());
  const pauseResult = h('span', { class: 'muted small-text', role: 'status' });
  const head = h(
    'div',
    { class: 'page-head' },
    h('div', { class: 'title-stack' }, h('h1', { text: 'Pedidos' }), isMobile ? null : h('p', { class: 'muted', text: 'Todo lo pedido desde la app, el celular o Telegram, en un solo lugar.' })),
    h('div', { class: 'head-actions' }, pauseResult, pauseButton),
  );
  const note = h('p', { class: 'muted small-text', text: 'Borrar pide la contraseña de administrador y solo borra lo que llegó por un pedido. Lo que ya estaba en tu biblioteca no se toca.' });
  ordersNodes = { tabNodes, notices, list, empty, pauseButton, pauseResult, panel, note };
  const root = h('div', { class: 'view-inner' }, head, tabs, notices, panel, note);
  return root;
}

function selectOrdersTab(id) {
  ordersTab = id;
  renderAll();
}

function updateOrders() {
  const n = ordersNodes;
  const counts = orderCounts(app.rows);
  for (const [id, { tab, count }] of n.tabNodes) {
    const selected = id === ordersTab;
    setAttr(tab, 'aria-selected', String(selected));
    setAttr(tab, 'tabindex', selected ? '0' : '-1');
    setText(count, String(counts[id] ?? 0));
  }
  setAttr(n.panel, 'aria-labelledby', `orders-tab-${ordersTab}`);
  const rows = filterOrders(app.rows, ordersTab);
  syncList(n.list, rows, (row) => row.key, createOrderRow, updateOrderRow);
  setHidden(n.empty, rows.length > 0 || !(app.status || (remoteMode && app.orders)));

  const problems = [];
  for (const error of app.status?.downloads?.errors ?? []) problems.push(`No se pudo leer la cola de ${error.name}: ${error.message}`);
  if (app.status?.requests?.error) problems.push(`No se pudieron leer los pedidos: ${app.status.requests.error}`);
  if (app.status?.downloads?.truncated) problems.push('Hay más descargas de las que entran en esta lista.');
  syncList(n.notices, problems.map((text, index) => ({ text, index })), (item) => item.index, () => h('p', { class: 'notice' }), (node, item) => setText(node, item.text));

  setHidden(n.note, remoteMode); // lo de borrar no corre fuera de casa
  const canPause = !remoteMode && canDo('pauseDownloads') && programOn('qbittorrent');
  setHidden(n.pauseButton, !canPause);
  const paused = Boolean(app.status?.paused);
  setText(n.pauseButton.querySelector('.btn-label'), app.downloadsBusy ? 'Un momento…' : paused ? 'Reanudar descargas' : 'Pausar descargas');
  n.pauseButton.disabled = app.downloadsBusy;
  const result = app.downloadsResult && Date.now() < app.downloadsResult.until ? app.downloadsResult : null;
  setText(n.pauseResult, result?.message ?? (paused ? 'Las descargas están en pausa.' : ''));
}
