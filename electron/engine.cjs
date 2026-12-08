// Lanza el motor del instalador (backend/setup/cli.js) como lo pide el contrato: una corrida por comando, con el mismo
// .exe de Electron como Node (ELECTRON_RUN_AS_NODE=1), el pedido como UN JSON por stdin y las líneas JSON por stdout.
// Las contraseñas y el token viajan solo por stdin: nunca en argumentos, archivos ni mensajes. Sin Electron: se prueba con Node.

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { ALL_COMMANDS, createLineReader, engineFailure } = require('./launch.cjs');

/** Node no ejecuta un script desde dentro del asar: el motor va desempaquetado al lado, como el servicio. */
function engineScriptPath(appPath) {
  return path.join(appPath.replace(/app\.asar$/, 'app.asar.unpacked'), 'backend', 'setup', 'cli.js');
}

/**
 * Corre un comando. Devuelve { promise, kill }: la promesa se resuelve SIEMPRE con el mensaje `result` (si el motor se
 * cae o no contesta, con uno de error armado acá). `onEvent` recibe los pasos y el aviso "admin".
 * `script` es el cli.js; `execPath`, `env` y `spawnImpl` se cambian en los tests.
 */
function runEngine({ script, command, input = {}, onEvent = () => {}, execPath = process.execPath, env = process.env, spawnImpl = spawn }) {
  if (!ALL_COMMANDS.includes(command)) throw new Error(`Comando no permitido: ${command}`);
  let result = null;
  let killed = false;
  const reader = createLineReader((message) => {
    if (message.type === 'result') result = message;
    else onEvent(message);
  });
  let child;
  const promise = new Promise((resolve) => {
    let stderr = '';
    let finished = false;
    const finish = (code, signal) => {
      if (finished) return;
      finished = true;
      reader.end();
      if (result) return resolve(result);
      if (killed) return resolve(engineFailure('cancelled', 'Se canceló', 'Cancelado desde el asistente.'));
      resolve(engineFailure('engine-crashed', 'El instalador se cortó', `El motor terminó sin contestar (código ${code ?? signal ?? '?'}). ${stderr.trim().slice(-1500)}`));
    };
    try {
      child = spawnImpl(execPath, [script, command], {
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finished = true;
      return resolve(engineFailure('engine-missing', 'No se pudo abrir el instalador', error.message));
    }
    child.stdout.on('data', (chunk) => reader.push(chunk));
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    child.on('error', (error) => {
      if (finished) return;
      finished = true;
      resolve(engineFailure('engine-missing', 'No se pudo abrir el instalador', error.message));
    });
    child.on('close', finish);
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input ?? {}));
  });
  return {
    promise,
    kill() {
      killed = true;
      try {
        child?.kill();
      } catch {
        // Ya terminó.
      }
    },
  };
}

/**
 * Las llamadas de una corrida sin ventanas (--setup-headless), a partir de las respuestas. Lista de [comando, pedido].
 * Respuestas: { mode: "install"|"adopt", folders, user, password, telegram: { token }|null, tailscale }.
 */
function headlessPlan(answers = {}) {
  const user = String(answers.user ?? 'admin');
  const password = String(answers.password ?? '');
  if (answers.mode === 'adopt') return [['inspect', {}], ['adopt', { user, password }]];
  const plan = [['inspect', {}], ['check-folders', { folders: answers.folders }]];
  const token = answers.telegram?.token;
  if (token) plan.push(['check-telegram', { token }]);
  plan.push([
    'install',
    { folders: answers.folders, user, password, telegram: token ? { token } : null, tailscale: answers.tailscale === true, acceptLicenses: true },
  ]);
  return plan;
}

/** Algunos resultados "ok" igual frenan la corrida: carpetas o token inválidos. */
function isUsableResult(command, result) {
  if (!result.ok) return false;
  if (command === 'check-folders' || command === 'check-telegram') return result.data?.valid === true;
  return true;
}

/**
 * --setup-headless: lee las respuestas de LP_CINE_VAULT_ANSWERS (un JSON) y escribe en LP_CINE_VAULT_OUT las líneas del
 * motor, una por renglón, con una línea { "type": "command", "command": … } antes de cada comando. Nunca escribe el
 * pedido (lleva la contraseña). Devuelve el código de salida: 0 si todo salió bien, 1 si no.
 */
async function runHeadless({ env = process.env, script, execPath, spawnImpl, fsImpl = fs } = {}) {
  const out = env.LP_CINE_VAULT_OUT;
  const write = (message) => {
    if (out) fsImpl.appendFileSync(out, JSON.stringify(message) + '\n');
  };
  let plan;
  try {
    plan = headlessPlan(JSON.parse(fsImpl.readFileSync(env.LP_CINE_VAULT_ANSWERS, 'utf8')));
  } catch (error) {
    write(engineFailure('answers-unreadable', 'No se pudieron leer las respuestas', error.message));
    return 1;
  }
  for (const [command, input] of plan) {
    write({ type: 'command', command });
    const run = runEngine({ script, command, input, onEvent: write, env, ...(execPath ? { execPath } : {}), ...(spawnImpl ? { spawnImpl } : {}) });
    const result = await run.promise;
    write(result);
    if (!isUsableResult(command, result)) return 1;
  }
  return 0;
}

module.exports = { engineScriptPath, headlessPlan, isUsableResult, runEngine, runHeadless };
