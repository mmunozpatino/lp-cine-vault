// "Fuera de casa" wired to this PC: the real data folder and the pairing of the app. Only the service (backend/service.js) builds this;
// the tests build `createRemote` with fakes instead.
import paths from '../paths.cjs';
import { createRemote } from './index.js';

/**
 * `auth` is the one the HTTP routes use (createAuth), so a phone removed from the pairing stops working here at once.
 * `ordering` and `features` are the same ones of the routes: this module never makes its own.
 */
export function createDefaultRemote({ auth, ordering, features, log, dataDir = paths.dataDir() }) {
  return createRemote({ dataDir, ordering, features, log, isPaired: (id) => auth.hasDevice(id) });
}
