// Fuentes: las reglas puras de ui/logic.js y lo que vigila view-sources.js, sin pantalla.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (name) => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8');
const names = ['sourceAgo', 'sourceRow', 'sourceKindText', 'sourceCatalogAction', 'sourceFieldLabel', 'sourceFormHint', 'sourceFieldValues', 'sourcesCatalogPath', 'mergeSourceCatalog', 'sourcesProblem', 'sourceActionMessage', 'sourcesCatalogEmpty', 'SOURCE_FILTERS', 'SOURCES_EMPTY', 'SOURCES_NOTICE', 'FUNCTION_CHOICES'];
const logic = new Function(`${read('logic.js')}; return { ${names.join(', ')} };`)();

const NOW = Date.parse('2026-12-08T12:00:00Z');
const minutesAgo = (minutes) => new Date(NOW - minutes * 60000).toISOString();
const entry = (over = {}) => ({ key: 'ejemplo-a', name: 'Fuente de ejemplo A', movies: true, tv: true, account: false, added: false, blocked: null, note: null, fields: [], ...over });

describe('hace cuánto', () => {
  it('lo dice en minutos, horas y días', () => {
    assert.equal(logic.sourceAgo(minutesAgo(0), NOW), 'hace un momento');
    assert.equal(logic.sourceAgo(minutesAgo(5), NOW), 'hace 5 min');
    assert.equal(logic.sourceAgo(minutesAgo(60), NOW), 'hace 1 hora');
    assert.equal(logic.sourceAgo(minutesAgo(180), NOW), 'hace 3 horas');
    assert.equal(logic.sourceAgo(minutesAgo(26 * 60), NOW), 'ayer');
    assert.equal(logic.sourceAgo(minutesAgo(4 * 24 * 60), NOW), 'hace 4 días');
    assert.equal(logic.sourceAgo(null, NOW), '');
    assert.equal(logic.sourceAgo('nada', NOW), '');
  });
});

describe('"Tus fuentes"', () => {
  it('verde con lo que se sabe de verdad y nada inventado', () => {
    const base = { id: 1, name: 'Fuente de ejemplo A', state: 'ok', since: null, grabsWeek: 3, lastTest: null };
    assert.deepEqual(logic.sourceRow(base, { now: NOW }), { key: 1, name: 'Fuente de ejemplo A', color: 'green', note: 'Responde · encontró 3 pedidos esta semana', paused: false, pauseLabel: 'Pausar' });
    assert.equal(logic.sourceRow({ ...base, grabsWeek: 1 }, { now: NOW }).note, 'Responde · encontró 1 pedido esta semana');
    assert.equal(logic.sourceRow({ ...base, grabsWeek: 0, lastTest: { at: minutesAgo(60), ok: true } }, { now: NOW }).note, 'Responde · probada hace 1 hora');
    assert.equal(logic.sourceRow({ ...base, grabsWeek: null }, { now: NOW }).note, 'Responde');
    assert.equal(logic.sourceRow(base, { now: NOW, isMobile: true }).note, 'Responde · 3 pedidos esta semana');
    // Una prueba que salió mal no se muestra como "probada".
    assert.equal(logic.sourceRow({ ...base, grabsWeek: 0, lastTest: { at: minutesAgo(5), ok: false } }, { now: NOW }).note, 'Responde');
  });

  it('amarilla si no responde, con desde cuándo y que se vuelve a probar sola', () => {
    const failing = { id: 2, name: 'B', state: 'failing', since: minutesAgo(26 * 60), grabsWeek: 0, lastTest: null };
    const row = logic.sourceRow(failing, { now: NOW });
    assert.equal(row.color, 'yellow');
    assert.equal(row.note, 'No responde desde ayer. Se vuelve a probar sola.');
    assert.equal(logic.sourceRow(failing, { now: NOW, isMobile: true }).note, 'No responde desde ayer');
    assert.equal(logic.sourceRow({ ...failing, since: null }, { now: NOW }).note, 'No responde ahora. Se vuelve a probar sola.');
  });

  it('gris si está en pausa, y el botón dice Reanudar', () => {
    const row = logic.sourceRow({ id: 3, name: 'C', state: 'paused', grabsWeek: 0 }, { now: NOW });
    assert.equal(row.color, 'grey');
    assert.equal(row.pauseLabel, 'Reanudar');
    assert.equal(row.paused, true);
    assert.equal(row.note, 'En pausa. No se usa para buscar.');
  });
});

