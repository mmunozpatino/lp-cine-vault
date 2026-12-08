// Herramientas de Ajustes avanzados: Biblioteca, Jellyfin y Programas y funciones. Cada una abre un diálogo.

async function openLibraryDialog() {
  const dialog = openDialog({ title: 'Biblioteca', kicker: 'Lo que ya llegó', wide: true });
  const search = h('input', { type: 'search', placeholder: 'Buscar por título', 'aria-label': 'Buscar por título', autocomplete: 'off' });
  const list = h('ul', { class: 'plain-list' });
  const empty = h('p', { class: 'muted' });
  let items = [];
  const draw = () => {
    const query = search.value.trim().toLowerCase();
    const shown = items.filter((entry) => !query || String(entry.title ?? '').toLowerCase().includes(query)).slice(0, 200);
    syncList(list, shown, (entry) => entry.key ?? entry.title, () => h('li', { class: 'row-item' }), (li, entry) => {
      const kind = entry.kind === 'tv' ? 'Serie' : 'Película';
      setText(li, `${entry.title}${entry.year ? ` (${entry.year})` : ''} · ${kind}`);
    });
    setText(empty, shown.length ? '' : 'No hay nada para mostrar.');
  };
  search.addEventListener('input', draw);
  dialog.setBody(search, empty, list);
  dialog.setActions(button('Cerrar', () => dialog.close()));
  try {
    const data = await apiOk('/api/library');
    items = Array.isArray(data.items) ? data.items : [];
    draw();
  } catch (error) {
    setText(empty, error.message || 'No se pudo leer la biblioteca.');
  }
}

async function openJellyfinDialog() {
  const dialog = openDialog({ title: 'Jellyfin', kicker: 'Acceso y dispositivos', wide: true });
  const body = h('div', { class: 'stack' });
  dialog.setBody(body);
  dialog.setActions(button('Cerrar', () => dialog.close()));
  let data;
  try {
    data = await apiOk('/api/jellyfin');
  } catch (error) {
    body.append(h('p', { class: 'bad-text', text: error.message || 'No se pudo consultar Jellyfin.' }));
    return;
  }
  if (!data.configured) {
    body.append(h('p', { class: 'muted', text: 'Falta una clave de API de Jellyfin. Creala en el panel de Jellyfin (Claves de API) y guardala en la carpeta de datos de la app como jellyfin.key.' }));
    return;
  }
  if (data.error) body.append(h('p', { class: 'bad-text', text: data.error }));
  const code = field('Código de 6 números que muestra la tele', 'text', '');
  code.input.inputMode = 'numeric';
  code.input.maxLength = 8;
  const userSelect = h('select', { 'aria-label': 'Usuario de Jellyfin' }, (data.users ?? []).map((user) => h('option', { value: user.id, text: user.name })));
  const authorize = button('Autorizar', () =>
    askAdmin({
      kicker: 'Jellyfin',
      title: 'Autorizar el código',
      intro: 'Con la contraseña de administrador se autoriza el código para ese usuario.',
      confirmLabel: 'Autorizar',
      send: (password) => apiJson('/api/jellyfin/quick-connect', { method: 'POST', body: { password, code: code.input.value, userId: userSelect.value } }),
    }),
  );
  if (data.quickConnect) body.append(h('h3', { text: 'Acceso rápido' }), code.node, h('label', { class: 'field' }, h('span', { text: 'Usuario' }), userSelect), authorize);
  else body.append(h('p', { class: 'muted', text: 'El acceso rápido está apagado en Jellyfin.' }));
  const playing = data.playing ?? [];
  body.append(h('h3', { text: 'Mirando ahora' }));
  if (!playing.length) body.append(h('p', { class: 'muted', text: 'Nadie está mirando.' }));
  const nowList = h('ul', { class: 'plain-list' });
  for (const item of playing) nowList.append(h('li', { text: [item.user, item.title].filter(Boolean).join(' · ') }));
  body.append(nowList, h('h3', { text: 'Dispositivos' }));
  const devices = h('ul', { class: 'plain-list' });
  for (const device of (data.devices ?? []).slice(0, 30)) {
    devices.append(h('li', { class: 'row-item', text: [device.name, device.app, device.user].filter(Boolean).join(' · ') }));
  }
  body.append(devices);
}

function openFeaturesDialog() {
  const dialog = openDialog({ title: 'Programas y funciones', kicker: 'Ajustes avanzados', wide: true });
  const picker = featurePicker(currentFeatures());
  const error = h('p', { class: 'form-error', role: 'alert' });
  const save = button('Guardar', async () => {
    await runForm(save, error, async () => {
      await apiOk('/api/setup/features', { method: 'POST', body: picker.choice });
      dialog.close();
      await refresh({ force: true });
    }, 'Guardando…');
  }, 'primary');
  dialog.setBody(h('p', { class: 'muted', text: 'Lo que no marques no aparece, ni en la PC ni en los celulares, y la app no lo consulta.' }), picker.node, error);
  dialog.setActions(button('Cancelar', () => dialog.close()), save);
}
