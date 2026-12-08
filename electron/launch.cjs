// Cómo arranca la app y si hay que abrir el asistente de instalación. Todo puro (sin Electron) para poder probarlo.
//
// Argumentos que entiende la app:
//   --hidden          lo pone Windows al iniciar sesión: sin ventana. Con el asistente pendiente, no muestra nada.
//   --updated         lo pone el instalador al actualizar: nunca abre el asistente.
//   --setup           fuerza el asistente (también sin instalar, para probarlo).
//   --uninstall       la ventana de desinstalación (la abre el desinstalador de Windows o el botón de Ajustes).
//   --setup-headless  el asistente sin ventanas, solo con LP_CINE_VAULT_TEST=1 (pruebas en Windows Sandbox).

const fs = require('node:fs');
const path = require('node:path');

/** Qué entiende cada argumento, a partir de process.argv y el entorno. */
function parseLaunch(argv = [], env = {}) {
  const has = (flag) => argv.includes(flag);
  return {
    setup: has('--setup'),
    uninstall: has('--uninstall'),
    // Solo con la variable de pruebas: un argumento suelto nunca salta el asistente de verdad.
    headless: has('--setup-headless') && env.LP_CINE_VAULT_TEST === '1',
    hidden: has('--hidden'),
    updated: has('--updated'),
    forceRun: has('--force-run'),
  };
}

function readJsonObject(file, fsImpl = fs) {
  try {
    const value = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Un archivo de configuración "ya configurado": un objeto con al menos una clave. */
function isConfiguredFile(file, fsImpl = fs) {
  const value = readJsonObject(file, fsImpl);
  return Boolean(value) && Object.keys(value).length > 0;
}

/**
 * Si hay que abrir el asistente.
 * - `--setup`: sí (también en desarrollo).
 * - Sin instalar (desarrollo): no.
 * - `--updated` (lo pone el instalador al actualizar): no, nunca.
 * - setup.json con state "done": no. Con otro estado: sí (se retoma).
 * - Sin setup.json: no si auth.json y features.json ya están configurados (una app instalada antes del asistente);
 *   si no, sí.
 */
function needsSetup({ packaged, argv = [], dataDir, fsImpl = fs } = {}) {
  if (argv.includes('--setup')) return true;
  if (!packaged) return false;
  if (argv.includes('--updated')) return false;
  const setup = readJsonObject(path.join(dataDir, 'setup.json'), fsImpl);
  if (setup) return setup.state !== 'done';
  return !(isConfiguredFile(path.join(dataDir, 'auth.json'), fsImpl) && isConfiguredFile(path.join(dataDir, 'features.json'), fsImpl));
}

/**
 * Qué hace esta ejecución. `pending` es el resultado de needsSetup.
 * 'uninstall' | 'headless' | 'quiet' (inicio de Windows con el asistente pendiente: no mostrar nada ni arrancar el
 * servicio) | 'setup' | 'app'.
 */
function startupMode(launch, pending) {
  if (launch.uninstall) return 'uninstall';
  if (launch.headless) return 'headless';
  if (pending && launch.hidden && !launch.setup) return 'quiet';
  return pending ? 'setup' : 'app';
}

// --- El motor (backend/setup/cli.js) ---

const SETUP_COMMANDS = ['inspect', 'check-folders', 'check-telegram', 'install', 'adopt'];
const UNINSTALL_COMMANDS = ['uninstall-plan', 'uninstall'];
const ALL_COMMANDS = [...SETUP_COMMANDS, ...UNINSTALL_COMMANDS];
const STEP_STATUSES = ['running', 'done', 'failed'];
const MAX_LINE = 1024 * 1024;

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

/** Una línea del motor, validada y recortada. Null si no es una de las tres formas del contrato. */
function normalizeMessage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type === 'admin') return { type: 'admin' };
  if (raw.type === 'step') {
    if (typeof raw.id !== 'string' || !/^[a-z0-9._-]{1,64}$/i.test(raw.id) || !STEP_STATUSES.includes(raw.status)) return null;
    const percent = Number.isFinite(raw.percent) ? Math.max(0, Math.min(100, raw.percent)) : null;
    return { type: 'step', id: raw.id, status: raw.status, text: text(raw.text, 500), percent };
  }
  if (raw.type === 'result') {
    if (raw.ok === true) return { type: 'result', ok: true, data: raw.data && typeof raw.data === 'object' ? raw.data : {} };
    const error = raw.error && typeof raw.error === 'object' ? raw.error : {};
    return {
      type: 'result',
      ok: false,
      error: {
        code: text(error.code, 64) || 'unknown',
        title: text(error.title, 200) || 'No se pudo terminar',
        text: text(error.text, 800),
        step: typeof error.step === 'string' ? error.step.slice(0, 64) : null,
        detail: text(error.detail, 8000),
      },
    };
  }
  return null;
}

/** Junta lo que llega por stdout y avisa cada línea completa que sea un mensaje válido. Lo demás se ignora. */
function createLineReader(onMessage) {
  let buffer = '';
  const take = (line) => {
    const clean = line.trim();
    if (!clean) return;
    try {
      const message = normalizeMessage(JSON.parse(clean));
      if (message) onMessage(message);
    } catch {
      // Una línea que no es JSON no es del contrato: se ignora.
    }
  };
  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        take(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
      if (buffer.length > MAX_LINE) buffer = '';
    },
    end() {
      take(buffer);
      buffer = '';
    },
  };
}

/** Una respuesta de error armada acá cuando el motor ni siquiera llegó a contestar. */
function engineFailure(code, title, detail) {
  return {
    type: 'result',
    ok: false,
    error: { code, title, text: 'El instalador no pudo seguir. Tocá Reintentar; si pasa de nuevo, copiá el detalle.', step: null, detail: String(detail ?? '').slice(0, 8000) },
  };
}

// --- Usuario y contraseña (las mismas reglas que valida el motor) ---

const USER_PATTERN = /^[A-Za-z0-9._@-]{3,64}$/;

function validateUser(user) {
  if (!USER_PATTERN.test(String(user ?? ''))) return 'El usuario lleva de 3 a 64 letras, números o . _ - @';
  return null;
}

function validatePassword(password) {
  const length = String(password ?? '').length;
  if (length < 6) return 'La contraseña lleva al menos 6 caracteres.';
  if (length > 128) return 'La contraseña lleva como mucho 128 caracteres.';
  return null;
}

module.exports = {
  ALL_COMMANDS,
  SETUP_COMMANDS,
  UNINSTALL_COMMANDS,
  createLineReader,
  engineFailure,
  needsSetup,
  normalizeMessage,
  parseLaunch,
  startupMode,
  validatePassword,
  validateUser,
};
