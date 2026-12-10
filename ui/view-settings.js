// Ajustes. En la PC, las tarjetas del diseño en una grilla; en el celular, una lista que abre cada tarjeta en su propia
// pantalla. Calidad, carpetas y subtítulos muestran lo que hoy usa el servidor, de solo lectura. Telegram se maneja entero desde
// la PC (el celular solo ve el estado). Se arma una vez y después se actualizan los textos, así lo que se escribe no se pierde.

const SETTINGS_CARDS = [
  ['calidad', 'Calidad'],
  ['carpetas', 'Carpetas'],
  ['telegram', 'Telegram'],
  ['subtitulos', 'Subtítulos'],
  ['autocuidado', 'Autocuidado'],
  ['fuera', 'Fuera de casa'],
  ['acceso', isMobile ? 'Acceso a la PC' : 'Contraseña y acceso'],
];

let settingsNodes = null;
let telegramEditing = false;
let devicesData = null;
let devicesAt = 0;
let careSaving = false;

const textRow = (label, valueNode, className = '') => h('div', { class: `kv ${className}`.trim() }, h('span', { class: 'kv-label', text: label }), valueNode);

// --- Tarjetas ---

function buildQualityCard() {
  const intro = h('p', { class: 'muted', text: 'Perfil que viene elegido al pedir' });
  const movies = h('div', { class: 'profile-group' }, h('span', { class: 'group-label', text: 'Películas' }), h('div', { class: 'profile-list' }));
  const series = h('div', { class: 'profile-group' }, h('span', { class: 'group-label', text: 'Series' }), h('div', { class: 'profile-list' }));
  const loading = h('p', { class: 'muted', text: 'Leyendo lo que usa el servidor…' });
  const movieCap = h('span');
  const episodeCap = h('span');
  const caps = h('div', { class: 'caps' }, h('strong', { text: 'Topes de tamaño en 1080' }), textRow('Película', movieCap), textRow('Capítulo de 45 minutos', episodeCap));
  const note = h('p', { class: 'muted small-text', text: 'El perfil Latino solo acepta versiones en español latino. Esa exigencia no se puede bajar, para no recibir versiones en inglés.' });
  const where = isMobile ? null : h('p', { class: 'muted small-text', text: 'Por ahora solo se ven acá. Se cambian desde Radarr y Sonarr: Ajustes avanzados → Entrar al admin.' });
  const node = h('section', { class: 'card settings-card', id: 'card-calidad' }, h('h2', { text: 'Calidad' }), intro, loading, movies, series, caps, note, where);
  node.refs = { loading, movies: movies.lastElementChild, moviesBox: movies, series: series.lastElementChild, seriesBox: series, movieCap, episodeCap, caps };
  return node;
}

function profileKey(group, profile) {
  return `${group}-${profile.name}`;
}

/** Only the profiles requests use: the one chosen by default and the Latino ones. Radarr's factory ones are noise here. */
const usedProfiles = (list) => (list ?? []).filter((profile) => profile.usedByDefault || profile.minFormatScore);

function createProfile() {
  const dot = h('span', { class: 'radio-dot', 'aria-hidden': 'true' });
  const name = h('span', { class: 'profile-name' });
  const note = h('span', { class: 'profile-note' });
  const node = h('div', { class: 'profile' }, dot, h('span', { class: 'profile-text' }, name, note));
  node.refs = { name, note };
  return node;
}

function updateProfile(node, profile) {
  setText(node.refs.name, profile.name);
  const notes = [];
  if (profile.usedByDefault) notes.push('viene elegido');
  if (profile.minFormatScore) notes.push(`exige puntaje mínimo ${profile.minFormatScore}`);
  setText(node.refs.note, notes.join(' · '));
  node.classList.toggle('on', Boolean(profile.usedByDefault));
}

function updateQualityCard(card) {
  const info = app.serverInfo;
  const r = card.refs;
  setHidden(r.loading, Boolean(info) || !app.status);
  const profiles = info?.profiles;
  setHidden(r.moviesBox, !profiles?.movies);
  setHidden(r.seriesBox, !profiles?.series);
  syncList(r.movies, usedProfiles(profiles?.movies).map((profile) => ({ ...profile, key: profileKey('m', profile) })), (profile) => profile.key, createProfile, updateProfile);
  syncList(r.series, usedProfiles(profiles?.series).map((profile) => ({ ...profile, key: profileKey('s', profile) })), (profile) => profile.key, createProfile, updateProfile);
  setHidden(r.caps, !info);
  const cap = (gb) => (typeof gb === 'number' ? `hasta ${number(gb, Number.isInteger(gb) ? 0 : 1)} GB` : 'sin dato');
  setText(r.movieCap, cap(info?.caps?.movieGb));
  setText(r.episodeCap, cap(info?.caps?.episodeGb));
}

function buildFoldersCard() {
  const list = h('div', { class: 'folder-list' });
  const empty = h('p', { class: 'muted', text: 'Leyendo las carpetas…' });
  const node = h('section', { class: 'card settings-card', id: 'card-carpetas' }, h('h2', { text: 'Carpetas' }), list, empty);
  node.refs = { list, empty };
  return node;
}

function folderEntries(info) {
  const entries = [];
  const add = (label, key, values) => {
    // Where new requests go; a library split in many folders only says how many more there are.
    if (!values?.length) return;
    const more = values.length - 1;
    entries.push({ key, label: more ? `${label} (y ${more} carpeta${more === 1 ? '' : 's'} más)` : label, path: values[0] });
  };
  add('Películas', 'm', info?.folders?.movies);
  add('Series', 's', info?.folders?.series);
  if (info?.folders?.downloads) add('Descargas', 'd', [info.folders.downloads]);
  return entries;
}

function createFolder() {
  const label = h('span', { class: 'kv-label' });
  const path = h('code', { class: 'path' });
  const node = h('div', { class: 'folder' }, label, path);
  node.refs = { label, path };
  return node;
}

