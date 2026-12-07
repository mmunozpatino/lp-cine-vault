// The program's own version, sent to the mailbox with each GET /api/pending (header x-agent-version) so /status can show
// it. It is the version of the app (LP_VERSION, which the supervisor passes); "dev" when run from the repo.

const PLAIN = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;

/** The version to show: a plain "0.1.42" or "dev". */
export function agentVersion(env = process.env) {
  const given = String(env.LP_VERSION ?? '');
  return PLAIN.test(given) ? given : 'dev';
}

/** The headers for the mailbox. */
export function createVersionInfo({ version = agentVersion() } = {}) {
  return { headers: () => ({ 'x-agent-version': version }), version };
}