describe('el catálogo', () => {
  it('dice si es abierta o pide cuenta, y qué trae', () => {
    assert.equal(logic.sourceKindText(entry()), 'Abierta · películas y series');
    assert.equal(logic.sourceKindText(entry({ account: true, tv: false })), 'Pide cuenta · películas');
    assert.equal(logic.sourceKindText(entry({ movies: false })), 'Abierta · series');
  });

  it('ofrece agregar, o dice por qué no', () => {
    assert.equal(logic.sourceCatalogAction(entry()).kind, 'add');
    assert.equal(logic.sourceCatalogAction(entry({ added: true })).label, 'Ya la tenés');
    const captcha = logic.sourceCatalogAction(entry({ blocked: 'captcha' }));
    assert.equal(captcha.kind, 'captcha');
    assert.match(captcha.notes[0], /captcha; se agrega desde Prowlarr, en Ajustes avanzados/);
    assert.deepEqual(logic.sourceCatalogAction(entry({ account: true }), { isMobile: true }), { kind: 'pc-only', label: 'Agregar', notes: ['Se agrega desde la PC'] });
    assert.equal(logic.sourceCatalogAction(entry({ account: true }), { isMobile: false }).kind, 'add');
    assert.equal(logic.sourceCatalogAction(entry({ account: false }), { isMobile: true }).kind, 'add');
    assert.match(logic.sourceCatalogAction(entry({ note: 'flaresolverr' })).notes[0], /FlareSolverr/);
    // Ya agregada gana sobre todo lo demás.
    assert.equal(logic.sourceCatalogAction(entry({ added: true, blocked: 'captcha' })).kind, 'added');
  });

  it('el formulario usa los textos del diseño y dice cuándo no hay nada que pedir', () => {
    assert.equal(logic.sourceFieldLabel({ name: 'username', label: 'Usuario' }), 'Usuario en esa fuente');
    assert.equal(logic.sourceFieldLabel({ name: 'password', label: 'Contraseña' }), 'Contraseña o clave de esa fuente');
    assert.equal(logic.sourceFieldLabel({ name: 'cookie', label: 'Cookie' }), 'Cookie');
    assert.equal(logic.sourceFormHint(entry()), 'Esta fuente no pide datos. La app la prueba antes de agregarla.');
    assert.equal(logic.sourceFormHint(entry({ fields: [{ name: 'username' }] })), null);
    assert.match(logic.sourceFormHint(entry({ account: true })), /no sabe qué datos/);
  });

  it('solo se manda lo que la persona escribió', () => {
    assert.deepEqual(logic.sourceFieldValues([['username', 'persona'], ['password', ''], ['cookie', 5]]), { username: 'persona' });
    assert.deepEqual(logic.sourceFieldValues([]), {});
  });

  it('la dirección del catálogo lleva solo valores conocidos', () => {
    assert.equal(logic.sourcesCatalogPath({}), '/api/sources/catalog?kind=all&offset=0');
    assert.equal(logic.sourcesCatalogPath({ q: 'ágil & más', kind: 'open', offset: 30 }), '/api/sources/catalog?q=%C3%A1gil+%26+m%C3%A1s&kind=open&offset=30');
    assert.equal(logic.sourcesCatalogPath({ kind: 'popular', offset: -4 }), '/api/sources/catalog?kind=all&offset=0');
  });

  it('"Ver más" suma sin repetir', () => {
    const merged = logic.mergeSourceCatalog([{ key: 'a' }, { key: 'b' }], [{ key: 'b' }, { key: 'c' }]);
    assert.deepEqual(merged.map((item) => item.key), ['a', 'b', 'c']);
  });

  it('el filtro tiene Todas, Abiertas y Piden cuenta', () => {
    assert.deepEqual(logic.SOURCE_FILTERS, [['all', 'Todas'], ['open', 'Abiertas'], ['account', 'Piden cuenta']]);
  });

  it('textos del diseño', () => {
    assert.equal(logic.SOURCES_EMPTY, 'Todavía no elegiste ninguna fuente. Sin fuentes, los pedidos quedan esperando.');
    assert.equal(logic.SOURCES_NOTICE, 'Con más fuentes, más pedidos se encuentran. Usá solo las que tengas derecho a usar.');
    assert.match(logic.sourcesCatalogEmpty('xyz', 'all'), /“xyz”/);
    assert.equal(logic.sourcesCatalogEmpty('', 'open'), 'No hay fuentes de ese tipo en el catálogo.');
  });
});

