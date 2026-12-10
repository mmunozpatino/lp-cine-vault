// Pantallas que reemplazan a la app hasta que se resuelven: vincular el celular (QR o pedir permiso), buscar la PC, crear el
// administrador y elegir qué programas usar (el primer uso en la PC). Todas viven en #gate.

function hideSplash() {
  $('splash').classList.add('gone');
}

function setSplash(text) {
  setText($('splash-text'), text);
}

function showGate(...children) {
  hideSplash();
  app.gateOpen = true;
  document.body.classList.add('gated');
  $('shell').inert = true;
  $('gate').classList.remove('wide');
  $('gate').replaceChildren(h('article', { class: 'gate-card' }, children));
  $('gate').hidden = false;
}

function closeGate() {
  app.gateOpen = false;
  document.body.classList.remove('gated');
  $('shell').inert = false;
  $('gate').hidden = true;
  $('gate').replaceChildren();
}

const brandHeader = () => h('div', { class: 'gate-brand' }, reelLogo(48), h('strong', { text: 'LP Cine Vault 2.0' }));

/** Termina de vincular: el celular ya tiene su sesión y entra directo. Con una PC vieja que no la manda, queda el usuario y contraseña. */
async function finishPairing() {
  if (!mobile.token && !isPreview) {
    showLogin();
    return;
  }
  closeGate();
  await refresh({ force: true });
}

/**
 * "Vincular con la PC": dos caminos. `prefill` viene del QR (código y, si lo trae, la dirección de la PC); `notice` explica por qué
 * se llegó acá (por ejemplo, la PC ya no reconoce al celular).
 */
