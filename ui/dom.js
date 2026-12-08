// Herramientas para armar la pantalla: elementos, íconos, listas que se actualizan sin parpadear, avisos y diálogos.
// Todo dato que viene de afuera entra por textContent: nunca se arma HTML con texto de la red.

const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = (id) => document.getElementById(id);

/**
 * h('div', { class: 'x', text: 'hola', on: { click } }, hijo1, hijo2). `text` va por textContent; `style` es un objeto de
 * propiedades (o variables) de CSS; `data` son data-*; el resto son atributos, y los booleanos, propiedades.
 */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (name === 'class') node.className = value;
    else if (name === 'text') node.textContent = value;
    else if (name === 'on') for (const [type, handler] of Object.entries(value)) node.addEventListener(type, handler);
    else if (name === 'style') for (const [key, item] of Object.entries(value)) node.style.setProperty(key, item);
    else if (name === 'data') for (const [key, item] of Object.entries(value)) node.dataset[key] = item;
    else if (value === true) node.setAttribute(name, '');
    else node.setAttribute(name, String(value));
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  for (const child of children) node.append(child);
  return node;
}

// Trazos de los íconos: constantes de este archivo, nunca datos.
const ICONS = {
  home: [['path', { d: 'M3 10l9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z' }]],
  list: [['path', { d: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01' }]],
  settings: [
    ['circle', { cx: 12, cy: 12, r: 3 }],
    ['path', { d: 'M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1' }],
  ],
  'chevron-right': [['path', { d: 'M9 6l6 6-6 6' }]],
  'chevron-left': [['path', { d: 'M15 6l-6 6 6 6' }]],
  external: [['path', { d: 'M7 17L17 7M8 7h9v9' }]],
  copy: [
    ['rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }],
    ['path', { d: 'M5 15V6a2 2 0 0 1 2-2h9' }],
  ],
  search: [
    ['circle', { cx: 11, cy: 11, r: 7 }],
    ['path', { d: 'M20 20l-4-4' }],
  ],
  check: [['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }]],
  close: [['path', { d: 'M6 6l12 12M18 6L6 18' }]],
  sources: [
    ['path', { d: 'M5 12a7 7 0 0 1 14 0M8.5 12a3.5 3.5 0 0 1 7 0' }],
    ['circle', { cx: 12, cy: 12, r: 1 }],
    ['path', { d: 'M12 13v8' }],
  ],
  info: [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['path', { d: 'M12 11v5M12 8h.01' }],
  ],
  trash: [['path', { d: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3' }]],
  more: [
    ['circle', { cx: 12, cy: 5, r: 1.8, fill: 'currentColor' }],
    ['circle', { cx: 12, cy: 12, r: 1.8, fill: 'currentColor' }],
    ['circle', { cx: 12, cy: 19, r: 1.8, fill: 'currentColor' }],
  ],
};

/** Un ícono de trazo. Siempre decorativo: el texto del botón o su aria-label dicen lo que hace. */
function icon(name, size = 18) {
  const node = svg('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' });
  for (const [tag, attributes] of ICONS[name]) node.append(svg(tag, attributes));
  return node;
}

/** El carrete dorado de la marca. */
function reelLogo(size = 56) {
  const ring = { fill: 'none', stroke: '#d6ad55', 'stroke-width': 2.5 };
  return svg(
    'svg',
    { width: size, height: size, viewBox: '0 0 64 64', 'aria-hidden': 'true', focusable: 'false' },
    svg('circle', { cx: 32, cy: 32, r: 28, fill: 'none', stroke: '#d6ad55', 'stroke-width': 3 }),
    svg('circle', { cx: 32, cy: 32, r: 5, fill: '#d6ad55' }),
    svg('circle', { cx: 32, cy: 15, r: 6, ...ring }),
    svg('circle', { cx: 32, cy: 49, r: 6, ...ring }),
    svg('circle', { cx: 15, cy: 32, r: 6, ...ring }),
    svg('circle', { cx: 49, cy: 32, r: 6, ...ring }),
  );
}

// --- Actualizar sin parpadear ---
// Cada pantalla se arma una sola vez y después solo se tocan los textos y atributos que cambiaron. Así no se pierde el
// foco, ni lo que se está escribiendo, ni la posición del scroll.

/** Cambia el texto solo si es distinto. */
function setText(node, text) {
  const value = text ?? '';
  if (node.textContent !== value) node.textContent = value;
}

function setAttr(node, name, value) {
  if (value === null || value === undefined || value === false) {
    if (node.hasAttribute(name)) node.removeAttribute(name);
  } else {
    const text = value === true ? '' : String(value);
    if (node.getAttribute(name) !== text) node.setAttribute(name, text);
  }
}

const setHidden = (node, hidden) => {
  if (node.hidden !== Boolean(hidden)) node.hidden = Boolean(hidden);
};

function setVar(node, name, value) {
  if (node.style.getPropertyValue(name) !== value) node.style.setProperty(name, value);
}

/**
 * Deja los hijos de `container` como la lista `items`, reusando los nodos por clave: lo que ya estaba no se vuelve a
 * crear. `container` tiene que tener solo hijos de esta lista.
 */
function syncList(container, items, keyOf, create, update) {
  const existing = new Map();
  for (const child of container.children) if (child.dataset.key !== undefined) existing.set(child.dataset.key, child);
  const wanted = new Set();
  let previous = null;
  for (const item of items) {
    const key = String(keyOf(item));
    wanted.add(key);
    let node = existing.get(key);
    if (!node) {
      node = create(item);
      node.dataset.key = key;
    }
    update(node, item);
    const expected = previous ? previous.nextElementSibling : container.firstElementChild;
    if (node !== expected) container.insertBefore(node, expected);
    previous = node;
  }
  for (const [key, node] of existing) if (!wanted.has(key)) node.remove();
}

// --- Avisos ---

const TOAST_MS = 6000;
const TOAST_LIMIT = 3;

/** Un aviso que se va solo. `kind`: ok, bad o nada. */
function notify(text, kind = 'info') {
  const box = $('toasts');
  const toast = h('div', { class: `toast ${kind}`, text });
  box.append(toast);
  while (box.childElementCount > TOAST_LIMIT) box.firstElementChild.remove();
  setTimeout(() => toast.remove(), TOAST_MS);
}

// --- Botones y formularios ---

/** variant: 'primary', 'danger' o nada. Siempre un botón de verdad. */
function button(label, onClick, variant = '') {
  return h('button', { type: 'button', class: `btn ${variant}`.trim(), on: onClick ? { click: onClick } : {} }, h('span', { class: 'btn-label', text: label }));
}

/** Un campo con su etiqueta. `type` text o password. */
function field(label, type = 'text', value = '', hint = null) {
  const input = h('input', { type, value, autocomplete: 'off', autocapitalize: 'off', spellcheck: false });
  if (type === 'password') input.setAttribute('autocomplete', 'new-password');
  return { input, node: h('label', { class: 'field' }, h('span', { text: label }), input, hint ? h('small', { text: hint }) : null) };
}

/** Corre la acción de un formulario: desactiva el botón y muestra el error al lado, sin tirar la pantalla. */
async function runForm(trigger, errorNode, action, busyLabel) {
  const target = trigger.querySelector('.btn-label') ?? trigger;
  const label = target.textContent;
  trigger.disabled = true;
  target.textContent = busyLabel;
  errorNode.textContent = '';
  try {
    await action();
  } catch (error) {
    errorNode.textContent = error?.message || 'Algo falló';
  } finally {
    trigger.disabled = false;
    target.textContent = label;
  }
}

async function copyText(trigger, value, message = 'Copiado') {
  let copied = false;
  try {
    await navigator.clipboard.writeText(value);
    copied = true;
  } catch {
    // En la app de Windows el origen no es "seguro": se copia con el truco del texto seleccionado.
    const area = h('textarea', { 'aria-hidden': 'true', tabindex: '-1', style: { position: 'fixed', opacity: '0', top: '0' } });
    area.value = value;
    document.body.append(area);
    area.select();
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    area.remove();
  }
  notify(copied ? message : 'No se pudo copiar', copied ? 'ok' : 'bad');
  if (copied && trigger) {
    const target = trigger.querySelector('.btn-label') ?? trigger;
    const label = target.textContent;
    target.textContent = 'Copiado';
    setTimeout(() => {
      target.textContent = label;
    }, 1500);
  }
}

// --- Diálogos ---
// <dialog> de verdad: el navegador lleva el foco adentro, lo devuelve al botón que lo abrió y cierra con Escape.

/**
 * Abre un diálogo. Devuelve { body, actions, close, setActions, closed } donde `closed` es una promesa que se cumple al cerrar
 * (con Escape, con la X o con `close()`).
 */
function openDialog({ title, kicker = null, danger = false, wide = false } = {}) {
  const titleId = `dialog-title-${Math.random().toString(36).slice(2, 8)}`;
  const body = h('div', { class: 'dialog-body' });
  const actions = h('div', { class: 'dialog-actions' });
  const dialog = h(
    'dialog',
    { class: `dialog${danger ? ' danger' : ''}${wide ? ' wide' : ''}`, 'aria-labelledby': titleId },
    h(
      'header',
      { class: 'dialog-head' },
      h('div', {}, kicker ? h('p', { class: 'kicker', text: kicker }) : null, h('h2', { id: titleId, text: title })),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Cerrar', on: { click: () => dialog.close() } }, icon('close', 18)),
    ),
    body,
    actions,
  );
  document.body.append(dialog);
  const closed = new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve();
    });
  });
  dialog.showModal();
  return {
    dialog,
    body,
    actions,
    closed,
    close: () => dialog.close(),
    setBody: (...nodes) => body.replaceChildren(...nodes.flat().filter(Boolean)),
    setActions: (...nodes) => actions.replaceChildren(...nodes.flat().filter(Boolean)),
  };
}

/** "¿Seguro?" con dos botones. Se cumple con true si confirmó. Escape y Cancelar son que no. */
function confirmDialog({ title, text, confirmLabel = 'Aceptar', danger = false, cancelLabel = 'Cancelar' }) {
  return new Promise((resolve) => {
    const dialog = openDialog({ title, danger });
    let answer = false;
    const accept = button(confirmLabel, () => {
      answer = true;
      dialog.close();
    }, danger ? 'danger' : 'primary');
    dialog.setBody(...String(text).split('\n\n').map((paragraph) => h('p', { text: paragraph })));
    dialog.setActions(button(cancelLabel, () => dialog.close()), accept);
    dialog.closed.then(() => resolve(answer));
    accept.focus();
  });
}
