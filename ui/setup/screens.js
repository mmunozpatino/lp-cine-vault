// Las pantallas del asistente (textos, pasos y medidas del diseño InstBienvenida … InstListo). Cada una se arma una sola vez y
// queda en el DOM: así las casillas conservan lo escrito (las contraseñas y el token viven solo ahí, y en el pedido al motor).
// main.js decide cuál se ve y qué hace cada botón.

function benefit(title, sub) {
  return h('div', { class: 'item' }, checkIcon(), h('div', {}, h('span', { class: 'title', text: title }), h('span', { class: 'sub', text: sub })));
}

function screenNode(id, ...children) {
  const node = h('section', { class: 'screen', id: `screen-${id}`, hidden: true }, ...children);
  node.refs = {};
  return node;
}

/** La lista de pasos de la instalación, de la pantalla de progreso y de la de error. */
function stepsBox() {
  const node = h('div', { class: 'rows' });
  node.update = (steps, list) => {
    const wanted = list.map((step) => step.id).join(',');
    if (node.dataset.ids !== wanted) {
      node.dataset.ids = wanted;
      node.replaceChildren(
        ...list.map((step) => {
          const mark = h('span', { class: 'mark' });
          const label = h('span', { class: 'label' }, h('span', { text: step.label }), h('small', { hidden: true }));
          const state = h('span', { class: 'state' });
          const row = h('div', { class: 'srow', 'data-state': 'todo' }, mark, label, state);
          row.refs = { mark, label: label.firstChild, small: label.lastChild, state };
          row.stepId = step.id;
          return row;
        }),
      );
    }
    for (const row of node.children) {
      const info = steps[row.stepId] ?? { status: 'todo', text: '' };
      if (row.getAttribute('data-state') !== info.status) {
        row.setAttribute('data-state', info.status);
        row.refs.mark.replaceChildren(info.status === 'done' ? checkIcon() : h('span', { class: 'dot' }));
      } else if (!row.refs.mark.firstChild) {
        row.refs.mark.replaceChildren(h('span', { class: 'dot' }));
      }
      setText(row.refs.state, stepStatusLabel(row.stepId, info.status));
      // Lo que informa el motor, solo del paso que está en curso o falló.
      const detail = info.status === 'running' || info.status === 'failed' ? info.text : '';
      setText(row.refs.small, detail);
      setHidden(row.refs.small, !detail);
    }
  };
  return node;
}

function buildWelcome() {
  const notice = h('div', { class: 'stack-notice screen' });
  const node = screenNode(
    'welcome',
    heading('Tu cine en casa, en una sola app', 'Este instalador deja todo andando. Te hace cuatro preguntas y después trabaja solo.'),
    notice,
    h(
      'div',
      { class: 'card' },
      benefit('Pedís una película o serie', 'Desde la PC, el celular o Telegram.'),
      benefit('Se busca y se baja sola', 'Si todavía no está, queda pendiente hasta que aparezca.'),
      benefit('La mirás en Jellyfin', 'En la tele, la PC o el celular.'),
    ),
    h('p', { class: 'hint', text: 'No hace falta configurar ningún otro programa.' }),
  );
  node.refs = { notice };
  return node;
}

function buildFolders() {
  const movies = textField({ id: 'folder-movies', label: 'Películas' });
  const series = textField({ id: 'folder-series', label: 'Series' });
  const downloads = textField({ id: 'folder-downloads', label: 'Descargas', hint: '(aparte, mientras se bajan)' });
  const pick = (field) =>
    button('Elegir…', async () => {
      const chosen = await window.lpSetup.pickFolder(field.refs.input.value);
      if (chosen) {
        field.refs.input.value = chosen;
        showFieldError(field, '');
      }
    });
  for (const field of [movies, series, downloads]) {
    // Casilla y botón en la misma fila, como el diseño.
    const input = field.refs.input;
    const row = h('div', { class: 'with-button' }, input, pick(field));
    field.insertBefore(row, field.refs.error);
  }
  const general = h('p', { class: 'field-error', role: 'alert', hidden: true });
  const node = screenNode(
    'folders',
    heading('¿Dónde guardamos todo?', 'Si ya tenés películas o series, elegí esa carpeta: no se mueve ni se borra nada.'),
    h('div', { class: 'fields' }, movies, series, downloads, general),
  );
  node.refs = { movies, series, downloads, general };
  return node;
}

