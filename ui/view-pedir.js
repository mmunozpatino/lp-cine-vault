// Pedir: buscar una película o serie y pedirla, en la PC y en el celular. La búsqueda la hace el servicio en Radarr y Sonarr; acá solo
// se muestra lo que devuelve (nunca se arma HTML con sus textos) y se manda qué título, qué perfil y, en series, qué temporadas.
// El título que se pide lo vuelve a buscar el servicio por su cuenta: lo que se ve acá no viaja de vuelta.

const PEDIR_PROFILE_KEY = 'lp-cine-vault-2:pedir-perfil';
const PEDIR_PROFILES_MS = 60000;
const PEDIR_PROFILES_RETRY_MS = 15000;

const pedir = {
  q: '', // lo último que se buscó
  type: 'all',
  state: 'idle', // idle, loading, done o error
  results: [],
  warnings: [],
  problem: null, // { kind, text, canStart } si la búsqueda falló
  seq: 0, // cada búsqueda lleva su número: una respuesta vieja no pisa a la última
  selected: null, // `${tipo}-${id}`
  seasons: new Set(),
  seasonsFor: null,
  profile: null,
  profileFor: null,
  busy: new Set(),
  message: null, // { kind, text, done } después de pedir
  profiles: null, // GET /api/order-profiles
  profilesAt: 0,
  profilesAttemptAt: 0,
  profilesLoading: null,
};
let pedirNodes = null;

const pedirKey = (result) => `${result.type}-${result.id}`;
const pedirSelected = () => pedir.results.find((result) => pedirKey(result) === pedir.selected) ?? null;
const pedirKind = (result) => (result?.type === 'tv' ? 'tv' : 'movie');

