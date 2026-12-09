import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';

// La interfaz no tiene paso de armado: sus archivos son scripts clásicos. Acá se cargan como texto las partes que no tocan el DOM.
const read = (name) => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8');
const { changeCount, changelogDate, changelogVersions, deviceKind, episodesLabel, folderFixIntro, formatBytes, formatTimeLeft, isNewerVersion, isUpdateRunning, jellyfinItemUrl, languageList, languageName, libraryFacts, matchesLibrarySearch, newsTitle, newsToShow, releaseDownloadUrl, releaseTitles, shortVersion, splitPartIssues, subtitlesText, updateButtonLabel, updateNote, updateQuestion, updateTone } = new Function(`${read('logic.js')}; return { changeCount, changelogDate, changelogVersions, deviceKind, episodesLabel, folderFixIntro, formatBytes, formatTimeLeft, isNewerVersion, isUpdateRunning, jellyfinItemUrl, languageList, languageName, libraryFacts, matchesLibrarySearch, newsTitle, newsToShow, releaseDownloadUrl, releaseTitles, shortVersion, splitPartIssues, subtitlesText, updateButtonLabel, updateNote, updateQuestion, updateTone };`)();

const { findFirst, hmacHex, isAllowedPcHost, isPrivateLan, isTailscaleHost, normalizeCode, normalizeHost, pairLink, parsePairLink, randomHex, subnetHosts, subnetOf, xorHex } = new Function(`${read('protocol.js')}; return { findFirst, hmacHex, isAllowedPcHost, isPrivateLan, isTailscaleHost, normalizeCode, normalizeHost, pairLink, parsePairLink, randomHex, subnetHosts, subnetOf, xorHex };`)();
const { qrMatrix, qrSvgPath } = new Function(`${read('qr.js')}; return { qrMatrix, qrSvgPath };`)();

const require = createRequire(import.meta.url);

const { isReleaseUrl, isSeerrUrl, isServiceUrl } = require('../electron/seerr-url.cjs');
// The usual ports, so these tests do not depend on the config of the PC that runs them.
const { DEFAULT_PORTS } = require('../backend/ports.cjs');
const { supervisorScriptPath } = require('../electron/backend.cjs');
const { releaseNotes } = await import('../scripts/changelog.mjs');

describe('Solucionar la carpeta de descargas', () => {
  it('separa el aviso con botón de los demás', () => {
    const issues = [{ message: 'Sin espacio' }, { message: 'Radarr no puede ver la carpeta de descargas', fix: 'downloadFolder' }];
    assert.deepEqual(splitPartIssues(issues), { plain: ['Sin espacio'], folderFix: issues[1] });
    assert.deepEqual(splitPartIssues(undefined), { plain: [], folderFix: null });
  });

  it('dice antes qué va a hacer; en el celu, que el permiso es desde la PC', () => {
    const pc = folderFixIntro('Radarr', false);
    const phone = folderFixIntro('Radarr', true);
    assert.equal(pc.title, 'Radarr no ve la carpeta de descargas');
    assert.equal(pc.steps.length, 3);
    assert.match(pc.steps[2], /cuenta del servicio Radarr solo sobre esa carpeta/);
    assert.match(phone.steps[2], /desde la app de la PC/);
    assert.match(pc.note, /biblioteca/);
  });
});

describe('textos de la interfaz', () => {
  it('formatea tamaños', () => {
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1,5 KB');
    assert.equal(formatBytes(43878146048), '40,9 GB');
    assert.equal(formatBytes(2000395694080), '1,8 TB');
    assert.equal(formatBytes(null), '?');
  });

  it('formatea el tiempo restante de Radarr y Sonarr', () => {
    assert.equal(formatTimeLeft('00:00:30'), 'menos de 1 min');
    assert.equal(formatTimeLeft('00:12:30'), '12 min');
    assert.equal(formatTimeLeft('02:05:00'), '2 h 5 min');
    assert.equal(formatTimeLeft('1.03:00:00'), '1 d 3 h');
    assert.equal(formatTimeLeft(null), null);
  });
});

