// El asistente de instalación: arma la ventana, lleva de una pantalla a la otra y habla con el motor por window.lpSetup
// (electron/setup-preload.cjs). Las contraseñas y el token se leen de las casillas recién al mandarlos al motor.

const lp = window.lpSetup;

const state = {
  info: null,
  inspect: null,
  inspectError: null,
  offer: null, // { version } si hay una versión más nueva
  offerStatus: '',
  screen: 'welcome',
  adopt: false, // "Usar el servidor que ya está": solo usuario y contraseña
  telegramChecked: false,
  rows: INSTALL_STEPS,
  steps: freshSteps(INSTALL_STEPS),
  admin: false,
  running: false,
  lastError: null,
  doneData: null,
};

const screens = {};
const nodes = {};

// --- La ventana ---

function buildShell() {
  const nav = h('ol', { 'aria-label': 'Pasos' }, SETUP_NAV.map((item, index) => h('li', { 'data-id': item.id }, h('span', { class: 'num', text: String(index + 1) }), item.label)));
  nodes.nav = nav;
  nodes.version = h('p', { class: 'version' });
  const side = h('aside', { class: 'side' }, h('div', { class: 'brand' }, reelLogo(48), h('strong', { text: 'LP Cine Vault 2.0' })), nav, nodes.version);
  nav.className = 'steps';

  screens.welcome = buildWelcome();
  screens.folders = buildFolders();
  screens.password = buildPassword();
  screens.telegram = buildTelegram();
  screens.permissions = buildPermissions();
  screens.progress = buildProgress();
  screens.error = buildError();
  screens.done = buildDone();
  nodes.page = h('main', { class: 'page', id: 'main' }, Object.values(screens));
  nodes.back = h('button', { type: 'button', class: 'btn' });
  nodes.next = h('button', { type: 'button', class: 'btn primary' });
  const foot = h('footer', { class: 'foot' }, nodes.back, nodes.next);
  document.getElementById('app').replaceChildren(h('div', { class: 'setup' }, side, h('div', { class: 'content' }, nodes.page, foot)));
}

function setButton(node, spec) {
  node.hidden = !spec;
  if (!spec) return;
  setText(node, spec.label);
  node.disabled = Boolean(spec.disabled);
  node.onclick = spec.onClick;
}

function renderNav(screen) {
  const index = navIndex(screen);
  [...nodes.nav.children].forEach((li, i) => {
    li.classList.toggle('past', i < index);
    if (i === index) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  });
}

/** Muestra una pantalla, arma sus botones y deja el foco donde sirve para seguir con el teclado. */
function show(id) {
  state.screen = id;
  for (const [name, node] of Object.entries(screens)) node.hidden = name !== id;
  renderNav(id);
  const footer = FOOTERS[id]();
  setButton(nodes.back, footer.back);
  setButton(nodes.next, footer.next);
  nodes.page.scrollTop = 0;
  const first = screens[id].querySelector('input:not([type=hidden]):not([disabled])');
  (id === 'welcome' || id === 'progress' || id === 'error' || id === 'done' || !first ? screens[id].querySelector('h1') : first).focus();
}

// Cada pantalla dice qué botones tiene (Atrás a la izquierda, el principal a la derecha).
const FOOTERS = {
  welcome: () => ({
    back: { label: 'Cancelar', onClick: () => window.close() },
    next: { label: state.inspect?.resume ? 'Retomar' : 'Empezar', disabled: !state.inspect || welcomeNotice(state.inspect).blockers.length > 0, onClick: () => {
      setAdoptMode(false);
      show('folders');
    } },
  }),
  folders: () => ({ back: { label: 'Atrás', onClick: () => show('welcome') }, next: { label: 'Siguiente', onClick: nextFromFolders } }),
  password: () => ({
    back: { label: 'Atrás', onClick: () => show(state.adopt ? 'welcome' : 'folders') },
    next: { label: state.adopt ? 'Conectar' : 'Siguiente', onClick: nextFromPassword },
  }),
  telegram: () => ({ back: { label: 'Atrás', onClick: () => show('password') }, next: { label: 'Siguiente', onClick: nextFromTelegram } }),
  permissions: () => ({ back: { label: 'Atrás', onClick: () => show('telegram') }, next: { label: 'Instalar', disabled: !licenseOk(), onClick: () => runSetup('install') } }),
  progress: () => ({ back: { label: 'Cancelar', onClick: cancelInstall }, next: null }),
  error: () => ({ back: { label: 'Copiar el detalle', onClick: copyDetail }, next: { label: 'Reintentar', onClick: () => runSetup(state.adopt ? 'adopt' : 'install') } }),
  done: () => ({ back: { label: 'Cerrar', onClick: () => lp.finish(false) }, next: { label: 'Abrir y elegir fuentes', onClick: () => lp.finish(true) } }),
};

