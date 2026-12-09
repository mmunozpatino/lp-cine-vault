// Cross check: the phone's real code (ui/remote-logic.js, WebCrypto) against the PC's real code (backend/remote/crypto.js) and its
// whitelist (backend/remote/handler.js). The other tests check each side against its own simulation; this one ties them together.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { newId, newKey, open, seal } from '../backend/remote/crypto.js';
import { OPERATIONS } from '../backend/remote/handler.js';

const read = (name) => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8');
const names = ['buildRemoteRequest', 'openRemoteReply', 'remoteCallFor'];
const phone = new Function(`${read('logic.js')}\n${read('remote-logic.js')}; return { ${names.join(', ')} };`)();

const creds = () => ({ u: 'https://ejemplo.workers.dev', h: newId(), d: newId(), k: newKey(), n: 0 });

describe('phone and PC speak the same protocol', () => {
  it('the PC opens what the phone sealed, and the phone opens the PC answer', async () => {
    const c = creds();
    const call = phone.remoteCallFor('GET', '/api/search?q=matrix&type=movie');
    const body = await phone.buildRemoteRequest(c, 7, call);
    assert.equal(body.d, c.d);
    assert.equal(body.n, 7);
    const got = open({ key: c.k, houseId: c.h, device: c.d, direction: 'q', n: 7, iv: body.iv, c: body.c });
    assert.deepEqual(got, call);
    const reply = seal({ key: c.k, houseId: c.h, device: c.d, direction: 'r', n: 7, value: { status: 200, body: { results: [] } } });
    assert.deepEqual(await phone.openRemoteReply(c, 7, reply), { status: 200, body: { results: [] } });
  });

  it('a reply for another counter or device is not accepted', async () => {
    const c = creds();
    const reply = seal({ key: c.k, houseId: c.h, device: c.d, direction: 'r', n: 8, value: { status: 200, body: {} } });
    await assert.rejects(async () => {
      const opened = await phone.openRemoteReply(c, 7, reply);
      if (opened) throw new Error('accepted');
    });
    const body = await phone.buildRemoteRequest(c, 3, phone.remoteCallFor('GET', '/api/orders'));
    assert.equal(open({ key: c.k, houseId: c.h, device: newId(), direction: 'q', n: 3, iv: body.iv, c: body.c }), null);
    assert.equal(open({ key: c.k, houseId: c.h, device: c.d, direction: 'r', n: 3, iv: body.iv, c: body.c }), null);
  });

  it('every operation the phone can send is one the PC attends, and nothing else', () => {
    const sent = [
      phone.remoteCallFor('GET', '/api/search?q=ab&type=all'),
      phone.remoteCallFor('GET', '/api/order-profiles'),
      phone.remoteCallFor('GET', '/api/orders'),
      phone.remoteCallFor('POST', '/api/orders', { type: 'movie', id: 1, profile: 'latino' }),
      phone.remoteCallFor('POST', '/api/orders/abc/cancel'),
    ].map((call) => call.op);
    assert.deepEqual([...sent].sort(), [...OPERATIONS].sort());
  });
});
