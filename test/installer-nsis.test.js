import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

// Vigilancia de build/installer.nsh y de la configuración del instalador. No ejecuta nada: lee el texto y comprueba lo que NO puede
// romperse (el orden ventana -> freno, que actualizar nunca muestre ni borre nada, que nunca se toque la app anterior).

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const nsh = read('build/installer.nsh');
const pkg = JSON.parse(read('package.json'));

/** El cuerpo de un macro: de "!macro nombre" hasta su "!macroend". */
function macro(name) {
  const start = nsh.indexOf(`!macro ${name}`);
  assert.ok(start >= 0, `falta !macro ${name}`);
  return nsh.slice(start, nsh.indexOf('!macroend', start));
}

/** Sin los comentarios de línea (empiezan con ;): lo que se ejecuta de verdad. */
const code = (text) => text.split('\n').filter((line) => !line.trim().startsWith(';')).join('\n');

describe('configuración del instalador', () => {
  const nsis = pkg.build.nsis;

  it('de un clic, por usuario, sin elegir carpeta y abriendo la app al terminar', () => {
    assert.equal(nsis.oneClick, true);
    assert.equal(nsis.perMachine, false);
    assert.equal(nsis.runAfterFinish, true);
    assert.equal(nsis.allowToChangeInstallationDirectory, undefined);
    assert.equal(nsis.createDesktopShortcut, true);
    assert.equal(nsis.createStartMenuShortcut, true);
    assert.equal(nsis.include, 'build/installer.nsh');
  });

  it('el archivo sigue llamándose LP-Cine-Vault-2-Setup.exe y los datos no se borran solos al desinstalar', () => {
    assert.equal(nsis.artifactName, 'LP-Cine-Vault-2-Setup.${ext}');
    assert.equal(nsis.deleteAppDataOnUninstall, false);
    assert.equal(pkg.build.appId, 'ar.lp.cinevault2');
    assert.equal(pkg.build.productName, 'LP Cine Vault 2.0');
  });

  it('el motor y las pantallas viajan en la app, y el motor desempaquetado', () => {
    assert.ok(pkg.build.files.includes('electron/**'));
    assert.ok(pkg.build.files.includes('ui/**'));
    assert.ok(pkg.build.files.includes('backend/**'));
    assert.ok(pkg.build.asarUnpack.includes('backend/**'));
  });

  it('el archivo .nsh va con BOM, para que sus acentos se lean bien', () => {
    const raw = readFileSync(new URL('../build/installer.nsh', import.meta.url));
    assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  });
});

