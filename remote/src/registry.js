// Registry: a single Durable Object that remembers which houses exist, to apply MAX_HOUSES. A house gets in only with its first valid
// hello (the Relay asks for "register" then); before that, "check" only tells if there is room, without writing anything.
// It knows house ids and nothing else.
import { HOUSE_ID, json, maxHouses } from './common.js';

export class Registry {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if (request.method !== 'POST') return json(405, { code: 'method' });
    const action = new URL(request.url).pathname;
    let houseId;
    try {
      houseId = (await request.json())?.houseId;
    } catch {
      return json(400, { code: 'bad' });
    }
    if (typeof houseId !== 'string' || !HOUSE_ID.test(houseId)) return json(400, { code: 'bad' });
    if (action !== '/check' && action !== '/register') return json(404, { code: 'not-found' });

    const key = `h:${houseId}`;
    if ((await this.ctx.storage.get(key)) !== undefined) return json(200, { ok: true, known: true });
    const known = await this.ctx.storage.list({ prefix: 'h:', limit: maxHouses(this.env) + 1 });
    if (known.size >= maxHouses(this.env)) return json(403, { code: 'full' });
    if (action === '/register') await this.ctx.storage.put(key, 1);
    return json(200, { ok: true, known: false });
  }
}
