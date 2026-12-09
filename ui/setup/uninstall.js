// La ventana de desinstalación. La abre el desinstalador de Windows (o el botón de Ajustes) con `--uninstall` ANTES de borrar
// nada. Cerrarla sin terminar (Cancelar o la X) devuelve el código 1 y la desinstalación se aborta sin haber tocado nada;
// terminarla devuelve 0 y el desinstalador sigue con la app. Habla con el motor por window.lpSetup.

const lp = window.lpSetup;

const state = {
  plan: null,
  planError: null,
  choice: 'app', // 'app' (solo la app) o 'all' (la app y los programas que instaló LP Cine Vault 2.0)
  stage: 'choose',
  steps: {},
  rows: [],
  failed: [],
  running: false,
};

const screens = {};
const nodes = {};

function programs() {
  return Array.isArray(state.plan?.programs) ? state.plan.programs : [];
}

function wipeSettings() {
  return state.choice === 'all' && nodes.wipe.checked;
}

function buildShell() {
  nodes.back = h('button', { type: 'button', class: 'btn' });
  nodes.next = h('button', { type: 'button', class: 'btn primary' });

  // Qué se desinstala
  const appRadio = h('input', { type: 'radio', name: 'choice', value: 'app', checked: true });
  const allRadio = h('input', { type: 'radio', name: 'choice', value: 'all' });
  nodes.allSub = h('span', { class: 'sub' });
  nodes.allLabel = h('label', { class: 'choice' }, allRadio, h('div', {}, h('span', { class: 'title', text: 'La app y los programas que instaló LP Cine Vault 2.0' }), nodes.allSub));
  nodes.wipe = h('input', { type: 'checkbox', id: 'wipe-settings' });
  nodes.wipeBox = h('label', { class: 'check' }, nodes.wipe, h('span', {}, 'Borrar también la configuración ', h('span', { class: 'muted', text: '(contraseñas, claves y ajustes guardados)' })));
  nodes.planNote = h('div', { class: 'card warn', hidden: true });
  nodes.kept = h('ul', { class: 'small muted', hidden: true });
  screens.choose = screenNode(
    'choose',
    heading('¿Qué querés desinstalar?', 'No se borra nada hasta que lo confirmes.'),
    nodes.planNote,
    h(
      'div',
      { class: 'choices stack', role: 'radiogroup', 'aria-label': 'Qué desinstalar' },
      h('label', { class: 'choice' }, appRadio, h('div', {}, h('span', { class: 'title', text: 'Solo la app' }), h('span', { class: 'sub', text: 'Jellyfin, Radarr y los demás programas siguen andando.' }))),
      nodes.allLabel,
    ),
    nodes.wipeBox,
    h('div', { class: 'card good' }, h('strong', { text: 'Tus películas, series y descargas no se tocan.' }), nodes.kept),
  );
  appRadio.addEventListener('change', syncChoice);
  allRadio.addEventListener('change', syncChoice);

  // Confirmación final
  nodes.summary = h('div', { class: 'card warn' });
  screens.confirm = screenNode('confirm', heading('¿Desinstalamos?', 'Revisá esto antes de seguir.'), nodes.summary, h('p', { class: 'hint', text: 'Tus películas, series y descargas no se tocan.' }));

  // Progreso
  nodes.steps = stepsBox();
  screens.running = screenNode('running', heading('Desinstalando…', 'No apagues la PC.'), nodes.steps);

  // Resultado
  nodes.resultHead = heading('Listo', '');
  nodes.failedList = h('ul', {});
  nodes.failedCard = h('div', { class: 'card bad', role: 'alert', hidden: true }, h('strong', { text: 'Esto no se pudo quitar' }), nodes.failedList);
  screens.result = screenNode('result', nodes.resultHead, nodes.failedCard, h('p', { class: 'hint', text: 'Tus películas, series y descargas no se tocan.' }));

  nodes.page = h('main', { class: 'page', id: 'main' }, Object.values(screens));
  document.getElementById('app').replaceChildren(
    h('div', { class: 'setup solo' }, h('div', { class: 'topbar' }, reelLogo(32), h('strong', { text: 'Desinstalar LP Cine Vault 2.0' })), nodes.page, h('footer', { class: 'foot' }, nodes.back, nodes.next)),
  );
}

function setButton(node, spec) {
  node.hidden = !spec;
  if (!spec) return;
  setText(node, spec.label);
  node.disabled = Boolean(spec.disabled);
  node.className = `btn ${spec.kind ?? ''}`.trim();
  node.onclick = spec.onClick;
}