function buildPassword() {
  const user = textField({ id: 'user', label: 'Usuario', value: 'admin', maxlength: 40, autocomplete: 'username' });
  const first = textField({ id: 'pass-1', label: 'Contraseña', type: 'password', maxlength: 128, autocomplete: 'new-password' });
  const second = textField({ id: 'pass-2', label: 'Repetila', type: 'password', maxlength: 128, autocomplete: 'new-password' });
  const status = h('span', { class: 'status' });
  const flip = h('button', { type: 'button', class: 'btn', text: 'Mostrar', 'aria-pressed': 'false' });
  const note = h('p', { class: 'hint', text: 'Anotala en un lugar seguro. Las claves de los demás programas las crea y guarda la app en esta PC.' });
  const head = heading('Elegí una contraseña', 'Es la única que vas a necesitar. Sirve para entrar desde el celular y para borrar pedidos.');
  const jellyfin = h('p', { class: 'hint', text: 'Con este mismo usuario y esta contraseña también entrás a Jellyfin, por ejemplo en la tele.' });
  const node = screenNode('password', head, h('div', { class: 'fields' }, user, jellyfin, first, second, h('div', { class: 'between' }, status, flip)), note);
  node.refs = { user, first, second, status, flip, head, note };
  return node;
}

function buildTelegram() {
  const radio = (value, title, sub, checked) => {
    const input = h('input', { type: 'radio', name: 'telegram', value, checked });
    return { input, label: h('label', { class: 'choice' }, input, h('div', {}, h('span', { class: 'title', text: title }), h('span', { class: 'sub', text: sub }))) };
  };
  const yes = radio('yes', 'Sí, conectarlo', 'Lleva unos dos minutos', false);
  const no = radio('no', 'Ahora no', 'Seguir sin Telegram', true);
  const token = textField({ id: 'telegram-token', label: 'Token del bot', type: 'password', autocomplete: 'off', maxlength: 200 });
  const status = h('p', { class: 'status', role: 'status' });
  const panel = h(
    'div',
    { class: 'card tight', hidden: true },
    h('ol', { class: 'list-steps' }, h('li', {}, 'En Telegram, abrí ', h('strong', { text: '@BotFather' }), '.'), h('li', {}, 'Mandale ', h('strong', { text: '/newbot' }), ' y elegí un nombre.'), h('li', { text: 'Copiá el token que te da y pegalo acá.' })),
    token,
    status,
    h('span', { class: 'hint', text: 'No uses el mismo bot en dos PC: se pisarían los pedidos.' }),
  );
  const node = screenNode('telegram', heading('¿Querés pedir por Telegram?', 'Es opcional. También podés hacerlo después, desde Ajustes.'), h('div', { class: 'choices', role: 'radiogroup', 'aria-label': 'Telegram' }, yes.label, no.label), panel);
  node.refs = { yes: yes.input, no: no.input, token, status, panel };
  return node;
}