// --- Bienvenida ---

function renderWelcome() {
  const notice = screens.welcome.refs.notice;
  const children = [];
  if (!state.inspect && !state.inspectError) {
    children.push(h('div', { class: 'card tight', role: 'status' }, h('span', { class: 'row' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Revisando tu PC…')));
  }
  if (state.inspectError) {
    children.push(
      h('div', { class: 'card bad', role: 'alert' }, h('strong', { text: state.inspectError.title }), h('span', { class: 'soft', text: state.inspectError.text }), h('div', { class: 'row' }, button('Volver a revisar', inspectPc))),
    );
  }
  if (state.inspect) {
    const info = welcomeNotice(state.inspect);
    if (info.blockers.length) {
      children.push(
        h(
          'div',
          { class: 'card bad', role: 'alert' },
          h('strong', { text: 'Antes de empezar hay que resolver esto' }),
          h('ul', {}, info.blockers.map((text) => h('li', { text }))),
          h('div', { class: 'row' }, button('Volver a revisar', inspectPc)),
        ),
      );
    } else if (info.kind === 'existing') {
      children.push(
        h(
          'div',
          { class: 'card info' },
          h('strong', { text: 'Ya hay un servidor andando en esta PC' }),
          h('span', { class: 'soft small', text: `${info.found.length ? `Encontramos ${joinNames(info.found)}. ` : ''}Podés usarlo tal como está: solo hace falta elegir una contraseña para la app. No se cambia nada de lo que ya tenés.` }),
          h('div', { class: 'row' }, button('Usar el servidor que ya está', useExisting, 'primary')),
        ),
      );
    } else if (info.kind === 'partial') {
      children.push(
        h('div', { class: 'card warn' }, h('strong', { text: 'Ya hay algunos programas instalados' }), h('span', { class: 'soft small', text: `${info.found.length ? `${joinNames(info.found)}. ` : ''}Lo que ya está se usa sin cambiarlo: solo se instala lo que falta.` })),
      );
    }
    if (info.appControl) {
      children.push(
        h(
          'div',
          { class: 'card warn' },
          h('strong', { text: 'Windows puede bloquear la instalación' }),
          h('span', { class: 'soft small', text: 'Esta PC tiene activado el Control inteligente de aplicaciones, que frena programas sin firma, como varios de los que usa LP Cine Vault 2.0. Podés probar igual: si bloquea alguno, te avisamos.' }),
          h('span', { class: 'soft small', text: 'Está en Seguridad de Windows, en Control de aplicaciones y navegador. Desactivarlo le saca una protección a toda la PC y puede que después no se pueda volver a activar: si tenés dudas, mejor instalá en otra.' }),
        ),
      );
    }
    if (info.resume) {
      children.push(h('div', { class: 'card warn' }, h('strong', { text: 'Quedó una instalación a medio hacer' }), h('span', { class: 'soft small', text: 'Tocá Retomar para seguir. Lo que ya se hizo no se repite.' })));
    }
  }
  if (state.offer) children.push(offerCard());
  notice.replaceChildren(...children);
  if (state.screen === 'welcome') setButton(nodes.next, FOOTERS.welcome().next);
}

function offerCard() {
  const status = h('span', { class: 'soft small', role: 'status', text: state.offerStatus });
  const go = button('Bajar la versión nueva', async () => {
    go.disabled = true;
    state.offerStatus = '';
    setText(go, 'Bajando…');
    try {
      await lp.downloadUpdate(({ received, total }) => setText(go, total ? `Bajando… ${Math.floor((received / total) * 100)}%` : 'Bajando…'));
      setText(go, 'Instalando…');
      setText(status, 'El asistente se cierra y se vuelve a abrir solo, ya con la versión nueva.');
    } catch (error) {
      go.disabled = false;
      setText(go, 'Bajar la versión nueva');
      setText(status, `${error.message || 'No se pudo bajar la versión nueva.'} Podés seguir con esta.`);
    }
  });
  return h('div', { class: 'card info' }, h('strong', { text: `Hay una versión más nueva: ${state.offer.version}` }), h('span', { class: 'soft small', text: 'Conviene instalarla antes de seguir, así empezás con lo último.' }), h('div', { class: 'row' }, go, status));
}

async function inspectPc() {
  state.inspect = null;
  state.inspectError = null;
  renderWelcome();
  const result = await lp.run('inspect', {});
  if (result.ok) {
    state.inspect = result.data;
    // Las carpetas sugeridas, si todavía no se tocó nada.
    for (const [key, id] of [['movies', 'movies'], ['series', 'series'], ['downloads', 'downloads']]) {
      const input = screens.folders.refs[id].refs.input;
      if (!input.value && typeof result.data?.defaults?.[key] === 'string') input.value = result.data.defaults[key];
    }
    renderLicenses();
  } else {
    state.inspectError = result.error;
  }
  renderWelcome();
}

async function checkNewerVersion() {
  try {
    state.offer = newerVersionOffer(state.info, await lp.latest());
  } catch {
    state.offer = null;
  }
  if (state.offer) renderWelcome();
}

/** Con "Usar el servidor que ya está" solo se pide usuario y contraseña; cambia el texto de esa pantalla. */
function setAdoptMode(on) {
  state.adopt = on;
  const refs = screens.password.refs;
  setText(refs.head.refs.lead, on ? 'Elegí con qué usuario y contraseña vas a entrar a LP Cine Vault 2.0. El servidor que ya está se usa tal como está.' : 'Es la única que vas a necesitar. Sirve para entrar desde el celular y para borrar pedidos.');
}

function useExisting() {
  setAdoptMode(true);
  show('password');
}

// --- Carpetas ---

async function nextFromFolders() {
  const refs = screens.folders.refs;
  const folders = { movies: refs.movies.refs.input.value.trim(), series: refs.series.refs.input.value.trim(), downloads: refs.downloads.refs.input.value.trim() };
  let missing = false;
  for (const role of ['movies', 'series', 'downloads']) {
    showFieldError(refs[role], folders[role] ? '' : 'Elegí una carpeta.');
    if (!folders[role]) missing = true;
  }
  if (missing) return;
  nodes.next.disabled = true;
  setText(nodes.next, 'Revisando…');
  const result = await lp.run('check-folders', { folders });
  nodes.next.disabled = false;
  setText(nodes.next, 'Siguiente');
  setText(refs.general, '');
  setHidden(refs.general, true);
  if (!result.ok) {
    setText(refs.general, `${result.error.title}. ${result.error.text}`.trim());
    setHidden(refs.general, false);
    return;
  }
  const problems = folderProblems(result.data?.problems);
  for (const role of ['movies', 'series', 'downloads']) showFieldError(refs[role], problems[role]);
  if (problems.general) {
    setText(refs.general, problems.general);
    setHidden(refs.general, false);
  }
  if (result.data?.valid === true && !Object.values(problems).some(Boolean)) {
    // El motor puede devolver las rutas ya normalizadas.
    for (const role of ['movies', 'series', 'downloads']) {
      const fixed = result.data.folders?.[role];
      if (typeof fixed === 'string' && fixed) refs[role].refs.input.value = fixed;
    }
    const warnings = folderWarnings(result.data?.problems);
    if (warnings.length && !(await askDialog({ title: '¿Seguimos con estas carpetas?', text: warnings.join(' '), yes: 'Seguir igual', no: 'Cambiar carpetas' }))) return;
    show('password');
  }
}

// --- Contraseña ---

function syncPassword() {
  const refs = screens.password.refs;
  const match = passwordMatch(refs.first.refs.input.value, refs.second.refs.input.value);
  refs.status.className = `status ${match.ok ? 'ok' : match.text ? 'bad' : ''}`.trim();
  refs.status.replaceChildren(...(match.ok ? [checkIcon(), match.text] : [match.text]));
}

function nextFromPassword() {
  const refs = screens.password.refs;
  const user = refs.user.refs.input.value.trim();
  const first = refs.first.refs.input.value;
  const userError = validateUser(user);
  const passError = validatePassword(first);
  const matchError = first === refs.second.refs.input.value ? '' : 'Las dos contraseñas tienen que ser iguales.';
  showFieldError(refs.user, userError ?? '');
  showFieldError(refs.first, passError ?? '');
  showFieldError(refs.second, passError ? '' : matchError);
  if (userError || passError || matchError) return;
  if (state.adopt) runSetup('adopt');
  else show('telegram');
}

// --- Telegram ---

function syncTelegram() {
  const refs = screens.telegram.refs;
  setHidden(refs.panel, !refs.yes.checked);
}

async function nextFromTelegram() {
  const refs = screens.telegram.refs;
  if (!refs.yes.checked) return show('permissions');
  const token = refs.token.refs.input.value.trim();
  if (!token) {
    showFieldError(refs.token, 'Pegá el token que te dio @BotFather, o elegí "Ahora no".');
    return;
  }
  showFieldError(refs.token, '');
  if (state.telegramChecked) return show('permissions');
  nodes.next.disabled = true;
  setText(nodes.next, 'Comprobando…');
  const result = await lp.run('check-telegram', { token });
  nodes.next.disabled = false;
  setText(nodes.next, 'Siguiente');
  if (result.ok && result.data?.valid === true) {
    state.telegramChecked = true;
    refs.status.className = 'status ok';
    refs.status.replaceChildren(checkIcon(), result.data.botName ? `Conectado con ${result.data.botName}` : 'El token sirve');
    show('permissions');
  } else {
    refs.status.className = 'status bad';
    setText(refs.status, (result.ok ? result.data?.text : `${result.error.title}. ${result.error.text}`) || 'Ese token no sirve. Copialo de nuevo desde @BotFather.');
  }
}

// --- Permisos ---

function licenseNames() {
  return programsToInstall(state.inspect);
}

function licenseOk() {
  const refs = screens.permissions.refs;
  return licenseNames().length === 0 || refs.license.checked;
}

function renderLicenses() {
  const refs = screens.permissions.refs;
  const names = licenseNames();
  setHidden(refs.licenseBox, names.length === 0);
  setText(refs.licenseText, `Acepto las licencias de código abierto de ${joinNames(names)}${refs.tailscale.checked ? ' y la de Tailscale' : ''}.`);
  if (state.screen === 'permissions') nodes.next.disabled = !licenseOk();
}

// --- La instalación ---

function collectInstall() {
  const f = screens.folders.refs;
  const p = screens.password.refs;
  const t = screens.telegram.refs;
  const token = t.yes.checked ? t.token.refs.input.value.trim() : '';
  return {
    folders: { movies: f.movies.refs.input.value.trim(), series: f.series.refs.input.value.trim(), downloads: f.downloads.refs.input.value.trim() },
    user: p.user.refs.input.value.trim(),
    password: p.first.refs.input.value,
    telegram: token ? { token } : null,
    tailscale: screens.permissions.refs.tailscale.checked,
    acceptLicenses: true,
  };
}

function renderProgress() {
  const refs = screens.progress.refs;
  const summary = progressSummary(state.steps, state.rows);
  refs.fill.parentElement.style.setProperty('--pct', `${summary.percent}%`);
  refs.track.setAttribute('aria-valuenow', String(summary.percent));
  setText(refs.stepText, state.rows.length > 1 ? `Paso ${summary.stepNumber} de ${summary.total}` : 'Un momento…');
  setHidden(refs.admin, !state.admin);
  refs.steps.update(state.steps, state.rows);
}

function onEngineEvent(message) {
  if (message.type === 'admin') {
    state.admin = true;
  } else if (message.type === 'step') {
    state.admin = false;
    state.steps = applyStep(state.steps, message, state.rows);
  }
  renderProgress();
}

async function runSetup(command) {
  if (state.running) return;
  state.running = true;
  state.adopt = command === 'adopt';
  state.rows = state.adopt ? ADOPT_STEPS : INSTALL_STEPS;
  state.steps = freshSteps(state.rows);
  state.admin = false;
  setText(screens.progress.refs.head.refs.title, state.adopt ? 'Conectando con tu servidor' : 'Estamos armando todo');
  renderProgress();
  show('progress');
  const payload = state.adopt ? { user: screens.password.refs.user.refs.input.value.trim(), password: screens.password.refs.first.refs.input.value } : collectInstall();
  const result = await lp.run(command, payload, onEngineEvent);
  state.running = false;
  state.admin = false;
  if (result.ok) {
    state.doneData = result.data ?? {};
    renderDone();
    lp.markFinished();
    show('done');
  } else if (result.error.code === 'cancelled') {
    show(state.adopt ? 'password' : 'permissions');
  } else {
    state.lastError = result.error;
    state.steps = failStep(state.steps, result.error.step, state.rows);
    renderError();
    show('error');
  }
}

async function cancelInstall() {
  const sure = await askDialog({ title: '¿Cortar la instalación?', text: 'Lo que ya se hizo queda hecho, y podés retomar desde donde quedó.', yes: 'Cortar', no: 'Seguir instalando', danger: true });
  if (sure) lp.cancel();
}

function renderError() {
  const refs = screens.error.refs;
  const error = state.lastError;
  setText(refs.head.refs.title, error.title);
  setText(refs.head.refs.lead, error.text);
  setText(refs.todo, whatToDo(error, { appControl: state.inspect?.appControl === true }));
  refs.steps.update(state.steps, state.rows);
}

async function copyDetail() {
  const error = state.lastError;
  const copied = await lp.copy(`${error.title}\n${error.text}\nCódigo: ${error.code}${error.step ? `\nPaso: ${error.step}` : ''}\n\n${error.detail}`);
  setText(nodes.back, copied ? 'Copiado' : 'No se pudo copiar');
  setTimeout(() => setText(nodes.back, 'Copiar el detalle'), 2000);
}

function renderDone() {
  const refs = screens.done.refs;
  const data = state.doneData;
  const user = String(data.jellyfinUser ?? '');
  const address = jellyfinAddress(data);
  setHidden(refs.jelly, !user && !address);
  setText(refs.jellyUser, user || 'el que elegiste');
  setText(refs.jellyUrl, address || 'la de esta PC, puerto 8096');
  const notes = (Array.isArray(data.notes) ? data.notes : []).map(String).filter(Boolean);
  refs.notes.replaceChildren(...notes.map((text) => h('li', { text })));
  setHidden(refs.notes, notes.length === 0);
}

// --- Arranque ---

function start() {
  buildShell();
  const passwords = screens.password.refs;
  for (const field of [passwords.first, passwords.second]) field.refs.input.addEventListener('input', syncPassword);
  passwords.flip.addEventListener('click', () => {
    const show = passwords.first.refs.input.type === 'password';
    for (const field of [passwords.first, passwords.second]) field.refs.input.type = show ? 'text' : 'password';
    passwords.flip.textContent = show ? 'Ocultar' : 'Mostrar';
    passwords.flip.setAttribute('aria-pressed', String(show));
  });
  const telegram = screens.telegram.refs;
  for (const radio of [telegram.yes, telegram.no]) radio.addEventListener('change', syncTelegram);
  telegram.token.refs.input.addEventListener('input', () => {
    state.telegramChecked = false;
    setText(telegram.status, '');
  });
  screens.permissions.refs.license.addEventListener('change', renderLicenses);
  screens.permissions.refs.tailscale.addEventListener('change', renderLicenses);
  // Enter en una casilla es "Siguiente".
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.type !== 'checkbox' && event.target.type !== 'radio' && !nodes.next.disabled && !nodes.next.hidden) {
      event.preventDefault();
      nodes.next.click();
    }
  });
  renderLicenses();
  show('welcome');
  renderWelcome();
  lp.info().then((info) => {
    state.info = info;
    setText(nodes.version, versionLabel(info));
    if (info?.version) checkNewerVersion();
  });
  inspectPc();
}

start();