function updateFoldersCard(card) {
  const entries = folderEntries(app.serverInfo);
  syncList(card.refs.list, entries, (entry) => entry.key, createFolder, (node, entry) => {
    setText(node.refs.label, entry.label);
    setText(node.refs.path, entry.path);
  });
  setText(card.refs.empty, !app.serverInfo ? 'Leyendo las carpetas…' : 'No pude leer las carpetas de Radarr, Sonarr y qBittorrent.');
  setHidden(card.refs.empty, entries.length > 0);
}

function buildSubtitlesCard() {
  const state = h('span', { class: 'chip' });
  const profiles = h('div', { class: 'profile-list' });
  const note = h('p', { class: 'muted small-text' });
  const node = h(
    'section',
    { class: 'card settings-card', id: 'card-subtitulos' },
    h('h2', { text: 'Subtítulos' }),
    h('div', { class: 'toggle-row' }, h('div', { class: 'toggle-text' }, h('strong', { text: 'Agregar subtítulos en español' }), h('small', { text: 'Cuando el archivo no los trae. Lo necesita el perfil Subtitulado.' })), state),
    profiles,
    note,
  );
  node.refs = { state, profiles, note };
  return node;
}

function updateSubtitlesCard(card) {
  const r = card.refs;
  const list = app.serverInfo?.subtitles;
  let chip = 'Leyendo…';
  let level = 'neutral';
  let note = '';
  if (!programOn('bazarr')) {
    chip = 'No se usa';
    note = 'Bazarr no está elegido en esta app: no se consulta.';
  } else if (app.serverInfo && list === null) {
    chip = 'Sin datos';
    note = 'No pude leer Bazarr. Revisá que esté prendido.';
    level = 'warn';
  } else if (list) {
    const spanish = list.some((profile) => profile.languages.some((code) => /^(es|spa|spanish)/i.test(code)));
    chip = spanish ? 'Activados' : list.length ? 'Sin español' : 'Sin perfiles';
    level = spanish ? 'ok' : 'warn';
    note = list.length ? '' : 'Bazarr no tiene perfiles de idioma cargados.';
  }
  setText(r.state, chip);
  r.state.className = `chip ${level}`;
  syncList(r.profiles, (list ?? []).map((profile) => ({ ...profile, key: `s-${profile.name}` })), (profile) => profile.key, createProfile, (node, profile) => {
    setText(node.refs.name, `Perfil ${profile.name}`);
    setText(node.refs.note, profile.languages.map(languageName).filter(Boolean).join(', '));
  });
  setText(r.note, note);
  setHidden(r.note, !note);
}

// --- Autocuidado ---

function buildCareCard() {
  const intro = h('p', { class: 'muted', text: 'La app vigila los programas del servidor: si uno se cierra, lo vuelve a prender sola, y si algo falla te lo explica en Inicio.' });
  const switchInput = h('input', { type: 'checkbox', class: 'care-switch', role: 'switch', id: 'care-enabled' });
  switchInput.addEventListener('change', () => saveCareEnabled(switchInput));
  const switchLabel = h('label', { class: 'toggle-row', for: 'care-enabled' }, h('span', { class: 'toggle-text' }, h('strong', { text: 'Cuidar los programas solos' })), switchInput);
  const state = h('span', { class: 'chip' });
  const stateRow = h('div', { class: 'toggle-row' }, h('span', { class: 'toggle-text' }, h('strong', { text: 'Cuidar los programas solos' })), state);
  const note = h('p', { class: 'muted small-text' });
  const hint = h('p', { class: 'muted small-text', text: 'Se cambia desde la app de la PC.' });
  const historyLabel = h('span', { class: 'group-label', text: 'Lo último que hice' });
  const history = h('div', { class: 'care-history' });
  const empty = h('p', { class: 'muted small-text', text: 'Todavía no hizo falta hacer nada.' });
  const node = h('section', { class: 'card settings-card', id: 'card-autocuidado' }, h('h2', { text: 'Autocuidado' }), intro, isMobile ? stateRow : switchLabel, note, isMobile ? hint : null, historyLabel, history, empty);
  node.refs = { switchInput, state, note, history, empty, historyLabel };
  return node;
}

/** Prende o apaga el autocuidado (solo la app de la PC). Si falla, la tecla vuelve a como estaba. */
async function saveCareEnabled(input) {
  if (careSaving) return;
  careSaving = true;
  input.disabled = true;
  try {
    const next = await apiOk('/api/care/enabled', { method: 'POST', body: { enabled: input.checked } });
    if (Array.isArray(next?.programs)) app.care = next;
  } catch (error) {
    notify(error.message || 'No se pudo cambiar el autocuidado', 'bad');
  } finally {
    careSaving = false;
    renderAll();
  }
}

function createCareEntry() {
  const text = h('span', { class: 'care-text' });
  const when = h('span', { class: 'muted small-text' });
  const node = h('div', { class: 'care-entry' }, text, when);
  node.refs = { text, when };
  return node;
}

function updateCareCard(card) {
  const r = card.refs;
  const view = careSettingsView(app.care);
  setHidden(card, !view);
  if (!view) return;
  if (isMobile) {
    setText(r.state, view.text);
    r.state.className = `chip ${view.on ? 'ok' : 'neutral'}`;
  } else {
    if (!careSaving) r.switchInput.checked = view.on;
    r.switchInput.disabled = careSaving;
    r.switchInput.setAttribute('aria-checked', String(r.switchInput.checked));
  }
  setText(r.note, view.note ?? '');
  setHidden(r.note, !view.note);
  const rows = careHistoryRows(app.care);
  syncList(r.history, rows, (row) => row.key, createCareEntry, (node, row) => {
    setText(node.refs.text, row.text);
    setText(node.refs.when, row.when);
  });
  setHidden(r.empty, rows.length > 0);
}

// --- Telegram ---

