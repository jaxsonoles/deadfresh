// The runner: baseline journeys, then one case per journey x host x fault. See docs/ARCHITECTURE.md "Runner".
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createProxy as realCreateProxy } from '../proxy/index.mjs';
import { ensureCA as realEnsureCA } from '../proxy/ca.mjs';
import { proxyEnv } from '../proxy/env.mjs';
import { findLeaks as realFindLeaks } from '../proxy/leaks.mjs';
import { FAULTS } from '../proxy/faults.mjs';
import { answers, freePort, listening, runCommand, startProcess, withPort } from './app.mjs';
import { addSkipped, errorText, readKeep, runJourney, withCeiling } from './journey.mjs';
import { isPainted, observePage, trackPainted } from './observe.mjs';
import { installCursor } from './cursor.mjs';
import { ffmpegPaths } from '../clips/probe.mjs';

const WRITE_INTERVAL_MS = 250;
const INFLIGHT_GRACE_MS = 1500;
/** Measured: Playwright's first video frame lands ~40-110 ms after newPage() resolves (screencast start + first frame). */
const VIDEO_START_LAG_MS = 60;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** non-enumerable slot on a Case holding real clock times (never written to report.json) */
const RAW = Symbol('raw');

/** What the cut looks like in plain words, per fault. */
const CUT_PHRASE = {
  down: 'goes down',
  hang: 'stops answering',
  error: 'starts answering with errors',
  garbage: 'starts sending nonsense',
  ghost: 'starts losing its replies',
  slow: 'slows to a crawl',
  limit: 'starts rate limiting',
};

export function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, ''); }

export function caseId(journeyName, host, fault) { return `${slug(journeyName)}--${host}--${fault}`; }

export function newRunId(outDir, d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  let id = base; let n = 2;
  while (outDir && existsSync(path.join(outDir, 'runs', id))) id = `${base}-${n++}`;
  return id;
}

function globRe(glob) {
  const g = String(glob).trim().toLowerCase();
  return new RegExp('^' + g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
}
const matchesAny = (host, globs) => (globs || []).some((g) => globRe(g).test(host));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

/** Throttled, atomic, ordered writer: at most one write per 250 ms, the last state always lands. */
function makeWriter(file, snapshot) {
  let timer = null; let last = 0; let chain = Promise.resolve();
  const write = () => {
    last = Date.now();
    let json;
    try { json = JSON.stringify(snapshot(), null, 2); } catch { return chain; }
    chain = chain.then(() => atomicWrite(file, json)).catch(() => {});
    return chain;
  };
  return {
    save() {
      if (timer) return;
      timer = setTimeout(() => { timer = null; write(); }, Math.max(0, WRITE_INTERVAL_MS - (Date.now() - last)));
    },
    async flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      await write();
    },
  };
}

function totalsOf(run) {
  const t = { fail: 0, warn: 0, pass: 0, pending: 0, crashed: 0 };
  for (const k of run.cases) {
    if (k.status === 'pending' || k.status === 'running') t.pending++;
    else if (k.status === 'crashed') t.crashed++;
    else if (k.verdict && t[k.verdict] !== undefined) t[k.verdict]++;
  }
  return t;
}

function blankCase({ id, journey, host, role, fault, cutAt }) {
  return {
    id, journey, host, role, fault, cutAt, status: 'pending', verdict: null, reached: null, completed: null,
    headline: null, findings: [], steps: [], traffic: [], events: [], kept: {}, finalText: null,
    startedAt: null, durationMs: null, clip: null, poster: null, strip: null, fixPrompt: null,
  };
}

const fallbackRoles = {
  guessRole: () => 'other',
  ROLES: { payments: 'payments company', email: 'email company', maps: 'map', analytics: 'analytics service', auth: 'sign-in service', orders: 'order system', cdn: 'content network', ai: 'AI service', other: 'outside service' },
};

