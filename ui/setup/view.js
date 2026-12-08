// Herramientas para armar las pantallas del asistente y de la desinstalación. Todo texto de afuera entra por textContent:
// nunca se arma HTML. Sin estilos en la página (CSP): lo dinámico usa variables de CSS por CSSOM.

const SVG_NS = 'http://www.w3.org/2000/svg';

/** h('div', { class, text, on: { click }, data, style: { '--pct': '40%' } }, hijos…). Los booleanos son propiedades. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (name === 'class') node.className = value;
    else if (name === 'text') node.textContent = value;
    else if (name === 'on') for (const [type, handler] of Object.entries(value)) node.addEventListener(type, handler);
    else if (name === 'style') for (const [key, item] of Object.entries(value)) node.style.setProperty(key, item);
    else if (value === true) node.setAttribute(name, '');
    else node.setAttribute(name, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  for (const child of children) node.append(child);
  return node;
}

/** El tilde verde del diseño. */
function checkIcon(size = 18) {
  return svg(
    'svg',
    { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: '#22d99a', 'stroke-width': 2.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false', class: 'icon-check' },
    svg('path', { d: 'M5 12.5l4.5 4.5L19 7' }),
  );
}

/** El carrete dorado de la marca. */
function reelLogo(size = 48) {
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

function setText(node, text) {
  const value = text ?? '';
  if (node.textContent !== value) node.textContent = value;
}

function setHidden(node, hidden) {
  if (node.hidden !== Boolean(hidden)) node.hidden = Boolean(hidden);
}

/** Un botón del diseño: kind 'primary' (violeta), 'danger' o el común. */
function button(label, onClick, kind = '') {
  return h('button', { type: 'button', class: `btn ${kind}`.trim(), text: label, on: { click: onClick } });
}

/** Título y bajada de cada pantalla. */
function heading(title, lead) {
  const node = h('div', { class: 'head' }, h('h1', { text: title, tabindex: -1 }), typeof lead === 'string' ? h('p', { class: 'lead', text: lead }) : null);
  node.refs = { title: node.querySelector('h1'), lead: node.querySelector('.lead') };
  return node;
}

/** Una casilla de texto con su etiqueta, como las del diseño. `refs.error` es el aviso de abajo. */
function textField({ id, label, hint, type = 'text', value = '', autocomplete = 'off', maxlength }) {
  const input = h('input', { id, type, value, autocomplete, spellcheck: 'false', maxlength });
  const error = h('p', { class: 'field-error', role: 'alert', hidden: true });
  const node = h('div', { class: 'field' }, h('label', { for: id }, h('strong', { text: label }), hint ? h('span', { class: 'muted', text: ` ${hint}` }) : null), input, error);
  node.refs = { input, error };
  return node;
}

function showFieldError(field, text) {
  setText(field.refs.error, text);
  setHidden(field.refs.error, !text);
  if (text) field.refs.input.setAttribute('aria-invalid', 'true');
  else field.refs.input.removeAttribute('aria-invalid');
}

/** Un diálogo de sí o no con el <dialog> nativo. Devuelve una promesa con true o false. */
function askDialog({ title, text, yes, no, danger = false }) {
  return new Promise((resolve) => {
    const dialog = h('dialog', { class: 'ask', 'aria-labelledby': 'ask-title' });
    const answer = (value) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    const noButton = button(no, () => answer(false));
    dialog.append(h('h2', { id: 'ask-title', text: title }), h('p', { text }), h('div', { class: 'row' }, noButton, button(yes, () => answer(true), danger ? 'danger' : 'primary')));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      answer(false);
    });
    document.body.append(dialog);
    dialog.showModal();
    noButton.focus();
  });
}
