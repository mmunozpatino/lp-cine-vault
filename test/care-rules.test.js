// The pure rules of the care: what to do with a program given what was seen, how many times it was tried and what time it is.
// No clock and no program: time is a number the test passes in.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_ATTEMPTS, TIMING, afterAttempt, classifyAct, decide, newRecord, nextAttemptAt, observe, publicState, stoppedOnPurpose } from '../backend/care-rules.js';

const MIN = 60_000;
const down = (record, now, running = false) => observe(record, { responding: false, running }, now);
const up = (record, now) => observe(record, { responding: true }, now);

test('down counts only after two passes in a row, and a pass that answers clears the count', () => {
  let record = up(newRecord(), 0);
  record = down(record, 30_000);
  assert.equal(record.ok, true, 'one look is not enough');
  record = up(record, 60_000);
  record = down(record, 90_000);
  assert.equal(record.ok, true, 'the answer in between started the count again');
  record = down(record, 120_000);
  assert.equal(record.ok, false);
  assert.equal(publicState(record), 'down');
});

test('a program starting or stopping by itself is not judged', () => {
  let record = up(newRecord(), 0);
  record = down(record, 30_000, 'transition');
  record = down(record, 60_000, 'transition');
  assert.equal(record.downPasses, 0);
  assert.equal(record.ok, true);
});

test('the ladder: attempts at 0, 1, 5 and 15 minutes, then gave-up and one try an hour', () => {
  let record = down(down(up(newRecord(), 0), 30_000), 60_000);
  const start = 60_000;
  const times = [];
  for (let now = start; now <= start + 200 * MIN; now += 30_000) {
    record = down(record, now);
    if (decide(record, { id: 'radarr', running: false, now }).action === 'start') {
      times.push((now - start) / MIN);
      record = afterAttempt(record, 'not-responding', now);
    }
  }
  assert.deepEqual(times.slice(0, 5), [0, 1, 5, 15, 75]);
  assert.equal(times[5], 135, 'and then once an hour');
  assert.equal(MAX_ATTEMPTS, 4);
  assert.equal(publicState(record), 'gave-up');
});

test('the grace after the service started holds every attempt back', () => {
  const record = down(down(up(newRecord(), 0), 30_000), 60_000);
  assert.equal(decide(record, { id: 'radarr', now: 60_000, graceUntil: 180_000 }).action, 'none');
  assert.equal(decide(record, { id: 'radarr', now: 180_000, graceUntil: 180_000 }).action, 'start');
});

test('ten minutes in a row working bring the count back to zero; a shorter stay does not', () => {
  let record = down(down(up(newRecord(), 0), 30_000), 60_000);
  record = afterAttempt(record, 'ok', 60_000);
  assert.equal(record.attempts, 1);
  record = up(record, 60_000 + 9 * MIN);
  assert.equal(record.attempts, 1);
  record = up(record, 60_000 + 10 * MIN);
  assert.equal(record.attempts, 0);
  assert.equal(record.lastAttemptAt, null);
  // It fell before the ten minutes: the count goes on.
  let flapping = afterAttempt(down(down(up(newRecord(), 0), 30_000), 60_000), 'ok', 60_000);
  flapping = up(flapping, 60_000 + 5 * MIN);
  flapping = down(down(flapping, 6 * MIN + 60_000), 7 * MIN + 60_000);
  assert.equal(flapping.attempts, 1);
});

test('on but not answering: after 5 minutes it is stopped and started, and only radarr, sonarr, prowlarr and bazarr', () => {
  let record = up(newRecord(), 0);
  for (let now = 30_000; now <= 4 * MIN + 30_000; now += 30_000) record = down(record, now, true);
  for (const id of ['radarr', 'sonarr', 'prowlarr', 'bazarr']) assert.equal(decide(record, { id, running: true, now: 4 * MIN + 30_000 }).action, 'none', `${id} still waits`);
  record = down(record, 5 * MIN + 30_000, true);
  for (const id of ['radarr', 'sonarr', 'prowlarr', 'bazarr']) assert.equal(decide(record, { id, running: true, now: 5 * MIN + 30_000 }).action, 'restart', id);
  for (const id of ['qbittorrent', 'jellyfin']) assert.equal(decide(record, { id, running: true, now: 5 * MIN + 30_000 }).action, 'none', `${id} is never forced alone`);
});

test('nothing is done to a program that is fine, unseen, or not confirmed down', () => {
  assert.equal(decide(newRecord(), { id: 'radarr', now: 1e9 }).action, 'none');
  assert.equal(decide(up(newRecord(), 0), { id: 'radarr', now: 1e9 }).action, 'none');
  assert.equal(decide(down(up(newRecord(), 0), 30_000), { id: 'radarr', now: 1e9 }).action, 'none');
  assert.equal(nextAttemptAt(up(newRecord(), 0), 5), null);
});

test('stopped on purpose is "all" or the program in "parts"', () => {
  assert.equal(stoppedOnPurpose({ all: { at: 'x', ids: [] }, parts: {} }, 'radarr'), true);
  assert.equal(stoppedOnPurpose({ all: null, parts: { radarr: 'x' } }, 'radarr'), true);
  assert.equal(stoppedOnPurpose({ all: null, parts: { radarr: 'x' } }, 'sonarr'), false);
  assert.equal(stoppedOnPurpose({ all: null, parts: {} }, 'sonarr'), false);
  assert.equal(stoppedOnPurpose(null, 'sonarr'), false);
  assert.equal(publicState(newRecord(), { stopped: true }), 'stopped');
  assert.equal(publicState(newRecord()), 'unknown');
  assert.equal(publicState(up(newRecord(), 0), { restarting: true }), 'restarting');
});

test('what an act says is told apart: busy, aborted, permission, already running and plain failure', () => {
  assert.equal(classifyAct({ status: 200, ok: true }), 'ok');
  assert.equal(classifyAct({ status: 409, ok: false, code: 'busy' }), 'busy');
  assert.equal(classifyAct({ status: 200, ok: false, code: 'aborted' }), 'aborted');
  assert.equal(classifyAct({ status: 200, ok: false, code: 'permission' }), 'permission');
  assert.equal(classifyAct({ status: 200, ok: false, code: 'already-running' }), 'not-responding');
  assert.equal(classifyAct({ status: 200, ok: false, code: 'not-responding' }), 'not-responding');
  assert.equal(classifyAct({ status: 200, ok: false, code: 'failed' }), 'failed');
  assert.equal(classifyAct(null), 'failed');
  assert.equal(TIMING.confirmPasses, 2);
});