function buildTelegramCard() {
  const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
  const statusText = h('span');
  const status = h('div', { class: 'status-line', role: 'status' }, dot, statusText);
  const hint = h('p', { class: 'muted small-text', text: isMobile ? 'Se cambia desde la app de la PC.' : 'Para recibir pedidos con la PC apagada existe el modo buzón, en Ajustes avanzados.' });
  const node = h('section', { class: 'card settings-card', id: 'card-telegram' }, h('h2', { text: 'Telegram' }), status);
  const people = h('div', { class: 'people' });
  const peopleLabel = h('span', { class: 'group-label', text: 'Personas que pueden pedir' });
  const peopleEmpty = h('p', { class: 'muted small-text', text: 'Nadie todavía: el bot no le responde a nadie hasta que aceptes a alguien.' });
  const candidateBox = h('div', { class: 'candidate', role: 'status' });
  node.refs = { dot, statusText, people, peopleLabel, peopleEmpty, candidateBox };
  if (isMobile) {
    const count = h('p', { class: 'muted small-text' });
    node.refs.count = count;
    node.append(count, hint);
    return node;
  }

  // Formulario: token y clave de TMDB, en campos de contraseña.
  const token = field('Token del bot', 'password');
  const tmdb = field('Clave de TMDB', 'password');
  token.input.setAttribute('autocomplete', 'off');
  tmdb.input.setAttribute('autocomplete', 'off');
  const message = h('p', { class: 'form-error', role: 'alert' });
  const okMessage = h('p', { class: 'ok-text', role: 'status' });
  const steps = h(
    'details',
    { class: 'steps-box' },
    h('summary', { text: '¿Cómo consigo el token y la clave?' }),
    h('ol', {}, BOTFATHER_STEPS.map((step) => h('li', { text: step }))),
    h('p', { class: 'muted small-text', text: 'El token y la clave se guardan solo en esta PC y nunca se muestran de nuevo.' }),
  );
  const check = button('Validar', async () => {
    await runForm(check, message, async () => {
      okMessage.textContent = '';
      const json = await apiOk('/api/bot/check', { method: 'POST', body: { token: token.input.value, tmdbKey: tmdb.input.value }, timeoutMs: 40000 });
      okMessage.textContent = json.botName ? `Todo en orden: el bot es @${json.botName}.` : 'Todo en orden.';
    }, 'Validando…');
  });
  const save = button('Validar y guardar', async () => {
    await runForm(save, message, async () => {
      okMessage.textContent = '';
      const body = {};
      if (token.input.value.trim()) body.token = token.input.value;
      if (tmdb.input.value.trim()) body.tmdbKey = tmdb.input.value;
      await apiOk('/api/bot/save', { method: 'POST', body, timeoutMs: 60000 });
      token.input.value = '';
      tmdb.input.value = '';
      telegramEditing = false;
      notify('Bot guardado y prendido', 'ok');
      await refresh({ force: true });
    }, 'Guardando…');
  }, 'primary');
  const cancel = button('Cancelar', () => {
    telegramEditing = false;
    token.input.value = '';
    tmdb.input.value = '';
    message.textContent = '';
    okMessage.textContent = '';
    renderAll();
  });
  const form = h('div', { class: 'tg-form' }, steps, token.node, tmdb.node, h('div', { class: 'row' }, check, save, cancel), message, okMessage);
  const change = button('Cambiar el bot', () => {
    telegramEditing = true;
    renderAll();
    token.input.focus();
  });
  const toggle = button('Apagar', async () => {
    const enabled = Boolean(app.bot?.enabled);
    await runForm(toggle, message, async () => {
      await apiOk(enabled ? '/api/bot/disable' : '/api/bot/enable', { method: 'POST', body: {}, timeoutMs: 60000 });
      await refresh({ force: true });
    }, enabled ? 'Apagando…' : 'Prendiendo…');
  });
  const actions = h('div', { class: 'row', 'data-role': 'actions' }, change, toggle);
  node.append(peopleLabel, people, peopleEmpty, candidateBox, form, actions, hint);
  Object.assign(node.refs, { form, actions, change, toggle, token, tmdb, cancel, message });
  return node;
}

function createPerson() {
  const name = h('span', { class: 'person-name' });
  const remove = h('button', { type: 'button', class: 'btn small', 'aria-label': 'Quitar' }, h('span', { class: 'btn-label', text: 'Quitar' }));
  const node = h('div', { class: 'person' }, name, remove);
  node.refs = { name, remove };
  return node;
}

function updatePerson(node, person) {
  setText(node.refs.name, person.name);
  node.refs.remove.setAttribute('aria-label', `Quitar a ${person.name}`);
  node.refs.remove.onclick = () => removePerson(person, node.refs.remove);
}

async function removePerson(person, trigger) {
  const sure = await confirmDialog({ title: 'Quitar persona', text: `¿Quitar a ${person.name}? El bot deja de responderle.`, confirmLabel: 'Quitar', danger: true });
  if (!sure) return;
  trigger.disabled = true;
  try {
    await apiOk(`/api/bot/people/${encodeURIComponent(person.id)}/remove`, { method: 'POST', body: {} });
    await refresh({ force: true });
  } catch (error) {
    notify(error.message || 'No se pudo quitar', 'bad');
  } finally {
    trigger.disabled = false;
  }
}