function readPedirChoices() {
  try {
    const saved = JSON.parse(localStorage.getItem(PEDIR_PROFILE_KEY));
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

function rememberPedirChoice(kind, key) {
  try {
    localStorage.setItem(PEDIR_PROFILE_KEY, JSON.stringify({ ...readPedirChoices(), [kind]: key }));
  } catch {
    // Sin almacenamiento: simplemente no se recuerda.
  }
}

/** Los perfiles que ofrece el servicio. Se piden de nuevo cada minuto; si fallan, se reintenta cada 15 segundos. */
function loadOrderProfiles({ force = false } = {}) {
  const now = Date.now();
  if (!force && pedir.profiles && now - pedir.profilesAt < PEDIR_PROFILES_MS) return Promise.resolve(pedir.profiles);
  if (!force && !pedir.profiles && now - pedir.profilesAttemptAt < PEDIR_PROFILES_RETRY_MS && !pedir.profilesLoading) return Promise.resolve(null);
  pedir.profilesAttemptAt = now;
  pedir.profilesLoading ??= fetchOptional('/api/order-profiles')
    .then((profiles) => {
      if (profiles) {
        pedir.profiles = profiles;
        pedir.profilesAt = Date.now();
      }
      return pedir.profiles;
    })
    .finally(() => {
      pedir.profilesLoading = null;
    });
  return pedir.profilesLoading;
}

// --- Armado (una sola vez) ---

function buildPedir() {
  const input = h('input', { type: 'search', id: 'pedir-q', maxlength: '100', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search', placeholder: 'Buscá una película o serie' });
  const submit = h('button', { type: 'submit', class: 'btn primary' }, h('span', { class: 'btn-label', text: 'Buscar' }));
  const form = h('form', { class: 'search-form', role: 'search', on: { submit: (event) => { event.preventDefault(); runPedirSearch(); } } }, h('label', { class: 'search-box' }, icon('search', 18), h('span', { class: 'sr-only', text: 'Buscar' }), input), submit);

  const typeButtons = new Map();
  const typeGroup = h('div', { class: 'seg', role: 'group', 'aria-label': 'Tipo' });
  for (const [id, label] of [['all', 'Todo'], ['movie', 'Películas'], ['tv', 'Series']]) {
    const choose = h('button', { type: 'button', class: 'seg-btn', 'aria-pressed': 'false', text: label, on: { click: () => { pedir.type = id; if (pedir.q) runPedirSearch({ keepText: true }); else updatePedir(); } } });
    typeButtons.set(id, choose);
    typeGroup.append(choose);
  }

  const stateText = h('p', { class: 'pedir-state-text' });
  const stateActions = h('div', { class: 'row' });
  const stateBox = h('div', { class: 'pedir-state', role: 'status' }, stateText, stateActions);
  const list = h('div', { class: 'pedir-results', role: 'list', 'aria-label': 'Resultados' });

  // Detalle del título elegido
  const title = h('h2', { id: 'pedir-title' });
  const meta = h('span', { class: 'muted small-text' });
  const chip = h('span', { class: 'chip' });
  const overview = h('p', { class: 'pedir-overview' });
  const seasonsList = h('div', { class: 'pedir-seasons' });
  const seasonsBox = h('fieldset', { class: 'pedir-fieldset' }, h('legend', { text: 'Temporadas' }), seasonsList);
  const how = h('h3', { class: 'pedir-how', text: 'Cómo la querés' });
  // On the phone the panel covers the list: it opens when one is tapped, and closes.
  const close = h('button', { type: 'button', class: 'icon-btn pedir-close', 'aria-label': 'Cerrar', on: { click: () => { pedir.selected = null; updatePedir(); } } }, icon('close', 18));
  const profileList = h('div', { class: 'pedir-profiles', role: 'radiogroup', 'aria-label': 'Cómo la querés' });
  const profileNote = h('p', { class: 'muted small-text' });
  const order = h('button', { type: 'button', class: 'btn primary pedir-order', on: { click: () => orderSelected() } }, h('span', { class: 'btn-label', text: 'Pedir' }));
  const resultText = h('span');
  const resultLink = h('a', { href: '#pedidos', text: 'Ver en Pedidos' });
  const result = h('p', { class: 'pedir-result', role: 'status' }, resultText, ' ', resultLink);
  const panel = h(
    'section',
    { class: 'pedir-panel', 'aria-labelledby': 'pedir-title', hidden: true },
    close,
    h('div', { class: 'title-inline' }, title, meta),
    h('div', {}, chip),
    overview,
    seasonsBox,
    how,
    profileList,
    profileNote,
    order,
    result,
  );

  pedirNodes = { input, typeButtons, stateText, stateActions, stateBox, list, panel, title, meta, chip, overview, seasonsBox, seasonsList, how, profileList, profileNote, order, result, resultText, resultLink };
  return h(
    'div',
    { class: 'view-inner pedir' },
    h('div', { class: 'page-head' }, h('div', { class: 'title-stack' }, h('h1', { text: 'Pedir' }), isMobile ? null : h('p', { class: 'muted', text: 'Buscá una película o serie. Si todavía no está en tus fuentes, queda pendiente y se baja sola cuando aparezca.' }))),
    h('div', { class: 'search-row' }, form, typeGroup),
    stateBox,
    h('div', { class: 'pedir-layout' }, list, panel),
  );
}

// --- Buscar ---

async function runPedirSearch({ keepText = false } = {}) {
  const typed = pedirNodes.input.value.trim().replace(/\s+/g, ' ');
  const q = keepText && pedir.q ? pedir.q : typed;
  if (q.length < 2) {
    pedir.seq += 1;
    pedir.state = 'idle';
    pedir.problem = { kind: 'hint', text: 'Escribí al menos 2 letras.', canStart: [] };
    updatePedir();
    return;
  }
  const seq = (pedir.seq += 1);
  pedir.q = q;
  pedir.state = 'loading';
  pedir.problem = null;
  pedir.message = null;
  updatePedir();
  let reply;
  try {
    reply = await apiJson(`/api/search?q=${encodeURIComponent(q)}&type=${pedir.type}`);
  } catch {
    reply = { status: 0, json: {} };
  }
  if (seq !== pedir.seq) return; // Llegó tarde: ya se buscó otra cosa.
  if (reply.status === 200) {
    pedir.state = 'done';
    pedir.results = reply.json.results ?? [];
    pedir.warnings = reply.json.warnings ?? [];
    if (!pedir.results.some((result) => pedirKey(result) === pedir.selected)) pedir.selected = null;
    if (!isMobile && !pedir.selected && pedir.results.length) selectPedir(pedirKey(pedir.results[0]), { silent: true });
  } else {
    pedir.state = 'error';
    pedir.results = [];
    pedir.selected = null;
    pedir.warnings = [];
    pedir.problem = orderSearchProblem(reply.json, reply.status);
  }
  updatePedir();
}

function selectPedir(key, { silent = false } = {}) {
  pedir.selected = key;
  pedir.message = null;
  pedir.seasonsFor = null;
  pedir.profileFor = null;
  if (!silent) updatePedir();
}

async function startPedirPart(source) {
  const part = partById(source);
  if (!part) return;
  await performPartAction(part, 'start');
  if (pedir.q) runPedirSearch({ keepText: true });
}

// --- Pedir ---

async function orderSelected() {
  const result = pedirSelected();
  if (!result || !canOrderResult(result) || !pedir.profile) return;
  const key = pedirKey(result);
  if (pedir.busy.has(key)) return; // Doble toque: el segundo no hace nada.
  pedir.busy.add(key);
  pedir.message = null;
  updatePedir();
  const kind = pedirKind(result);
  const chosenSeasons = [...pedir.seasons].sort((a, b) => a - b);
  const everySeason = chosenSeasons.length === orderableSeasons(result).length;
  const body = { type: result.type, id: result.id, profile: pedir.profile };
  if (result.type === 'tv') body.seasons = everySeason && result.status === 'available' ? 'all' : chosenSeasons;
  const reply = await sendOrderAction('/api/orders', body);
  pedir.busy.delete(key);
  rememberPedirChoice(kind, pedir.profile);
  const message = orderResultMessage(reply.status, reply.json);
  if (pedir.selected === key) pedir.message = message;
  if (message.done) {
    pedir.results = pedir.results.map((item) => (pedirKey(item) === key ? resultAfterOrder(item, result.type === 'tv' ? chosenSeasons : []) : item));
    if (pedir.selected === key) pedir.seasonsFor = null;
    notify(message.text, message.kind === 'ok' ? 'ok' : 'info');
    refresh({ force: true });
  } else {
    notify(message.text, 'bad');
  }
  updatePedir();
}

// --- Dibujar ---

function createPedirCard() {
  const poster = posterBox('tile');
  const title = h('span', { class: 'pedir-title' });
  const tag = h('span', { class: 'pedir-tag' });
  const node = h('button', { type: 'button', class: 'pedir-card', role: 'listitem', 'aria-pressed': 'false', on: { click: () => selectPedir(node.dataset.key) } }, poster.box, h('span', { class: 'pedir-card-text' }, title, tag));
  node.refs = { poster, title, tag };
  return node;
}

function updatePedirCard(node, result) {
  const { poster, title, tag } = node.refs;
  setText(title, result.year ? `${result.title} (${result.year})` : result.title);
  setText(tag, `${isMobile && result.type === 'tv' ? 'Serie · ' : ''}${result.statusText}`);
  tag.className = `pedir-tag c-${ORDER_STATUS_COLOR[result.status] ?? 'grey'}-text`;
  setPoster(poster, result.poster);
  setAttr(node, 'aria-pressed', String(pedirKey(result) === pedir.selected));
  setAttr(node, 'aria-label', `${title.textContent}. ${tag.textContent}`);
}

function syncPedirChoices(result) {
  const kind = pedirKind(result);
  const key = pedirKey(result);
  const choices = pedir.profiles?.[kind] ?? null;
  if (pedir.profileFor !== key && choices) {
    pedir.profileFor = key;
    pedir.profile = pickOrderProfile(choices, readPedirChoices()[kind]);
  }
  if (pedir.seasonsFor !== key) {
    pedir.seasonsFor = key;
    pedir.seasons = new Set(orderableSeasons(result));
  }
  return choices;
}

/** Pide los perfiles si faltan o están viejos, y vuelve a dibujar cuando llegan. */
function ensurePedirProfiles() {
  if (pedir.profiles && Date.now() - pedir.profilesAt < PEDIR_PROFILES_MS) return;
  loadOrderProfiles().then((profiles) => {
    if (profiles && app.view === 'pedir') updatePedir();
  });
}

function updatePedir() {
  const n = pedirNodes;
  if (!n) return;
  ensurePedirProfiles();
  for (const [id, node] of n.typeButtons) setAttr(node, 'aria-pressed', String(id === pedir.type));

  // Estado general: vacío, cargando, sin resultados, programa apagado o error.
  let text = '';
  let actions = [];
  const partial = pedir.state === 'done' ? orderPartialNotice(pedir.warnings) : null;
  if (pedir.state === 'idle') text = pedir.problem?.text ?? 'Escribí el nombre de lo que querés ver y apretá Enter.';
  else if (pedir.state === 'loading') text = 'Buscando…';
  else if (pedir.state === 'error') {
    text = pedir.problem?.text ?? 'No se pudo buscar.';
    actions = [...pedir.problem.canStart, 'retry'];
  } else if (!pedir.results.length) {
    text = `No encontramos nada para “${pedir.q}”. Probá con otro nombre.`;
    if (partial) {
      text += ` ${partial.text}`;
      actions = partial.canStart;
    }
  } else if (partial) {
    text = partial.text;
    actions = partial.canStart;
  }
  setText(n.stateText, text);
  setHidden(n.stateText, !text);
  const wanted = actions.map((action) => ({ action }));
  syncList(n.stateActions, wanted, (item) => item.action, (item) => {
    const node = button('', () => (item.action === 'retry' ? runPedirSearch({ keepText: true }) : startPedirPart(item.action)), 'small');
    node.refs = { label: node.querySelector('.btn-label') };
    return node;
  }, (node, item) => {
    const busy = item.action !== 'retry' && app.busyParts.has(item.action);
    const name = item.action === 'radarr' ? 'Radarr' : 'Sonarr';
    setText(node.refs.label, item.action === 'retry' ? 'Reintentar' : busy ? 'Prendiendo…' : `Prender ${name}`);
    node.disabled = busy;
    setHidden(node, item.action !== 'retry' && !(canDo('control') && partById(item.action)?.control));
  });
  setHidden(n.stateBox, !text && !actions.length);

  syncList(n.list, pedir.results, pedirKey, createPedirCard, updatePedirCard);
  setAttr(n.list, 'aria-busy', String(pedir.state === 'loading'));

  // Detalle
  const result = pedirSelected();
  setHidden(n.panel, !result);
  if (!result) return;
  const choices = syncPedirChoices(result);
  setText(n.title, result.year ? `${result.title} (${result.year})` : result.title);
  setText(n.meta, orderResultMeta(result));
  setText(n.chip, result.statusText);
  n.chip.className = `chip ${result.status === 'available' ? 'ok' : result.status === 'ordered' ? 'warn' : ''}`.trim();
  setText(n.overview, result.overview ?? 'Sin sinopsis.');

  const orderable = canOrderResult(result);
  const seasons = orderableSeasons(result);
  setHidden(n.seasonsBox, result.type !== 'tv' || !seasons.length || !orderable);
  syncList(n.seasonsList, seasons.map((number) => ({ number, episodes: result.seasons?.find((season) => season.number === number)?.episodes ?? null })), (item) => item.number, (item) => {
    const box = h('input', { type: 'checkbox', on: { change: () => { if (box.checked) pedir.seasons.add(item.number); else pedir.seasons.delete(item.number); updatePedir(); } } });
    const label = h('label', { class: 'season' }, box, h('span'));
    label.refs = { box, text: label.lastChild };
    return label;
  }, (node, item) => {
    node.refs.box.checked = pedir.seasons.has(item.number);
    setText(node.refs.text, item.episodes ? `Temporada ${item.number} · ${item.episodes} capítulos` : `Temporada ${item.number}`);
  });

  const profiles = choices?.profiles ?? [];
  setHidden(n.profileList, !orderable);
  setHidden(n.how, !orderable);
  syncList(n.profileList, orderable ? profiles : [], (item) => item.key, (item) => {
    const name = h('strong');
    const hint = h('small');
    const node = h('button', { type: 'button', role: 'radio', class: 'pick', 'aria-checked': 'false', on: { click: () => { pedir.profile = node.dataset.key; updatePedir(); } } }, h('span', { class: 'radio-dot', 'aria-hidden': 'true' }), h('span', { class: 'pick-text' }, name, hint));
    node.refs = { name, hint };
    return node;
  }, (node, item) => {
    const on = item.key === pedir.profile;
    setText(node.refs.name, item.name);
    setText(node.refs.hint, item.key === choices.default ? `${item.hint} · por defecto` : item.hint);
    node.className = `pick${on ? ' on' : ''}`;
    setAttr(node, 'aria-checked', String(on));
  });
  const profileName = profiles.find((item) => item.key === pedir.profile)?.name ?? null;
  const missingProfiles = orderable && !profiles.length;
  setText(n.profileNote, missingProfiles ? 'Todavía no se pudieron leer los perfiles de calidad. Revisá que Radarr y Sonarr estén prendidos.' : result.type === 'tv' && !seasons.length ? '' : '');
  setHidden(n.profileNote, !missingProfiles);

  const busy = pedir.busy.has(pedirKey(result));
  setHidden(n.order, !orderable);
  setText(n.order.querySelector('.btn-label'), busy ? 'Pidiendo…' : orderButtonLabel(profileName));
  n.order.disabled = busy || !profileName || (result.type === 'tv' && pedir.seasons.size === 0);
  setAttr(n.order, 'aria-busy', String(busy));

  // Lo que ya está: se dice, y no se ofrece pedirlo de nuevo.
  const message = pedir.message ?? (!orderable ? { kind: 'info', text: result.status === 'library' ? 'Ya está en Jellyfin. No hace falta pedirla.' : 'Ya está pedida. Mirá cómo va en Pedidos.', done: result.status === 'ordered' } : null);
  setHidden(n.result, !message);
  if (message) {
    setText(n.resultText, message.text);
    n.result.className = `pedir-result ${message.kind === 'bad' ? 'bad-text' : message.kind === 'ok' ? 'ok-text' : 'muted'}`;
    setHidden(n.resultLink, !(message.done || result.status === 'ordered'));
  }
}