async function loadDeps(deps = {}) {
  const d = { ...deps };
  d.createProxy ??= realCreateProxy;
  d.ensureCA ??= realEnsureCA;
  d.findLeaks ??= realFindLeaks;
  if (!d.browser && !d.chromium) d.chromium = (await import('playwright')).chromium;
  if (d.makeClip === undefined) {
    try { d.makeClip = (await import('../clips/index.mjs')).makeClip; } catch (err) { d.makeClip = async () => { throw new Error(`clips module unavailable: ${errorText(err)}`); }; }
  }
  if (d.writeReportHtml === undefined) {
    try { d.writeReportHtml = (await import('../report/index.mjs')).writeReportHtml; } catch { d.writeReportHtml = null; }
  }
  if (!d.checks) {
    try { d.checks = await import('./checks.mjs'); } catch (err) { d.checksError = err; d.checks = null; }
  }
  if (!d.roles) {
    try { d.roles = await import('./roles.mjs'); } catch { d.roles = fallbackRoles; }
  }
  return d;
}

/**
 * Normal runs only: learn which outside hosts each journey touches.
 * @param {{config:any, onEvent?:Function, signal?:AbortSignal, runId?:string, deps?:object}} opts
 */
export function discover(opts) { return orchestrate({ ...opts, mode: 'discover' }); }

/**
 * Baseline, then every journey x host x fault case.
 * @param {{config:any, only?:{hosts?:string[], faults?:string[], journeys?:string[], cases?:string[]}, onEvent?:Function,
 *   signal?:AbortSignal, runId?:string, deps?:object}} opts
 */
export function rehearse(opts) { return orchestrate({ ...opts, mode: 'rehearse' }); }

