// Arranque y esqueleto de la app: el menú (barra lateral en la PC, barra de abajo en el celular), el cambio de pantalla por la
// dirección (#inicio, #pedir, #pedidos, #fuentes, #ajustes, #avanzados), y la consulta periódica a la PC que alimenta a todas las pantallas.

const REFRESH_MS = 15000;
const LIBRARY_MS = 60000;
const UPDATE_FIRST_MS = 5000;
const FAILS_BEFORE_SEARCH = 2;
const REMOTE_VIEWS = 'pedir pedidos ajustes'.split(' '); // lo único que hay fuera de casa

const VIEW_TITLES = { inicio: 'Inicio', pedir: 'Pedir', pedidos: 'Pedidos', fuentes: 'Fuentes', ajustes: 'Ajustes', avanzados: 'Ajustes avanzados' };
const NAV_ITEMS = [
  ['inicio', 'Inicio', 'home'],
  ['pedir', 'Pedir', 'search'],
  ['pedidos', 'Pedidos', 'list'],
  ['fuentes', 'Fuentes', 'sources'],
  ['ajustes', 'Ajustes', 'settings'],
];

const screens = new Map(); // id -> { section, update }
let shellNodes = null;
let refreshing = null;
let failures = 0;
let firstShown = false;
let newsChecked = false;

// --- Esqueleto ---

function buildShell() {
  const links = new Map();
  const nav = h('nav', { class: 'nav', 'aria-label': 'Secciones' });
  for (const [id, label, name] of NAV_ITEMS) {
    const link = h('a', { class: 'nav-link', href: `#${id}` }, icon(name, 22), h('span', { text: label }));
    links.set(id, link);
    nav.append(link);
  }
  const botDot = h('span', { class: 'dot', 'aria-hidden': 'true' });
  const botText = h('span');
  const botLine = h('div', { class: 'side-bot', role: 'status' }, botDot, botText);
  const versionLine = h('div', { class: 'side-version' });
  const side = h('aside', { class: 'sidebar' }, h('div', { class: 'side-brand' }, reelLogo(34), h('strong', { text: 'LP Cine Vault 2.0' })), nav, h('div', { class: 'side-foot' }, botLine, versionLine));
  const remoteText = h('span', { class: 'remote-bar-text' });
  const remoteHome = button('Estoy en casa', async () => {
    remoteHome.disabled = true;
    const found = await remoteLookForHome();
    remoteHome.disabled = false;
    if (!found) notify('No encontré la PC en esta red.', 'bad');
  }, 'small');
  const remoteBar = h('div', { class: 'remote-bar', role: 'status', hidden: true }, h('strong', { text: 'Fuera de casa' }), remoteText, remoteHome);
  const main = h('main', { id: 'main', class: 'main' }, remoteBar);
  $('shell').replaceChildren(side, main);
  shellNodes = { links, main, botDot, botText, botLine, versionLine, remoteBar, remoteText };
  loadBuildInfo().then((info) => setText(versionLine, info?.version ? `Versión ${info.version}` : 'Versión de desarrollo'));
}

function screenFor(id) {
  let screen = screens.get(id);
  if (screen) return screen;
  const builders = { inicio: [buildHome, updateHome], pedir: [buildPedir, updatePedir], pedidos: [buildOrders, updateOrders], fuentes: [buildSources, updateSources], ajustes: [buildSettings, updateSettings], avanzados: [buildAdvanced, updateAdvanced] };
  const [build, update] = builders[id];
  const section = h('section', { id: `view-${id}`, class: 'view', 'aria-label': VIEW_TITLES[id], hidden: true }, build());
  shellNodes.main.append(section);
  screen = { section, update };
  screens.set(id, screen);
  return screen;
}

