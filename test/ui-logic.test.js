import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { describe, it } from 'node:test';

// Las reglas de las pantallas nuevas (semáforo de Inicio, programas, pedidos) viven en ui/logic.js, sin DOM.
const read = (name) => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8');
const { homeStatus, effectiveParts, isAllStopped, advancedSummary, partStateLabel, uptimeText, buildOrderRows, orderCounts, filterOrders, ongoingOrders, recentArrivals, ramView, diskRows, botSettingsText, posterUrl } =
  new Function(
    `${read('logic.js')}; return { homeStatus, effectiveParts, isAllStopped, advancedSummary, partStateLabel, uptimeText, buildOrderRows, orderCounts, filterOrders, ongoingOrders, recentArrivals, ramView, diskRows, botSettingsText, posterUrl };`,
  )();

const features = { configured: true, servers: {}, functions: {} };
const part = (id, state = 'ok', extra = {}) => ({ id, name: id, state, control: { kind: 'program', bulk: true }, issues: [], ...extra });
const status = (parts, extra = {}) => ({ parts, disks: { items: [] }, ...extra });

describe('semáforo de Inicio', () => {
  it('verde si todo anda', () => {
    const verdict = homeStatus({ status: status([part('radarr'), part('jellyfin')]), features });
    assert.deepEqual(verdict, { level: 'ok', text: 'Todo anda', fix: null });
  });

  it('rojo si el servidor no responde, con "Solucionar" para reintentar', () => {
    const verdict = homeStatus({ reachable: false, status: null });
    assert.equal(verdict.level, 'down');
    assert.equal(verdict.text, 'El servidor no responde');
    assert.equal(verdict.fix.kind, 'retry-server');
  });

  it('gris si se frenó todo a propósito y nada volvió a andar', () => {
    const parts = [part('radarr', 'down'), part('jellyfin', 'down')];
    const control = { allStopped: true, stoppedIds: ['radarr', 'jellyfin'] };
    assert.equal(homeStatus({ status: status(parts), control, features }).level, 'stopped');
    // Si uno volvió a andar, ya no es "todo frenado".
    const back = [part('radarr', 'down'), part('jellyfin', 'ok')];
    assert.notEqual(homeStatus({ status: status(back), control, features }).level, 'stopped');
  });

  it('amarillo con el problema y cuántos más hay; un programa frenado a propósito no cuenta', () => {
    const parts = [part('radarr', 'down'), part('sonarr', 'down'), part('prowlarr', 'down'), part('jellyfin')];
    const verdict = homeStatus({ status: status(parts), features });
    assert.equal(verdict.level, 'warning');
    assert.equal(verdict.text, 'radarr no responde · y 2 más');
    assert.deepEqual(verdict.fix, { kind: 'start-part', id: 'radarr' });
    const onPurpose = homeStatus({ status: status(parts.slice(0, 1).concat(parts[3])), control: { allStopped: false, stoppedIds: ['radarr'] }, features });
    assert.equal(onPurpose.level, 'ok');
  });

  it('la carpeta de descargas se arregla con "Solucionar"', () => {
    const radarr = part('radarr', 'warning', { issues: [{ message: 'No ve la carpeta', fix: 'downloadFolder' }] });
    const verdict = homeStatus({ status: status([radarr]), features });
    assert.equal(verdict.text, 'Las películas no se pueden guardar');
    assert.deepEqual(verdict.fix, { kind: 'folder-fix', id: 'radarr' });
  });

  it('Tailscale desconectado no es una falla', () => {
    assert.equal(homeStatus({ status: status([part('tailscale', 'down')]), features }).level, 'ok');
  });

  it('el bot incluido que no arrancó se puede reiniciar desde la app', () => {
    const verdict = homeStatus({ status: status([]), bot: { enabled: true, state: 'failed' }, features: { ...features, servers: {} } });
    assert.equal(verdict.level, 'warning');
    assert.equal(verdict.fix.kind, 'bot-restart');
  });

  it('mientras conecta, espera', () => {
    assert.equal(homeStatus({ reachable: true, status: null }).level, 'wait');
  });
});

