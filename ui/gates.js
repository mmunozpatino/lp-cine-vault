// Pantallas que reemplazan a la app hasta que se resuelven: emparejar el celular, iniciar sesión, buscar la PC, crear el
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

/** `prefill` viene del QR: código y, si lo trae, la dirección de la PC. */
function showPairing(prefill = null) {
  const name = field('Nombre de este dispositivo', 'text', mobile.name ?? '');
  name.input.placeholder = 'Por ejemplo, Tablet del living';
  name.input.maxLength = 60;
  name.input.autocapitalize = 'sentences';
  const code = field('Código', 'text', prefill?.code ?? '');
  const host = field('Dirección de la PC (LAN o Tailscale)', 'text', prefill?.host ?? '');
  host.input.placeholder = 'Vacío: la busca en el Wi-Fi';
  const error = h('p', { class: 'form-error', role: 'alert' });
  const pair = () =>
    runForm(submit, error, async () => {
      mobile.name = name.input.value.trim();
      saveMobile();
      await pairWithCode(code.input.value, host.input.value, name.input.value);
      showLogin();
    }, 'Buscando la PC…');
  const submit = button('Emparejar', pair, 'primary');
  /** Con el código cargado, empareja solo si ya hay nombre; si no, lo pide. */
  const pairWhenNamed = () => {
    if (name.input.value.trim()) return pair();
    error.textContent = 'Código cargado. Poné un nombre para este dispositivo y tocá Emparejar.';
    name.input.focus();
    return undefined;
  };
  const scan = button('Escanear QR', async () => {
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
      error.textContent = 'Ese QR no es para emparejar. Usá el que muestra la app de Windows.';
      return;
    }
    code.input.value = link.code;
    host.input.value = link.host;
    await pairWhenNamed();
  });
  scan.hidden = !canScanQr();
  showGate(
    brandHeader(),
    h('h1', { text: 'Emparejar con la PC' }),
    h('p', { class: 'muted', text: 'En la app de Windows, abrí Ajustes → "Vincular un celular". Escaneá el QR o escribí el código. Con el celu en el Wi-Fi de casa, la PC se busca sola.' }),
    name.node,
    code.node,
    host.node,
    h('div', { class: 'row' }, submit, scan),
    error,
  );
  name.input.focus();
  if (prefill && !name.input.value.trim()) pairWhenNamed();
}

/** Lleva a emparejar con lo que trae el QR. No empareja solo: lo confirma la persona con el botón. */
async function handlePairLink() {
  const link = await takePairLink();
  if (!link) return false;
  if (mobile.deviceId) {
    const again = await confirmDialog({ title: 'Emparejar de nuevo', text: 'Este dispositivo ya está emparejado con una PC. ¿Emparejarlo de nuevo con el código del QR?', confirmLabel: 'Emparejar de nuevo' });
    if (!again) return true;
    await logout();
    forgetPc();
  }
  showPairing(link);
  return true;
}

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
    h('p', { class: 'muted', text: 'Usá el usuario y la contraseña de administrador que creaste en la app de Windows.' }),
    user.node,
    password.node,
    h('div', { class: 'row' }, enter, button('Olvidar esta PC', confirmForget)),
    error,
  );
  user.input.focus();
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
  const sure = await confirmDialog({ title: 'Olvidar esta PC', text: '¿Olvidar esta PC? Vas a tener que emparejar el celular de nuevo.', confirmLabel: 'Olvidar', danger: true });
  if (!sure) return;
  forgetPc();
  showPairing();
}

function enterPanel() {
  if (!mobile.token && !isPreview) {
    showLogin();
    return;
  }
  closeGate();
  refresh({ force: true });
}

async function startMobile() {
  if (isPreview) {
    const gate = pageParams.get('gate');
    if (gate === 'pairing') return showPairing();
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
