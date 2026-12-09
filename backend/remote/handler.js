// "Fuera de casa": what this PC does with a request that came through the relay, after decrypting it. A whitelist of five operations,
// attended by the SAME `ordering` and `orders` the HTTP routes use (never by calling its own HTTP). Anything else is `forbidden`:
// nothing of Inicio, Ajustes, Fuentes, keys, deleting files, the administrator password, stopping or starting.
//
// An answer is always [status, body], like the routes. Logs carry the operation and the status, never a title, a search or a name.

export const OPERATIONS = Object.freeze(['search', 'profiles', 'orders.list', 'orders.create', 'orders.cancel']);

const FORBIDDEN = { error: 'Esa operación no está permitida fuera de casa.', code: 'forbidden' };
const FEATURE_OFF = { error: 'Esa función está apagada en Settings → Programas y funciones', code: 'feature-off' };
const ORDER_ID = /^o[a-f0-9]{8,24}$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * `ordering` is { search, profiles, orders } (createDefaultOrdering); `features` reads what the person turned on or off.
 * Returns `handle({ op, args }) -> Promise<[status, body]>`.
 */
export function createHandler({ ordering, features }) {
  const orderOff = () => {
    const chosen = features?.();
    return Boolean(chosen) && !chosen.enabled?.functions?.order;
  };

  const table = {
    search: async (args) => ordering.search.search({ q: typeof args.q === 'string' ? args.q : '', type: typeof args.type === 'string' ? args.type : 'all' }),
    profiles: async () => ordering.profiles.list(),
    // The same list as the app, from what Radarr and Sonarr say; without the downloads' progress, which only the full status has.
    'orders.list': async () => ordering.orders.list({ status: null, library: null }),
    // `via: 'remoto'` is what the list shows as "pedido desde afuera". No administrator password, like at home.
    'orders.create': async (args) => ordering.orders.create(args, { via: 'remoto' }),
    // Only what the phone can cancel at home without a password: an order of the app that still waits (orders.cancel decides).
    'orders.cancel': async (args) => {
      if (typeof args.id !== 'string' || !ORDER_ID.test(args.id)) return [400, { error: 'Pedido inválido', code: 'bad-id' }];
      return ordering.orders.cancel(args.id);
    },
  };

  return async function handle(content) {
    const op = typeof content?.op === 'string' ? content.op : '';
    if (!Object.hasOwn(table, op) || !OPERATIONS.includes(op)) return { op: null, result: [403, FORBIDDEN] };
    const args = content.args === undefined ? {} : content.args;
    if (!isObject(args)) return { op, result: [400, { error: 'Pedido inválido', code: 'bad-args' }] };
    if (orderOff()) return { op, result: [403, FEATURE_OFF] };
    if (!ordering?.search || !ordering?.orders) return { op, result: [503, { error: 'Pedir no está disponible', code: 'down' }] };
    try {
      const result = await table[op](args);
      return { op, result: Array.isArray(result) && Number.isInteger(result[0]) ? result : [500, { code: 'error' }] };
    } catch {
      return { op, result: [500, { error: 'No se pudo responder', code: 'error' }] };
    }
  };
}
