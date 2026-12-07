// The Telegram reader on its own: what it confirms, how it backs off, and that stopping always cuts it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { abortableSleep, startTelegramPoller } from '../../backend/bot/agent/simple.js';
import { TOKEN, abortError } from './fakes.js';

const reply = (data, status = 200) => Response.json(data, { status });

/** A fetch that answers from a list, one per call, and then hangs until it is aborted. */
function scripted(answers) {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    const next = answers.shift();
    if (next) return typeof next === 'function' ? next() : next;
    return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(abortError()), { once: true }));
  };
  return { fetchImpl, bodies };
}

const instant = async () => {};

test('confirms what it handled with the next call, and an update that breaks is not read again', async () => {
  const { fetchImpl, bodies } = scripted([
    reply({ ok: true, result: [{ update_id: 10 }, { update_id: 11 }] }),
    reply({ ok: true, result: [] }),
  ]);
  const seen = [];
  const offsets = [];
  const poller = startTelegramPoller({
    token: TOKEN,
    fetchImpl,
    sleep: instant,
    deliver: async (update) => {
      seen.push(update.update_id);
      if (update.update_id === 10) throw new Error('boom');
    },
    onOffset: (offset) => offsets.push(offset),
  });
  while (bodies.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  await poller.stop();
  assert.deepEqual(seen, [10, 11]);
  assert.deepEqual(offsets, [11, 12]);
  assert.deepEqual(bodies.map((body) => body.offset), [0, 12, 12]);
  assert.equal(bodies[0].timeout, 0, 'the first read does not wait');
  assert.equal(bodies[1].timeout, 50);
});

test('stopping cuts a read that never ends and the wait after it', async () => {
  const { fetchImpl } = scripted([]);
  const poller = startTelegramPoller({ token: TOKEN, fetchImpl });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const began = Date.now();
  await poller.stop();
  assert.ok(Date.now() - began < 500);
  // An early end of the wait too: a 10-minute sleep ends when it is aborted.
  const controller = new AbortController();
  const sleeping = abortableSleep(600_000, controller.signal);
  controller.abort();
  await sleeping;
});

test('a 409 backs off more every time, up to two minutes, and reports other-pc once', async () => {
  const conflict = () => reply({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }, 409);
  const waits = [];
  const states = [];
  const { fetchImpl, bodies } = scripted(Array.from({ length: 7 }, () => conflict));
  const poller = startTelegramPoller({
    token: TOKEN,
    fetchImpl,
    report: (state) => states.push(state),
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  while (bodies.length < 8) await new Promise((resolve) => setTimeout(resolve, 5));
  await poller.stop();
  assert.deepEqual(waits.slice(0, 7), [10_000, 20_000, 40_000, 80_000, 120_000, 120_000, 120_000]);
  assert.deepEqual(states, ['other-pc']);
});

test('a webhook, a rejected token and 429 wait their own times', async () => {
  const waits = [];
  const states = [];
  const { fetchImpl, bodies } = scripted([
    reply({ ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active" }, 409),
    reply({ ok: false, error_code: 401, description: 'Unauthorized' }, 401),
    reply({ ok: false, error_code: 429, parameters: { retry_after: 7 } }, 429),
  ]);
  const poller = startTelegramPoller({ token: TOKEN, fetchImpl, report: (s) => states.push(s), sleep: async (ms) => void waits.push(ms) });
  while (bodies.length < 4) await new Promise((resolve) => setTimeout(resolve, 5));
  await poller.stop();
  assert.deepEqual(waits.slice(0, 3), [60_000, 300_000, 7000]);
  assert.deepEqual(states, ['webhook', 'token']);
});

test('no internet is reported, and the error text (it holds the address with the token) is never passed on', async () => {
  const lines = [];
  const states = [];
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    if (calls === 1) throw new TypeError(`request to ${url} failed`);
    return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(abortError()), { once: true }));
  };
  const poller = startTelegramPoller({ token: TOKEN, fetchImpl, sleep: instant, log: (line) => lines.push(line), report: (s) => states.push(s) });
  while (calls < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  await poller.stop();
  assert.deepEqual(states, ['offline']);
  assert.equal(lines.join('\n').includes(TOKEN), false);
  assert.equal(lines.join('\n').includes('api.telegram.org'), false);
});

test('after stopping, nothing is reported or delivered any more', async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const delivered = [];
  const states = [];
  const { fetchImpl } = scripted([() => gate.then(() => reply({ ok: true, result: [{ update_id: 1 }] }))]);
  const poller = startTelegramPoller({ token: TOKEN, fetchImpl, sleep: instant, deliver: async (u) => void delivered.push(u), report: (s) => states.push(s) });
  const stopping = poller.stop();
  release();
  await stopping;
  assert.deepEqual(delivered, []);
  assert.deepEqual(states, []);
});