describe('abrir un programa en el navegador', () => {
  it('acepta solo los puertos de los programas, en direcciones privadas', () => {
    for (const port of [7878, 8989, 9696, 6767, 8080, 8096, 5055]) {
      assert.equal(isServiceUrl(`http://127.0.0.1:${port}`, DEFAULT_PORTS), true, String(port));
      assert.equal(isServiceUrl(`http://100.101.102.103:${port}`, DEFAULT_PORTS), true, String(port));
    }
    for (const url of ['http://127.0.0.1:8797', 'http://8.8.8.8:7878', 'https://127.0.0.1:7878', 'file:///C:/x', 'javascript:alert(1)', 'http://evil.example:7878']) {
      assert.equal(isServiceUrl(url, DEFAULT_PORTS), false, url);
    }
  });

  it('Seerr dentro de la app sigue aceptando solo su puerto', () => {
    assert.equal(isSeerrUrl('http://127.0.0.1:7878', DEFAULT_PORTS), false);
  });
});

describe('servicio de la app instalada', () => {
  it('lo busca fuera del asar, donde Node puede ejecutarlo', () => {
    assert.equal(
      supervisorScriptPath(String.raw`C:\Apps\LP\resources\app.asar`),
      String.raw`C:\Apps\LP\resources\app.asar.unpacked\backend\supervisor.js`,
    );
  });
});

describe('dirección de Seerr', () => {
  it('acepta el puerto de Seerr en la PC, la LAN y Tailscale', () => {
    for (const host of ['127.0.0.1', 'localhost', '192.168.1.20', '10.0.0.5', '172.16.0.1', '100.101.102.103']) {
      assert.equal(isSeerrUrl(`http://${host}:5055`, DEFAULT_PORTS), true, host);
    }
  });

  it('rechaza cualquier otra', () => {
    for (const url of [
      'http://8.8.8.8:5055',
      'http://192.168.1.20:7878',
      'https://192.168.1.20:5055',
      'file:///C:/x',
      'http://192.168.1.20.evil.example:5055',
      'http://100.128.0.1:5055',
      'nada',
    ]) {
      assert.equal(isSeerrUrl(url, DEFAULT_PORTS), false, url);
    }
  });
});

describe('protocolo y búsqueda del celular', () => {
  it('calcula el mismo HMAC que el backend', async () => {
    const expected = createHmac('sha256', 'clave').update('pc|abc').digest('hex');
    assert.equal(await hmacHex('clave', 'pc|abc'), expected);
  });

  it('normaliza el código y descifra el secreto', () => {
    assert.equal(normalizeCode(' abcd-ef23 4567 '), 'ABCDEF234567');
    assert.equal(xorHex(xorHex('00ff10', 'a1b2c3'), 'a1b2c3'), '00ff10');
    assert.match(randomHex(16), /^[a-f0-9]{32}$/);
  });

  it('solo usa HTTP hacia esta PC, redes privadas y Tailscale', () => {
    for (const host of ['127.0.0.1', '192.168.1.20', '10.0.0.5', '172.16.0.1', '100.101.102.103']) {
      assert.equal(isAllowedPcHost(host), true, host);
    }
    for (const host of ['8.8.8.8', 'evil.example', '192.168.1.20.evil.example', '100.128.0.1', '172.32.0.1', '192.168.1.999', '', null]) {
      assert.equal(isAllowedPcHost(host), false, String(host));
    }
    assert.equal(isTailscaleHost('100.101.102.103'), true);
    assert.equal(isPrivateLan('100.101.102.103'), false);
  });

  it('recorre solo las 254 direcciones de una subred privada', () => {
    assert.equal(subnetOf('192.168.1.50'), '192.168.1');
    assert.equal(subnetOf('100.101.102.103'), null, 'nunca Tailscale');
    assert.equal(subnetOf('8.8.8.8'), null, 'nunca una pública');
    assert.equal(subnetOf(null), null);
    const hosts = subnetHosts('192.168.1');
    assert.equal(hosts.length, 254);
    assert.equal(hosts[0], '192.168.1.1');
    assert.equal(hosts[253], '192.168.1.254');
  });

  it('busca de a pocos y frena al encontrar', async () => {
    let active = 0;
    let peak = 0;
    let tried = 0;
    const found = await findFirst(subnetHosts('192.168.1'), async (host) => {
      tried += 1;
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return host === '192.168.1.40' ? 'sí' : null;
    }, 8);
    assert.equal(found.host, '192.168.1.40');
    assert.equal(found.value, 'sí');
    assert.ok(peak <= 8);
    assert.ok(tried < 60, 'no siguió recorriendo');
    assert.equal(await findFirst(['a', 'b'], async () => null, 2), null);
  });
});

