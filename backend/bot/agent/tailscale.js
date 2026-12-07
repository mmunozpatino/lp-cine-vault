// Reports the PC's addresses for /info, and connects or disconnects Tailscale for /tailscale.
// Only the fixed commands below run, with the full path to Tailscale's own program: nothing from
// a request is ever passed on. Only private LAN addresses and Tailscale's own address leave the PC.
import { execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';

const TAILSCALE = 'C:\\Program Files\\Tailscale\\tailscale.exe';
const UP_TIMEOUT_S = 30;
const EXEC_TIMEOUT_MS = 45_000;
const ACTIONS = {
  up: ['up', `--timeout=${UP_TIMEOUT_S}s`],
  down: ['down'],
};
const BACKEND_STATES = { Running: 'connected', Stopped: 'disconnected', NeedsLogin: 'needs_login', NeedsMachineAuth: 'needs_login' };

const octets = (ip) => ip.split('.').map(Number);
const isPrivateLan = (ip) => {
  const [a, b] = octets(ip);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
};
const isTailscale = (ip) => {
  const [a, b] = octets(ip);
  return a === 100 && b >= 64 && b <= 127;
};

export function localIps(interfaces = networkInterfaces()) {
  const found = [];
  for (const addresses of Object.values(interfaces)) {
    for (const a of addresses ?? []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && isPrivateLan(a.address)) found.push(a.address);
    }
  }
  return [...new Set(found)].slice(0, 4);
}

function realExec(args) {
  return new Promise((resolve, reject) => {
    execFile(TAILSCALE, args, { timeout: EXEC_TIMEOUT_MS, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

export async function readInfo({ exec = realExec, interfaces } = {}) {
  let tailscale = 'missing';
  let tailscaleIp = null;
  try {
    const status = JSON.parse(await exec(['status', '--json']));
    tailscale = BACKEND_STATES[status.BackendState] ?? 'missing';
    if (tailscale === 'connected') tailscaleIp = (status.Self?.TailscaleIPs ?? []).find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) && isTailscale(ip)) ?? null;
  } catch {
    // Not installed, its service stopped, or no answer: reported as "missing".
  }
  return { localIps: localIps(interfaces), tailscaleIp, tailscale };
}

const DEFAULT_JELLYFIN_PORT = 8096;

// Jellyfin's port for the /info links, only when it isn't the usual one: an older mailbox rejects
// unknown fields, so the default case stays exactly as before.
function withJellyfinPort(info, jellyfinPort) {
  const port = jellyfinPort?.();
  return port && port !== DEFAULT_JELLYFIN_PORT ? { ...info, jellyfinPort: port } : info;
}

const withoutJellyfinPort = ({ jellyfinPort, ...info }) => info;

// If the mailbox is older and refuses the extra field, the rest still gets through.
async function sendInfo(mailbox, method, path, body, strip) {
  try {
    return await mailbox(method, path, body);
  } catch (err) {
    const stripped = strip(body);
    if (err.status !== 400 || JSON.stringify(stripped) === JSON.stringify(body)) throw err;
    return mailbox(method, path, stripped);
  }
}

export async function runTailscaleOnce({ mailbox, exec = realExec, interfaces, state, jellyfinPort }) {
  const { command } = await mailbox('GET', '/api/tailscale');
  if (command && Object.hasOwn(ACTIONS, command.action)) {
    let ok = false;
    let reason;
    try {
      await exec(ACTIONS[command.action]);
    } catch {
      reason = 'failed'; // never the error text: only fixed words leave the PC
    }
    const info = withJellyfinPort(await readInfo({ exec, interfaces }), jellyfinPort);
    // The result comes from checking Tailscale, not from the command having run.
    ok = info.tailscale === (command.action === 'up' ? 'connected' : 'disconnected');
    if (!ok && (info.tailscale === 'needs_login' || info.tailscale === 'missing')) reason = info.tailscale;
    const result = { id: command.id, ok, ...(ok ? {} : { reason: reason ?? 'failed' }), info };
    await sendInfo(mailbox, 'POST', '/api/tailscale/result', result, (body) => ({ ...body, info: withoutJellyfinPort(body.info) }));
    state.infoSignature = JSON.stringify(info);
    state.infoSentAt = Date.now();
    return;
  }
  const info = withJellyfinPort(await readInfo({ exec, interfaces }), jellyfinPort);
  const signature = JSON.stringify(info);
  // Sent again every minute even if nothing changed, so /info can tell the PC is still on.
  if (signature === state.infoSignature && Date.now() - (state.infoSentAt ?? 0) < 60_000) return;
  await sendInfo(mailbox, 'PUT', '/api/info', info, withoutJellyfinPort);
  state.infoSignature = signature;
  state.infoSentAt = Date.now();
}