function updateTelegramCard(card) {
  const r = card.refs;
  const text = botSettingsText(app.bot);
  r.dot.className = `dot lvl-${text.level}`;
  setText(r.statusText, text.text);
  const bot = app.bot;
  const people = bot?.people ?? [];
  if (isMobile) {
    setText(r.count, bot?.configured ? (people.length === 1 ? '1 persona puede pedir.' : `${people.length} personas pueden pedir.`) : '');
    return;
  }
  const configured = Boolean(bot?.configured);
  const form = r.form;
  setHidden(form, configured && !telegramEditing);
  setHidden(r.cancel, !configured);
  setHidden(r.actions, !configured || telegramEditing);
  setText(r.toggle.querySelector('.btn-label'), bot?.enabled ? 'Apagar' : 'Prender');
  r.token.input.placeholder = configured ? 'Dejalo vacío para no cambiarlo' : '';
  r.tmdb.input.placeholder = configured ? 'Dejala vacía para no cambiarla' : '';
  setHidden(r.peopleLabel, !configured);
  setHidden(r.people, !configured);
  syncList(r.people, people.map((person) => ({ ...person, key: String(person.id ?? person.name) })), (person) => person.key, createPerson, updatePerson);
  setHidden(r.peopleEmpty, !(configured && !people.length));
  const candidate = app.candidate;
  setHidden(r.candidateBox, !candidate);
  if (candidate) {
    const wanted = `${candidate.id}:${candidate.name}`;
    if (r.candidateBox.dataset.shown !== wanted) {
      r.candidateBox.dataset.shown = wanted;
      const accept = button('Aceptar', async () => {
        accept.disabled = true;
        try {
          await apiOk('/api/bot/people', { method: 'POST', body: { id: String(candidate.id) } });
          notify(`${candidate.name} ya puede pedir`, 'ok');
          app.candidate = null;
          await refresh({ force: true });
        } catch (error) {
          notify(error.message || 'No se pudo aceptar', 'bad');
          accept.disabled = false;
        }
      }, 'primary');
      r.candidateBox.replaceChildren(h('span', { text: `${candidate.name} le escribió al bot. ¿Puede hacer pedidos?` }), accept);
    }
  } else {
    delete r.candidateBox.dataset.shown;
    r.candidateBox.replaceChildren();
  }
}

// --- Celular y acceso ---

function vpnNotice() {
  return h(
    'div',
    { class: 'notice-blue' },
    h('strong', { text: '¿La vas a usar fuera de tu casa?' }),
    h('span', { text: 'Para eso tenés que configurar una VPN, que conecta tu celular con esta PC de forma privada. Recomendamos Tailscale por lo simple que es. En tu casa no hace falta.' }),
  );
}

/** Las dos formas de vincular un celular, explicadas en la PC. */
function pairingExplanation() {
  return h(
    'div',
    { class: 'pair-explain' },
    h('strong', { text: 'Dos formas de vincular un celular' }),
    h('p', { class: 'muted', text: 'Con el QR: tocá "Vincular un celular" y, en el celular, elegí "Escanear el QR de la PC". El código sirve una sola vez y vence a los 10 minutos.' }),
    h('p', { class: 'muted', text: 'Pidiendo permiso: en el celular, con el Wi-Fi de tu casa, elegí "Pedir permiso a la PC". Acá va a aparecer un cartel con el nombre del celular y un código de 6 números; si es el mismo que se ve en el celular, tocá "Permitir". Nunca se aprueba solo.' }),
    h('p', { class: 'muted', text: 'Una vez vinculado, el celular entra solo, sin usuario ni contraseña. La contraseña de administrador se sigue pidiendo para lo delicado: borrar los archivos de un pedido, ver claves o quitar un dispositivo. Para sacar un celular, quitalo de la lista: se corta en el momento.' }),
  );
}

function buildAccessCard() {
  const node = h('section', { class: 'card settings-card', id: 'card-acceso' }, h('h2', { text: isMobile ? 'Acceso a la PC' : 'Contraseña y acceso' }));
  const adminLine = h('p', { class: 'muted' });
  node.refs = { adminLine };
  if (isMobile) {
    const connection = h('p', { class: 'muted' });
    const error = h('p', { class: 'form-error', role: 'alert' });
    const search = button('Buscar PC', async () => {
      await runForm(search, error, async () => {
        if (!(await findPc({ force: true }))) throw new Error('No la encontré');
        await refresh({ force: true });
      }, 'Buscando…');
    });
    node.append(
      connection,
      h('p', { class: 'muted small-text', text: 'Este celular está vinculado con la PC: entra solo, sin usuario ni contraseña. Si la PC lo quita de su lista, hay que vincularlo de nuevo.' }),
      h('div', { class: 'row' }, search, button('Olvidar esta PC', confirmForget)),
      error,
      vpnNotice(),
    );
    node.refs.connection = connection;
    return node;
  }
  const pair = button('Vincular un celular', () => openPairDialog(), 'primary');
  const password = button('Cambiar contraseña', () => openPasswordDialog());
  const devices = h('div', { class: 'device-list' });
  const noDevices = h('p', { class: 'muted small-text', text: 'Todavía no hay celulares vinculados.' });
  node.append(adminLine, pairingExplanation(), h('div', { class: 'row' }, pair, password), h('span', { class: 'group-label', text: 'Celulares vinculados' }), devices, noDevices, vpnNotice());
  Object.assign(node.refs, { devices, noDevices });
  return node;
}

function createDevice() {
  const name = h('span', { class: 'device-name' });
  const since = h('span', { class: 'muted small-text' });
  const rename = h('button', { type: 'button', class: 'btn small' }, h('span', { class: 'btn-label', text: 'Cambiar nombre' }));
  const remove = h('button', { type: 'button', class: 'btn small danger-outline' }, h('span', { class: 'btn-label', text: 'Quitar' }));
  const node = h('div', { class: 'device' }, h('span', { class: 'device-text' }, name, since), h('span', { class: 'row tight' }, rename, remove));
  node.refs = { name, since, rename, remove };
  return node;
}

function updateDevice(node, device) {
  setText(node.refs.name, device.name);
  setText(node.refs.since, `Desde el ${new Date(device.createdAt).toLocaleDateString('es-AR')}`);
  node.refs.rename.setAttribute('aria-label', `Cambiar el nombre de ${device.name}`);
  node.refs.remove.setAttribute('aria-label', `Quitar ${device.name}`);
  node.refs.rename.onclick = () => openRenameDialog(device);
  node.refs.remove.onclick = () => removeDevice(device);
}

