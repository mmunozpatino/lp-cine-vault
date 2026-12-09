import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';

// Las páginas del asistente son scripts clásicos (sin paso de armado): se cargan como texto las reglas puras de ui/setup/logic.js.
const read = (name) => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8');
const logic = new Function(`${read('setup/logic.js')}; return { ADOPT_STEPS, INSTALL_STEPS, SETUP_NAV, applyStep, failStep, failedProgramText, folderProblems, folderWarnings, freshSteps, isNewerVersion, jellyfinAddress, joinNames, navIndex, newerVersionOffer, passwordMatch, programsToInstall, progressSummary, stepStatusLabel, uninstallSummary, validatePassword, validateUser, versionLabel, welcomeNotice, whatToDo };`)();
const { ADOPT_STEPS, INSTALL_STEPS, SETUP_NAV, applyStep, failStep, failedProgramText, folderProblems, folderWarnings, freshSteps, jellyfinAddress, joinNames, navIndex, newerVersionOffer, passwordMatch, programsToInstall, progressSummary, stepStatusLabel, uninstallSummary, validatePassword, validateUser, versionLabel, welcomeNotice, whatToDo } = logic;
const { lastCheckText } = new Function(`${read('logic.js')}; return { lastCheckText };`)();

describe('el diseño: pasos y textos', () => {
  it('el menú tiene los siete pasos del diseño y la instalación tiene los cinco', () => {
    assert.deepEqual(SETUP_NAV.map((item) => item.label), ['Bienvenida', 'Carpetas', 'Contraseña', 'Telegram', 'Permisos', 'Instalación', 'Listo']);
    assert.deepEqual(INSTALL_STEPS.map((step) => step.id), ['download', 'install', 'connect', 'quality', 'check']);
    assert.deepEqual(INSTALL_STEPS.map((step) => step.label), ['Bajar los programas', 'Instalarlos', 'Conectarlos entre sí', 'Crear los perfiles de calidad', 'Comprobar que todo ande']);
    assert.equal(navIndex('error'), navIndex('progress'));
    assert.equal(navIndex('done'), 6);
  });

  it('las pantallas llevan los títulos y botones del diseño', () => {
    const screens = read('setup/screens.js') + read('setup/main.js');
    for (const text of ['Tu cine en casa, en una sola app', '¿Dónde guardamos todo?', 'Elegí una contraseña', '¿Querés pedir por Telegram?', 'Esto es lo que vamos a hacer', 'Estamos armando todo', '¡Listo! Ya está todo andando', 'Abrir y elegir fuentes', 'Copiar el detalle', 'Reintentar', 'Usar el servidor que ya está', 'Bajar la versión nueva']) {
      assert.ok(screens.includes(text), text);
    }
  });
});

describe('contraseña', () => {
  it('usuario y contraseña con las reglas del contrato', () => {
    assert.equal(validateUser('admin'), null);
    assert.equal(validateUser('ana.perez@casa'), null);
    assert.notEqual(validateUser('a'), null);
    assert.notEqual(validateUser('con espacio'), null);
    assert.equal(validatePassword('12345678'), null);
    assert.notEqual(validatePassword('1234567'), null);
    assert.notEqual(validatePassword('x'.repeat(129)), null);
  });

  it('dice si las dos casillas coinciden', () => {
    assert.deepEqual(passwordMatch('', ''), { ok: false, text: '' });
    assert.deepEqual(passwordMatch('abc123', 'abc123'), { ok: true, text: 'Las dos coinciden' });
    assert.equal(passwordMatch('abc123', 'abc12').ok, false);
  });
});

describe('carpetas', () => {
  it('pone cada problema del motor en su casilla', () => {
    const result = folderProblems([
      { role: 'movies', text: 'No existe.' },
      { role: 'movies', text: 'Y no se puede escribir.' },
      { role: 'downloads', text: 'Está dentro de Películas.' },
      { role: 'otra', text: 'Algo general.' },
    ]);
    assert.deepEqual(result, { movies: 'No existe. Y no se puede escribir.', series: '', downloads: 'Está dentro de Películas.', general: 'Algo general.' });
    assert.deepEqual(folderProblems(undefined), { movies: '', series: '', downloads: '', general: '' });
  });
});