async function orchestrate({ config, only = {}, onEvent, signal, runId, deps, mode }) {
  const d = await loadDeps(deps);
  const outDir = config.outDir || path.join(config.rootDir || process.cwd(), '.deadfresh');
  runId ||= newRunId(outDir);
  const runDir = path.join(outDir, 'runs', runId);
  await fs.mkdir(runDir, { recursive: true });

  const caseFilter = only.cases?.length ? new Set(only.cases) : null;
  let journeys = config.journeys;
  if (only.journeys?.length) journeys = journeys.filter((j) => only.journeys.includes(j.name));
  if (caseFilter) journeys = journeys.filter((j) => [...caseFilter].some((id) => id.startsWith(`${slug(j.name)}--`)));
  let faults = only.faults?.length ? [...only.faults] : [...config.faults];
  // A case found earlier with --fault slow must be re-checkable even when slow is not in config.faults.
  if (caseFilter) faults = [...new Set([...caseFilter].map((id) => id.split('--').at(-1)))].filter((f) => FAULTS[f] && (!only.faults?.length || only.faults.includes(f)));

  const run = {
    id: runId, name: config.name, status: 'discovering', problem: null,
    startedAt: new Date().toISOString(), finishedAt: null, configPath: config.configPath ?? null,
    hosts: [], faults, journeys: journeys.map((j) => j.name), baseline: {}, cases: [], leaks: [],
    totals: { fail: 0, warn: 0, pass: 0, pending: 0, crashed: 0 },
  };
  /** live traffic per running case: case -> {traffic, t0} */
  const live = new Map();
  const snapshot = () => {
    for (const [k, s] of live) k.traffic = relTraffic(s.traffic, s.t0);
    run.totals = totalsOf(run);
    return run;
  };
  const writer = makeWriter(path.join(runDir, 'report.json'), snapshot);
  const notify = (ev) => { try { onEvent?.({ runId, ...ev }); } catch {} };
  const save = (ev) => { writer.save(); if (ev) notify(ev); };
  await writer.flush();
  try { await atomicWrite(path.join(outDir, 'latest'), runId); } catch {}
  notify({ type: 'run', status: run.status });

  const ac = new AbortController();
  const onAbort = () => ac.abort(signal?.reason);
  if (signal?.aborted) ac.abort(); else signal?.addEventListener('abort', onAbort, { once: true });

  const env = { config, d, runDir, signal: ac.signal, live, save, notify, browser: null, ca: null, run };
  let standIn = null; let ownBrowser = null;
  try {
    env.ca = await d.ensureCA(path.join(outDir, 'ca'));
    if (config.standIns?.start) {
      const s = config.standIns;
      let readyUrl = null;
      try { if (s.ready) readyUrl = new URL(s.ready).href; } catch {}
      try {
        standIn = await startProcess(s.start, {
          cwd: s.cwd ? path.resolve(config.rootDir || process.cwd(), s.cwd) : config.cwd,
          env: { ...process.env }, readyUrl, readyTimeout: config.readyTimeout, signal: ac.signal, name: 'The stand-ins',
        });
      } catch (err) {
        if (ac.signal.aborted) throw err;
        return await finish('baseline-failed', `The stand-ins (standIns.start) did not start: ${err.message}`);
      }
    }
    if (d.browser) env.browser = d.browser;
    // Playwright would exit the process on Ctrl-C before the report is closed; the abort signal shuts the browser down instead.
    else env.browser = ownBrowser = await d.chromium.launch({ headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });

    // ---- baseline ----
    const problems = [];
    for (const j of journeys) {
      if (ac.signal.aborted) break;
      const b = blankCase({ id: `${slug(j.name)}--baseline`, journey: j.name, host: null, role: null, fault: null, cutAt: null });
      run.baseline[j.name] = b;
      save({ type: 'case', caseId: b.id, status: 'pending' });
      await runCase(env, b, { journey: j, isBaseline: true, makeClips: mode === 'rehearse' });
      if (ac.signal.aborted) break;
      const p = baselineProblem(j, b);
      if (p) problems.push(p);
    }
    if (ac.signal.aborted) return await finish('cancelled');

    run.hosts = hostsOf(run, config, d.roles);
    const blocked = blockedHosts(run);
    if (blocked.length) {
      problems.unshift(`The normal journey tried to write to ${list(blocked)}, and DeadFresh blocked ${blocked.length === 1 ? 'it' : 'them'} because nobody said ${blocked.length === 1 ? 'it is' : 'they are'} safe to write to. DeadFresh presses buttons twice on purpose, so it never sends writes to a real account. Point ${blocked.length === 1 ? 'that host' : 'those hosts'} at a sandbox or stand-in with \`upstreams\` in ${config.configPath ? path.basename(config.configPath) : 'deadfresh.config.mjs'}, or list ${blocked.length === 1 ? 'it' : 'them'} in \`allowWrites\` once you are sure ${blocked.length === 1 ? 'it is' : 'they are'} a test account.`);
    }
    if (problems.length) return await finish('baseline-failed', problems.join(' '));

    if (mode === 'discover') return await finish('done');

    // ---- cases, written up front as pending ----
    for (const j of journeys) {
      const b = run.baseline[j.name];
      const hosts = hostList(b.traffic, config).filter((h) => !only.hosts?.length || matchesAny(h, only.hosts));
      for (const host of hosts) {
        for (const fault of faults) {
          const id = caseId(j.name, host, fault);
          if (caseFilter && !caseFilter.has(id)) continue;
          const role = run.hosts.find((h) => h.host === host)?.role || 'other';
          run.cases.push(blankCase({ id, journey: j.name, host, role, fault, cutAt: config.cutAt || 'start' }));
        }
      }
    }
    const missing = caseFilter ? [...caseFilter].filter((id) => !run.cases.some((k) => k.id === id)) : [];
    if (missing.length) {
      run.cases = [];
      return await finish('baseline-failed', `DeadFresh could not set up ${missing.length === 1 ? 'the case' : 'the cases'} ${list(missing.map((id) => `"${id}"`))}: ${missing.map((id) => missingReason(id, config, run)).join(' ')} Nothing was tested.`);
    }
    run.status = 'running';
    await writer.flush();
    notify({ type: 'run', status: run.status });

    const byName = new Map(journeys.map((j) => [j.name, j]));
    let next = 0;
    const workers = Math.max(1, config.port !== undefined ? 1 : (config.workers || 1));
    const worker = async () => {
      while (!ac.signal.aborted) {
        const k = run.cases[next++];
        if (!k) return;
        await runCase(env, k, { journey: byName.get(k.journey), baselineCase: run.baseline[k.journey], isBaseline: false, makeClips: true });
      }
    };
    await Promise.all(Array.from({ length: Math.min(workers, run.cases.length) }, worker));
    return await finish(ac.signal.aborted ? 'cancelled' : 'done');
  } catch (err) {
    if (ac.signal.aborted) return await finish('cancelled');
    return await finish('baseline-failed', `DeadFresh could not run: ${errorText(err)}`);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (ownBrowser) await withCeiling(() => ownBrowser.close(), 10000, () => new Error('browser close timed out')).catch(() => {});
    if (standIn) await standIn.stop().catch(() => {});
  }

  async function finish(status, problem) {
    for (const k of run.cases) if (k.status === 'running') resetPending(k);
    run.status = status;
    if (problem) run.problem = problem;
    run.finishedAt = new Date().toISOString();
    await fs.rm(path.join(runDir, '.video-tmp'), { recursive: true, force: true }).catch(() => {});
    await fs.rmdir(path.join(runDir, 'videos')).catch(() => {}); // only if empty
    await writer.flush();
    notify({ type: 'run', status });
    if (d.writeReportHtml) { try { await d.writeReportHtml(runDir); } catch {} }
    return run;
  }
}