function updateAccessCard(card) {
  const r = card.refs;
  if (isMobile) {
    const via = isTailscaleHost(pcHost) ? 'Tailscale' : 'red local';
    setText(r.connection, pcHost && !isPreview ? `Conectado a ${pcHost} por ${via}.` : pcHost ? 'Conectado a la PC.' : 'Sin conexión con la PC.');
    return;
  }
  const admin = app.status?.admin;
  setText(r.adminLine, admin?.user ? `Administrador: ${admin.user}. Su contraseña se pide para confirmar lo delicado; los celulares vinculados no la necesitan.` : '');
  const devices = devicesData?.devices ?? [];
  syncList(r.devices, devices, (device) => device.id, createDevice, updateDevice);
  setHidden(r.noDevices, devices.length > 0 || !devicesData);
}

async function loadDevices() {
  if (isMobile) return;
  try {
    devicesData = await apiOk('/api/setup');
    devicesAt = Date.now();
  } catch {
    devicesData = devicesData ?? null;
  }
  if (app.view === 'ajustes') renderAll();
}

async function openPairDialog() {
  const dialog = openDialog({ title: 'Vincular un celular' });
  dialog.setBody(h('p', { text: 'Creando el código…' }));
  dialog.setActions(button('Cerrar', () => dialog.close()));
  try {
    const { code } = await apiOk('/api/setup/pairing', { method: 'POST', body: {} });
    const network = app.status?.network;
    const address = network?.lanIp ?? network?.tailscaleIp ?? null;
    const { path, size } = qrSvgPath(qrMatrix(pairLink(code, address)));
    const qr = svg('svg', { class: 'pair-qr', viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': 'QR para vincular un celular', 'shape-rendering': 'crispEdges' }, svg('path', { d: path, fill: '#000' }));
    const copy = button('Copiar el código', () => copyText(copy, code, 'Código copiado'));
    dialog.setBody(
      h('div', { class: 'pair-box' }, qr, h('span', { class: 'pair-code', text: code })),
      h('p', { text: 'En la app del celular, elegí "Escanear el QR de la PC" o escribí el código. Sirve una sola vez y vence en 10 minutos. El celular queda vinculado y entra solo.' }),
      address ? h('p', { class: 'muted', text: `Si el celular no encuentra la PC, usá la dirección ${address}${network?.tailscaleIp && network.tailscaleIp !== address ? ` o, por Tailscale, ${network.tailscaleIp}` : ''}.` }) : null,
      h('p', { class: 'muted', text: '¿Todavía no tenés la app en el celular? Bajá el APK e instalalo.' }),
      button('Bajar la app para Android', () => openInBrowser(APK_DOWNLOAD_URL)),
    );
    dialog.setActions(copy, button('Listo', () => dialog.close(), 'primary'));
    dialog.closed.then(() => loadDevices());
  } catch (error) {
    dialog.setBody(h('p', { class: 'form-error', role: 'alert', text: error.message || 'No se pudo crear el código' }));
    dialog.setActions(button('Cerrar', () => dialog.close(), 'primary'));
  }
}

function openPasswordDialog() {
  const dialog = openDialog({ title: 'Cambiar la contraseña' });
  const form = adminForm({
    user: app.status?.admin?.user ?? '',
    submitLabel: 'Guardar contraseña nueva',
    confirmText: 'La anterior deja de valer. Los celulares vinculados siguen entrando solos; para cortar uno, quitalo de la lista.',
    onDone: () => {
      dialog.close();
      refresh({ force: true });
    },
  });
  dialog.setBody(h('p', { class: 'muted', text: 'Desde la PC no hace falta saber la anterior.' }), ...form.nodes);
  dialog.setActions(button('Cancelar', () => dialog.close()), form.submit);
  form.focus();
}

function openRenameDialog(device) {
  const dialog = openDialog({ title: 'Cambiar el nombre' });
  const name = field('Nombre', 'text', device.name);
  name.input.maxLength = 60;
  const error = h('p', { class: 'form-error', role: 'alert' });
  const save = button('Guardar', async () => {
    await runForm(save, error, async () => {
      await apiOk(`/api/setup/devices/${device.id}/rename`, { method: 'POST', body: { name: name.input.value } });
      dialog.close();
      await loadDevices();
    }, 'Guardando…');
  }, 'primary');
  name.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') save.click();
  });
  dialog.setBody(name.node, error);
  dialog.setActions(button('Cancelar', () => dialog.close()), save);
  name.input.focus();
  name.input.select();
}

async function removeDevice(device) {
  const sure = await confirmDialog({ title: 'Quitar celular', text: `¿Quitar ${device.name}? Va a tener que vincularse de nuevo.`, confirmLabel: 'Quitar', danger: true });
  if (!sure) return;
  try {
    await apiOk(`/api/setup/devices/${device.id}/remove`, { method: 'POST', body: {} });
    await loadDevices();
  } catch (error) {
    notify(error.message || 'No se pudo quitar', 'bad');
  }
}

// --- Fuera de casa ---
// PC: pegar la dirección del relevo, probar y guardar, prender o apagar, y ver o quitar los celulares activados. Celular: activar o
// dejar de usar el relevo en este aparato. Lo que se manda por el relevo está explicado en remote.js y en el contrato.

let remoteBusy = false;

