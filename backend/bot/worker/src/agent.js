// What the mailbox knows about the program that takes the requests (the service of LP Cine Vault 2.0), for /status:
// - On every GET /api/pending the program sends x-agent-version, the version of the app. Only that exact format is kept,
//   in meta "agent_info", and /status shows it.

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;

/** The program's headers, keeping only what matches the expected format. */
export function agentInfoFrom(headers) {
  const version = headers.get('x-agent-version') ?? '';
  const info = {};
  if (VERSION.test(version) || version === 'dev') info.version = version;
  return info;
}

const readJson = (text) => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

export function createAgentInfo({ getMeta, setMeta }) {
  // Always written, also empty: it describes the program that asked last.
  async function record(env, request) {
    await setMeta(env, 'agent_info', JSON.stringify(agentInfoFrom(request.headers)));
  }

  async function info(env) {
    return readJson((await getMeta(env, 'agent_info')) ?? '') ?? {};
  }

  // The line /status adds about the program itself. Nothing when it doesn't say its version.
  async function versionLine(env) {
    const { version } = await info(env);
    if (!version) return null;
    if (version === 'dev') return '🤖 LP Cine Vault 2.0: versión de desarrollo';
    return `🤖 LP Cine Vault 2.0: versión ${version}`;
  }

  return { record, versionLine };
}