function showPairing(prefill = null, notice = '') {
  pairWait += 1; // cualquier espera de permiso anterior se corta
  const name = field('Nombre de este dispositivo', 'text', mobile.name ?? '');
  name.input.placeholder = 'Por ejemplo, Tablet del living';
  name.input.maxLength = 60;
  name.input.autocapitalize = 'sentences';
  const code = field('Código de la PC', 'text', prefill?.code ?? '');
  const host = field('Dirección de la PC (opcional)', 'text', prefill?.host ?? '');
  host.input.placeholder = 'Vacío: la busca en el Wi-Fi';
  const error = h('p', { class: 'form-error', role: 'alert', text: notice });
  const pair = () =>
    runForm(submit, error, async () => {
      mobile.name = name.input.value.trim();
      saveMobile();
      await pairWithCode(code.input.value, host.input.value, name.input.value);
      await finishPairing();
    }, 'Buscando la PC…');
  const submit = button('Vincular con el código', pair, 'primary');
  /** Con el código cargado, vincula solo si ya hay nombre; si no, lo pide. */
  const pairWhenNamed = () => {
    if (name.input.value.trim()) return pair();
    error.textContent = 'Código cargado. Poné un nombre para este dispositivo y tocá "Vincular con el código".';
    name.input.focus();
    return undefined;
  };
  const scan = button('Escanear el QR de la PC', async () => {
    error.textContent = '';
    let text;
    try {
      text = await scanQr();
    } catch (problem) {
      error.textContent = problem.message || 'No se pudo abrir el lector de QR';
      return;
    }
    if (text === null) return;
    const link = parsePairLink(text);
    if (!link) {
      error.textContent = 'Ese QR no es para vincular. Usá el que muestra la app de la PC.';
      return;
    }
    code.input.value = link.code;
    host.input.value = link.host;
    await pairWhenNamed();
  }, 'primary');
  scan.hidden = !canScanQr();

  // Camino 2: pedir permiso. Busca PCs en la red de la casa y la persona decide en la PC.
  const found = h('div', { class: 'pair-found' });
  const searchState = h('p', { class: 'muted', role: 'status' });
  const askError = h('p', { class: 'form-error', role: 'alert' });
  const ask = (pcHost) => {
    const wanted = name.input.value.trim();
    if (!wanted) {
      askError.textContent = 'Poné un nombre para este dispositivo, así la PC sabe quién pide.';
      name.input.focus();
      return undefined;
    }
    mobile.name = wanted;
    saveMobile();
    return askPermission(pcHost, wanted);
  };
  const addFound = ({ host: pcHost, value }) => {
    const choose = button(value.accepting ? 'Pedir permiso a esta PC' : 'Tiene pedidos esperando', () => ask(pcHost), value.accepting ? 'primary' : '');
    choose.disabled = !value.accepting;
    found.append(h('div', { class: 'pair-pc' }, h('span', { class: 'pair-pc-name' }, h('strong', { text: 'PC con LP Cine Vault 2.0' }), h('small', { class: 'muted', text: pcHost })), choose));
  };
  const search = button('Buscar PCs en esta red', async () => {
    askError.textContent = '';
    found.replaceChildren();
    const typed = normalizeHost(host.input.value);
    await runForm(search, askError, async () => {
      setText(searchState, 'Buscando PCs en el Wi-Fi…');
      let count = 0;
      if (typed) {
        const hello = await pairHelloAt(typed, REQUEST_TIMEOUT_MS);
        if (hello) {
          addFound({ host: typed, value: hello });
          count = 1;
        }
      } else {
        count = (await pairDiscover({ onFound: (item) => (addFound(item), setText(searchState, 'Buscando PCs en el Wi-Fi…')), isCancelled: () => !found.isConnected })).length;
      }
      setText(searchState, count ? (count === 1 ? 'Encontré 1 PC.' : 'Encontré ' + count + ' PCs.') : 'No encontré ninguna PC. Revisá que el celular esté en el Wi-Fi de tu casa y que la PC esté prendida.');
    }, 'Buscando…');
    if (askError.textContent) setText(searchState, '');
  });
  name.input.addEventListener('input', () => {
    askError.textContent = '';
  });

  const way = (title, ...children) => h('section', { class: 'pair-way' }, h('h2', { text: title }), ...children);
  showGate(
    brandHeader(),
    h('h1', { text: 'Vincular con la PC' }),
    h('p', { class: 'muted', text: 'Elegí cómo querés vincular este dispositivo. Una vez vinculado entra solo: no hace falta usuario ni contraseña.' }),
    name.node,
    way(
      'Escanear el QR de la PC',
      h('p', { class: 'muted', text: 'En la app de la PC, abrí Ajustes → "Contraseña y acceso" → "Vincular un celular" y escaneá el QR. Si no podés escanear, escribí el código que aparece debajo.' }),
      h('div', { class: 'row' }, scan),
      code.node,
      host.node,
      h('div', { class: 'row' }, submit),
      error,
    ),
    way(
      'Pedir permiso a la PC',
      h('p', { class: 'muted', text: 'Con el Wi-Fi de tu casa, el celular busca la PC y le pide permiso. En la PC vas a ver un código: tiene que ser el mismo que ves acá. Después tocás "Permitir" en la PC.' }),
      h('div', { class: 'row' }, search),
      searchState,
      found,
      askError,
    ),
  );
  name.input.focus();
  if (prefill && !name.input.value.trim()) pairWhenNamed();
}

let pairWait = 0; // se suma cada vez que se empieza o se corta una espera, así la anterior sabe que ya no vale
const PAIR_POLL_MS = 2000;
const PAIR_WAIT_MS = 135000; // la PC deja el pedido 2 minutos; un poco más por si la red tarda

/** Pide permiso a esa PC, muestra el código para comparar y espera la respuesta. */
async function askPermission(pcHost, name) {
  const mine = ++pairWait;
  const alive = () => pairWait === mine;
  const back = (message) => {
    if (alive()) showPairing(null, message);
  };
  const waiting = h('p', { class: 'muted', role: 'status', text: 'Pidiendo permiso a la PC…' });
  const cancel = button('Cancelar', () => back(''));
  showGate(brandHeader(), h('h1', { text: 'Pidiendo permiso' }), waiting, h('div', { class: 'row' }, cancel));
  let session;
  try {
    session = await pairRequestStart(pcHost, name);
  } catch (problem) {
    back(problem.message || 'No llegué a la PC. Probá de nuevo.');
    return;
  }
  if (!alive()) return;
  showGate(
    brandHeader(),
    h('h1', { text: 'Esperando a la PC' }),
    h('p', { class: 'muted', text: 'Fijate que la PC muestre este código:' }),
    h('div', { class: 'pair-box' }, h('span', { class: 'pair-code pair-code-big', text: formatPairCode(session.code) })),
    h('p', { class: 'muted', text: 'Si coincide, tocá "Permitir" en la PC. Si no es el mismo, tocá "Rechazar" y cancelá acá: alguien más pudo haberse metido en el medio.' }),
    h('p', { class: 'muted', role: 'status', text: 'Esperando que la PC te deje entrar…' }),
    h('div', { class: 'row' }, button('Cancelar', () => back(''))),
  );
  const deadline = Date.now() + PAIR_WAIT_MS;
  while (alive() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, PAIR_POLL_MS));
    if (!alive()) return;
    let outcome;
    try {
      outcome = await pairRequestPoll(session);
    } catch {
      back('La PC respondió algo que no se pudo leer. Probá de nuevo.');
      return;
    }
    if (outcome === 'expired') {
      back('La PC no dio el permiso o el pedido venció. Podés pedirlo de nuevo.');
      return;
    }
    if (outcome !== 'pending') {
      pairComplete(session, outcome, name);
      pairWait += 1;
      await finishPairing();
      return;
    }
  }
  back('Se acabó el tiempo sin respuesta de la PC. Podés pedirlo de nuevo.');
}

