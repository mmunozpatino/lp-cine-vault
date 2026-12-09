// Inicio: el semáforo con su "Solucionar", los pedidos en curso, lo que llegó a Jellyfin y, solo en la PC, el centro de control
// (frenar y arrancar todo, IP, memoria y discos). Se arma una vez; después solo se actualizan los textos.

const HOME_ONGOING_MAX = isMobile ? 4 : 5;
const HOME_RECENT_MAX = isMobile ? 3 : 4;

let homeNodes = null;
let homeFix = null;
let homeFixKey = null;
const homeBusy = new Set(); // claves de los problemas que se están solucionando ahora

function posterBox(className) {
  const box = h('div', { class: `poster ${className}`, 'aria-hidden': 'true' });
  const label = h('span', { text: 'Póster' });
  box.append(label);
  return { box, label, image: null };
}

/** Pone el afiche de TMDB si lo hay y es válido; si no, el marcador. Cambia la imagen solo si cambió la ruta. */
function setPoster(poster, path) {
  const url = posterUrl(path);
  if (!url) {
    if (poster.image) {
      poster.image.remove();
      poster.image = null;
    }
    poster.label.hidden = false;
    return;
  }
  if (!poster.image) {
    poster.image = h('img', { alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    poster.box.append(poster.image);
  }
  if (poster.image.getAttribute('src') !== url) poster.image.setAttribute('src', url);
  poster.label.hidden = true;
}

function progressBar() {
  const fill = h('div', { class: 'fill' });
  return { node: h('div', { class: 'bar', role: 'presentation' }, fill), fill };
}

function setProgress(bar, ratio, color) {
  const pct = `${Math.round(Math.max(0, Math.min(1, ratio ?? 0)) * 100)}%`;
  setVar(bar.fill, '--pct', pct);
  const next = `fill c-${color}`;
  if (bar.fill.className !== next) bar.fill.className = next;
}

function createOngoing() {
  const poster = posterBox('thumb');
  const title = h('span', { class: 'ongoing-title' });
  const state = h('span', { class: 'ongoing-state' });
  const bar = progressBar();
  const note = h('span', { class: 'ongoing-note' });
  const node = h('div', { class: 'ongoing' }, poster.box, h('div', { class: 'ongoing-body' }, h('div', { class: 'ongoing-head' }, title, state), bar.node, note));
  node.refs = { poster, title, state, bar, note };
  return node;
}

function updateOngoing(node, row) {
  const { title, state, bar, note } = node.refs;
  setText(title, row.title);
  setText(state, row.state);
  state.className = `ongoing-state c-${row.color}-text`;
  setProgress(bar, row.progress ?? 0, row.color);
  setText(note, row.note);
}

function createRecent() {
  const poster = posterBox('card');
  const title = h('span', { class: 'recent-title' });
  const when = h('span', { class: 'recent-when' });
  const node = h('div', { class: 'recent' }, poster.box, title, when);
  node.refs = { poster, title, when };
  return node;
}

function updateRecent(node, item) {
  setText(node.refs.title, item.title);
  setText(node.refs.when, item.when);
  setPoster(node.refs.poster, item.posterPath);
}

function createDisk() {
  const name = h('span', { class: 'disk-name' });
  const bar = progressBar();
  const free = h('span', { class: 'disk-free' });
  const node = h('div', { class: 'disk' }, name, bar.node, free);
  node.refs = { name, bar, free };
  return node;
}

function updateDisk(node, disk) {
  setText(node.refs.name, disk.name);
  setProgress(node.refs.bar, disk.percent / 100, disk.low ? 'yellow' : 'violet');
  setText(node.refs.free, disk.free);
}

/** Una fila de "Qué está pasando": el problema, una oración que lo explica y su "Solucionar" si hay algo para hacer. */
function createProblem() {
  const title = h('strong', { class: 'problem-title' });
  const help = h('span', { class: 'problem-help muted' });
  const fix = button('Solucionar', null, 'small');
  fix.hidden = true;
  const node = h('div', { class: 'problem', role: 'listitem' }, h('span', { class: 'problem-text' }, title, help), fix);
  node.refs = { title, help, fix, problem: null };
  fix.addEventListener('click', () => {
    const { problem } = node.refs;
    if (problem?.fix) runHomeFix(problem.fix, problem.key);
  });
  return node;
}

function updateProblem(node, problem) {
  const { title, help, fix } = node.refs;
  node.refs.problem = problem;
  setText(title, problem.text);
  setText(help, problem.help);
  const available = Boolean(problem.fix) && fixAvailable(problem.fix);
  const busy = homeBusy.has(problem.key);
  setHidden(fix, !available);
  fix.disabled = busy;
  fix.setAttribute('aria-label', `Solucionar: ${problem.text}`);
  setText(fix.querySelector('.btn-label'), busy ? 'Solucionando…' : 'Solucionar');
}

function buildHome() {
  const led = h('span', { class: 'led', 'aria-hidden': 'true' });
  const ledText = h('span', { class: 'led-text' });
  const fix = button('Solucionar', () => runHomeFix(), 'small');
  fix.hidden = true;
  const ongoingList = h('div', { class: 'ongoing-list' });
  const ongoingEmpty = h('p', { class: 'empty', text: 'No hay nada en curso.' });
  const recentGrid = h('div', { class: 'recent-grid' });
  const recentEmpty = h('p', { class: 'empty', text: 'Todavía no llegó nada nuevo.' });

  const problemList = h('div', { class: 'problem-list', role: 'list' });
  const problemCard = h('section', { class: 'card problem-card', 'aria-labelledby': 'home-problems-title', hidden: true }, h('h3', { id: 'home-problems-title', text: 'Qué está pasando' }), problemList);

  const nodes = {
    problemCard,
    problemList,
    led,
    ledText,
    fix,
    ongoingList,
    ongoingEmpty,
    recentGrid,
    recentEmpty,
  };

  const seeAll = h('a', { href: '#pedidos', class: 'link', text: 'Ver todos' });
  const root = h(
    'div',
    { class: 'view-inner' },
    h('div', { class: 'page-head' }, h('div', { class: 'title-stack' }, h('h1', { text: 'Inicio' }), h('div', { class: 'status-row', role: 'status' }, led, ledText, fix))),
    problemCard,
    h(
      'div',
      { class: 'home-grid' },
      h('section', { class: 'card', 'aria-labelledby': 'home-ongoing-title' }, h('div', { class: 'card-head' }, h('h3', { id: 'home-ongoing-title', text: isMobile ? 'En curso' : 'Pedidos en curso' }), seeAll), ongoingList, ongoingEmpty),
      h('section', { class: 'card recent-card', 'aria-labelledby': 'home-recent-title' }, h('h3', { id: 'home-recent-title', text: 'Llegó a Jellyfin' }), recentGrid, recentEmpty),
    ),
  );

  if (!isMobile) {
    const powerArea = h('div', { class: 'power-area' });
    const stopButton = button('Frenar todo', () => {
      app.power = 'asking';
      renderAll();
      nodes.confirmYes.focus();
    }, 'danger-outline');
    const startButton = button('Arrancar todo', () => startEverything(), 'primary');
    const confirmText = h('span', { class: 'power-question', text: 'Se pausan las descargas y se corta Jellyfin. También se frenan Radarr, Sonarr, Prowlarr, Bazarr, Seerr y el bot de Telegram. La app y el acceso desde el celular siguen andando.' });
    const confirmNo = button('Cancelar', () => {
      app.power = 'idle';
      renderAll();
      stopButton.focus();
    });
    const confirmYes = button('Sí, frenar', () => stopEverything(), 'danger');
    const confirm = h('div', { class: 'power-confirm', role: 'alertdialog', 'aria-label': 'Confirmar frenar todo' }, confirmText, h('div', { class: 'row' }, confirmNo, confirmYes));
    powerArea.append(stopButton, confirm, startButton);
    const ip = h('span', { class: 'big-value' });
    const copyIp = button('Copiar', () => copyText(copyIp, ip.textContent, 'IP copiada'), 'link');
    const ramValue = h('span', { class: 'big-value' });
    const ramNote = h('span', { class: 'cc-note' });
    const ramDetail = h('span', { class: 'cc-note ram-detail' });
    const diskList = h('div', { class: 'disk-list' });
    const diskEmpty = h('span', { class: 'cc-note', text: 'No pude leer los discos.' });
    root.append(
      h(
        'section',
        { class: 'card control', 'aria-labelledby': 'cc-title' },
        h('div', { class: 'card-head cc-head' }, h('h3', { id: 'cc-title', text: 'Centro de control' }), powerArea),
        h(
          'div',
          { class: 'cc-grid' },
          h('div', { class: 'cc-col' }, h('span', { class: 'cc-label', text: 'IP de esta PC' }), ip, copyIp),
          h('div', { class: 'cc-col' }, h('span', { class: 'cc-label', text: 'Memoria RAM en uso' }), ramValue, ramNote, ramDetail),
          h('div', { class: 'cc-col disks' }, h('span', { class: 'cc-label', text: 'Espacio en discos' }), diskList, diskEmpty),
        ),
      ),
    );
    Object.assign(nodes, { stopButton, startButton, confirm, confirmYes, powerArea, ip, copyIp, ramValue, ramNote, ramDetail, diskList, diskEmpty });
  }
  homeNodes = nodes;
  return root;
}

function updateHome() {
  const n = homeNodes;
  const verdict = homeStatus({ reachable: app.reachable, status: app.status, control: isMobile ? null : app.control, bot: app.bot, service: app.service, features: currentFeatures(), care: app.care });
  n.led.className = `led led-${verdict.level}`;
  setText(n.ledText, verdict.text);
  const problems = homeProblemList({ reachable: app.reachable, status: app.status, control: isMobile ? null : app.control, bot: app.bot, service: app.service, features: currentFeatures(), care: app.care });
  homeFix = verdict.fix && fixAvailable(verdict.fix) ? verdict.fix : null;
  homeFixKey = verdict.fix?.kind === 'retry-server' ? 'server' : (problems[0]?.key ?? null);
  const topBusy = homeFixKey !== null && homeBusy.has(homeFixKey);
  setHidden(n.fix, !homeFix);
  n.fix.disabled = topBusy;
  setText(n.fix.querySelector('.btn-label'), topBusy ? 'Solucionando…' : 'Solucionar');
  syncList(n.problemList, problems, (problem) => problem.key, createProblem, updateProblem);
  setHidden(n.problemCard, problems.length === 0);

  const ongoing = ongoingOrders(app.rows, HOME_ONGOING_MAX);
  syncList(n.ongoingList, ongoing, (row) => row.key, createOngoing, updateOngoing);
  setHidden(n.ongoingEmpty, ongoing.length > 0 || !app.status);
  const recent = recentArrivals(app.library, HOME_RECENT_MAX);
  syncList(n.recentGrid, recent, (item) => item.key, createRecent, updateRecent);
  setHidden(n.recentEmpty, recent.length > 0 || !app.status);

  if (isMobile) return;
  const stopped = allStopped();
  const asking = app.power === 'asking' && !stopped;
  const busy = app.power === 'busy';
  setHidden(n.stopButton, stopped || asking);
  setHidden(n.startButton, !stopped);
  setHidden(n.confirm, !asking);
  n.stopButton.disabled = busy || !app.status || !canDo('control');
  n.startButton.disabled = busy;
  setText(n.stopButton.querySelector('.btn-label'), busy ? 'Frenando…' : 'Frenar todo');
  setText(n.startButton.querySelector('.btn-label'), busy ? 'Arrancando…' : 'Arrancar todo');
  setHidden(n.powerArea, !canDo('control') && !stopped);

  const network = app.status?.network;
  const address = network?.lanIp ?? network?.tailscaleIp ?? null;
  setText(n.ip, address ?? NO_DATA);
  n.copyIp.disabled = !address;
  const ram = ramView(app.control?.ram);
  setText(n.ramValue, ram?.used ?? NO_DATA);
  setText(n.ramNote, ram?.total ?? '');
  setText(n.ramDetail, ram?.detail ?? '');
  const disks = diskRows(app.status?.disks);
  syncList(n.diskList, disks, (disk) => disk.id, createDisk, updateDisk);
  setHidden(n.diskEmpty, disks.length > 0 || !app.status || !canDo('storage'));
}

/** Los arreglos que se pueden hacer desde donde estás: el reinicio del bot es solo de la app de la PC. */
function fixAvailable(fix) {
  if (fix.kind === 'bot-restart') return !isMobile;
  if (fix.kind === 'care') return fix.target === 'config' || canDo('control');
  if (fix.kind === 'retry-server') return true;
  return true;
}

/** Le pide al servicio que solucione un programa caído o la configuración (POST /api/care/fix). Un 409 (frenado a propósito u ocupado) se cuenta tal cual. */
async function runCareFix(target) {
  try {
    const { status, json } = await apiJson('/api/care/fix', { method: 'POST', body: { target }, timeoutMs: 60000 });
    if (json?.care) app.care = json.care;
    if (status === 200 && json.ok !== false) notify(json.message ?? 'Listo', 'ok');
    else notify(json.message ?? json.error ?? 'No se pudo solucionar', status === 409 ? 'info' : 'bad');
  } catch (error) {
    notify(error.message || 'No se pudo solucionar', 'bad');
  }
}

/** Lo que hace "Solucionar": reintentar, prender el programa caído o abrir el arreglo que ya existe. Sin argumentos, el del botón de arriba. */
async function runHomeFix(given = null, givenKey = null) {
  const fix = given ?? homeFix;
  const key = given ? givenKey : homeFixKey;
  if (!fix || (key !== null && homeBusy.has(key))) return;
  if (key !== null) homeBusy.add(key);
  updateHome();
  try {
    if (fix.kind === 'retry-server') {
      if (isMobile) {
        const found = await findPc({ force: true });
        if (!found) notify('No encontré la PC. Revisá que esté prendida y en tu red, o que Tailscale esté conectado.', 'bad');
      } else if (typeof window.lpDesktop?.startService === 'function') {
        try {
          await window.lpDesktop.startService();
          notify('Le pedí al servicio que arranque. Dame unos segundos.', 'info');
          await new Promise((resolve) => setTimeout(resolve, 3000));
        } catch (error) {
          notify(error.message || 'No se pudo levantar el servicio', 'bad');
        }
      } else {
        notify('Probé de nuevo. Si sigue igual, abrí la app de LP Cine Vault instalada en la PC.', 'info');
      }
    } else if (fix.kind === 'care') {
      await runCareFix(fix.target);
    } else if (fix.kind === 'start-part') {
      const part = partById(fix.id);
      if (part) await performPartAction(part, 'start');
    } else if (fix.kind === 'folder-fix') {
      const part = partById(fix.id);
      if (part) openFolderFixDialog(part);
    } else if (fix.kind === 'bot-restart') {
      const { status, json } = await apiJson('/api/bot/enable', { method: 'POST', body: {} });
      notify(status === 200 ? 'Volví a prender el bot de Telegram' : (json.error ?? 'No se pudo prender el bot'), status === 200 ? 'ok' : 'bad');
    } else if (fix.kind === 'open-settings') {
      goTo('ajustes', isMobile ? 'telegram' : null);
    }
  } finally {
    if (key !== null) homeBusy.delete(key);
    await refresh({ force: true });
  }
}