function updateShell() {
  const bot = partById('bot');
  setHidden(shellNodes.botLine, !bot || isMobile);
  setHidden(shellNodes.links.get('pedir'), Boolean(app.status) && !canDo('order'));
  setHidden(shellNodes.links.get('fuentes'), remoteMode || (Boolean(app.status) && !canDo('sources')));
  setHidden(shellNodes.links.get('inicio'), remoteMode);
  setHidden(shellNodes.remoteBar, !remoteMode);
  shellNodes.remoteBar.classList.toggle('bad', Boolean(remoteProblem));
  setText(shellNodes.remoteText, remoteProblem?.message ?? 'Estás usando la PC de casa por internet. Se puede pedir y ver los pedidos.');
  if (bot) {
    const level = bot.state === 'ok' ? 'ok' : bot.state === 'warning' ? 'warn' : bot.state === 'error' ? 'bad' : 'off';
    shellNodes.botDot.className = `dot lvl-${level}`;
    setText(shellNodes.botText, `Bot de Telegram · ${partStateLabel(bot)}`);
  }
}

function renderAll() {
  if (!shellNodes) return;
  if (remoteMode) app.rows = buildUnifiedRows({ orders: app.orders, isMobile, remote: true });
  else app.rows = app.orders ? buildUnifiedRows({ orders: app.orders, features: currentFeatures(), isMobile }) : buildOrderRows({ status: app.status, library: app.library, features: currentFeatures(), isMobile });
  updateShell();
  screenFor(app.view).update();
}

// --- Cambio de pantalla ---