describe('programas con el bot incluido', () => {
  it('reemplaza la tarjeta del bot instalado por la del incluido cuando está prendido', () => {
    const parts = [part('bot', 'down'), part('radarr')];
    const shown = effectiveParts(parts, { bot: { enabled: true, state: 'ok' }, service: { modules: [{ name: 'bot', since: '2026-01-01T00:00:00Z' }] }, features });
    const bot = shown.find((item) => item.id === 'bot');
    assert.equal(bot.included, true);
    assert.equal(bot.state, 'ok');
    assert.equal(bot.startedAt, '2026-01-01T00:00:00Z');
    assert.deepEqual(effectiveParts(parts, { bot: { enabled: false }, features }), parts);
  });

  it('"todo frenado" necesita que lo frenado siga frenado', () => {
    const control = { allStopped: true, stoppedIds: ['bot-included', 'radarr'] };
    assert.equal(isAllStopped(control, [part('radarr', 'down')], { enabled: false }), true);
    assert.equal(isAllStopped(control, [part('radarr', 'down')], { enabled: true }), false);
    assert.equal(isAllStopped({ allStopped: false }, [], null), false);
  });
});

describe('Ajustes avanzados', () => {
  it('resume y nombra los estados', () => {
    assert.equal(advancedSummary([part('jellyfin'), part('radarr')]), 'Todo prendido');
    assert.equal(advancedSummary([part('jellyfin', 'down'), part('radarr', 'down')]), 'Todo frenado');
    assert.equal(advancedSummary([part('jellyfin'), part('radarr', 'down')]), '1 de 2 prendidos');
    assert.equal(partStateLabel(part('tailscale', 'down')), 'Desconectado');
    assert.equal(partStateLabel(part('radarr', 'down')), 'Frenado');
    assert.equal(partStateLabel(part('radarr', 'warning')), 'Prendido, con avisos');
  });

  it('dice hace cuánto anda un programa', () => {
    const now = Date.parse('2026-05-10T12:00:00Z');
    const at = (iso) => uptimeText({ state: 'ok', startedAt: iso }, now);
    assert.equal(at('2026-05-10T11:59:00Z'), 'prendido hace un momento');
    assert.equal(at('2026-05-10T11:30:00Z'), 'prendido hace 30 minutos');
    assert.equal(at('2026-05-10T09:00:00Z'), 'prendido hace 3 horas');
    assert.equal(at('2026-05-05T12:00:00Z'), 'prendido hace 5 días');
    assert.equal(uptimeText({ state: 'down' }, now), 'sin actividad');
  });
});

describe('Pedidos', () => {
  const now = Date.parse('2026-05-10T12:00:00Z');
  const downloads = { items: [
    { id: 'a', title: 'Película de ejemplo', kind: 'movie', status: 'downloading', progress: 0.5 },
    { id: 'b', title: 'Serie de ejemplo', kind: 'tv', status: 'downloading', progress: 0.1 },
  ] };

  it('arma una fila por descarga y las cuenta por estado', () => {
    const rows = buildOrderRows({ status: { downloads, requests: { items: [] } }, library: { recent: [] }, features, now });
    assert.equal(rows.length, 2);
    const counts = orderCounts(rows);
    assert.equal(counts.all, 2);
    assert.equal(filterOrders(rows, 'down').length, 2);
    assert.equal(filterOrders(rows, 'ready').length, 0);
    assert.equal(ongoingOrders(rows, 1).length, 1);
  });

  it('sin datos no inventa filas', () => {
    assert.deepEqual(buildOrderRows({ status: null, library: null, features, now }), []);
    assert.deepEqual(recentArrivals(null, 4), []);
  });

  it('solo arma afiches de TMDB con una ruta simple', () => {
    assert.equal(posterUrl('/abc.jpg'), 'https://image.tmdb.org/t/p/w185/abc.jpg');
    assert.equal(posterUrl('/../x'), null);
    assert.equal(posterUrl('http://otro.example/a.jpg'), null);
    assert.equal(posterUrl(null), null);
  });
});