/** Lleva a vincular con lo que trae el QR. No vincula solo: lo confirma la persona con el botón. */
async function handlePairLink() {
  const link = await takePairLink();
  if (!link) return false;
  if (mobile.deviceId) {
    const again = await confirmDialog({ title: 'Vincular de nuevo', text: 'Este dispositivo ya está vinculado con una PC. ¿Vincularlo de nuevo con el código del QR?', confirmLabel: 'Vincular de nuevo' });
    if (!again) return true;
    await logout();
    forgetPc();
  }
  showPairing(link);
  return true;
}

/** Solo para una PC vieja, que todavía no deja entrar sin contraseña. En el uso normal no se ve. */
function showLogin() {
  const user = field('Usuario');
  const password = field('Contraseña', 'password');
  password.input.autocomplete = 'current-password';
  const error = h('p', { class: 'form-error', role: 'alert' });
  const enter = button('Entrar', async () => {
    await runForm(enter, error, async () => {
      await login(user.input.value.trim(), password.input.value);
      closeGate();
      await refresh({ force: true });
    }, 'Entrando…');
  }, 'primary');
  password.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') enter.click();
  });
  showGate(
    brandHeader(),
    h('h1', { text: 'Iniciar sesión' }),
    h('p', { class: 'muted', text: 'Esta PC todavía no es de la última versión y pide usuario y contraseña. Usá los de administrador que creaste en la app de Windows. Al actualizar la PC, el celular entra solo.' }),
    user.node,
    password.node,
    h('div', { class: 'row' }, enter, button('Olvidar esta PC', confirmForget)),
    error,
  );
  user.input.focus();
}

/**
 * Una consulta dio 401 y la sesión no se pudo renovar sola. La PC ya no reconoce al celular (lo quitaron): hay que vincularlo de nuevo.
 * Una PC vieja (sin renovación) usa el login de siempre. Si fue solo la red, se vuelve a intentar con la próxima consulta.
 */
async function handleUnauthorized() {
  const outcome = await renewSession();
  if (outcome === 'ok') {
    refresh({ force: true });
    return;
  }
  hideSplash();
  if (outcome === 'unknown' || outcome === 'none') {
    forgetPc();
    showPairing(null, 'La PC ya no reconoce este celular. Vinculalo de nuevo.');
  } else if (outcome === 'unsupported') {
    showLogin();
  } else {
    app.reachable = false;
    renderAll();
  }
}

function showSearch(message = '') {
  const host = field('Dirección de la PC (LAN o Tailscale)');
  host.input.placeholder = 'Vacío: la busca en el Wi-Fi';
  const error = h('p', { class: 'form-error', role: 'alert', text: message });
  const search = button('Buscar PC', async () => {
    await runForm(search, error, async () => {
      const typed = normalizeHost(host.input.value);
      const found = typed ? (await isOurPc(typed, REQUEST_TIMEOUT_MS)) && (usePc(typed), typed) : await findPc({ force: true });
      if (!found) throw new Error('No la encontré. Revisá que la PC esté prendida y el celu en su red, o conectate a Tailscale.');
      enterPanel();
    }, 'Buscando…');
  }, 'primary');
  showGate(
    brandHeader(),
    h('h1', { text: 'No llego a la PC' }),
    h('p', { class: 'muted', text: 'Buscar recorre la red a la que está conectado este celular.' }),
    host.node,
    h('div', { class: 'row' }, search, button('Olvidar esta PC', confirmForget)),
    error,
  );
}