function show(stage) {
  state.stage = stage;
  for (const [name, node] of Object.entries(screens)) node.hidden = name !== stage;
  const footer = FOOTERS[stage]();
  setButton(nodes.back, footer.back);
  setButton(nodes.next, footer.next);
  nodes.page.scrollTop = 0;
  screens[stage].querySelector('h1').focus();
}

const FOOTERS = {
  choose: () => ({ back: { label: 'Cancelar', onClick: () => lp.exit(1) }, next: { label: 'Continuar', kind: 'primary', disabled: !state.plan && !state.planError, onClick: () => goConfirm() } }),
  confirm: () => ({ back: { label: 'Atrás', onClick: () => show('choose') }, next: { label: 'Desinstalar', kind: 'danger', onClick: runUninstall } }),
  running: () => ({ back: null, next: null }),
  result: () => (state.failed.length ? { back: { label: 'Dejar la app instalada', onClick: () => lp.exit(1) }, next: { label: 'Desinstalar la app igual', kind: 'primary', onClick: () => lp.exit(0) } } : { back: null, next: { label: 'Terminar', kind: 'primary', onClick: () => lp.exit(0) } }),
};

function syncChoice() {
  state.choice = document.querySelector('input[name=choice]:checked').value;
  nodes.wipe.disabled = state.choice !== 'all';
  if (state.choice !== 'all') nodes.wipe.checked = false;
}

function renderPlan() {
  const list = programs();
  const input = nodes.allLabel.querySelector('input');
  input.disabled = list.length === 0;
  setText(nodes.allSub, list.length ? joinNames(list.map((program) => program.name)) : 'No hay programas que haya instalado LP Cine Vault 2.0.');
  setHidden(nodes.planNote, !state.planError);
  if (state.planError) nodes.planNote.replaceChildren(h('strong', { text: 'No pudimos ver qué programas instaló LP Cine Vault 2.0' }), h('span', { class: 'soft small', text: 'Igual podés desinstalar solo la app. Los programas se pueden quitar después desde Aplicaciones de Windows.' }));
  const kept = (Array.isArray(state.plan?.kept) ? state.plan.kept : []).map(String).filter(Boolean);
  nodes.kept.replaceChildren(...kept.map((text) => h('li', { text })));
  setHidden(nodes.kept, kept.length === 0);
  syncChoice();
  if (state.stage === 'choose') setButton(nodes.next, FOOTERS.choose().next);
}

function goConfirm() {
  const lines = uninstallSummary({ choice: state.choice, programs: programs(), wipeSettings: wipeSettings() });
  nodes.summary.replaceChildren(h('strong', { text: 'Se va a hacer esto' }), ...lines.map((text) => h('span', { class: 'soft', text })));
  show('confirm');
}

function renderRunning() {
  nodes.steps.update(state.steps, state.rows);
}

async function runUninstall() {
  if (state.running) return;
  state.failed = [];
  if (state.choice !== 'all') {
    // Solo la app: no hay nada que quitar acá, el desinstalador de Windows borra los archivos al cerrar esta ventana.
    finish([], 'Al tocar Terminar se desinstala la app. El servidor sigue andando.');
    return;
  }
  state.running = true;
  state.rows = programs().map((program) => ({ id: program.id, label: program.name }));
  state.steps = freshSteps(state.rows);
  renderRunning();
  show('running');
  const result = await lp.run(
    'uninstall',
    { programs: programs().map((program) => program.id), wipeSettings: wipeSettings(), confirm: true },
    (message) => {
      if (message.type !== 'step') return;
      state.steps = applyStep(state.steps, message, state.rows);
      renderRunning();
    },
  );
  state.running = false;
  if (!result.ok) return finish([`${result.error.title}. ${result.error.text}`.trim()], 'No se pudo terminar de quitar los programas.');
  const failed = (Array.isArray(result.data?.failed) ? result.data.failed : []).map((item) => failedProgramText(item, programs()));
  finish(failed, failed.length ? 'Algunos programas no se pudieron quitar.' : 'Se quitaron los programas. Al tocar Terminar se desinstala la app.');
}

function finish(failed, text) {
  state.failed = failed;
  setText(nodes.resultHead.refs.title, failed.length ? 'Casi listo' : 'Listo');
  setText(nodes.resultHead.refs.lead, text);
  nodes.failedList.replaceChildren(...failed.map((line) => h('li', { text: line })));
  setHidden(nodes.failedCard, failed.length === 0);
  // Sin fallas, la X es "Terminar"; con fallas, sigue siendo cancelar.
  if (!failed.length) lp.markFinished();
  show('result');
}

async function start() {
  buildShell();
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.stage === 'choose') lp.exit(1);
  });
  show('choose');
  syncChoice();
  const result = await lp.run('uninstall-plan', {});
  if (result.ok) state.plan = result.data;
  else state.planError = result.error;
  renderPlan();
}

start();