function parseHash() {
  const [view, sub] = location.hash.replace(/^#/, '').split('/');
  const known = Object.keys(VIEW_TITLES).filter((id) => !(remoteMode && !REMOTE_VIEWS.includes(id)) && !(isMobile && id === 'avanzados') && !(id === 'pedir' && app.status && !canDo('order')) && !(id === 'fuentes' && app.status && !canDo('sources')));
  return { view: known.includes(view) ? view : remoteMode ? 'pedir' : 'inicio', sub: sub || null };
}

function goTo(view, sub = null) {
  const hash = `#${view}${sub ? `/${sub}` : ''}`;
  if (location.hash === hash) applyRoute(false);
  else location.hash = hash;
}

function applyRoute(moveFocus) {
  if (!shellNodes) return;
  const { view, sub } = parseHash();
  app.view = view;
  app.sub = view === 'ajustes' ? sub : null;
  const screen = screenFor(view);
  if (view !== 'fuentes' && screens.has('fuentes')) leaveSources();
  for (const [id, other] of screens) setHidden(other.section, id !== view);
  const current = view === 'avanzados' ? 'ajustes' : view;
  for (const [id, link] of shellNodes.links) {
    if (id === current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  document.title = `${VIEW_TITLES[view]} · LP Cine Vault 2.0`;
  renderAll();
  if (view === 'ajustes' && app.status) loadSettingsData().then(() => app.view === 'ajustes' && renderAll());
  if (view === 'fuentes' && app.status) enterSources();
  if (view === 'pedidos' && remoteMode) refresh({ force: true }); // fuera de casa los pedidos solo se leen al entrar acá
  if (moveFocus) {
    const heading = screen.section.querySelector('h1');
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    shellNodes.main.scrollTop = 0;
    window.scrollTo(0, 0);
  }
}

// --- Consultas a la PC ---

function refresh({ force = false } = {}) {
  if (app.gateOpen) return Promise.resolve();
  if (refreshing) return force ? refreshing.then(() => refresh({ force: false })) : refreshing;
  refreshing = doRefresh().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function doRefresh() {
  if (remoteMode) return refreshRemote();
  let status;
  try {
    status = await fetchStatus();
  } catch (error) {
    hideSplash();
    if (error.unauthorized) {
      // Sesión vencida o perdida: ya se intentó renovarla sola (conn.js). Si no se pudo, decide handleUnauthorized.
      app.reachable = true;
      handleUnauthorized();
      return;
    }
    failures += 1;
    app.reachable = false;
    renderAll();
    // Con el relevo activado, no encontrar la PC en la red no es un callejón sin salida: se sigue fuera de casa.
    if (remoteCredsReady() && failures >= (isPreview ? 1 : FAILS_BEFORE_SEARCH)) {
      failures = 0;
      if (!isPreview) {
        setSplash('Buscando la PC…');
        if (await findPc()) {
          hideSplash();
          return;
        }
      }
      enterRemoteMode();
      return;
    }
    if (isMobile && !isPreview && failures >= FAILS_BEFORE_SEARCH) {
      failures = 0;
      setSplash('Buscando la PC…');
      if (!(await findPc({ force: true }))) {
        hideSplash();
        showSearch();
      }
    }
    return;
  }
  failures = 0;
  app.status = status;
  app.reachable = true;
  app.receivedAt = Date.now();
  const step = firstRunStep(status, isMobile);
  if (step === 'features') {
    showFeaturesWizard();
    return;
  }
  if (step === 'admin') {
    showAdminSetup();
    return;
  }
  const wantLibrary = Date.now() - app.libraryAt > LIBRARY_MS;
  const [bot, service, control, library, orders, care, pairRequests] = await Promise.all([
    fetchOptional('/api/bot'),
    fetchOptional('/api/service'),
    isMobile ? null : fetchOptional('/api/control'),
    wantLibrary ? fetchOptional('/api/library') : null,
    fetchOptional('/api/orders'),
    fetchOptional('/api/care'),
    // Pedidos de vinculación (solo la app de la PC): si hay alguno, la PC pasa a consultar cada 2 segundos (pair-requests.js).
    isMobile ? null : fetchOptional('/api/pair/requests'),
    // Fuentes se consulta solo estando en Fuentes; su pantalla se dibuja con lo que llegue.
    app.view === 'fuentes' ? loadSources() : null,
  ]);
  if (orders) {
    app.orders = orders;
    app.ordersAt = Date.now();
  }
  app.care = Array.isArray(care?.programs) ? care : null; // 404 o error: null, y todo sigue como antes
  if (bot) app.bot = bot;
  if (service) app.service = service;
  if (control) app.control = control;
  if (library) {
    app.library = library;
    app.libraryAt = Date.now();
  }
  hideSplash();
  renderAll();
  if (!isMobile) applyPairRequests(pairRequests?.requests ?? []);
  if (app.view === 'ajustes') loadSettingsData().then(() => app.view === 'ajustes' && renderAll());
  if (!firstShown) {
    firstShown = true;
    if (!isPreview && !newsChecked) {
      newsChecked = true;
      showNewsIfNew().catch(() => {});
    }
  }
}

// --- Arranque ---

function start() {
  // Barra de abajo en el celular y en ventanas angostas; barra lateral en el resto.
  const narrow = window.matchMedia('(max-width: 860px)');
  const syncCompact = () => document.documentElement.classList.toggle('compact', isMobile || narrow.matches);
  narrow.addEventListener('change', syncCompact);
  syncCompact();
  buildShell();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  window.addEventListener('hashchange', () => applyRoute(true));
  setInterval(() => {
    if (!document.hidden) refresh();
  }, REFRESH_MS);
  applyRoute(false);
  // El menú de la bandeja (app de Windows) pide "Buscar actualizaciones": abre Ajustes y hace lo mismo que el botón.
  // Una notificación de Windows sobre un pedido de vinculación (la ventana estaba oculta en la bandeja): se lo busca ya y se abre su diálogo.
  window.lpDesktop?.onPairRequest?.(() => pollPairRequests());
  window.lpDesktop?.onCheckUpdates?.(() => {
    goTo('ajustes', null);
    setTimeout(() => settingsNodes?.version?.runCheck?.(), 400);
  });
  if (!isPreview) {
    setTimeout(() => checkForUpdate().catch(() => {}), UPDATE_FIRST_MS);
    setInterval(() => checkForUpdate().catch(() => {}), UPDATE_EVERY_MS);
  }
  setSplash(isMobile ? 'Conectando con la PC…' : 'Arrancando…');
  if (isMobile) startMobile();
  else {
    closeGate();
    refresh({ force: true });
  }
}

start();