function resetPending(k) {
  Object.assign(k, blankCase(k), { id: k.id, journey: k.journey, host: k.host, role: k.role, fault: k.fault, cutAt: k.cutAt });
}

const list = (xs) => xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;

function baselineProblem(j, b) {
  if (b.status === 'crashed') return `The normal "${j.name}" journey could not run: ${b.error || b.headline}`;
  if (!b.completed) {
    const failed = b.steps.find((s) => s.status === 'failed');
    const where = failed ? `at step "${failed.name}": ${failed.error}` : `: ${b.error || 'the journey code threw'}`;
    return `The normal "${j.name}" journey failed ${where}. DeadFresh needs every journey to pass with all services up before it breaks one. Fix the journey or the app and run again.`;
  }
  return null;
}

/** Why a requested case id produced no case, in one sentence. */
function missingReason(id, config, run) {
  const parts = String(id).split('--');
  if (parts.length !== 3) return `"${id}" should look like <journey>--<host>--<fault>.`;
  const [j, host, fault] = parts;
  const journey = (config.journeys || []).find((x) => slug(x.name) === j);
  if (!journey) return `No journey in the config is called "${j}".`;
  if (!FAULTS[fault]) return `"${fault}" is not a fault DeadFresh knows (${Object.keys(FAULTS).join(', ')}).`;
  if (run.baseline[journey.name] && !hostList(run.baseline[journey.name].traffic, config).includes(host)) return `The normal "${journey.name}" journey did not contact ${host} this time, or the config leaves it out. Run deadfresh discover to see the hosts it contacts now.`;
  return `It was left out by the other filters (host or fault) given with it.`;
}

function blockedHosts(run) {
  const set = new Set();
  for (const b of Object.values(run.baseline)) for (const e of b.traffic || []) if (e.blocked) set.add(e.host);
  return [...set];
}

/** Outside hosts in a traffic list, after hosts.only / hosts.ignore. */
function hostList(traffic, config) {
  const seen = [];
  for (const e of traffic || []) {
    if (!e.host || seen.includes(e.host)) continue;
    if (config.hosts?.only?.length && !matchesAny(e.host, config.hosts.only)) continue;
    if (matchesAny(e.host, config.hosts?.ignore)) continue;
    seen.push(e.host);
  }
  return seen;
}

function roleOf(host, config, roles) {
  const r = config.hosts?.roles || {};
  if (r[host]) return r[host];
  for (const [g, role] of Object.entries(r)) if (g.includes('*') && globRe(g).test(host)) return role;
  try { return roles.guessRole(host) || 'other'; } catch { return 'other'; }
}

function hostsOf(run, config, roles) {
  /** @type {Map<string, any>} */
  const out = new Map();
  for (const b of Object.values(run.baseline)) {
    const allowed = new Set(hostList(b.traffic, config));
    // order by real clock times: case times are clamped at the video start
    const raw = b[RAW] || { traffic: b.traffic || [], stepStarts: (b.steps || []).map((x) => ({ name: x.name, at: x.startedAt })) };
    for (const e of raw.traffic) {
      if (!allowed.has(e.host)) continue;
      let h = out.get(e.host);
      if (!h) out.set(e.host, (h = { host: e.host, role: roleOf(e.host, config, roles), sources: [], requests: 0, writes: 0, firstStep: null }));
      if (!h.sources.includes(e.source)) h.sources.push(e.source);
      h.requests++;
      if (WRITE_METHODS.has(e.method)) h.writes++;
      if (!h.firstStep) h.firstStep = stepAt(raw.stepStarts, e.t);
    }
  }
  return [...out.values()];
}

function stepAt(stepStarts, t) {
  let name = null;
  for (const s of stepStarts || []) if (s.at != null && s.at <= t + 1) name = s.name;
  return name;
}