describe('escribir la dirección de la PC', () => {
  it('acepta la IP como se la escriba, sin dejar pasar otra cosa', () => {
    for (const text of ['100.101.102.103', ' 100.101.102.103 ', '100.101.102.103:8797', 'http://100.101.102.103:8797/', 'HTTP://100.101.102.103/api']) {
      assert.equal(normalizeHost(text), '100.101.102.103', text);
    }
    assert.equal(normalizeHost('192.168.1.20:8797'), '192.168.1.20');
    assert.equal(normalizeHost(''), '');
    assert.equal(normalizeHost(null), '');
    assert.equal(isAllowedPcHost(normalizeHost('http://evil.example:8797/')), false);
    assert.equal(isAllowedPcHost(normalizeHost('8.8.8.8:8797')), false);
  });
});

describe('actualizaciones', () => {
  it('compara versiones numéricamente', () => {
    assert.equal(isNewerVersion('v0.1.12', '0.1.9'), true);
    assert.equal(isNewerVersion('0.1.9', '0.1.12'), false);
    assert.equal(isNewerVersion('v0.1.9', '0.1.9'), false);
    assert.equal(isNewerVersion('v0.2.0', '0.1.99'), true);
    assert.equal(isNewerVersion('v1.0', '0.9.9'), true);
    assert.equal(isNewerVersion(null, '0.1.0'), false);
  });

  it('arma la descarga a mano de cada equipo, sin la API', () => {
    assert.equal(releaseDownloadUrl('v0.1.15', true), 'https://github.com/mmunozpatino/lp-cine-vault-2.0/releases/download/v0.1.15/LP-Cine-Vault-2.apk');
    assert.equal(releaseDownloadUrl('v0.1.15', false), 'https://github.com/mmunozpatino/lp-cine-vault-2.0/releases/download/v0.1.15/LP-Cine-Vault-2-Setup.exe');
  });
});

describe('novedades', () => {
  const change = (title, body = '') => ({ title, body });
  const versions = changelogVersions({
    versions: [
      { version: '0.1.3', date: '2026-11-06', changes: [change('Tercera')] },
      { version: '0.1.5', date: '2026-11-08', changes: [change('Quinta', 'Con detalle')] },
      { version: '0.1.4', date: '2026-11-07', changes: [] },
      { version: '0.1.10', date: '2026-11-09', changes: [change('Décima')] },
      { version: 'cualquiera', changes: [change('No')] },
      { version: '0.1.2', changes: [{ title: '  ' }, { title: 5 }, change('Segunda')] },
    ],
  });

  it('limpia y ordena el changelog de la más nueva a la más vieja', () => {
    assert.deepEqual(versions.map((entry) => entry.version), ['0.1.10', '0.1.5', '0.1.4', '0.1.3', '0.1.2']);
    assert.deepEqual(versions.at(-1), { version: '0.1.2', date: null, changes: [change('Segunda')] });
    assert.deepEqual(changelogVersions(null), []);
    assert.deepEqual(changelogVersions({ versions: 'x' }), []);
  });

  it('muestra las versiones nuevas desde la última vista, sin las vacías ni las futuras', () => {
    const shown = (current, lastSeen) => newsToShow(versions, current, lastSeen).map((entry) => entry.version);
    assert.deepEqual(shown('0.1.5', '0.1.2'), ['0.1.5', '0.1.3']);
    assert.deepEqual(shown('0.1.10', '0.1.5'), ['0.1.10']);
    assert.deepEqual(shown('0.1.5', '0.1.5'), []);
    assert.deepEqual(shown('0.1.3', '0.1.5'), []);
    assert.deepEqual(shown('0.1.4', '0.1.3'), []);
  });

  it('la primera vez muestra solo la versión actual, y en desarrollo nada', () => {
    assert.deepEqual(newsToShow(versions, '0.1.5', null).map((entry) => entry.version), ['0.1.5']);
    assert.deepEqual(newsToShow(versions, '0.1.4', null), []);
    assert.deepEqual(newsToShow(versions, null, null), []);
    assert.deepEqual(newsToShow(versions, undefined, '0.1.2'), []);
  });

  it('titula el diálogo según cuántas versiones junta', () => {
    assert.equal(newsTitle([versions[0]]), 'Novedades de la versión 0.1.10');
    assert.equal(newsTitle(versions.slice(1, 4)), 'Novedades desde la versión 0.1.3');
    assert.equal(changeCount(1), '1 cambio');
    assert.equal(changeCount(3), '3 cambios');
  });

  it('muestra la fecha del commit sin correrla por la zona horaria', () => {
    assert.match(changelogDate('2026-11-07'), /^7 (de )?nov\.? (de )?2026$/);
    assert.equal(changelogDate(null), null);
    assert.equal(changelogDate('ayer'), null);
  });

  it('lee los títulos del texto que arma el workflow para la release', () => {
    const notes = releaseNotes({ changes: [change('Uno', 'Explicación\n\nOtro párrafo'), change('Dos'), change('Tres'), change('Cuatro'), change('Cinco')] });
    assert.deepEqual(releaseTitles(notes), { titles: ['Uno', 'Dos', 'Tres', 'Cuatro'], more: 1 });
    assert.deepEqual(releaseTitles('- **Negrita** y `código`\n* Otra\nTexto suelto\n  - sangrado'), { titles: ['Negrita y código', 'Otra'], more: 0 });
    assert.deepEqual(releaseTitles(null), { titles: [], more: 0 });
  });
});

