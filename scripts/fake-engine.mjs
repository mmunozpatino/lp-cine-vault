// Un motor del instalador SIMULADO, con datos inventados, para ver el asistente y la ventana de desinstalar sin instalar ni quitar
// nada. Habla como el contrato (diseno-cine-vault/contrato-instalador.md): líneas JSON, una última con el resultado.
//
// Dos usos:
//   - `npm run preview` lo usa como módulo (scripts/preview.mjs): runFakeEngine({ scenario, command, input, emit }).
//   - Como programa: `LP_CINE_VAULT_TEST=1 LP_CINE_VAULT_ENGINE=<este archivo> LP_CINE_VAULT_FAKE=<escenario> electron . --setup`
//     (con LP_CINE_VAULT_DATA temporal). Lee el pedido por stdin y escribe las líneas por stdout, como el motor de verdad.
//
// Escenarios: ok, download-error (falla la primera vez y anda al reintentar), admin-denied, existing, partial, resume, blocker, appcontrol,
// uninstall-fail. No toca el disco, la red ni ningún programa.

import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FAKE_SCENARIOS = ['ok', 'download-error', 'admin-denied', 'existing', 'partial', 'resume', 'blocker', 'appcontrol', 'uninstall-fail'];

const PROGRAMS = [
  ['jellyfin', 'Jellyfin'],
  ['radarr', 'Radarr'],
  ['sonarr', 'Sonarr'],
  ['prowlarr', 'Prowlarr'],
  ['qbittorrent', 'qBittorrent'],
  ['bazarr', 'Bazarr'],
];
const STEPS = ['download', 'install', 'connect', 'quality', 'check'];
const STEP_TEXT = {
  download: 'Bajando los programas',
  install: 'Instalando los programas',
  connect: 'Conectando los programas',
  quality: 'Creando los perfiles de calidad',
  check: 'Comprobando que todo ande',
};

const wait = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());
const ok = (data) => ({ type: 'result', ok: true, data });
const fail = (code, title, text, step, detail) => ({ type: 'result', ok: false, error: { code, title, text, step, detail } });

function inspectData(scenario) {
  const installed = scenario === 'existing' ? PROGRAMS.length : scenario === 'partial' ? 3 : 0;
  return {
    mode: scenario === 'existing' ? 'existing' : scenario === 'partial' ? 'partial' : 'new',
    programs: PROGRAMS.map(([id, name], index) => ({ id, name, installed: index < installed, version: index < installed ? '1.0.0' : null })),
    blockers: scenario === 'blocker' ? ['Falta espacio en el disco del sistema: hacen falta 10 GB y hay 2 GB libres.'] : [],
    freeGb: scenario === 'blocker' ? 2 : 420,
    defaults: { movies: 'D:\\Peliculas', series: 'D:\\Series', downloads: 'D:\\Descargas' },
    resume: scenario === 'resume',
    appControl: scenario === 'appcontrol',
  };
}

/** `attempt` cuenta las veces que se corrió "install" en este escenario (download-error falla solo la primera). */
export async function runFakeEngine({ scenario = 'ok', command, input = {}, emit = () => {}, delay = 400, attempt = 0, isCancelled = () => false }) {
  const step = async (id, status, percent = null) => emit({ type: 'step', id, status, text: STEP_TEXT[id] ?? '', percent });
  const cancelled = () => fail('cancelled', 'Se canceló', '', null, 'Cancelado.');

  if (command === 'inspect') return ok(inspectData(scenario));

  if (command === 'check-folders') {
    const folders = input.folders ?? {};
    const problems = Object.entries(folders)
      .filter(([, value]) => /mal|invalid/i.test(String(value)))
      .map(([role]) => ({ role, text: 'Esa carpeta no se puede usar (ejemplo simulado). Elegí otra.' }));
    return ok({ valid: problems.length === 0, problems, folders });
  }

  if (command === 'check-telegram') {
    const valid = !/^bad/i.test(String(input.token ?? ''));
    return ok({ valid, botName: valid ? 'Bot de ejemplo' : null, text: valid ? 'El token sirve.' : 'Telegram no reconoce ese token. Copialo de nuevo desde @BotFather.' });
  }

  if (command === 'install' || command === 'adopt') {
    const ids = command === 'adopt' ? ['check'] : STEPS;
    for (const id of ids) {
      await step(id, 'running', 0);
      for (const percent of [30, 65]) {
        await wait(delay);
        if (isCancelled()) return cancelled();
        await step(id, 'running', percent);
        if (id === 'download' && scenario === 'download-error' && attempt === 0 && percent === 30) {
          return fail('download-failed', 'No pudimos bajar un programa', 'La conexión a internet se cortó mientras se bajaba Jellyfin.', 'download', 'ECONNRESET al bajar el instalador de Jellyfin (simulado).');
        }
      }
      if (id === 'install' && scenario === 'admin-denied') {
        emit({ type: 'admin' });
        await wait(delay);
        return fail('admin-denied', 'No se aceptó el permiso de Windows', 'Para instalar los programas, Windows necesita tu permiso y no lo recibimos.', 'install', 'UAC rechazado (simulado).');
      }
      await wait(delay);
      await step(id, 'done', 100);
    }
    if (command === 'adopt') return ok({ notes: ['Se usó el servidor que ya estaba, sin cambiarle nada.'] });
    return ok({ jellyfinUser: String(input.user ?? 'admin'), jellyfinUrl: 'http://192.168.0.20:8096', notes: ['Todo quedó andando.'] });
  }

  if (command === 'uninstall-plan') {
    const ours = scenario === 'existing' ? [] : PROGRAMS.map(([id, name]) => ({ id, name }));
    return ok({ programs: ours, downloads: ours.length ? 'D:\\Descargas' : null, kept: ['Tus películas y series', 'Lo que ya estaba instalado antes de LP Cine Vault 2.0'] });
  }

  if (command === 'uninstall') {
    const removed = [];
    const failed = [];
    for (const id of input.programs ?? []) {
      await step(id, 'running', 0);
      await wait(delay);
      if (scenario === 'uninstall-fail' && id === 'bazarr') {
        await step(id, 'failed');
        failed.push({ id, text: 'Windows no dejó quitarlo (simulado).' });
      } else {
        await step(id, 'done', 100);
        removed.push(id);
      }
    }
    return ok({ removed, failed });
  }

  return fail('unknown-command', 'Comando desconocido', '', null, String(command));
}

// --- Como programa (el motor de mentira que lanza Electron) ---

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let input = {};
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    input = {};
  }
  const scenario = process.env.LP_CINE_VAULT_FAKE || 'ok';
  const delay = Number(process.env.LP_CINE_VAULT_FAKE_DELAY ?? 400);
  // Cada corrida es un proceso nuevo: "ya se intentó" se recuerda con un archivo temporal (se borra al revisar la PC).
  const marker = join(tmpdir(), 'lp-cine-vault-2-fake-attempt');
  const command = process.argv[2];
  if (command === 'inspect') rmSync(marker, { force: true });
  const attempt = existsSync(marker) ? 1 : 0;
  if (command === 'install') writeFileSync(marker, '1');
  const result = await runFakeEngine({ scenario, command, input, delay, attempt, emit: (message) => console.log(JSON.stringify(message)) });
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}
