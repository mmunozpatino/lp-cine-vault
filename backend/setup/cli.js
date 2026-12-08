// The engine of the single installer: `node backend/setup/cli.js <command>`, started by Electron with ELECTRON_RUN_AS_NODE=1.
// One run per command. The request comes as ONE JSON on stdin (passwords and tokens only travel there: never in arguments,
// files, the log or the output). The output is JSON lines on stdout: steps, "admin" (the Windows permission prompt is about
// to appear) and exactly one final "result". Exit code 0 if it went well, 1 if not. See diseno-cine-vault/contrato-instalador.md.
//
// Commands: inspect, check-folders, check-telegram, install, adopt, uninstall-plan, uninstall.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SetupError, createEmitter, forgetSecrets, registerSecret } from './util.js';

export const COMMANDS = ['inspect', 'check-folders', 'check-telegram', 'install', 'adopt', 'uninstall-plan', 'uninstall'];

async function loadReal(emit) {
  const { createRealDeps } = await import('./deps.js');
  return createRealDeps({ emit });
}

/**
 * Runs one command with `deps` (the real ones, or fakes in tests) and writes the lines with `write`.
 * Returns the exit code.
 */
export async function runCommand(command, input, deps, write) {
  const emit = deps.emit ?? createEmitter(write);
  deps.emit = emit;
  try {
    if (!COMMANDS.includes(command)) throw new SetupError('bad-command', 'Comando desconocido', `No conozco el comando "${command}".`);
    if (deps.platform?.name !== 'win32') throw new SetupError('unsupported', 'Solo en Windows', 'El instalador funciona solo en Windows.');
    const handler = (await import('./commands.js')).HANDLERS[command];
    registerSecret(input?.password);
    registerSecret(input?.token);
    registerSecret(input?.telegram?.token);
    registerSecret(input?.tmdbKey);
    registerSecret(input?.telegram?.tmdbKey);
    emit.ok(await handler(input ?? {}, deps));
    return 0;
  } catch (err) {
    emit.fail(err instanceof SetupError ? err : new SetupError('unexpected', 'Algo salió mal', 'Algo salió mal y no sé qué fue. Copiá el detalle y volvé a intentar.', { detail: `${err?.name ?? 'Error'}: ${err?.message ?? err}` }));
    return 1;
  } finally {
    forgetSecrets();
  }
}

async function readStdin(stream = process.stdin) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new SetupError('bad-input', 'Pedido ilegible', 'El pedido que llegó al motor no es un JSON válido.');
  }
}

async function main() {
  const command = process.argv[2];
  const write = (text) => process.stdout.write(text);
  const emit = createEmitter(write);
  let code;
  try {
    const input = await readStdin();
    code = await runCommand(command, input, await loadReal(emit), write);
  } catch (err) {
    emit.fail(err instanceof SetupError ? err : new SetupError('unexpected', 'Algo salió mal', 'Algo salió mal y no sé qué fue.', { detail: String(err?.message ?? err) }));
    code = 1;
  }
  // Let stdout drain before leaving: the last line is the result.
  process.stdout.write('', () => process.exit(code));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main();