describe('enlaces de actualización', () => {
  it('solo abre descargas de las versiones de este repo', () => {
    assert.equal(isReleaseUrl('https://github.com/mmunozpatino/lp-cine-vault-2.0/releases/download/v0.1.3/LP-Cine-Vault-2-Setup.exe'), true);
    assert.equal(isReleaseUrl('https://github.com/mmunozpatino/lp-cine-vault-2.0/releases'), true);
    for (const url of [
      'https://github.com/mmunozpatino/lp-cine-vault-2.0/releases-falsas',
      'http://github.com/mmunozpatino/lp-cine-vault-2.0/releases/download/v1/x.exe',
      'https://github.com/otra/lp-cine-vault-2/releases/download/v1/x.exe',
      'https://github.com.evil.example/mmunozpatino/lp-cine-vault-2.0/releases/x',
      'https://github.com/mmunozpatino/lp-cine-vault-2.0/blob/main/x',
      'file:///C:/x.exe',
    ]) {
      assert.equal(isReleaseUrl(url), false, url);
    }
  });
});

describe('QR de emparejamiento', () => {
  it('arma y lee el enlace, y descarta lo que no es nuestro', () => {
    const link = pairLink('ABCD-EFGH-JK23', '192.168.1.20');
    assert.equal(link, 'lpcinevault2://emparejar?codigo=ABCD-EFGH-JK23&pc=192.168.1.20');
    assert.deepEqual(parsePairLink(link), { code: 'ABCD-EFGH-JK23', host: '192.168.1.20' });
    assert.deepEqual(parsePairLink(pairLink('ABCD-EFGH-JK23', null)), { code: 'ABCD-EFGH-JK23', host: '' });
    assert.deepEqual(parsePairLink(pairLink('ABCD-EFGH-JK23', '8.8.8.8')), { code: 'ABCD-EFGH-JK23', host: '' });
    assert.equal(parsePairLink('lpcinevault2://emparejar?codigo=CORTO'), null);
    assert.equal(parsePairLink('https://example.com/?codigo=ABCD-EFGH-JK23'), null);
    assert.equal(parsePairLink(null), null);
  });

  it('elige la versión según el largo y respeta los patrones fijos', () => {
    const small = qrMatrix('hola');
    assert.equal(small.length, 21);
    const link = qrMatrix(pairLink('ABCD-EFGH-JK23', '100.101.102.103'));
    assert.equal(link.length, 37); // Versión 5.
    for (const matrix of [small, link]) {
      const n = matrix.length;
      // Esquinas de los tres buscadores y el módulo oscuro fijo.
      for (const [x, y] of [[0, 0], [6, 6], [n - 1, 0], [0, n - 1], [8, n - 8]]) assert.equal(matrix[y][x], true);
      for (const [x, y] of [[7, 7], [n - 8, 7], [7, n - 8]]) assert.equal(matrix[y][x], false);
      // Línea de tiempo alternada.
      for (let i = 8; i < n - 8; i++) assert.equal(matrix[6][i], i % 2 === 0);
    }
    assert.equal(qrMatrix('x'.repeat(200)).length, 57); // Versión 10.
    assert.throws(() => qrMatrix('x'.repeat(400)), /demasiado largo/);
  });

  it('dibuja solo los módulos oscuros, con margen', () => {
    const { path, size } = qrSvgPath([[true, false], [false, true]]);
    assert.equal(size, 10);
    assert.equal(path, 'M4 4h1v1h-1zM5 5h1v1h-1z');
  });
});