function buildRemoteCard() {
  const intro = h('p', {
    class: 'muted',
    text: isMobile
      ? 'Pedí y mirá tus pedidos aunque no estés en tu wifi. Viaja cifrado por internet hasta la PC de tu casa.'
      : 'Te deja pedir y ver tus pedidos desde el celular sin estar en casa. Los mensajes pasan por un relevo gratuito de Cloudflare, pero viajan cifrados: ni el relevo puede leer qué pedís. No se abre ningún puerto en tu router.',
  });
  const state = h('span', { class: 'chip' });
  const stateRow = h('div', { class: 'toggle-row' }, h('span', { class: 'toggle-text' }, h('strong', { text: isMobile ? 'La PC de casa' : 'Estado' })), state);
  const note = h('p', { class: 'muted small-text' });
  const error = h('p', { class: 'form-error', role: 'alert' });
  const refs = { state, note, error };
  const node = h('section', { class: 'card settings-card', id: 'card-fuera' }, h('h2', { text: 'Fuera de casa' }), intro, stateRow, note);
  node.refs = refs;
  if (isMobile) {
    const mobileText = h('p', { class: 'muted' });
    const reason = h('p', { class: 'muted small-text' });
    const action = button('Usar fuera de casa', () => toggleRemoteOnPhone(action, error), 'primary');
    Object.assign(refs, { mobileText, reason, action });
    node.append(mobileText, h('div', { class: 'row' }, action), reason, error, h('p', { class: 'muted small-text', text: 'Fuera de casa solo se puede pedir y ver los pedidos. Todo lo demás (Inicio, Fuentes, claves, borrar) queda para cuando estés en casa.' }));
    return node;
  }
  const relay = field('Dirección del relevo', 'text', '', 'La pasa quien publicó el relevo. Empieza con https:// y termina en .workers.dev (o es un dominio propio).');
  relay.input.placeholder = 'https://lp-cine-vault-2-remoto.ejemplo.workers.dev';
  relay.input.inputMode = 'url';
  relay.input.addEventListener('input', () => {
    refs.dirty = true;
  });
  const save = button('Probar y guardar', () => saveRemoteRelay(save, relay.input, error), 'primary');
  const power = button('Apagar', () => toggleRemotePower(power, error));
  const devices = h('div', { class: 'device-list' });
  const noDevices = h('p', { class: 'muted small-text', text: 'Todavía no hay celulares activados. En el celular, estando en casa: Ajustes → Fuera de casa → "Usar fuera de casa".' });
  const publish = h(
    'details',
    { class: 'howto' },
    h('summary', { text: 'Cómo publicar tu propio relevo' }),
    h('p', { class: 'muted small-text', text: 'Solo hace falta si nadie te pasó una dirección. Se hace una sola vez y es gratis.' }),
    h('ol', { class: 'steps' }, REMOTE_PUBLISH_STEPS.map((step) => h('li', { text: step }))),
    h('div', { class: 'row' }, ...REMOTE_PUBLISH_COMMANDS.map((command) => button(`Copiar: ${command}`, (event) => copyText(event.currentTarget, command, 'Comando copiado'))), button('Abrir la carpeta remote', () => openInBrowser(REMOTE_REPO_URL))),
  );
  Object.assign(refs, { relay, save, power, devices, noDevices, dirty: false });
  node.append(relay.node, h('div', { class: 'row' }, save, power), error, h('span', { class: 'group-label', text: 'Celulares activados' }), devices, noDevices, publish);
  return node;
}

/** Vuelve a leer lo que dice la PC (después de guardar, prender o quitar). */
async function reloadRemoteInfo() {
  if (remoteMode) return;
  app.remote = (await fetchOptional('/api/remote', 15000)) ?? app.remote ?? { unavailable: true };
  if (app.view === 'ajustes') renderAll();
}

async function saveRemoteRelay(trigger, input, error) {
  await runForm(trigger, error, async () => {
    const parsed = parseRelayUrl(input.value, { allowLoopback: isPreview });
    if (parsed.error) throw new Error(parsed.error);
    await apiOk('/api/remote/setup', { method: 'POST', body: { relayUrl: parsed.url }, timeoutMs: 40000 });
    input.value = parsed.url;
    settingsNodes.cards.fuera.refs.dirty = false;
    notify('Listo: Fuera de casa quedó prendido.', 'ok');
    await reloadRemoteInfo();
  }, 'Probando…');
  renderAll(); // runForm devuelve el texto del botón al de antes: se vuelve a dibujar con el de ahora
}

async function toggleRemotePower(trigger, error) {
  await runForm(trigger, error, async () => {
    await apiOk(app.remote?.enabled ? '/api/remote/disable' : '/api/remote/enable', { method: 'POST', body: {}, timeoutMs: 30000 });
    await reloadRemoteInfo();
  }, 'Un momento…');
  renderAll();
}

async function removeRemoteDevice(device) {
  const sure = await confirmDialog({ title: 'Quitar celular', text: `¿Quitar a ${device.name} de Fuera de casa? Va a dejar de poder pedir por internet hasta que lo vuelvas a activar estando en casa.`, confirmLabel: 'Quitar', danger: true });
  if (!sure) return;
  try {
    await apiOk(`/api/remote/devices/${encodeURIComponent(device.key)}/remove`, { method: 'POST', body: {} });
    await reloadRemoteInfo();
  } catch (error) {
    notify(error.message || 'No se pudo quitar', 'bad');
  }
}

function createRemoteDevice() {
  const name = h('span', { class: 'device-name' });
  const seen = h('span', { class: 'muted small-text' });
  const remove = h('button', { type: 'button', class: 'btn small danger-outline' }, h('span', { class: 'btn-label', text: 'Quitar' }));
  const node = h('div', { class: 'device' }, h('span', { class: 'device-text' }, name, seen), remove);
  node.refs = { name, seen, remove };
  return node;
}

/** Celular: activa este aparato (pide las credenciales a la PC, en casa y con sesión) o las borra. */
async function toggleRemoteOnPhone(trigger, error) {
  if (remoteCredsReady()) {
    const sure = await confirmDialog({ title: 'Dejar de usar fuera de casa', text: 'Este celular va a dejar de poder pedir por internet. Podés volver a activarlo estando en casa. En la PC, la lista de celulares activados sigue hasta que lo quites ahí.', confirmLabel: 'Dejar de usar' });
    if (!sure) return;
    deactivateRemote();
    notify('Fuera de casa quedó desactivado en este celular.', 'ok');
    renderAll();
    return;
  }
  await runForm(trigger, error, async () => {
    const { status, json } = await apiJson('/api/remote/my-phone', { method: 'POST', body: {}, timeoutMs: 30000 });
    if (status < 200 || status >= 300) throw new Error(json.error ?? json.message ?? 'La PC no pudo activar este celular.');
    activateRemote(json);
    notify('Listo: este celular ya puede pedir fuera de casa.', 'ok');
  }, 'Activando…');
  renderAll();
}