describe('desinstalar: la ventana va antes de frenar o borrar nada', () => {
  const unInit = code(macro('customUnInit'));
  const ask = code(macro('lpAskUninstall'));

  it('customUnInit pregunta primero y recién después frena el servicio', () => {
    const askAt = unInit.indexOf('lpAskUninstall');
    const stopAt = unInit.indexOf('lpStopService');
    assert.ok(askAt >= 0 && stopAt >= 0);
    assert.ok(askAt < stopAt, 'la ventana tiene que ir antes del freno');
    assert.doesNotMatch(unInit, /taskkill|service\.stop/, 'nada de frenar directamente en customUnInit');
  });

  it('la ventana es la propia app con --uninstall y espera a que termine (ExecWait)', () => {
    assert.match(ask, /ExecWait '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --uninstall' \$R2/);
  });

  it('no aparece con /S ni al actualizar: las dos guardas van antes del ExecWait', () => {
    const exec = ask.indexOf('ExecWait');
    const silent = ask.indexOf('"/S"');
    const updated = ask.indexOf('${isUpdated}');
    assert.ok(silent >= 0 && silent < exec, 'la guarda de /S va antes');
    assert.ok(updated >= 0 && updated < exec, 'la guarda de isUpdated va antes');
    // Con /S (sin error al buscarlo) salta directo al final; con isUpdated también.
    assert.match(ask, /\$\{GetOptions\} \$R0 "\/S" \$R1\n\s*IfErrors 0 lpAskDone/);
    assert.match(ask, /\$\{If\} \$\{isUpdated\}\n\s*Goto lpAskDone/);
  });

  it('cancelar (código distinto de 0) sale con Quit sin haber tocado nada', () => {
    assert.match(ask, /StrCmp \$R2 0 lpAskDone\n\s*SetErrorLevel 1\n\s*Quit/);
    assert.doesNotMatch(ask, /taskkill|RMDir|Delete|service\.stop|FileOpen/, 'la rama de la ventana no frena ni borra');
  });

  it('si la ventana no se puede abrir, no se traba la desinstalación', () => {
    assert.match(ask, /ExecWait[^\n]*\n\s*IfErrors lpAskDone/);
  });

  it('el chequeo de "la app está abierta" no la cierra antes de la ventana (solo en silencioso)', () => {
    const check = macro('customCheckAppRunning');
    const uninstaller = check.slice(check.indexOf('!ifdef BUILD_UNINSTALLER'), check.indexOf('!else'));
    assert.match(uninstaller, /\$\{If\} \$\{Silent\}/);
    assert.match(uninstaller, /_CHECK_APP_RUNNING/);
    // Fuera del desinstalador (el instalador), sigue como siempre.
    assert.match(check.slice(check.indexOf('!else')), /_CHECK_APP_RUNNING/);
  });

  it('quita el inicio con Windows, salvo al actualizar', () => {
    const body = code(macro('customUnInstall'));
    assert.match(body, /\$\{ifNot\} \$\{isUpdated\}/);
    assert.match(body, /DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "\$\{PRODUCT_NAME\}"/);
    assert.doesNotMatch(body, /RMDir|Delete "/, 'los datos no se borran desde acá');
  });
});

describe('la app anterior y los datos', () => {
  it('el cierre forzado es solo de "LP Cine Vault 2.0.exe": nunca "LP Media Center"', () => {
    const kills = nsh.match(/taskkill[^\n]*/g) ?? [];
    assert.ok(kills.length >= 1);
    for (const kill of kills) {
      assert.match(kill, /\/IM "LP Cine Vault 2.0\.exe"/);
      assert.doesNotMatch(kill, /Media Center/i);
    }
    assert.doesNotMatch(code(nsh), /LP Media Center|\.lp-media-center|\.cine-vault|F:\\|D:\\/i);
  });

  it('el freno pide parar al servicio y espera su lock antes de cerrar la app', () => {
    const stop = macro('lpStopService');
    assert.ok(stop.indexOf('service.stop') < stop.indexOf('taskkill'));
    assert.match(stop, /IntCmp \$1 50/);
  });

  it('el instalador y el desinstalador interactivo nunca borran los datos del usuario (.lp-cine-vault-2)', () => {
    assert.doesNotMatch(code(nsh), /RMDir|Delete\s/);
    assert.ok(!code(nsh).includes('delete-app-data'));
  });
});

describe('instalar encima de una versión más nueva', () => {
  const init = code(macro('customInit'));

  it('compara con la versión instalada antes de frenar nada', () => {
    assert.match(init, /ReadRegStr \$R8 SHELL_CONTEXT "\$\{UNINSTALL_REGISTRY_KEY\}" "DisplayVersion"/);
    assert.match(init, /\$\{VersionCompare\} "\$R8" "\$\{VERSION\}" \$R9/);
    assert.ok(init.indexOf('VersionCompare') < init.indexOf('lpStopService'));
  });

  it('con /S sale sin instalar; sin /S pregunta y por defecto dice que no', () => {
    assert.match(init, /IfSilent lpDowngradeQuit lpDowngradeAsk/);
    assert.match(init, /MessageBox MB_YESNO\|MB_ICONEXCLAMATION\|MB_DEFBUTTON2/);
    assert.match(init, /lpDowngradeQuit:\n\s*SetErrorLevel 1\n\s*Quit/);
  });

  it('sin versión instalada (instalación nueva) no pregunta nada', () => {
    assert.match(init, /StrCmp \$R8 "" lpNoPrevious/);
    assert.match(init, /StrCmp \$R9 1 0 lpNoPrevious/);
  });
});

describe('Windows se entera por el workflow', () => {
  const workflow = read('.github/workflows/version.yml');

  it('sigue publicando el instalador, el APK y version.json', () => {
    assert.match(workflow, /npx electron-builder --win nsis/);
    assert.match(workflow, /LP-Cine-Vault-2-Setup\.exe/);
    assert.match(workflow, /LP-Cine-Vault-2\.apk/);
    assert.match(workflow, /version\.json/);
    // La versión del instalador sale de la corrida: es la que compara con la ya instalada.
    assert.match(workflow, /npm version \$env:LP_VERSION/);
  });
});

describe('el cableado de la app con el instalador', () => {
  const main = read('electron/main.cjs');
  const require = createRequire(import.meta.url);

  it('el botón de Ajustes abre el desinstalador por una ruta fija, al lado del .exe', () => {
    assert.match(main, /'Uninstall LP Cine Vault 2.0\.exe'/);
    assert.match(main, /path\.dirname\(process\.execPath\)/);
    const handler = main.slice(main.indexOf("ipcMain.handle('lp:uninstall'"), main.indexOf('if (mode ===', main.indexOf("ipcMain.handle('lp:uninstall'")));
    assert.match(handler, /senderFrame/);
    assert.match(handler, /spawn\(file, \[\]/, 'sin argumentos que vengan de la interfaz');
    assert.doesNotMatch(handler, /payload|args\b/);
  });

  it('actualizar nunca abre el asistente (--updated) ni se corre el desinstalador viejo con ventana', () => {
    const { needsSetup } = require('../electron/launch.cjs');
    assert.equal(needsSetup({ packaged: true, argv: ['--updated'], dataDir: 'C:\\no-existe' }), false);
  });

  it('el asistente baja la versión nueva SIN --updated (para que al reabrir siga pendiente); la actualización normal, con él', () => {
    const { INSTALLER_ARGS } = require('../electron/updater.cjs');
    assert.deepEqual(INSTALLER_ARGS, ['--updated', '/S', '--force-run']);
    const setup = read('electron/setup.cjs');
    assert.match(setup, /installerArgs: \['\/S', '--force-run'\]/);
    assert.match(main, /return runInstallUpdate\(event\.sender\);/);
  });

  it('la bandeja muestra la versión y busca actualizaciones', () => {
    assert.match(main, /Versión \$\{version\}/);
    assert.match(main, /label: 'Buscar actualizaciones'/);
  });
});