function relTraffic(entries, t0) {
  // the first ~60 ms of a case happen before the video's first frame: they show as 0
  return entries.map((e) => ({ ...e, t: Math.max(0, e.t - t0) }));
}

async function waitUntil(cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(50); }
  return cond();
}

/**
 * Run one case (or a baseline). Never throws: failures become status 'crashed'; abort resets the case to 'pending'.
 */
async function runCase(env, kase, { journey, baselineCase = null, isBaseline, makeClips }) {
  const { config, d, runDir, signal, live, save, notify, browser, ca } = env;
  const patience = config.patience || 8000;
  const host = kase.host; const fault = kase.fault; const cutAt = kase.cutAt || 'start';
  const state = { traffic: [], t0: Date.now(), stepStarts: [] };
  Object.defineProperty(kase, RAW, { value: state, enumerable: false, configurable: true });
  const startMs = Date.now();
  live.set(kase, state);
  kase.status = 'running';
  kase.startedAt = new Date().toISOString();
  save({ type: 'case', caseId: kase.id, status: 'running' });

  const now = () => Math.max(0, Date.now() - state.t0);
  const emit = (type, text, t = now()) => {
    kase.events.push({ t, type, text });
    save({ type: 'event', caseId: kase.id, event: { t, type, text } });
  };

  let proxy = null; let app = null; let context = null; let page = null; let video = null; let leakTimer = null;
  let crashed = null;
  // Closing a context while newPage() is still pending can leave newPage() hanging forever,
  // so only close it here once the page exists; earlier phases check the signal themselves.
  const onAbort = () => {
    if (page) context?.close().catch(() => {});
    app?.stop().catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    if (signal.aborted) throw new Error('Cancelled');
    proxy = await d.createProxy({
      ca, upstreams: config.upstreams || {}, allowWrites: config.allowWrites || [],
      idempotencyHeaders: config.idempotencyHeaders,
      onRequest: (e) => {
        const at = state.traffic.indexOf(e);
        // Chromium refuses our certificate once per connection, then retries it under ignoreHTTPSErrors: not a request.
        if (e.source === 'browser' && e.note === 'tls-rejected') { if (at >= 0) state.traffic.splice(at, 1); return; }
        if (at < 0) state.traffic.push(e);
        save();
      },
    });
    const port = config.port ?? await freePort();
    const baseUrl = withPort(config.url, port);
    const readyUrl = new URL(withPort(config.ready || '/', port), baseUrl).href;
    const appEnv = { ...process.env, ...proxyEnv(proxy.serverUrl, ca) };
    for (const [k, v] of Object.entries(config.env || {})) appEnv[k] = String(v);
    if (config.setup) await runCommand(config.setup, { cwd: config.cwd, env: appEnv, port, signal, name: 'The setup command' });
    if (signal.aborted) throw new Error('Cancelled');
    if (config.start) {
      const file = config.configPath ? path.basename(config.configPath) : 'deadfresh.config.mjs';
      const inUseHint = config.port !== undefined
        ? `Stop the other server (often your own dev server), or remove port from ${file} and use {port} in url and start, so DeadFresh picks a free port.`
        : `Stop the other server (often your own dev server), or use {port} in url and start in ${file}, so DeadFresh picks a free port.`;
      app = await startProcess(config.start, { cwd: config.cwd, env: appEnv, port, readyUrl, readyTimeout: config.readyTimeout || 30000, signal, name: 'The app', inUseHint });
    } else {
      const ok = await waitUntilAsync(() => answers(readyUrl, 1500), config.readyTimeout || 30000, signal);
      if (!ok) throw new Error(`Nothing answers at ${readyUrl}. Start your app first, or set start in the config.`);
    }

    if (isBaseline && app?.pid) {
      const sample = async () => {
        try {
          const found = await d.findLeaks(app.pid, proxy.ports || []);
          for (const l of found || []) {
            if (!env.run.leaks.some((x) => x.pid === l.pid && x.remote === l.remote)) env.run.leaks.push(l);
          }
        } catch {}
      };
      await sample();
      leakTimer = setInterval(sample, 1000);
      env.leakSample = sample;
    }

    const videoDir = path.join(runDir, '.video-tmp');
    context = await browser.newContext({
      baseURL: baseUrl,
      viewport: config.viewport || { width: 1280, height: 720 },
      proxy: { server: proxy.browserUrl },
      ignoreHTTPSErrors: true,
      recordVideo: { dir: videoDir, size: config.viewport || { width: 1280, height: 720 } },
    });
    context.setDefaultTimeout(patience);
    context.setDefaultNavigationTimeout(patience);
    await installCursor(context);
    const painted = await trackPainted(context);
    if (signal.aborted) throw new Error('Cancelled');
    page = await context.newPage();
    // the video starts with the page: its first frame arrives shortly after newPage() resolves
    state.t0 = Date.now() + VIDEO_START_LAG_MS;
    video = page.video();
    if (signal.aborted) throw new Error('Cancelled');

    let cutT = null;
    const cut = () => {
      if (isBaseline || cutT !== null || !host || !fault) return;
      proxy.setFault(host, fault, { slowMs: config.slowMs });
      cutT = now();
      emit('cut', `${host} ${CUT_PHRASE[fault] || `fails (${FAULTS[fault]?.label || fault})`}`, cutT);
    };
    if (cutAt === 'start') cut();

    /** what the normal run showed at the end of every step, so the checks know which words are new */
    const seen = [];
    const res = await runJourney({
      journey, page, baseUrl, patience, now, signal, emit, steps: kase.steps,
      onStepStart: (name) => { state.stepStarts.push({ name, at: Date.now() }); if (name === cutAt) cut(); save(); },
      onStepDone: isBaseline ? async () => {
        const text = await withCeiling(() => page.evaluate(() => document.body?.innerText || ''), 1000, () => new Error('page text timed out')).catch(() => '');
        if (text) seen.push(text.replace(/\s+/g, ' ').trim().slice(0, 8000));
      } : undefined,
    });
    if (signal.aborted) throw new Error('Cancelled');
    if (!isBaseline) addSkipped(kase.steps, baselineCase?.steps);

    let atFailure = null; let afterReload = null; let final;
    const kept = {};
    if (!res.completed) {
      atFailure = await observePage(page, { now, lastPainted: painted.last });
      final = atFailure;
      emit('reload', 'User reloads the page');
      await withCeiling(() => page.reload({ timeout: patience, waitUntil: 'load' }), patience + 1000, () => new Error('reload timed out')).catch(() => {});
      // a reload that never paints leaves the old page on screen: nothing the user can see has changed
      const shows = await isPainted(page);
      for (const [name, fn] of res.keeps) {
        const r = shows ? await readKeep(fn, { page, baseUrl }) : null;
        kept[name] = { before: res.kept[name] ?? null, after: shows ? (r.ok ? r.value : null) : (res.kept[name] ?? null) };
      }
      afterReload = await observePage(page, { now, lastPainted: painted.last });
    } else {
      final = await observePage(page, { now, lastPainted: painted.last });
      for (const name of res.keeps.keys()) kept[name] = { before: res.kept[name] ?? null, after: null };
    }
    kase.kept = kept;
    kase.completed = res.completed;
    kase.finalText = final.text;
    if (signal.aborted) throw new Error('Cancelled');

    // let in-flight requests finish so duplicate and orphan evidence is complete
    await waitUntil(() => state.traffic.every((e) => e.durationMs != null), INFLIGHT_GRACE_MS);
    if (env.leakSample) await env.leakSample();
    const appExited = app ? app.exited : false;
    // Alive unless nothing listens any more: a slow reply or an error page while the host is broken is not a crash.
    const appAnswers = await listening(readyUrl, 2000) !== false;
    const traffic = relTraffic(state.traffic, state.t0);
    const reached = isBaseline ? null : traffic.some((e) => e.host === host && e.faulted);
    kase.reached = reached;

    const custom = [];
    if (!isBaseline && typeof config.check === 'function') {
      const add = (severity) => (title, detail) => { custom.push({ severity, title: String(title ?? ''), detail: detail == null ? '' : String(detail) }); };
      try {
        await withCeiling(() => config.check({ page, traffic, baseline: baselineCase, fault, host, completed: res.completed, fail: add('fail'), warn: add('warn') }),
          patience, () => new Error(`took longer than ${patience} ms`));
      } catch (err) {
        custom.push({ severity: 'warn', title: 'The custom check in the config failed', detail: errorText(err) });
      }
    }

    const observation = {
      completed: res.completed, steps: kase.steps, traffic, host, fault, reached, cutT,
      atFailure, afterReload, final, kept, appExited, appAnswers, custom,
    };

    if (isBaseline) {
      kase.observation = { ...observation, seen };
      kase.verdict = res.completed ? 'pass' : 'fail';
      kase.headline = res.completed ? 'The normal journey works' : `The normal journey fails${res.failedStep ? ` at "${res.failedStep}"` : ''}`;
      if (!res.completed) kase.error = res.error;
      kase.findings = [];
    } else {
      if (!d.checks) throw new Error(`The checks module is not available: ${errorText(d.checksError)}`);
      const role = kase.role || 'other';
      const label = d.roles?.ROLES?.[role] || role;
      // never-contacted hosts still go through evaluate: the app may have crashed anyway, and the config's own check always counts
      const findings = d.checks.evaluate(observation, baselineCase, { role, label, hosts: env.run.hosts }) || [];
      kase.findings = findings;
      kase.verdict = d.checks.verdictOf(findings);
      kase.headline = !reached && !findings.length
        ? `The app never contacted ${host} after the cut, so the customer would not notice`
        : d.checks.headlineOf(findings, observation);
      for (const f of findings) emit('finding', f.title, typeof f.t === 'number' ? f.t : now());
      try { kase.fixPrompt = kase.verdict === 'pass' ? null : d.checks.fixPromptOf(kase, { configPath: config.configPath }); } catch { kase.fixPrompt = null; }
    }
    kase.events.sort((x, y) => x.t - y.t);
    emit('end', kase.headline || (kase.verdict === 'pass' ? 'Passed' : 'Failed'));
  } catch (err) {
    if (!signal.aborted) {
      crashed = err;
      kase.error = String(err?.message || err);
      kase.headline = `DeadFresh could not run this case: ${errorText(err)}`;
      kase.verdict = null;
      if (page) emit('end', kase.headline);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (leakTimer) clearInterval(leakTimer);
    env.leakSample = null;
    if (context) await withCeiling(() => context.close(), 15000, () => new Error('context close timed out')).catch(() => {});
    if (app) await app.stop().catch(() => {});
    if (proxy) await proxy.close().catch(() => {});
    kase.traffic = relTraffic(state.traffic, state.t0);
    live.delete(kase);
  }

  if (signal.aborted) {
    if (video) video.delete().catch(() => {});
    resetPending(kase);
    save({ type: 'case', caseId: kase.id, status: 'pending' });
    return;
  }

  // clip: defensive, a failure here never loses the case
  let raw = null;
  if (video) {
    try {
      const src = await withCeiling(() => video.path(), 5000, () => new Error('no video path'));
      raw = path.join(runDir, 'videos', `${kase.id}.webm`);
      await fs.mkdir(path.dirname(raw), { recursive: true });
      await fs.rename(src, raw);
    } catch { raw = null; }
  }
  if (raw) {
    const rel = path.relative(runDir, raw).split(path.sep).join('/');
    if (makeClips && typeof d.makeClip === 'function') {
      try {
        const r = await d.makeClip({ video: raw, case: kase, outDir: runDir, browser, ...ffmpegPaths() });
        kase.clip = r?.clip ?? rel; kase.poster = r?.poster ?? null; kase.strip = r?.strip ?? null;
        if (r?.clip) await fs.rm(raw, { force: true }).catch(() => {});
      } catch (err) {
        kase.clip = rel;
        kase.events.push({ t: now(), type: 'clip-failed', text: `The clip could not be made: ${errorText(err)}` });
      }
    } else {
      kase.clip = rel;
    }
  }
  kase.durationMs = Date.now() - startMs;
  kase.status = crashed ? 'crashed' : 'done';
  save({ type: 'case', caseId: kase.id, status: kase.status, verdict: kase.verdict });
  notify({ type: 'case-done', caseId: kase.id, verdict: kase.verdict, status: kase.status });
}

async function waitUntilAsync(cond, ms, signal) {
  const end = Date.now() + ms;
  for (;;) {
    if (signal?.aborted) return false;
    if (await cond()) return true;
    if (Date.now() > end) return false;
    await sleep(200);
  }
}