describe('avisos de carpetas', () => {
  it('una carpeta que se va a crear o con poco espacio no impide seguir', () => {
    const problems = [
      { role: 'movies', level: 'info', text: 'Todavía no existe: se crea al instalar.' },
      { role: 'downloads', level: 'warn', text: 'Queda poco espacio.' },
    ];
    assert.deepEqual(folderProblems(problems), { movies: '', series: '', downloads: '', general: '' });
    assert.deepEqual(folderWarnings(problems), ['Descargas: Queda poco espacio.']);
    assert.equal(folderProblems([{ role: 'series', level: 'error', text: 'No se puede escribir.' }]).series, 'No se puede escribir.');
  });
});

describe('bienvenida', () => {
  it('cuenta qué encontró el motor', () => {
    const programs = [{ name: 'Jellyfin', installed: true }, { name: 'Radarr', installed: false }];
    assert.equal(welcomeNotice({ mode: 'new', programs, blockers: [] }).kind, 'new');
    assert.equal(welcomeNotice({ mode: 'partial', programs, blockers: [] }).kind, 'partial');
    assert.deepEqual(welcomeNotice({ mode: 'partial', programs, blockers: [] }).found, ['Jellyfin']);
    assert.equal(welcomeNotice({ mode: 'existing', programs, blockers: [] }).kind, 'existing');
    assert.equal(welcomeNotice({ mode: 'existing', programs, blockers: ['Sin espacio'] }).kind, 'blockers');
    assert.equal(welcomeNotice({ mode: 'new', resume: true, blockers: [] }).resume, true);
    assert.equal(welcomeNotice(null).kind, 'new');
    assert.equal(welcomeNotice(null).appControl, false);
    assert.equal(welcomeNotice({ mode: 'new', appControl: true }).appControl, true);
    assert.equal(welcomeNotice({ mode: 'existing', appControl: true }).appControl, false);
  });

  it('las licencias son de los programas que faltan; sin lista del motor, los de siempre', () => {
    assert.deepEqual(programsToInstall({ programs: [{ name: 'Jellyfin', installed: true }, { name: 'Radarr', installed: false }] }), ['Radarr']);
    assert.deepEqual(programsToInstall({ programs: [{ name: 'Jellyfin', installed: true }] }), []);
    assert.deepEqual(programsToInstall(null), ['Jellyfin', 'Radarr', 'Sonarr', 'Prowlarr', 'qBittorrent', 'Bazarr']);
    assert.equal(joinNames(['A', 'B', 'C']), 'A, B y C');
    assert.equal(joinNames(['A']), 'A');
  });

  it('la dirección de Jellyfin solo se muestra si es http o https', () => {
    assert.equal(jellyfinAddress({ jellyfinUrl: 'http://192.168.0.20:8096' }), 'http://192.168.0.20:8096');
    assert.equal(jellyfinAddress({ jellyfinUrl: 'javascript:alert(1)' }), '');
    assert.equal(jellyfinAddress({}), '');
  });
});

describe('versión', () => {
  it('ofrece la nueva solo si hay versión instalada, hay internet y es más nueva', () => {
    assert.deepEqual(newerVersionOffer({ version: '0.1.5' }, { ok: true, tag: 'v0.1.9' }), { version: '0.1.9' });
    assert.equal(newerVersionOffer({ version: '0.1.9' }, { ok: true, tag: 'v0.1.9' }), null);
    assert.equal(newerVersionOffer({ version: '0.1.10' }, { ok: true, tag: 'v0.1.9' }), null);
    assert.equal(newerVersionOffer({ version: null }, { ok: true, tag: 'v0.1.9' }), null, 'de desarrollo no busca');
    assert.equal(newerVersionOffer({ version: '0.1.5' }, { ok: false, message: 'sin internet' }), null);
    assert.equal(newerVersionOffer({ version: '0.1.5' }, { ok: true, tag: null }), null, 'sin releases');
    assert.equal(newerVersionOffer({ version: '0.1.5' }, undefined), null);
  });

  it('el asistente dice su versión, o que es de desarrollo', () => {
    assert.equal(versionLabel({ version: '0.1.5' }), 'Versión 0.1.5');
    assert.equal(versionLabel({ version: null }), 'Versión de desarrollo');
    assert.equal(versionLabel(null), 'Versión de desarrollo');
  });

  it('Ajustes dice cuándo se buscó por última vez', () => {
    const now = Date.parse('2026-01-10T12:00:00Z');
    assert.equal(lastCheckText(null, now), 'Todavía no se buscó en esta sesión.');
    assert.equal(lastCheckText(now - 20_000, now), 'Última comprobación: hace un momento.');
    assert.equal(lastCheckText(now - 60_000, now), 'Última comprobación: hace 1 minuto.');
    assert.equal(lastCheckText(now - 5 * 60_000, now), 'Última comprobación: hace 5 minutos.');
    assert.equal(lastCheckText(now - 3 * 3600_000, now), 'Última comprobación: hace 3 horas.');
    assert.equal(lastCheckText(now - 50 * 3600_000, now), 'Última comprobación: hace 2 días.');
  });
});