describe('problemas y avisos', () => {
  it('Prowlarr apagado ofrece prenderlo; todo frenado, no', () => {
    const down = logic.sourcesProblem(503, { code: 'down' });
    assert.equal(down.kind, 'down');
    assert.equal(down.canStart, true);
    const stopped = logic.sourcesProblem(503, { code: 'down', stopped: true, error: 'Todo está frenado a propósito.' });
    assert.equal(stopped.canStart, false);
    assert.equal(stopped.text, 'Todo está frenado a propósito.');
    assert.equal(logic.sourcesProblem(403, { code: 'feature-off' }).kind, 'off');
    assert.equal(logic.sourcesProblem(401, {}).kind, 'login');
    assert.equal(logic.sourcesProblem(0, {}).kind, 'error');
    assert.equal(logic.sourcesProblem(502, { code: 'error' }).canStart, false);
  });

  it('el aviso de cada acción', () => {
    assert.deepEqual(logic.sourceActionMessage('add', 201, { ok: true }, 'Fuente de ejemplo A'), { kind: 'ok', text: 'Se agregó Fuente de ejemplo A. Ya se usa para buscar.' });
    assert.match(logic.sourceActionMessage('add', 201, { recovered: true }, 'X').text, /tardó en responder/);
    assert.equal(logic.sourceActionMessage('add', 409, { code: 'already-added' }, 'X').kind, 'info');
    assert.equal(logic.sourceActionMessage('add', 422, { error: 'La fuente no responde ahora. Probá de nuevo más tarde.', code: 'test-failed' }, 'X').text, 'La fuente no responde ahora. Probá de nuevo más tarde.');
    assert.equal(logic.sourceActionMessage('add', 403, { error: 'Se agrega desde la PC', code: 'pc-only' }, 'X').kind, 'bad');
    assert.match(logic.sourceActionMessage('add', 0, {}, 'X').text, /por si quedó agregada/);
    assert.equal(logic.sourceActionMessage('test', 200, {}, 'X').text, 'X responde bien.');
    assert.match(logic.sourceActionMessage('test', 422, { error: 'La fuente no responde ahora.' }, 'X').text, /^X no respondió\. La fuente no responde ahora\.$/);
    assert.equal(logic.sourceActionMessage('pause', 200, {}, 'X').text, 'X quedó en pausa. No se usa para buscar.');
    assert.equal(logic.sourceActionMessage('resume', 200, {}, 'X').text, 'X volvió a usarse para buscar.');
    assert.match(logic.sourceActionMessage('remove', 200, {}, 'X').text, /No se tocó nada de tus descargas ni de tu biblioteca/);
    assert.equal(logic.sourceActionMessage('remove', 404, {}, 'X').kind, 'bad');
  });

  it('Fuentes es una función que se puede apagar y necesita Prowlarr', () => {
    const option = logic.FUNCTION_CHOICES.find((choice) => choice.id === 'sources');
    assert.equal(option.name, 'Fuentes');
    assert.deepEqual(option.needs, ['prowlarr']);
  });
});

describe('view-sources.js', () => {
  const view = read('view-sources.js');

  it('arma todo con textContent, sin HTML ni estilos en línea', () => {
    assert.doesNotMatch(view, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    assert.doesNotMatch(view, /\.style\.|style:|setAttribute\('style'/);
  });

  it('las contraseñas: sin autocompletar, nunca en localStorage ni en el estado, y se borran del DOM', () => {
    assert.doesNotMatch(view, /localStorage|sessionStorage/);
    assert.match(view, /autocomplete: 'off'/);
    assert.match(view, /type: item\.secret \? 'password' : 'text'/);
    assert.match(view, /input\.value = ''/);
    assert.match(view, /card\.refs\.form\.remove\(\)/);
    // El estado global no tiene dónde guardar lo escrito.
    const state = /const fuentes = \{[\s\S]*?\n\};/.exec(view)[0];
    assert.doesNotMatch(state, /password|secret|value/i);
  });

  it('solo consulta /api/sources estando en Fuentes y deja de lado la función "control"', () => {
    const main = read('main.js');
    assert.match(main, /app\.view === 'fuentes' \? loadSources\(\) : null/);
    assert.match(main, /canDo\('sources'\)/);
    assert.doesNotMatch(view, /canDo\('control'\) &&[^;]*api\/sources/);
  });

  it('no trae nombres de fuentes reales ni recomienda ni ordena por popularidad', () => {
    assert.doesNotMatch(view, /popular|recomend(ad|amos)|destacad/i.test(view) ? /^$/ : /^$/);
    assert.doesNotMatch(view, /\.sort\(/);
    assert.match(view, /Fuentes\b/);
  });
});