function updateRemoteCard(card) {
  const r = card.refs;
  const view = remoteStatusView(app.remote ?? (remoteMode ? { enabled: true, connected: !remoteProblem } : null));
  if (isMobile) {
    const info = remoteMode ? null : app.remote;
    const mobileView = remoteMobileView(info, remoteCredsReady(), { away: remoteMode });
    setHidden(r.state.parentElement, remoteMode || !app.remote);
    setText(r.state, view.chip);
    r.state.className = `chip ${view.level}`;
    setText(r.note, remoteMode ? '' : app.remote?.enabled ? '' : view.note);
    setHidden(r.note, remoteMode || !r.note.textContent);
    setText(r.mobileText, mobileView.text);
    setText(r.action.querySelector('.btn-label'), mobileView.action === 'stop' ? 'Dejar de usar fuera de casa' : 'Usar fuera de casa');
    r.action.className = `btn ${mobileView.action === 'stop' ? 'danger-outline' : 'primary'}`;
    r.action.disabled = !mobileView.canUse;
    setText(r.reason, mobileView.reason);
    setHidden(r.reason, !mobileView.reason);
    return;
  }
  setText(r.state, view.chip);
  r.state.className = `chip ${view.level}`;
  setText(r.note, view.note);
  setHidden(r.note, !view.note);
  if (!r.dirty && document.activeElement !== r.relay.input) r.relay.input.value = app.remote?.relayUrl ?? '';
  const known = Boolean(app.remote) && !app.remote.unavailable;
  setHidden(r.relay.node, !known);
  setHidden(r.save, !known);
  setHidden(r.power, !known || !view.configured);
  setText(r.power.querySelector('.btn-label'), app.remote?.enabled ? 'Apagar' : 'Prender');
  const rows = (app.remote?.devices ?? []).map((device) => remoteDeviceRow(device));
  syncList(r.devices, rows, (row) => row.key, createRemoteDevice, (node, row) => {
    setText(node.refs.name, row.name);
    setText(node.refs.seen, row.seen);
    node.refs.remove.setAttribute('aria-label', `Quitar ${row.name}`);
    node.refs.remove.onclick = () => removeRemoteDevice(row);
  });
  setHidden(r.noDevices, rows.length > 0 || !known || !view.configured);
}

// --- Versión ---

function buildVersionCard() {
  const title = h('h2', { text: 'Versión' });
  const news = h('div', { class: 'version-news' });
  const available = h('div', { class: 'version-available' });
  const result = h('p', { class: 'update-result', role: 'status' });
  const last = h('p', { class: 'muted small-text', role: 'status' });
  const runCheck = async () => {
    const label = check.querySelector('.btn-label');
    check.disabled = true;
    label.textContent = 'Buscando…';
    result.replaceChildren();
    const update = await checkForUpdate({ manual: true });
    check.disabled = false;
    label.textContent = 'Buscar actualizaciones';
    renderAvailableUpdate(node);
    setText(last, lastCheckText(app.lastUpdateCheck));
    if (update.state === 'available') {
      result.textContent = '';
    } else if (update.state === 'current') {
      result.textContent = 'Ya tenés la última versión.';
    } else if (update.state === 'dev') {
      result.textContent = 'Las versiones de desarrollo no buscan actualizaciones.';
    } else {
      result.textContent = 'No se pudo consultar GitHub. Revisá la conexión a internet y probá de nuevo.';
    }
  };
  const check = button('Buscar actualizaciones', runCheck);
  // Desinstalar: solo en la app de la PC. Abre el desinstalador de Windows, que pregunta qué quitar antes de tocar nada.
  const uninstall = typeof window.lpDesktop?.uninstall === 'function'
    ? h(
        'div',
        { class: 'row' },
        button('Desinstalar LP Cine Vault 2.0', async () => {
          try {
            await window.lpDesktop.uninstall();
            result.textContent = 'Se abrió el desinstalador de Windows. Ahí elegís qué quitar; si cancelás, no se toca nada.';
          } catch (error) {
            result.textContent = error.message || 'No se pudo abrir el desinstalador.';
          }
        }, 'danger-outline'),
        h('span', { class: 'muted small-text', text: 'Tus películas, series y descargas no se tocan.' }),
      )
    : null;
  const node = h('section', { class: 'card settings-card version-card', id: 'card-version' }, title, news, available, h('div', { class: 'row' }, check, releasesLink()), result, last, uninstall);
  node.refs = { title, news, available, check, result, last };
  node.runCheck = runCheck;
  node.availableKey = '';
  return node;
}

/** La versión nueva encontrada (al abrir, cada 6 horas o con el botón): su aviso y "Actualizar ahora" con el avance. */
function renderAvailableUpdate(card) {
  const update = app.update?.state === 'available' ? app.update : null;
  const key = update?.version ?? '';
  if (card.availableKey === key) return;
  card.availableKey = key;
  if (!update) {
    card.refs.available.replaceChildren();
    return;
  }
  const status = h('p', { class: 'update-status', role: 'status' });
  const { titles, more } = update.notes;
  card.refs.available.replaceChildren(
    h('p', {}, h('strong', { text: `Hay una versión nueva: ${update.version}. ` })),
    titles.length ? h('ul', {}, titles.map((item) => h('li', { text: item })), more ? h('li', { class: 'muted', text: `Y ${changeCount(more)} más` }) : null) : null,
    h('div', { class: 'row' }, updateButton(update, status)),
    status,
  );
}

