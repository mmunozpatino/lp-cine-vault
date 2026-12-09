// Fakes for the tests of the care (Autocuidado): a world with programs that go up and down, a clock the test moves by hand, timers
// that never fire by themselves and files in memory. Nothing here touches a real program, folder or service; all names are invented.
import { createCare } from '../backend/care.js';
import { CARED_IDS } from '../backend/care-rules.js';

export const MIN = 60_000;
export const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);
export const FOLDERS = { movies: 'D:\\Media\\Peliculas', series: 'D:\\Media\\Series', downloads: 'D:\\Media\\Descargas' };
export const OURS = ['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent'];

const missing = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

/** Timers that only fire when the test says so. */
export function fakeTimers() {
  let next = 0;
  const pending = new Map();
  return {
    pending,
    setTimeout(fn, ms) {
      const id = ++next;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
  };
}

/**
 * A world: `programs[id] = { up, service, version }` (`service` is what the look says about the Windows service when it is down:
 * true, false, 'transition' or null). `act` and `probe` are logged in `calls`. `actResult(id, action)` can be replaced to make
 * an act fail; by default start brings the program up and stop takes it down.
 */
export function makeWorld({ setup = { state: 'done', mode: 'install', installedByUs: OURS, folders: FOLDERS }, enabledFile = null, ids = CARED_IDS } = {}) {
  const world = {
    time: T0,
    calls: [],
    programs: Object.fromEntries(ids.map((id) => [id, { up: true, service: false, version: '1.0.0' }])),
    control: { all: null, parts: {} },
    features: { enabled: { servers: {}, functions: { control: true } } },
    setup,
    installed: new Set(ids),
    dirs: new Set(Object.values(FOLDERS)),
    busy: new Set(),
    controlBusy: false,
    files: new Map(),
    repairCalls: [],
    repairResult: null,
    dirsCalls: 0,
    logs: [],
    actHook: null,
  };
  if (enabledFile !== null) world.files.set('data/care.json', enabledFile);
  world.actResult = (id, action) => {
    const program = world.programs[id];
    if (action === 'start') program.up = true;
    else program.up = false;
    return { status: 200, ok: true, state: program.up ? 'ok' : 'down' };
  };
  return world;
}

export function makeCare(world, extra = {}) {
  const timers = fakeTimers();
  const deps = {
    probe: async (id) => {
      world.calls.push(['probe', id]);
      const program = world.programs[id];
      const look = { state: program.up ? 'ok' : 'down', version: program.version, running: program.up ? null : program.service };
      await world.afterLook?.(id);
      return look;
    },
    act: async (id, action, options = {}) => {
      world.calls.push(['act', id, action]);
      if (world.actHook) await world.actHook(id, action, options);
      return world.actResult(id, action, options);
    },
    readControlState: () => structuredClone(world.control),
    features: () => world.features,
    readSetup: async () => (world.setup ? structuredClone(world.setup) : null),
    installed: (id) => world.installed.has(id),
    dirExists: async (folder) => {
      world.dirsCalls += 1;
      return world.dirs.has(folder);
    },
    repair: async (request) => {
      world.repairCalls.push([...request.ids]);
      return world.repairResult ? world.repairResult(request.ids) : { results: request.ids.map((id) => ({ id, status: 'done', changed: false })) };
    },
    busy: world.busy,
    isControlBusy: () => world.controlBusy,
    now: () => world.time,
    timers,
    files: {
      read(file) {
        if (!world.files.has(file)) throw missing();
        return world.files.get(file);
      },
      write(file, text) {
        if (world.failWrites) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        world.files.set(file, text);
      },
    },
    dataDir: 'data',
    log: { info: (m) => world.logs.push(['info', m]), warn: (m) => world.logs.push(['warn', m]), error: (m) => world.logs.push(['error', m]) },
    settleMs: 0,
    stopWaitMs: 40,
    ...extra,
  };
  const care = createCare(deps);
  return { care, timers, deps };
}

/** Runs a pass every 30 s until `ms` have gone by (the real timer does this), and returns how many passes it ran. */
export async function advance(world, care, ms, step = 30_000) {
  let passes = 0;
  for (let left = ms; left > 0; left -= step) {
    world.time += Math.min(step, left);
    await care.pass();
    passes += 1;
  }
  return passes;
}

export const actsOf = (world, action = null) => world.calls.filter((call) => call[0] === 'act' && (action === null || call[2] === action));
export const noProgramCalls = (world) => world.calls.length === 0 && world.repairCalls.length === 0 && world.dirsCalls === 0;
