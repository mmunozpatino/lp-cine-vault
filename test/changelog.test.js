import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LOG_FORMAT, commitBody, compareVersions, parseLog, releaseNotes, versionParts } from '../scripts/changelog.mjs';

// Lo que devolvería git log con LOG_FORMAT, armado a mano.
const log = (...commits) =>
  commits.map(([title, body]) => LOG_FORMAT.replace('%s', title).replace('%b', body)).join('\n');

describe('changelog desde los commits', () => {
  it('saca las líneas de autoría y une las líneas cortadas', () => {
    const body = 'Las tarjetas suman el botón\nde Services.\n\nSegundo párrafo.\n\nCo-Authored-By: Alguien <a@example.com>\nSigned-off-by: Otra <b@example.com>\n';
    assert.equal(commitBody(body), 'Las tarjetas suman el botón de Services.\n\nSegundo párrafo.');
    assert.equal(commitBody('co-authored-by: x <x@example.com>'), '');
    assert.equal(commitBody(undefined), '');
  });

  it('parsea la salida de git log', () => {
    const output = log(['Novedades en la app', 'Explica\nqué cambia.\n\nCo-Authored-By: X <x@example.com>\n'], ['Arreglo chico', '']);
    assert.deepEqual(parseLog(output), [
      { title: 'Novedades en la app', body: 'Explica qué cambia.' },
      { title: 'Arreglo chico', body: '' },
    ]);
    assert.deepEqual(parseLog(''), []);
  });

  it('ordena versiones numéricamente', () => {
    assert.deepEqual(versionParts('v0.1.12'), [0, 1, 12]);
    assert.equal(versionParts('v0.1'), null);
    assert.equal(versionParts('latest'), null);
    assert.deepEqual(['v0.1.10', 'v0.1.9', 'v0.1.2'].sort(compareVersions), ['v0.1.2', 'v0.1.9', 'v0.1.10']);
  });

  it('arma el texto de la release', () => {
    assert.equal(
      releaseNotes({ changes: [{ title: 'Uno', body: 'Detalle\n\nMás' }, { title: 'Dos', body: '' }] }),
      '- Uno\n\n  Detalle\n\n  Más\n\n- Dos\n',
    );
    assert.equal(releaseNotes({ changes: [] }), 'Sin cambios en la app.');
  });
});

it('anda sin ningún tag anterior: la primera versión lleva todos los commits', async () => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-changelog-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Prueba', '-c', 'user.email=prueba@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1');
  git('add', '.');
  git('commit', '-q', '-m', 'Primer cambio', '-m', 'Con explicación.');
  fs.writeFileSync(path.join(repo, 'a.txt'), '2');
  git('commit', '-q', '-am', 'Segundo cambio');
  const script = `const { buildChangelog, releaseNotes } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '..', 'scripts', 'changelog.mjs')).href)});
    const entry = buildChangelog('0.1.1').versions[0];
    console.log(JSON.stringify({ count: buildChangelog('0.1.1').versions.length, titles: entry.changes.map((c) => c.title), notes: releaseNotes(entry) }));`;
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: repo, encoding: 'utf8' }));
  assert.equal(out.count, 1);
  assert.deepEqual(out.titles, ['Segundo cambio', 'Primer cambio']);
  assert.match(out.notes, /- Segundo cambio/);
});
