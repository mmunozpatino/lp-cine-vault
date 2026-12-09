// Actualizaciones y novedades. Cada versión de main se publica en GitHub con su APK y su instalador. La app compara la suya (que
// viene en build-info.json, lo escribe el workflow) con la última publicada. Sin ese archivo, es una versión de desarrollo y no
// busca nada. La pantalla no lee GitHub: la última versión y sus novedades las trae la parte nativa (electron/updater.cjs y
// AppUpdater.java); y qué se baja lo decide siempre ella, nunca la interfaz.

const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;
const SKIPPED_UPDATE_KEY = 'lp-cine-vault-2:actualizacion-omitida';
const NEWS_SEEN_KEY = 'lp-cine-vault-2:novedades-vistas';

/** Un JSON que viaja dentro de la app, o null si no está. */
async function bundledJson(name) {
  try {
    const response = await fetch(name, { cache: 'no-store' });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

let buildInfo = null;
/** { version, commit } de esta app, o null si es de desarrollo. Se lee una sola vez. */
const loadBuildInfo = () => (buildInfo ??= bundledJson('build-info.json'));

let changelog = null;
const loadChangelog = () => (changelog ??= bundledJson('changelog.json').then(changelogVersions));

/** { tag: "v0.1.15", notes } por Electron o por el plugin de Android. undefined si no hay parte nativa. */
async function nativeLatestRelease() {
  if (typeof window.lpDesktop?.latestRelease === 'function') return window.lpDesktop.latestRelease();
  if (isMobile && window.Capacitor?.nativePromise) return window.Capacitor.nativePromise('LpNetwork', 'latestRelease', {});
  return undefined;
}

/**
 * Busca en GitHub. state: 'dev' (sin build-info.json), 'error' (no se pudo consultar), 'current' (está al día) o 'available',
 * con version, url (descarga a mano) y notes.
 */
async function findUpdate() {
  const current = await loadBuildInfo();
  if (!current?.version) return { state: 'dev' };
  try {
    const latest = await nativeLatestRelease();
    // Sin tag: el repo todavía no publicó ninguna versión. No es un error, solo no hay nada que ofrecer.
    if (!latest?.tag || !isNewerVersion(latest.tag, current.version)) return { state: 'current', version: current.version };
    return {
      state: 'available',
      version: latest.tag.replace(/^v/, ''),
      url: releaseDownloadUrl(latest.tag, isMobile),
      notes: releaseTitles(typeof latest.notes === 'string' ? latest.notes : ''),
    };
  } catch {
    return { state: 'error' };
  }
}

// Las apps saben bajar e instalar solas la versión nueva: Windows con electron/updater.cjs, en silencio, y Android con
// AppUpdater.java, que abre el cartel de instalación de Android (siempre pide confirmar).
const canDesktopUpdate = () => typeof window.lpDesktop?.installUpdate === 'function';
const canAndroidUpdate = () => isMobile && typeof window.Capacitor?.nativeCallback === 'function';
const canSelfUpdate = () => canDesktopUpdate() || canAndroidUpdate();

/** Android: el plugin responde varias veces, con el avance y al final con "installing" o "permission". */
function androidInstallUpdate(onProgress) {
  return new Promise((resolve, reject) => {
    window.Capacitor.nativeCallback('LpNetwork', 'installUpdate', {}, (result, error) => {
      if (error) reject(new Error(error.message || 'No se pudo actualizar.'));
      else if (result?.state === 'progress') onProgress(result);
      else resolve(result ?? {});
    });
  });
}

/** { state: 'installing' } cuando arrancó la instalación, o { state: 'permission' } si Android pide permiso antes. */
async function selfUpdate(onProgress) {
  if (!canDesktopUpdate()) return androidInstallUpdate(onProgress);
  await window.lpDesktop.installUpdate(onProgress);
  return { state: 'installing' };
}

/**
 * El botón de la versión nueva. Donde la app sabe actualizarse: "Actualizar ahora", que baja e instala sola y muestra el avance
 * en `statusNode`; si falla, ofrece bajarla a mano. En el resto: "Descargar", que abre el navegador.
 */
function updateButton(update, statusNode) {
  if (!canSelfUpdate()) return button('Descargar', () => openInBrowser(update.url), 'primary');
  const go = button('Actualizar ahora', async () => {
    const label = go.querySelector('.btn-label');
    go.disabled = true;
    label.textContent = 'Bajando…';
    statusNode.replaceChildren();
    try {
      const result = await selfUpdate(({ received, total }) => {
        label.textContent = total ? `Bajando… ${Math.floor((received / total) * 100)}%` : 'Bajando…';
      });
      if (result.state === 'permission') {
        go.disabled = false;
        label.textContent = 'Actualizar ahora';
        statusNode.textContent = 'Android pide permiso una sola vez: en el ajuste que se abrió, activá "Permitir de esta fuente", volvé y tocá "Actualizar ahora" otra vez.';
      } else if (canDesktopUpdate()) {
        label.textContent = 'Instalando…';
        statusNode.textContent = 'La app se cierra y vuelve a abrir sola en unos segundos.';
      } else {
        // Si se cancela el cartel de Android, se puede volver a tocar.
        go.disabled = false;
        label.textContent = 'Actualizar ahora';
        statusNode.textContent = 'Confirmá "Actualizar" en el cartel de Android. Cuando termine, abrí la app de nuevo.';
      }
    } catch (error) {
      go.disabled = false;
      label.textContent = 'Reintentar';
      statusNode.replaceChildren(h('span', { text: (error.message || 'No se pudo actualizar.') + ' ' }), button('Bajarla a mano', () => openInBrowser(update.url)));
    }
  }, 'primary');
  return go;
}

// --- Cartel de versión nueva ---

/** manual: la pidió la persona desde Ajustes, así que muestra el aviso aunque haya tocado "Más tarde". */
async function checkForUpdate({ manual = false } = {}) {
  const update = await findUpdate();
  if (update.state === 'current' || update.state === 'available') app.lastUpdateCheck = Date.now();
  let skipped = null;
  try {
    skipped = localStorage.getItem(SKIPPED_UPDATE_KEY);
  } catch {
    skipped = null;
  }
  if (update.state !== 'available' || (!manual && update.version === skipped)) {
    // Un error de red no esconde un aviso que ya estaba a la vista.
    if (update.state !== 'error') {
      app.update = update.state === 'available' ? update : null;
      showUpdateBanner(null);
    }
    return update;
  }
  await newsDialogClosed();
  app.update = update;
  showUpdateBanner(update);
  return update;
}

function newsDialogClosed() {
  const dialog = document.querySelector('dialog.news-dialog[open]');
  if (!dialog) return Promise.resolve();
  return new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
}

/** El cartel arriba de todo. null lo esconde. */
function showUpdateBanner(update) {
  const box = $('update-banner');
  if (!update) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const how = isMobile
    ? canSelfUpdate()
      ? 'Se baja sola y Android te pide confirmar la instalación, sin perder el emparejamiento.'
      : 'Se descarga el APK: abrilo para instalarlo encima, sin perder el emparejamiento.'
    : canSelfUpdate()
      ? 'Se baja y se instala sola: la app se cierra un momento y vuelve a abrir.'
      : 'Se descarga el instalador: al abrirlo, cierra la app, la actualiza y la vuelve a abrir.';
  const later = button('Más tarde', () => {
    try {
      localStorage.setItem(SKIPPED_UPDATE_KEY, update.version);
    } catch {
      // Sin dónde guardar: vuelve a avisar la próxima vez.
    }
    showUpdateBanner(null);
  });
  const { titles, more } = update.notes;
  const status = h('p', { class: 'update-status', role: 'status' });
  box.replaceChildren(
    h(
      'div',
      { class: 'update-text' },
      h('p', {}, h('strong', { text: `Hay una versión nueva: ${update.version}. ` }), how),
      titles.length ? h('ul', {}, titles.map((title) => h('li', { text: title })), more ? h('li', { class: 'muted', text: `Y ${changeCount(more)} más` }) : null) : null,
      status,
    ),
    h('div', { class: 'row' }, updateButton(update, status), later),
  );
  box.hidden = false;
}

// --- Novedades ---
// changelog.json viaja dentro de la app con los cambios de cada versión, para verlos sin internet. Al abrir una versión nueva,
// un diálogo cuenta qué cambió. En la app solo se ven las novedades de la versión instalada; el historial está en GitHub.

function releasesLink(label = 'Ver versiones anteriores en GitHub') {
  return h('a', {
    href: RELEASES_PAGE,
    class: 'link',
    text: label,
    on: {
      click: (event) => {
        event.preventDefault();
        openInBrowser(RELEASES_PAGE);
      },
    },
  });
}

/** Los cambios de una versión como lista, para el diálogo y para Ajustes. */
function newsList(entry) {
  return h(
    'ul',
    { class: 'news-changes' },
    entry.changes.map((change) => h('li', {}, h('strong', { text: change.title }), ...(change.body ? change.body.split(/\n\n+/).map((text) => h('p', { class: 'muted', text })) : []))),
  );
}

function showNewsDialog(versions, current) {
  const dialog = openDialog({ title: newsTitle(versions) });
  dialog.dialog.classList.add('news-dialog');
  dialog.setBody(
    versions.map((entry) => {
      const date = changelogDate(entry.date);
      return h('section', {}, versions.length > 1 ? h('h3', { text: `Versión ${entry.version}${date ? ` · ${date}` : ''}` }) : date ? h('p', { class: 'muted', text: date }) : null, newsList(entry));
    }),
  );
  const done = button('Listo', () => dialog.close(), 'primary');
  dialog.setActions(releasesLink(), done);
  // Se da por vista al cerrarlo de cualquier forma: con "Listo" o con Escape.
  dialog.closed.then(() => {
    try {
      localStorage.setItem(NEWS_SEEN_KEY, current);
    } catch {
      // Sin dónde guardar: lo vuelve a mostrar la próxima vez.
    }
  });
  done.focus();
}

/** Al abrir: si es una versión nueva para este equipo, cuenta qué trajo. */
async function showNewsIfNew() {
  const [info, versions] = await Promise.all([loadBuildInfo(), loadChangelog()]);
  if (!info?.version) return;
  let lastSeen;
  try {
    lastSeen = localStorage.getItem(NEWS_SEEN_KEY);
  } catch {
    return; // Sin dónde guardar que se vio, mejor no mostrarlo en cada arranque.
  }
  // Solo la versión instalada, aunque se haya salteado alguna: las anteriores están en GitHub.
  const news = newsToShow(versions, info.version, lastSeen).filter((entry) => entry.version === info.version);
  if (news.length) {
    showNewsDialog(news, info.version);
  } else if (!lastSeen || isNewerVersion(info.version, lastSeen)) {
    try {
      localStorage.setItem(NEWS_SEEN_KEY, info.version);
    } catch {
      // Nada que hacer.
    }
  }
}