describe('celulares', () => {
  it('elige el ícono de cada dispositivo por su nombre, y si no dice nada usa uno genérico', () => {
    assert.equal(deviceKind('Celular Android'), 'android');
    assert.equal(deviceKind('Celu de ejemplo'), 'android');
    assert.equal(deviceKind('Pixel 9'), 'android');
    assert.equal(deviceKind('Tablet de ejemplo'), 'tablet');
    assert.equal(deviceKind('Galaxy Tab S9'), 'tablet');
    assert.equal(deviceKind('Equipo de ejemplo'), 'other');
    assert.equal(deviceKind(''), 'other');
    assert.equal(deviceKind(null), 'other');
  });
});

describe('Library', () => {
  const now = Date.parse('2026-11-18T12:00:00Z');

  it('nombra los idiomas en español, vengan como nombre o como código', () => {
    assert.equal(languageName('English'), 'Inglés');
    assert.equal(languageName('spa'), 'Español');
    assert.equal(languageName('es'), 'Español');
    assert.equal(languageName('Spanish (Latino)'), 'Español latino');
    assert.equal(languageName('Klingon'), 'Klingon');
    assert.equal(languageName('und'), null);
    assert.deepEqual(languageList(['eng', 'English', 'spa', '', 'Unknown']), ['Inglés', 'Español']);
  });

  it('busca por título y año, sin importar tildes ni mayúsculas', () => {
    const amelie = { title: 'Amélie', year: '2001' };
    assert.equal(matchesLibrarySearch(amelie, 'amelie'), true);
    assert.equal(matchesLibrarySearch(amelie, 'AMÉLIE 2001'), true);
    assert.equal(matchesLibrarySearch(amelie, 'amelie 1999'), false);
    assert.equal(matchesLibrarySearch(amelie, '   '), true);
  });

  it('describe los capítulos de una tarjeta de serie', () => {
    assert.equal(episodesLabel({ episodeList: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }] }), 'T01E01 y T01E02');
    assert.equal(episodesLabel({ episodes: 6, seasons: [2], episodeList: new Array(6).fill({ season: 2, episode: 1 }) }), 'T02 · 6 capítulos');
    assert.equal(episodesLabel({ episodes: 51, seasons: [1, 2, 3] }), '3 temporadas · 51 capítulos');
    assert.equal(episodesLabel({ episodes: 1, seasons: [] }), '1 capítulo');
  });

  it('arma la línea de la tarjeta con llegada, tamaño, calidad e idioma', () => {
    const movie = { kind: 'movie', addedAt: '2026-11-05T19:16:12Z', arrivedAt: '2026-11-14T15:00:00Z', sizeBytes: 8151163335, quality: 'WEBDL-2160p', languages: ['English'] };
    assert.equal(libraryFacts(movie, true, now), 'Película · llegó 14 nov · 7,6 GB · WEBDL-2160p · Inglés');
    assert.match(libraryFacts(movie, false, now), /llegó 5 nov/);
    assert.match(libraryFacts({ ...movie, addedAt: '2024-03-02T15:00:00Z' }, false, now), /llegó 2 de mar de 2024/);
    const show = { kind: 'tv', addedAt: '2026-11-05T15:32:00Z', sizeBytes: 0, quality: null, languages: [], episodes: 3, seasons: [1] };
    assert.equal(libraryFacts(show, false, now), 'Serie · T01 · 3 capítulos · llegó 5 nov');
  });

  it('abre el título en Jellyfin, o su búsqueda si no lo encontró', () => {
    const base = 'http://192.168.1.50:8096';
    const id = 'a'.repeat(32);
    assert.equal(jellyfinItemUrl(base, { jellyfinId: id, title: 'X' }, 'srv'), `${base}/web/#/details?id=${id}&serverId=srv`);
    assert.equal(jellyfinItemUrl(base, { jellyfinId: null, title: 'Amélie & co' }, 'srv'), `${base}/web/#/search?query=Am%C3%A9lie%20%26%20co`);
    assert.equal(jellyfinItemUrl(base, { jellyfinId: id, title: 'X' }, null), `${base}/web/#/search?query=X`);
    assert.equal(jellyfinItemUrl(base, { jellyfinId: '../evil', title: 'X' }, 'srv'), `${base}/web/#/search?query=X`);
    assert.equal(isServiceUrl(jellyfinItemUrl(base, { jellyfinId: id, title: 'X' }, 'srv'), DEFAULT_PORTS), true);
  });

  it('resume los subtítulos de Bazarr, y si no responde lo dice', () => {
    assert.equal(
      subtitlesText({ ok: true, of: 3, languages: [{ code: 'spa', count: 3, external: true }, { code: 'eng', count: 1, external: false, forced: true }] }),
      'Español, Inglés (forzados, en 1 de 3, dentro del archivo)',
    );
    assert.equal(subtitlesText({ ok: true, of: 1, languages: [] }), 'Ninguno según Bazarr');
    assert.match(subtitlesText({ ok: false, error: 'Bazarr no respondió (No responde): no se pueden ver los subtítulos' }), /Bazarr no respondió/);
  });
});

