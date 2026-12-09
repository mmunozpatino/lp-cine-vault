// Where LP Cine Vault 2.0 keeps its own data, and which port and address its backend uses. Shared by the backend (ESM, with
// import) and by Electron (CommonJS, with require). Only paths and numbers: never keys.
//
// The environment variables exist for tests and for trying the service by hand without touching the real data folder or
// the real port. The installed app never sets them.

const os = require('node:os');
const path = require('node:path');

const DEFAULT_PORT = 8797;
const DEFAULT_HOST = '0.0.0.0';

/** Own data folder, outside AppData (virtualized on this PC for Claude's tools): %USERPROFILE%\.lp-cine-vault-2. */
function dataDir(env = process.env) {
  return env.LP_CINE_VAULT_DATA ? path.resolve(env.LP_CINE_VAULT_DATA) : path.join(os.homedir(), '.lp-cine-vault-2');
}

/** The backend port: 8797 (the previous app uses 8787), or a valid override from the environment. */
function servicePort(env = process.env) {
  const chosen = Number(env.LP_CINE_VAULT_PORT);
  return Number.isInteger(chosen) && chosen >= 1024 && chosen <= 65535 ? chosen : DEFAULT_PORT;
}

/** The address the backend listens on: all IPv4 interfaces, or a valid IPv4 override (tests use 127.0.0.1). */
function serviceHost(env = process.env) {
  const chosen = String(env.LP_CINE_VAULT_HOST ?? '');
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(chosen) ? chosen : DEFAULT_HOST;
}

module.exports = { DEFAULT_HOST, DEFAULT_PORT, dataDir, serviceHost, servicePort };