describe('la instalación', () => {
  it('suma pasos: Paso 3 de 5 con el tercero en curso', () => {
    let steps = freshSteps(INSTALL_STEPS);
    steps = applyStep(steps, { id: 'download', status: 'done' }, INSTALL_STEPS);
    steps = applyStep(steps, { id: 'install', status: 'done' }, INSTALL_STEPS);
    steps = applyStep(steps, { id: 'connect', status: 'running', percent: 50, text: 'Conectando' }, INSTALL_STEPS);
    const summary = progressSummary(steps, INSTALL_STEPS);
    assert.equal(summary.stepNumber, 3);
    assert.equal(summary.total, 5);
    assert.equal(summary.percent, 50);
    assert.equal(steps.connect.text, 'Conectando');
    assert.equal(progressSummary(freshSteps(INSTALL_STEPS), INSTALL_STEPS).percent, 0);
    for (const step of INSTALL_STEPS) steps = applyStep(steps, { id: step.id, status: 'done' }, INSTALL_STEPS);
    assert.equal(progressSummary(steps, INSTALL_STEPS).percent, 100);
  });

  it('con el servidor que ya está hay un solo paso y cualquier aviso cuenta sobre él', () => {
    let steps = freshSteps(ADOPT_STEPS);
    steps = applyStep(steps, { id: 'check', status: 'running', percent: null, text: 'Revisando' }, ADOPT_STEPS);
    assert.equal(steps.adopt.status, 'running');
    steps = applyStep(steps, { id: 'check', status: 'done' }, ADOPT_STEPS);
    assert.equal(steps.adopt.status, 'running', 'sigue en curso hasta el resultado');
  });

  it('un paso que falla "se cortó" (bajada) o "falló"; sin paso, marca el que estaba en curso', () => {
    assert.equal(stepStatusLabel('download', 'failed'), 'Se cortó');
    assert.equal(stepStatusLabel('install', 'failed'), 'Falló');
    assert.deepEqual(['done', 'running', 'todo'].map((status) => stepStatusLabel('x', status)), ['Listo', 'En curso', 'Falta']);
    let steps = freshSteps(INSTALL_STEPS);
    steps = applyStep(steps, { id: 'download', status: 'done' }, INSTALL_STEPS);
    steps = applyStep(steps, { id: 'install', status: 'running' }, INSTALL_STEPS);
    assert.equal(failStep(steps, null, INSTALL_STEPS).install.status, 'failed');
    assert.equal(failStep(steps, 'quality', INSTALL_STEPS).quality.status, 'failed');
  });

  it('"Qué hacer" según el código del error', () => {
    assert.match(whatToDo({ code: 'download-failed' }), /internet/);
    assert.match(whatToDo({ code: 'admin-denied' }), /permiso/);
    assert.match(whatToDo({ code: 'no-space' }), /espacio/);
    assert.match(whatToDo({ code: 'algo-raro' }), /Reintentar/);
    assert.match(whatToDo({ code: 'install-failed', step: 'install' }, { appControl: true }), /Control inteligente/);
    assert.doesNotMatch(whatToDo({ code: 'install-failed', step: 'install' }), /Control inteligente/);
    assert.match(whatToDo({ code: 'admin-denied', step: 'install' }, { appControl: true }), /permiso/);
    for (const code of ['download-failed', 'admin-denied', 'no-space', 'x']) assert.match(whatToDo({ code }), /no se pierde/);
  });
});