describe('actualizar un programa', () => {
  const update = { current: '6.4.4.10685', latest: '7.0.3.10918', major: true, canInstall: true, reason: null };
  const part = { id: 'radarr', name: 'Radarr', update };

  it('el botón dice a qué versión, corta', () => {
    assert.equal(shortVersion('7.0.3.10918'), '7.0.3');
    assert.equal(updateButtonLabel(update), 'Actualizar a 7.0.3');
    assert.equal(updateButtonLabel(update, true), 'Actualizando…');
  });

  it('pregunta antes, avisando que se frena un momento y si es una versión grande', () => {
    const question = updateQuestion(part);
    assert.match(question, /¿Actualizar Radarr a la versión 7\.0\.3\.10918\?/);
    assert.match(question, /Se va a frenar Radarr un momento, se actualiza y vuelve a prender solo/);
    assert.match(question, /de la 6 a la 7/);
    assert.doesNotMatch(updateQuestion({ ...part, update: { ...update, latest: '6.4.5.1', major: false } }), /versión grande/);
  });

  it('dice la versión nueva y, si no se puede desde acá, por qué', () => {
    assert.equal(updateNote(update), 'Versión nueva: 7.0.3.10918 (tenés 6.4.4.10685)');
    assert.match(updateNote({ ...update, canInstall: false, reason: 'Actualizalo por Docker.' }), /\. Actualizalo por Docker\.$/);
    assert.equal(updateNote(null), null);
  });

  it('distingue lo que sigue en curso de lo terminado', () => {
    for (const phase of ['checking', 'updating', 'restarting', 'starting']) {
      assert.equal(isUpdateRunning({ phase }), true, phase);
      assert.equal(updateTone({ phase }), 'progress', phase);
    }
    assert.equal(isUpdateRunning({ phase: 'done', ok: true }), false);
    assert.equal(isUpdateRunning(null), false);
    assert.equal(updateTone({ phase: 'done', ok: true }), 'ok');
    assert.equal(updateTone({ phase: 'failed', ok: false }), 'failed');
  });
});
