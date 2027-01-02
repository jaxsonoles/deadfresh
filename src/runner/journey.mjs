// Walk one scripted journey: step(), keep(), patience, one impatient retry, skipped steps after a failure.

const KEEP_CAP_MS = 1000;
/** The ceiling fires just after the page's own timeout, so Playwright's more precise error wins when it is the cause. */
const CEILING_GRACE_MS = 150;

/** Private sentinel thrown out of journey.run() once a step has finally failed. */
class StopJourney extends Error {
  constructor() { super('DeadTest stopped the journey after a failed step'); this.name = 'StopJourney'; }
}

class StepTimeout extends Error {
  constructor(name, ms) { super(`"${name}" was still not done after ${fmtSeconds(ms)}, the user's patience`); this.name = 'StepTimeout'; }
}

function fmtSeconds(ms) { return `${Math.round(ms / 100) / 10} s`; }

const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

/** Short, single-line error text without Playwright's call log. */
export function errorText(err) {
  let s = String(err?.message || err || 'failed').slice(0, 20_000);
  s = s.split(/\n\s*(Call log|=+ logs =+)/)[0];
  s = s.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim();
  return s.length > 300 ? s.slice(0, 297) + '...' : s;
}

/**
 * Run `fn` with a hard time ceiling. The losing promise is caught so it cannot become an unhandled rejection.
 * @template T
 * @param {() => Promise<T>|T} fn
 * @param {number} ms
 * @param {() => Error} onTimeout
 * @returns {Promise<T>}
 */
export function withCeiling(fn, ms, onTimeout) {
  let timer;
  let p;
  try { p = Promise.resolve(fn()); } catch (err) { p = Promise.reject(err); }
  p.catch(() => {});
  const ceiling = new Promise((_, reject) => { timer = setTimeout(() => reject(onTimeout()), ms); });
  return Promise.race([p, ceiling]).finally(() => clearTimeout(timer));
}

/** Normalize a keep value into something small and JSON-safe. */
function keepValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim().slice(0, 500);
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  try { const s = JSON.stringify(v); return s && s.length <= 2000 ? JSON.parse(s) : String(s).slice(0, 2000); } catch { return String(v).slice(0, 500); }
}

/**
 * Read one keep value. Never hangs (1 s cap) and never throws: undefined means "could not read".
 * @param {Function} fn
 * @param {object} arg
 */
export async function readKeep(fn, arg, capMs = KEEP_CAP_MS) {
  try {
    const v = await withCeiling(() => fn(arg), capMs, () => new Error('keep timed out'));
    return { ok: true, value: keepValue(v) };
  } catch (err) {
    return { ok: false, value: null, error: errorText(err) };
  }
}

/**
 * Run a journey.
 * @param {object} o
 * @param {{name:string, run:Function}} o.journey
 * @param {import('playwright').Page} o.page
 * @param {string} o.baseUrl
 * @param {number} o.patience ms; also the hard ceiling of each step attempt
 * @param {() => number} o.now ms since video start
 * @param {(type:string, text:string) => void} [o.emit]
 * @param {(stepName:string) => void|Promise<void>} [o.onStepStart] called as a step begins (used for cutAt)
 * @param {(stepName:string) => void|Promise<void>} [o.onStepDone] called after a step succeeds
 * @param {AbortSignal} [o.signal]
 * @param {number} [o.keepCapMs]
 * @param {object[]} [o.steps] array to fill with Step records as they happen
 * @returns {Promise<{completed:boolean, steps:object[], kept:Record<string,any>, keeps:Map<string,Function>, failedStep:string|null, error:string|null}>}
 */
export async function runJourney(o) {
  const { journey, page, baseUrl, patience, now, signal } = o;
  const emit = o.emit || (() => {});
  const keepCapMs = o.keepCapMs ?? KEEP_CAP_MS;
  /** @type {object[]} filled live, so a caller can show progress */
  const steps = o.steps || [];
  /** @type {Map<string, Function>} */
  const keeps = new Map();
  /** @type {Record<string, any>} latest successfully read value per keep */
  const kept = {};
  /** @type {Set<Promise>} */
  const pendingReads = new Set();
  let failed = null;
  let stopError = null;

  const readOne = (name, fn) => {
    const p = readKeep(fn, { page, baseUrl }, keepCapMs).then((r) => { if (r.ok && !failed) kept[name] = r.value; });
    pendingReads.add(p);
    p.finally(() => pendingReads.delete(p));
    return p;
  };
  const readAll = () => Promise.all([...keeps].map(([n, fn]) => readOne(n, fn)));

  function keep(name, fn) {
    if (typeof name !== 'string' || typeof fn !== 'function') return;
    keeps.set(name, fn);
    if (!failed) readOne(name, fn);
  }

  async function step(name, fn, opts = {}) {
    name = String(name);
    if (failed || signal?.aborted) {
      steps.push({ name, status: 'skipped', attempts: 0, startedAt: null, endedAt: null, error: null });
      throw new StopJourney();
    }
    if (pendingReads.size) await Promise.all([...pendingReads]);
    const rec = { name, status: 'running', attempts: 0, startedAt: now(), endedAt: null, error: null };
    steps.push(rec);
    emit('step', name);
    if (o.onStepStart) await o.onStepStart(name);
    const maxAttempts = opts?.retry ? 2 : 1;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) emit('retry', `User tries "${name}" again`);
      rec.attempts = attempt;
      try {
        if (signal?.aborted) throw new Error('Cancelled');
        await withCeiling(() => fn({ page, baseUrl }), patience + CEILING_GRACE_MS, () => new StepTimeout(name, patience));
        rec.status = attempt > 1 ? 'ok-on-retry' : 'ok';
        rec.endedAt = now();
        await readAll();
        if (o.onStepDone) await o.onStepDone(name);
        return;
      } catch (err) {
        lastErr = err;
        if (signal?.aborted) break;
      }
    }
    rec.status = 'failed';
    rec.endedAt = now();
    rec.error = signal?.aborted ? 'Cancelled' : errorText(lastErr);
    failed = name;
    if (!signal?.aborted) emit('step-failed', `Customer gives up: "${name}" never finished`);
    stopError = new StopJourney();
    throw stopError;
  }

  let error = null;
  try {
    await journey.run({ page, step, keep, baseUrl });
  } catch (err) {
    if (!(err instanceof StopJourney)) {
      // an error thrown by journey code outside any step
      error = errorText(err);
      if (!failed) {
        failed = '(journey code)';
        if (!signal?.aborted) emit('step-failed', `Journey code: ${error}`);
      }
    }
  }
  if (pendingReads.size) await Promise.all([...pendingReads]);
  const completed = !failed && !signal?.aborted && steps.every((s) => s.status === 'ok' || s.status === 'ok-on-retry');
  const failedRec = steps.find((s) => s.status === 'failed');
  return { completed, steps, kept, keeps, failedStep: failedRec ? failedRec.name : failed, error: failedRec?.error ?? error };
}

/** Add the baseline's later step names as `skipped` after the steps that actually ran. */
export function addSkipped(steps, baselineSteps = []) {
  const names = new Set(steps.map((s) => s.name));
  for (const b of baselineSteps) {
    if (names.has(b.name)) continue;
    steps.push({ name: b.name, status: 'skipped', attempts: 0, startedAt: null, endedAt: null, error: null });
  }
  return steps;
}

export { sleep };