describe('desinstalar', () => {
  const programs = [{ id: 'jellyfin', name: 'Jellyfin' }, { id: 'radarr', name: 'Radarr' }];

  it('la confirmación dice qué se hace', () => {
    assert.match(uninstallSummary({ choice: 'app', programs, wipeSettings: false })[0], /sigue andando/);
    const all = uninstallSummary({ choice: 'all', programs, wipeSettings: true });
    assert.match(all[0], /Jellyfin y Radarr/);
    assert.match(all[1], /configuración/);
    assert.equal(uninstallSummary({ choice: 'all', programs, wipeSettings: false }).length, 1);
    // Borrar la configuración sin quitar programas no existe: "solo la app" nunca la borra.
    assert.equal(uninstallSummary({ choice: 'app', programs, wipeSettings: true }).length, 1);
  });

  it('un programa que no se pudo quitar sale con su nombre', () => {
    assert.equal(failedProgramText({ id: 'radarr', text: 'Está en uso.' }, programs), 'Radarr: Está en uso.');
    assert.match(failedProgramText({ id: 'x' }, programs), /Aplicaciones de Windows/);
  });
});

describe('seguridad de las páginas', () => {
  const pages = ['setup/index.html', 'setup/uninstall.html'];
  const scripts = readdirSync(new URL('../ui/setup/', import.meta.url)).filter((name) => name.endsWith('.js'));

  it('nunca arman HTML con texto: sin innerHTML ni sus parientes', () => {
    for (const name of scripts) assert.doesNotMatch(read(`setup/${name}`), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/, name);
  });

  it('misma CSP estricta que la app y nada de código ni estilos dentro de la página', () => {
    for (const page of pages) {
      const html = read(page);
      assert.match(html, /script-src 'self'; style-src 'self'/, page);
      assert.match(html, /default-src 'none'/, page);
      assert.doesNotMatch(html, /unsafe-inline|unsafe-eval/, page);
      assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/i, page);
      assert.doesNotMatch(html, /<style|\sstyle=|\son\w+=/i, page);
      for (const [, src] of html.matchAll(/<script[^>]*src="([^"]+)"/g)) assert.ok(!/^[a-z]+:|^\//.test(src), `${page} carga ${src}`);
    }
  });

  it('los scripts de cada página no repiten un nombre global (si no, se rompe todo el script)', () => {
    const globals = (file) => [...read(`setup/${file}`).matchAll(/^(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((match) => match[1]);
    for (const page of pages) {
      const loaded = [...read(page).matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
      const seen = new Map();
      for (const file of loaded) {
        for (const name of globals(file)) {
          assert.ok(!seen.has(name), `${name} está en ${seen.get(name)} y en ${file}`);
          seen.set(name, file);
        }
      }
    }
  });

  it('la página del asistente no usa nada de la red', () => {
    for (const name of scripts) assert.doesNotMatch(read(`setup/${name}`), /\bfetch\(|XMLHttpRequest|WebSocket/, name);
  });
});

describe('Ajustes: control de versión y desinstalar', () => {
  const settings = read('view-settings.js');

  it('muestra versión, buscar, última comprobación, actualizar ahora, novedades y las versiones anteriores', () => {
    for (const text of ['Buscar actualizaciones', 'lastCheckText(app.lastUpdateCheck)', 'updateButton(update, status)', 'newsList(entry)', 'releasesLink()', 'Versión ${info.version}']) {
      assert.ok(settings.includes(text), text);
    }
  });

  it('"Desinstalar LP Cine Vault 2.0" solo aparece en la app de Windows y la acción la hace la parte nativa', () => {
    assert.match(settings, /typeof window\.lpDesktop\?\.uninstall === 'function'/);
    assert.ok(settings.includes("'Desinstalar LP Cine Vault 2.0'"));
    assert.match(settings, /window\.lpDesktop\.uninstall\(\)/);
    // La interfaz no manda ruta ni argumentos.
    assert.doesNotMatch(settings, /uninstall\([^)]/);
    const preload = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
    assert.match(preload, /invoke\('lp:uninstall'\)/);
    assert.match(preload, /onCheckUpdates/);
  });

  it('el menú de la bandeja le pide a la interfaz que busque, y ella abre Ajustes', () => {
    assert.match(read('main.js'), /lpDesktop\?\.onCheckUpdates\?\.\(/);
    assert.match(read('main.js'), /settingsNodes\?\.version\?\.runCheck/);
  });
});