function buildPermissions() {
  const licenseText = h('span');
  const license = h('input', { type: 'checkbox', id: 'accept-licenses' });
  const licenseBox = h('label', { class: 'check' }, license, licenseText);
  const tailscale = h('input', { type: 'checkbox', id: 'tailscale' });
  const node = screenNode(
    'permissions',
    heading('Esto es lo que vamos a hacer', 'Windows te va a pedir permiso una sola vez. Aceptalo para seguir.'),
    h(
      'div',
      { class: 'card tight' },
      benefit('Instalar los programas oficiales', 'Jellyfin, Radarr, Sonarr, Prowlarr, qBittorrent y Bazarr. No vas a tener que abrirlos.'),
      benefit('Permitir el acceso desde tu wifi', 'Solo a la app y a Jellyfin. No se abre nada a internet.'),
      benefit('Arrancar con la PC', 'Así los pedidos siguen aunque cierres la app.'),
      benefit('Dejar que la app prenda y frene Radarr, Sonarr, Prowlarr y Bazarr', 'Así los vuelve a prender sola si alguno se cierra.'),
    ),
    h(
      'div',
      { class: 'card info' },
      h('strong', { text: '¿La vas a usar fuera de tu casa?' }),
      h('span', { class: 'soft small', text: 'Para eso tenés que configurar una VPN, que conecta tu celular con esta PC de forma privada. Recomendamos Tailscale por lo simple que es. En tu casa no hace falta.' }),
      h('label', { class: 'check' }, tailscale, 'Instalar Tailscale (pide crear una cuenta)'),
    ),
    licenseBox,
  );
  node.classList.add('compact');
  node.refs = { license, licenseText, licenseBox, tailscale };
  return node;
}

function buildProgress() {
  const fill = h('div');
  const track = h('div', { class: 'track', role: 'progressbar', 'aria-label': 'Avance de la instalación', 'aria-valuenow': '0', 'aria-valuemin': '0', 'aria-valuemax': '100' }, fill);
  const stepText = h('span', { class: 'small lead' });
  const admin = h('div', { class: 'card info', role: 'status', hidden: true }, h('strong', { text: 'Windows te va a pedir permiso' }), h('span', { class: 'soft small', text: 'Aparece un cartel de Windows: aceptalo para seguir.' }));
  const steps = stepsBox();
  const head = heading('Estamos armando todo', 'Podés seguir usando la PC. No la apagues.');
  const node = screenNode('progress', head, h('div', { class: 'bar' }, track, stepText), admin, steps);
  node.refs = { head, fill, track, stepText, admin, steps };
  return node;
}

function buildError() {
  const head = heading('No pudimos terminar', '');
  const todo = h('span', { class: 'soft' });
  const steps = stepsBox();
  const node = screenNode('error', head, h('div', { class: 'card warn' }, h('strong', { text: 'Qué hacer' }), todo), steps);
  node.refs = { head, todo, steps };
  return node;
}

function buildDone() {
  const head = heading('¡Listo! Ya está todo andando', 'Falta un solo paso para poder pedir: elegir tus fuentes.');
  const numbered = (n, title, sub) => h('div', { class: 'numbered' }, h('strong', { class: 'n', text: String(n) }), h('div', {}, h('span', { class: 'title', text: title }), h('span', { class: 'sub', text: sub })));
  const jellyUser = h('strong');
  const jellyUrl = h('strong');
  const jelly = h(
    'div',
    { class: 'card good', hidden: true },
    h('strong', { text: 'Cómo entrar a Jellyfin' }),
    h('span', { class: 'soft small' }, 'Usuario: ', jellyUser, ' (con la contraseña que elegiste).'),
    h('span', { class: 'soft small' }, 'Dirección: ', jellyUrl, '. En la tele, usá esa misma.'),
  );
  const notes = h('ul', { class: 'small muted', hidden: true });
  const node = screenNode(
    'done',
    head,
    h(
      'div',
      { class: 'card' },
      numbered(1, 'Elegí de dónde buscar', 'La app se abre en Fuentes. Vos decidís cuáles.'),
      numbered(2, 'Hacé tu primer pedido', 'Buscá una película o serie y tocá Pedir.'),
      numbered(3, 'Sumá el celular', 'En Ajustes, tocá “Vincular un celular”.'),
    ),
    jelly,
    notes,
  );
  node.refs = { head, jelly, jellyUser, jellyUrl, notes };
  return node;
}
