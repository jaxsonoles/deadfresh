// Start and stop the app under test (and stand-ins): own process group, killed with all children.
import { spawn } from 'node:child_process';
import net from 'node:net';

const KILL_GRACE_MS = 2000;
const OUTPUT_LINES = 200;

/** Every process group we started and have not yet seen die. Killed on process exit as a last resort. */
const live = new Set();
let exitHookInstalled = false;
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const h of live) { try { process.kill(-h.pid, 'SIGKILL'); } catch {} }
  });
}

/** Ports handed out by freePort in this process and not yet released, so parallel workers never collide. */
const reserved = new Set();

/** A free TCP port on 127.0.0.1. */
export async function freePort() {
  for (let i = 0; i < 20; i++) {
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    });
    if (!reserved.has(port)) {
      reserved.add(port);
      setTimeout(() => reserved.delete(port), 60_000).unref();
      return port;
    }
  }
  throw new Error('Could not find a free port');
}

/** Replace every {port} in a string. */
export function withPort(s, port) {
  return typeof s === 'string' && port != null ? s.replaceAll('{port}', String(port)) : s;
}

/** True while any process of group `pgid` is alive. */
function groupAlive(pgid) {
  try { process.kill(-pgid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Spawn a shell command in its own process group.
 * @param {string} command
 * @param {{cwd?:string, env?:Record<string,string>, signal?:AbortSignal, name?:string}} [opts]
 */
export function spawnGroup(command, { cwd, env, signal, name = 'process' } = {}) {
  installExitHook();
  const lines = [];
  let partial = '';
  const push = (chunk) => {
    const parts = (partial + chunk.toString('utf8')).split(/\r?\n/);
    partial = parts.pop() ?? '';
    for (const l of parts) { lines.push(l); if (lines.length > OUTPUT_LINES) lines.shift(); }
    if (partial.length > 4000) { lines.push(partial); partial = ''; if (lines.length > OUTPUT_LINES) lines.shift(); }
  };
  const child = spawn(command, { cwd, env, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const handle = {
    name,
    pid: child.pid,
    child,
    exited: false,
    exitCode: /** @type {number|null} */ (null),
    exitSignal: /** @type {string|null} */ (null),
    stopping: false,
    /** last lines of combined stdout + stderr */
    output(n = 20) { return [...lines, ...(partial ? [partial] : [])].slice(-n); },
    /** @type {Promise<void>} */
    exitedPromise: null,
    stop: () => stopGroup(handle),
  };
  handle.exitedPromise = new Promise((resolve) => {
    child.once('exit', (code, sig) => { handle.exited = true; handle.exitCode = code; handle.exitSignal = sig; resolve(); });
    child.once('error', (err) => { lines.push(String(err?.message || err)); handle.exited = true; resolve(); });
  });
  child.stdout?.on('data', push);
  child.stderr?.on('data', push);
  if (child.pid) live.add(handle);
  if (signal) {
    const onAbort = () => { handle.stop().catch(() => {}); };
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    handle.exitedPromise.then(() => signal.removeEventListener('abort', onAbort));
  }
  return handle;
}

/**
 * Kill the whole process group we started: SIGTERM, then SIGKILL after 2 s.
 * Only ever signals -pid of a group this module spawned, and only while it is still registered.
 */
async function stopGroup(handle) {
  if (!handle.pid || !live.has(handle)) { await handle.exitedPromise; return; }
  if (handle.stopping) return handle.stopping;
  handle.stopping = (async () => {
    if (!groupAlive(handle.pid)) { live.delete(handle); await Promise.race([handle.exitedPromise, sleep(500)]); return; }
    try { process.kill(-handle.pid, 'SIGTERM'); } catch {}
    const deadline = Date.now() + KILL_GRACE_MS;
    while (Date.now() < deadline && groupAlive(handle.pid)) await sleep(50);
    if (groupAlive(handle.pid)) { try { process.kill(-handle.pid, 'SIGKILL'); } catch {} }
    const hard = Date.now() + 1000;
    while (Date.now() < hard && groupAlive(handle.pid)) await sleep(25);
    await Promise.race([handle.exitedPromise, sleep(500)]);
    live.delete(handle);
  })();
  return handle.stopping;
}

/** Does `url` answer with a status < 500 within `timeoutMs`? */
export async function answers(url, timeoutMs = 2000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    try { await res.body?.cancel(); } catch {}
    return res.status < 500;
  } catch {
    return false;
  }
}

/**
 * Does anything accept TCP connections at the host and port of `url`?
 * true: something is listening. false: refused, nothing there. null: no answer in time.
 */
export function listening(url, timeoutMs = 1000) {
  let u;
  try { u = new URL(url); } catch { return Promise.resolve(false); }
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs, () => done(null));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function abortError(signal) {
  const e = new Error('Cancelled');
  e.name = 'AbortError';
  e.cause = signal?.reason;
  return e;
}

/**
 * Start a long-running process and wait until `readyUrl` answers < 500.
 * Throws (after killing the group) with the last 20 lines of output if it exits or never gets ready.
 * Refuses to start when something already listens where `readyUrl` points: that server would answer instead.
 * @param {string} command `{port}` is replaced, PORT is set
 * @param {{cwd?:string, env?:Record<string,string>, port?:number, readyUrl?:string|null, readyTimeout?:number,
 *   signal?:AbortSignal, name?:string, inUseHint?:string}} opts `inUseHint`: what to do when the address is taken
 */
export async function startProcess(command, opts = {}) {
  const { cwd, port, readyUrl, readyTimeout = 30000, signal, name = 'The app' } = opts;
  const env = { ...(opts.env || process.env) };
  if (port != null) env.PORT = String(port);
  for (const k of Object.keys(env)) env[k] = withPort(String(env[k]), port);
  if (signal?.aborted) throw abortError(signal);
  if (readyUrl && await listening(readyUrl) === true) {
    const u = new URL(readyUrl);
    throw new Error(`${name} cannot start: another server is already running at ${u.host}. DeadFresh has to start its own copy behind its proxy, or it would be testing the wrong server. ${opts.inUseHint || 'Stop the other server and run again.'}`);
  }
  const handle = spawnGroup(withPort(command, port), { cwd, env, signal, name });
  if (!readyUrl) return handle;
  const deadline = Date.now() + readyTimeout;
  try {
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      if (handle.exited) {
        throw new Error(`${name} exited before it was ready (${handle.exitSignal ? `signal ${handle.exitSignal}` : `exit code ${handle.exitCode}`}). Command: ${withPort(command, port)}\n${tail(handle)}`);
      }
      if (await answers(readyUrl, 1500)) return handle;
      if (Date.now() > deadline) {
        throw new Error(`${name} never answered ${readyUrl} within ${Math.round(readyTimeout / 1000)} s. Command: ${withPort(command, port)}\n${tail(handle)}`);
      }
      await sleep(150);
    }
  } catch (err) {
    await handle.stop();
    throw err;
  }
}

/**
 * Run a shell command to completion (config.setup). Killed with its group on abort or timeout.
 * @param {string} command
 * @param {{cwd?:string, env?:Record<string,string>, port?:number, timeout?:number, signal?:AbortSignal, name?:string}} opts
 */
export async function runCommand(command, opts = {}) {
  const { timeout = 120000, signal, name = 'setup' } = opts;
  const handle = await startProcess(command, { ...opts, readyUrl: null, name });
  let timer;
  const timedOut = new Promise((r) => { timer = setTimeout(() => r('timeout'), timeout); });
  const res = await Promise.race([handle.exitedPromise.then(() => 'exit'), timedOut]);
  clearTimeout(timer);
  if (res === 'timeout' || signal?.aborted) {
    await handle.stop();
    if (signal?.aborted) throw abortError(signal);
    throw new Error(`${name} command did not finish within ${Math.round(timeout / 1000)} s: ${command}\n${tail(handle)}`);
  }
  // the shell is gone; make sure nothing it left behind in its group lives on
  await handle.stop();
  if (handle.exitCode !== 0) {
    throw new Error(`${name} command failed (${handle.exitSignal ? `signal ${handle.exitSignal}` : `exit code ${handle.exitCode}`}): ${command}\n${tail(handle)}`);
  }
  return handle;
}

function tail(handle) {
  const out = handle.output(20);
  return out.length ? `Last output:\n${out.map((l) => `  ${l}`).join('\n')}` : '(no output)';
}