let versionShown = null;
async function updateVersionCard(card) {
  const [info, versions] = await Promise.all([loadBuildInfo(), loadChangelog()]);
  const key = info?.version ?? 'dev';
  setText(card.refs.last, info?.version ? lastCheckText(app.lastUpdateCheck) : '');
  renderAvailableUpdate(card);
  if (versionShown === key) return;
  versionShown = key;
  setText(card.refs.title, info?.version ? `Versión ${info.version}` : 'Versión de desarrollo');
  const entry = currentNews(versions, info);
  if (entry) card.refs.news.replaceChildren(newsList(entry));
  else card.refs.news.replaceChildren(h('p', { class: 'muted', text: info?.version ? 'Esta versión no trae la lista de novedades.' : 'Las novedades vienen con cada versión publicada. Esta es de desarrollo.' }));
  card.refs.check.hidden = !info?.version;
}

// --- La pantalla ---

function buildSettings() {
  const cards = {
    calidad: buildQualityCard(),
    carpetas: buildFoldersCard(),
    telegram: buildTelegramCard(),
    subtitulos: buildSubtitlesCard(),
    autocuidado: buildCareCard(),
    fuera: buildRemoteCard(),
    acceso: buildAccessCard(),
  };
  const version = buildVersionCard();
  const back = h('button', { type: 'button', class: 'back-link', on: { click: () => goTo('ajustes', null) } }, icon('chevron-left', 18), h('span', { text: 'Ajustes' }));
  const subTitle = h('h1');
  const menu = h('div', { class: 'settings-menu' });
  const menuRows = new Map();
  for (const [id, label] of SETTINGS_CARDS) {
    const note = h('span', { class: 'menu-note' });
    const row = h('button', { type: 'button', class: 'menu-row', on: { click: () => goTo('ajustes', id) } }, h('span', { class: 'menu-text' }, h('span', { text: label }), note), icon('chevron-right', 18));
    menuRows.set(id, { row, note });
    menu.append(row);
  }
  const grid = h('div', { class: 'settings-grid' }, Object.values(cards), version);
  const advanced = isMobile
    ? null
    : h('a', { class: 'card advanced-link', href: '#avanzados' }, h('span', { class: 'advanced-text' }, h('strong', { text: 'Ajustes avanzados' }), h('span', { text: 'Ver todos los servicios, frenarlos o prenderlos y entrar al admin de cada uno' })), icon('chevron-right', 20));
  const head = h('div', { class: 'page-head' }, h('div', { class: 'title-stack' }, h('h1', { class: 'settings-title', text: 'Ajustes' }), isMobile ? null : h('p', { class: 'muted', text: 'Cómo está configurado tu servidor, en un solo lugar.' })));
  settingsNodes = { cards, version, back, subTitle, menu, menuRows, grid, head };
  const subHead = h('div', { class: 'sub-head' }, back, subTitle);
  settingsNodes.subHead = subHead;
  return h('div', { class: 'view-inner' }, head, subHead, menu, grid, advanced);
}

function menuNotes() {
  const info = app.serverInfo;
  const bot = botSettingsText(app.bot);
  const defaultProfile = info?.profiles?.movies?.find((profile) => profile.usedByDefault)?.name;
  return {
    calidad: defaultProfile ?? 'Perfiles y topes de tamaño',
    carpetas: 'Películas, series y descargas',
    telegram: bot.text,
    subtitulos: info?.subtitles?.length ? 'Activados' : 'Subtítulos en español',
    autocuidado: app.care?.enabled ? 'Prendido' : 'Apagado',
    fuera: remoteCredsReady() ? 'Activado en este celular' : app.remote?.enabled ? 'Se puede activar' : 'Apagado en la PC',
    acceso: isPreview || !pcHost ? 'Vincular y contraseña' : isTailscaleHost(pcHost) ? 'Por Tailscale' : 'Solo en tu wifi',
  };
}

function updateSettings() {
  const n = settingsNodes;
  const sub = remoteMode ? 'fuera' : isMobile ? app.sub : null; // fuera de casa, Ajustes es solo esta tarjeta y la versión
  const inSub = Boolean(sub && n.cards[sub]);
  updateQualityCard(n.cards.calidad);
  updateFoldersCard(n.cards.carpetas);
  updateTelegramCard(n.cards.telegram);
  updateSubtitlesCard(n.cards.subtitulos);
  updateCareCard(n.cards.autocuidado);
  updateRemoteCard(n.cards.fuera);
  updateAccessCard(n.cards.acceso);
  updateVersionCard(n.version);
  if (isMobile) {
    setHidden(n.menu, inSub);
    setHidden(n.subHead, !inSub);
    setHidden(n.head, inSub);
    setText(n.subTitle, inSub ? (SETTINGS_CARDS.find(([id]) => id === sub)?.[1] ?? '') : '');
    for (const [id, card] of Object.entries(n.cards)) setHidden(card, !(inSub && sub === id) || (id === 'autocuidado' && !app.care));
    setHidden(n.version, inSub && !remoteMode);
    setHidden(n.back, remoteMode);
    const notes = menuNotes();
    for (const [id, { note }] of n.menuRows) setText(note, notes[id] ?? '');
    setHidden(n.menuRows.get('autocuidado').row, !app.care);
  } else {
    setHidden(n.menu, true);
    setHidden(n.subHead, true);
  }
}

/** Lo que Ajustes necesita de la PC y no viene en el estado: lo que usa el servidor, las personas nuevas del bot, los celulares. */
async function loadSettingsData({ force = false } = {}) {
  const tasks = [];
  if (force || !app.serverInfo || Date.now() - app.serverInfoAt > 5 * 60 * 1000) {
    tasks.push(
      fetchOptional('/api/server-info', 30000).then((info) => {
        if (info) {
          app.serverInfo = info;
          app.serverInfoAt = Date.now();
        }
      }),
    );
  }
  if (!isMobile && app.bot?.enabled) {
    tasks.push(
      fetchOptional('/api/bot/candidate').then((json) => {
        app.candidate = json?.candidate ?? null;
      }),
    );
  }
  if (!remoteMode) tasks.push(reloadRemoteInfo());
  if (!isMobile && (force || !devicesData || Date.now() - devicesAt > 30000)) tasks.push(loadDevices());
  await Promise.all(tasks);
}
