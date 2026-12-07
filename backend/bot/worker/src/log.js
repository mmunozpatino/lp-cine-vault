// Where the mailbox code reports an internal error. The service passes env.logError (which writes to its own log without
// secrets); without it (tests) it goes to the console. Only messages made of fixed texts and statuses are passed here,
// never an address (the Telegram token is in it).
export function logError(env, message) {
  (env.logError ?? ((text) => console.error(text)))(String(message));
}