async function confirmForget() {
  const sure = await confirmDialog({ title: 'Olvidar esta PC', text: '¿Olvidar esta PC? Vas a tener que vincular el celular de nuevo.', confirmLabel: 'Olvidar', danger: true });
  if (!sure) return;
  forgetPc();
  showPairing();
}

async function enterPanel() {
  if (!mobile.token && !isPreview) {
    // Vinculado pero sin sesión (venció o se perdió): se pide una nueva demostrando el secreto, sin contraseña.
    const outcome = await renewSession();
    if (outcome === 'unsupported') return showLogin();
    if (outcome === 'unknown' || outcome === 'none') {
      forgetPc();
      return showPairing(null, 'La PC ya no reconoce este celular. Vinculalo de nuevo.');
    }
    if (outcome !== 'ok') return showSearch('No pude confirmar este celular con la PC. Revisá la conexión y probá de nuevo.');
  }
  closeGate();
  return refresh({ force: true });
}

async function startMobile() {
  if (isPreview) {
    const gate = pageParams.get('gate');
    if (gate === 'pairing' || pageParams.get('scenario') === 'pair') return showPairing();
    if (gate === 'login') return showLogin();
    if (gate === 'search') return showSearch();
    await seedPreviewRemote();
    return enterPanel();
  }
  if (await handlePairLink()) return undefined;
  if (!mobile.deviceId) return showPairing();
  setSplash('Buscando la PC…');
  if (await findPc()) enterPanel();
  else if (remoteCredsReady()) enterRemoteMode();
  else showSearch();
  return undefined;
}

// --- Administrador ---

/** Usuario, contraseña y repetición. `onDone(json)` cuando el servicio la acepta. */
function adminForm({ user = '', submitLabel, confirmText = null, onDone }) {
  const name = field('Usuario', 'text', user);
  name.input.autocomplete = 'username';
  name.input.maxLength = 40;
  const password = field('Contraseña (8 caracteres o más)', 'password');
  const repeat = field('Repetir contraseña', 'password');
  const error = h('p', { class: 'form-error', role: 'alert' });
  const submit = button(submitLabel, async () => {
    await runForm(submit, error, async () => {
      if (password.input.value !== repeat.input.value) throw new Error('Las dos contraseñas no coinciden');
      if (confirmText && !(await confirmDialog({ title: 'Cambiar la contraseña', text: confirmText, confirmLabel: 'Cambiarla' }))) return;
      const json = await apiOk('/api/setup/password', { method: 'POST', body: { user: name.input.value, password: password.input.value, repeat: repeat.input.value } });
      notify(json.message ?? 'Listo', 'ok');
      onDone(json);
    }, 'Guardando…');
  }, 'primary');
  repeat.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') submit.click();
  });
  return { nodes: [name.node, password.node, repeat.node, error], submit, focus: () => name.input.focus() };
}

/** PC sin administrador: no se puede usar nada hasta crearlo. */
function showAdminSetup() {
  const form = adminForm({
    user: 'admin',
    submitLabel: 'Crear administrador',
    onDone: () => {
      closeGate();
      refresh({ force: true });
    },
  });
  showGate(
    brandHeader(),
    h('h1', { text: 'Creá el administrador' }),
    h('p', { class: 'muted', text: 'Antes de usar LP Cine Vault 2.0, elegí un usuario y una contraseña de administrador. Con ellos entran los celulares y tablets, y se piden para borrar pedidos, ver claves y desconectar dispositivos.' }),
    ...form.nodes,
    h('div', { class: 'row' }, form.submit),
  );
  form.focus();
}

// --- Primer uso: qué programas usar ---