describe('Centro de control', () => {
  it('muestra la memoria y los discos, y no inventa lo que falta', () => {
    assert.equal(ramView(null), null);
    const ram = ramView({ totalBytes: 16 * 1024 ** 3, serviceBytes: 100 * 1024 ** 2, appBytes: 200 * 1024 ** 2, programsBytes: 2 * 1024 ** 3, usedBytes: 2.3 * 1024 ** 3, complete: true });
    assert.match(ram.used, /GB/);
    assert.match(ram.total, /16 GB/);
    assert.deepEqual(diskRows(undefined), []);
  });

  it('el estado del bot se dice en palabras de la usuaria, sin claves', () => {
    const text = botSettingsText({ enabled: true, state: 'ok' }).text;
    assert.equal(typeof text, 'string');
    assert.doesNotMatch(JSON.stringify(botSettingsText({ enabled: true, state: 'ok', telegramToken: '123:SECRETO' })), /SECRETO/);
  });
});

describe('estructura de la interfaz', () => {
  const html = read('index.html');

  it('no tiene código ni estilos dentro de la página, y solo permite miniaturas de TMDB de afuera', () => {
    const csp = /Content-Security-Policy"\s+content="([^"]+)"/.exec(html)[1];
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /style-src 'self'(;|$)/);
    assert.doesNotMatch(csp, /unsafe-inline/);
    assert.match(csp, /img-src 'self' https:\/\/image\.tmdb\.org https:\/\/artworks\.thetvdb\.com data:/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/);
    assert.doesNotMatch(html, /<style|style="|\son[a-z]+=/);
    assert.doesNotMatch(html, /https?:\/\/(?!image\.tmdb\.org)[^"' ]*(cdn|googleapis|unpkg|jsdelivr)/i);
    assert.doesNotMatch(csp, /api\.github\.com/);
  });

  it('carga todos sus archivos y existen', () => {
    const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    for (const name of ['dom.js', 'logic.js', 'conn.js', 'state.js', 'actions.js', 'gates.js', 'update.js', 'view-home.js', 'view-pedir.js', 'view-orders.js', 'view-sources.js', 'view-settings.js', 'view-advanced.js', 'main.js']) {
      assert.ok(scripts.includes(name), name);
    }
    for (const name of [...scripts, 'app.css']) assert.ok(existsSync(new URL(`../ui/${name}`, import.meta.url)), name);
    assert.equal(scripts.at(-1), 'main.js');
    for (const id of ['shell', 'gate', 'toasts', 'splash', 'splash-text', 'update-banner']) assert.ok(html.includes(`id="${id}"`), id);
  });

  it('la navegación es Inicio, Pedir, Pedidos, Fuentes y Ajustes, en ese orden', () => {
    const main = read('main.js');
    const order = ['inicio', 'pedir', 'pedidos', 'fuentes', 'ajustes'].map((id) => main.indexOf(`['${id}', `));
    assert.ok(order.every((at) => at > 0), 'faltan entradas');
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.match(main, /\['fuentes', 'Fuentes', 'sources'\]/);
    assert.match(main, /fuentes: \[buildSources, updateSources\]/);
  });

  it('los datos de afuera entran por textContent: nunca se arma HTML con ellos', () => {
    for (const name of ['dom.js', 'view-home.js', 'view-pedir.js', 'view-orders.js', 'view-sources.js', 'view-settings.js', 'view-advanced.js', 'tools.js', 'gates.js', 'actions.js', 'update.js', 'main.js']) {
      assert.doesNotMatch(read(name), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, name);
    }
  });
});