/** Cuadros para marcar programas y funciones. `initial` es la elección de partida; devuelve { node, choice }. */
function featurePicker(features, { readOnly = false, initial = null, detection = null } = {}) {
  const choice = initial ?? featureChoiceOf(features);
  const hints = new Map();
  const updateHints = () => {
    for (const [id, hint] of hints) hint.textContent = choice.functions[id] ? (functionBlockedReason(choice, id) ?? '') : '';
  };
  const option = (group, item, text) => {
    const input = h('input', { type: 'checkbox', checked: choice[group][item.id] || null, disabled: readOnly });
    input.checked = Boolean(choice[group][item.id]);
    input.addEventListener('change', () => {
      choice[group][item.id] = input.checked;
      updateHints();
    });
    const hint = h('span', { class: 'feature-hint' });
    if (group === 'functions') hints.set(item.id, hint);
    const tag = group === 'servers' ? detectionTag(detection, item.id) : null;
    return h(
      'label',
      { class: 'feature-option' },
      input,
      h('span', { class: 'feature-text' }, h('strong', { text: item.name }), text ? h('small', { text }) : null, tag ? h('small', { class: `feature-tag ${tag.state}`, text: tag.text }) : null, hint),
    );
  };
  const node = h(
    'div',
    { class: 'feature-picker' },
    h('h3', { text: 'Programas que vigila la app' }),
    h('div', { class: 'feature-grid' }, SERVER_CHOICES.map((server) => option('servers', server, PART_INFO[server.id]?.what ?? (server.id === 'seerr' ? 'Catálogo para pedir películas y series' : null)))),
    h('h3', { text: 'Funciones que se ven y se usan' }),
    h('div', { class: 'feature-grid' }, FUNCTION_CHOICES.map((item) => option('functions', item, item.text))),
  );
  updateHints();
  return { node, choice };
}

const DETECT_MIN_MS = 3500;
const DETECT_AGAIN_MIN_MS = 1500;

/** Primer uso en esta PC (o una elección nunca guardada): busca los programas y después deja elegir qué usar. */
async function showFeaturesWizard({ minMs = DETECT_MIN_MS } = {}) {
  showGate(
    h(
      'div',
      { class: 'detect-search', role: 'status' },
      h('span', { class: 'spin' }, reelLogo(64)),
      h('h1', { text: 'Buscando programas en esta PC…' }),
      h('p', { class: 'muted', text: 'Jellyfin, Radarr, Sonarr, qBittorrent, Seerr, el bot y los demás. Solo pregunta si están prendidos: no cambia nada.' }),
    ),
  );
  $('gate').classList.add('wide');
  const [detection] = await Promise.all([apiOk('/api/setup/detect').catch(() => null), new Promise((resolve) => setTimeout(resolve, minMs))]);
  if (!app.gateOpen) return;
  renderFeaturesWizard(detection?.servers ? detection : null);
}

function renderFeaturesWizard(detection) {
  const features = currentFeatures();
  const picker = featurePicker(features, { initial: featureChoiceFromDetection(features, detection), detection });
  const found = detection ? SERVER_CHOICES.filter((server) => detection.servers[server.id]?.running).length : 0;
  const error = h('p', { class: 'form-error', role: 'alert' });
  const next = button('Continuar', async () => {
    await runForm(next, error, async () => {
      await apiOk('/api/setup/features', { method: 'POST', body: picker.choice });
      $('gate').classList.remove('wide');
      closeGate();
      await refresh({ force: true });
    }, 'Guardando…');
  }, 'primary');
  const again = button('Buscar de nuevo', () => showFeaturesWizard({ minMs: DETECT_AGAIN_MIN_MS }));
  const result = detection
    ? h('p', { class: 'detect-result', text: found === 1 ? 'Encontré 1 programa prendido: quedó marcado.' : `Encontré ${found} programas prendidos: quedaron marcados.` })
    : h('p', { class: 'detect-result warn', text: 'No pude buscar los programas: quedó todo marcado. Desmarcá lo que no uses o probá "Buscar de nuevo".' });
  showGate(
    brandHeader(),
    h('h1', { text: 'Qué querés usar en LP Cine Vault 2.0' }),
    h('p', { class: 'muted', text: 'Marcá los programas de esta PC que querés que la app vigile y las funciones que querés ver. Lo que no marques no aparece, ni en la PC ni en los celulares, y la app no lo consulta. Lo podés cambiar cuando quieras en Ajustes avanzados → Programas y funciones.' }),
    result,
    picker.node,
    h('div', { class: 'row' }, next, again),
    error,
  );
  $('gate').classList.add('wide');
}
