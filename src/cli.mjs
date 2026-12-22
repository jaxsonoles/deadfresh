// deadfresh CLI. Also exports the run-reading and formatting helpers the MCP server uses.
import { existsSync, readFileSync, readdirSync, writeFileSync, renameSync, mkdirSync, appendFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, ConfigError, FAULT_IDS, closest } from './config.mjs';
import { ffmpegPaths } from './clips/probe.mjs';

export const COMMANDS = ['init', 'discover', 'run', 'ci', 'panel', 'mcp', 'accept', 'show', 'help'];
const FLAGS = {
  config: 'string', host: 'list', fault: 'list', case: 'list', journey: 'list', 'cut-at': 'string', workers: 'int',
  json: 'bool', panel: 'bool', 'run-id': 'string', run: 'string', port: 'int', help: 'bool', version: 'bool', 'no-color': 'bool',
};
const SHORT = { h: 'help', v: 'version', c: 'config' };
export const FALLBACK_LABELS = { down: 'Down', hang: 'Hangs', error: 'Errors', garbage: 'Nonsense', ghost: 'Lost reply', slow: 'Slow', limit: 'Rate limited' };

export class UsageError extends Error { constructor(m) { super(m); this.name = 'UsageError'; } }

export const HELP = `deadfresh: rehearse the day one of your providers goes dark.

Usage: deadfresh <command> [flags]

Commands
  init              inspect this project, write a draft deadfresh.config.mjs, print MCP install lines
  discover          walk the journeys once and list the outside hosts they touch
  run               break each host in turn and film what the customer sees
  ci                like run, exits 1 only for failures not in deadfresh.known.json, writes .deadfresh/junit.xml
  show <caseId>     findings, timeline, fix prompt and clip of one case
  accept <caseId>   record a case's current failures in deadfresh.known.json
  panel             open the local panel (http://127.0.0.1:4747)
  mcp               run the MCP server on stdio (for coding agents)

Flags
  --config <path>   config file (default: deadfresh.config.mjs found upward)
  --host <h,...>    only these hosts        --fault <f,...>    only these faults
  --journey <name>  only these journeys     --case <id>        only this case
  --cut-at <step>   break the host when this step starts (default: start)
  --workers <n>     cases in parallel       --panel            also open the panel
  --json            print only the final Run as JSON
  --run <runId>     with show/accept: look in this run (default: latest)

Exit codes: 0 clean, 1 failing cases (ci: only new ones), 2 could not run.`;

/**
 * Parse argv into a command, positionals and flags. Throws UsageError with suggestions.
 * @param {string[]} argv
 */
export function parseFlags(argv) {
  const flags = {}; const args = []; let command = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('-') && a !== '-') {
      let name; let value;
      if (a.startsWith('--')) { const eq = a.indexOf('='); name = eq > 0 ? a.slice(2, eq) : a.slice(2); value = eq > 0 ? a.slice(eq + 1) : undefined; }
      else { name = SHORT[a.slice(1)]; if (!name) throw new UsageError(`Unknown flag ${a}. Valid short flags: ${Object.keys(SHORT).map((s) => `-${s}`).join(', ')}`); }
      if (name.startsWith('no-') && FLAGS[name] === undefined && FLAGS[name.slice(3)] === 'bool') { flags[name.slice(3)] = false; continue; }
      const type = FLAGS[name];
      if (!type) {
        const near = closest(name, Object.keys(FLAGS));
        throw new UsageError(`Unknown flag --${name}.${near ? ` Did you mean --${near}?` : ''} Run deadfresh --help for the list.`);
      }
      if (type === 'bool') {
        if (value !== undefined && !['true', 'false', '1', '0'].includes(value)) throw new UsageError(`--${name} takes no value.`);
        flags[name] = value === undefined ? true : value === 'true' || value === '1';
        continue;
      }
      if (value === undefined) {
        value = argv[i + 1];
        if (value === undefined || (value.startsWith('--') && value.length > 2)) throw new UsageError(`--${name} needs a value. Example: --${name} ${exampleValue(name)}`);
        i++;
      }
      if (type === 'int') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new UsageError(`--${name} must be a whole number above 0 (got "${value}"). Example: --${name} ${exampleValue(name)}`);
        flags[name] = n;
      } else if (type === 'list') {
        const parts = value.split(',').map((s) => s.trim()).filter(Boolean);
        if (!parts.length) throw new UsageError(`--${name} needs a value. Example: --${name} ${exampleValue(name)}`);
        flags[name] = [...(flags[name] || []), ...parts];
      } else flags[name] = value;
      continue;
    }
    if (command === null) {
      if (!COMMANDS.includes(a)) {
        const near = closest(a, COMMANDS);
        throw new UsageError(`Unknown command "${a}".${near ? ` Did you mean "${near}"?` : ''} Commands: ${COMMANDS.join(', ')}`);
      }
      command = a;
    } else args.push(a);
  }
  if (command === null) command = flags.version ? 'version' : 'help';
  if ((command === 'show' || command === 'accept') && !args[0]) throw new UsageError(`deadfresh ${command} needs a case id. Example: deadfresh ${command} checkout--api.stripe.com--ghost`);
  return { command, args, flags };
}

function exampleValue(name) {
  return { config: 'deadfresh.config.mjs', host: 'api.stripe.com', fault: 'ghost', case: 'checkout--api.stripe.com--ghost', journey: 'Checkout', 'cut-at': "'Pay'", workers: '2', 'run-id': '20260101-120000', run: '20260101-120000', port: '4747' }[name] || 'value';
}

export function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, ''); }

// ---------- runs on disk ----------

export function runsDir(outDir) { return path.join(outDir, 'runs'); }

export function readJsonFile(p) {
  for (let i = 0; i < 2; i++) {
    try { return JSON.parse(readFileSync(p, 'utf8')); } catch (err) { if (err.code === 'ENOENT') return null; }
  }
  return null;
}

/** Run ids with a report.json, newest first. */
export function listRuns(outDir) {
  const dir = runsDir(outDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((id) => existsSync(path.join(dir, id, 'report.json'))).sort().reverse();
}

export function latestRunId(outDir) {
  try { const id = readFileSync(path.join(outDir, 'latest'), 'utf8').trim(); if (id && existsSync(path.join(runsDir(outDir), id, 'report.json'))) return id; } catch { /* none */ }
  return listRuns(outDir)[0] || null;
}

export function readRun(outDir, runId) {
  const id = runId || latestRunId(outDir);
  if (!id) return null;
  return readJsonFile(path.join(runsDir(outDir), id, 'report.json'));
}

/** Find a case by id: in runId if given, else newest run that has it. */
export function findCase(outDir, caseId, runId) {
  const ids = runId ? [runId] : listRuns(outDir);
  for (const id of ids) {
    const run = readJsonFile(path.join(runsDir(outDir), id, 'report.json'));
    const c = run?.cases?.find((x) => x.id === caseId);
    if (c) return { run, case: c, runDir: path.join(runsDir(outDir), id) };
  }
  return null;
}

export function writeJsonAtomic(p, data) {
  mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, p);
}

const TERMINAL = new Set(['done', 'baseline-failed', 'cancelled']);
export function isTerminal(status) { return TERMINAL.has(status); }

/** New run id YYYYMMDD-HHmmss, with a -2, -3 suffix if that folder already exists. */
export function newRunId(outDir, d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  let id = base; let n = 2;
  while (outDir && existsSync(path.join(runsDir(outDir), id))) id = `${base}-${n++}`;
  return id;
}

// ---------- labels and formatting ----------

let faultsCache = null;
export async function faultLabels() {
  if (faultsCache) return faultsCache;
  faultsCache = { ...FALLBACK_LABELS };
  try {
    const m = await import('./proxy/faults.mjs');
    for (const [id, f] of Object.entries(m.FAULTS || {})) if (f?.label) faultsCache[id] = f.label;
  } catch { /* proxy not there yet */ }
  return faultsCache;
}

export function colors(enabled) {
  const w = (code) => (s) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return { red: w(31), green: w(32), yellow: w(33), dim: w(2), bold: w(1), cyan: w(36) };
}

export function mark(verdict, c, words) {
  if (words) return verdict === 'fail' ? 'FAIL' : verdict === 'warn' ? 'WARN' : verdict === 'pass' ? 'PASS' : '....';
  return verdict === 'fail' ? c.red('✗') : verdict === 'warn' ? c.yellow('!') : verdict === 'pass' ? c.green('✓') : c.dim('·');
}

export function caseHeadline(k) {
  if (k.headline) return k.headline;
  if (k.status === 'crashed') return 'The case crashed before it finished';
  if (k.verdict === 'pass') return k.reached === false ? 'Host was never contacted' : 'Failed politely';
  return k.verdict || k.status || '';
}

/** One live line per case. */
export function caseLine(k, labels, { color = false, words = !color } = {}) {
  const c = colors(color);
  return `${mark(k.verdict, c, words)} ${k.host}  ${c.bold(labels[k.fault] || k.fault)}  ${caseHeadline(k)}`;
}

/** Run totals, counted from the cases when the run does not carry them. */
export function totalsOf(run) {
  if (run?.totals && typeof run.totals.fail === 'number') return { crashed: 0, ...run.totals };
  const t = { fail: 0, warn: 0, pass: 0, pending: 0, crashed: 0 };
  for (const k of run?.cases || []) {
    if (k.status === 'crashed' && !k.verdict) t.crashed++;
    else if (k.verdict === 'fail') t.fail++;
    else if (k.verdict === 'warn') t.warn++;
    else if (k.verdict === 'pass') t.pass++;
    else t.pending++;
  }
  return t;
}

export function fmtT(ms) {
  const s = Math.max(0, Number(ms) || 0) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
}

/** Summary grouped by host. */
export function summaryText(run, labels, { color = false, reportPath } = {}) {
  const c = colors(color); const words = !color;
  const out = [];
  if (run.status === 'baseline-failed') {
    out.push(`${c.red('Could not rehearse:')} ${run.problem || 'the normal journey failed.'}`);
    if (reportPath) out.push(`Report: ${reportPath}`);
    return out.join('\n');
  }
  const byHost = new Map();
  for (const k of run.cases || []) { if (!byHost.has(k.host)) byHost.set(k.host, []); byHost.get(k.host).push(k); }
  out.push('');
  out.push(c.bold(`${run.name || 'DeadFresh'}: ${(run.cases || []).length} cases`));
  for (const [host, cases] of byHost) {
    const n = (v) => cases.filter((k) => k.verdict === v).length;
    const role = cases[0].role || (run.hosts || []).find((h) => h.host === host)?.role;
    const crashed = cases.filter((k) => k.status === 'crashed' && !k.verdict).length;
    out.push(`${c.bold(host)}${role ? c.dim(` (${role})`) : ''}  ${c.red(`${n('fail')} fail`)}  ${c.yellow(`${n('warn')} warn`)}  ${c.green(`${n('pass')} pass`)}${crashed ? `  ${c.red(`${crashed} could not be tested`)}` : ''}`);
    for (const k of cases) if (k.verdict === 'fail' || k.verdict === 'warn' || k.status === 'crashed') {
      out.push(`  ${mark(k.verdict || 'fail', c, words)} ${(labels[k.fault] || k.fault).padEnd(12)} ${k.journey}: ${caseHeadline(k)}  ${c.dim(k.id)}`);
    }
  }
  const t = totalsOf(run);
  out.push('');
  out.push(`Total: ${c.red(`${t.fail ?? 0} fail`)}, ${c.yellow(`${t.warn ?? 0} warn`)}, ${c.green(`${t.pass ?? 0} pass`)}${t.crashed ? `, ${c.red(`${t.crashed} could not be tested`)}` : ''}${t.pending ? `, ${t.pending} not run` : ''}${run.status === 'cancelled' ? ' (cancelled)' : ''}`);
  if (t.crashed) out.push(c.red(`DeadFresh could not test ${t.crashed === 1 ? 'one case' : `${t.crashed} cases`}, so this is not a clean result.`));
  if ((run.leaks || []).length) out.push(c.yellow(`${run.leaks.length} connection(s) bypassed the proxy, so those hosts were not tested: ${run.leaks.map((l) => l.remote).slice(0, 5).join(', ')}`));
  const firstFail = (run.cases || []).find((k) => k.verdict === 'fail') || (run.cases || []).find((k) => k.status === 'crashed');
  if (firstFail) out.push(`Details and fix prompt: deadfresh show ${firstFail.id}`);
  if (reportPath) out.push(`Report: ${reportPath}`);
  return out.join('\n');
}

export function stepsText(k) {
  return (k.steps || []).map((s) => `  ${fmtT(s.startedAt)}  ${s.status.padEnd(11)} ${s.name}${s.attempts > 1 ? ` (${s.attempts} tries)` : ''}${s.error ? `: ${String(s.error).split('\n')[0].slice(0, 160)}` : ''}`).join('\n');
}

export function eventsText(k, max = 40) {
  const ev = [...(k.events || [])].sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0)).slice(0, max).map((e) => `  ${fmtT(e.t)}  ${e.text || e.type}`);
  if ((k.events || []).length > max) ev.push(`  ... ${(k.events.length - max)} more`);
  return ev.join('\n');
}

/** `deadfresh show` text. */
export function showText(found, labels) {
  const { run, case: k, runDir } = found;
  const out = [];
  out.push(`${(k.verdict || k.status).toUpperCase()}  ${k.id}`);
  out.push(`${k.journey}: ${k.host}${k.role ? ` (${k.role})` : ''} ${labels[k.fault] || k.fault}, cut at ${k.cutAt || 'start'}. Run ${run.id}.`);
  out.push(`What the customer sees: ${caseHeadline(k)}`);
  if (k.reached === false) out.push('The broken host was never contacted in this case.');
  out.push('', 'Findings');
  out.push((k.findings || []).length ? k.findings.map((f) => `  ${f.severity.toUpperCase()} ${f.check}: ${f.title}${f.detail ? `\n       ${f.detail}` : ''}`).join('\n') : '  none');
  const kept = Object.entries(k.kept || {});
  if (kept.length) { out.push('', 'Kept state'); for (const [n, v] of kept) out.push(`  ${n}: before ${JSON.stringify(v.before)}, after ${JSON.stringify(v.after)}`); }
  out.push('', 'Steps', stepsText(k) || '  none');
  out.push('', 'Timeline', eventsText(k) || '  none');
  if (k.fixPrompt) out.push('', 'Fix prompt', k.fixPrompt);
  if (k.clip) out.push('', `Clip: ${path.join(runDir, k.clip)}`);
  if (k.strip) out.push(`Strip: ${path.join(runDir, k.strip)}`);
  return out.join('\n');
}

export function githubSummary(run, diff, labels) {
  const rows = [];
  const status = new Map();
  for (const f of diff.newFailures) status.set(f.caseId, 'new failure');
  for (const f of diff.accepted) status.set(f.caseId, 'accepted');
  for (const k of run.cases || []) {
    const bad = k.verdict === 'fail' || k.status === 'crashed';
    if (!bad && k.verdict !== 'warn') continue;
    rows.push(`| ${bad ? 'FAIL' : 'WARN'} | ${k.host} | ${labels[k.fault] || k.fault} | ${k.journey} | ${caseHeadline(k).replace(/\|/g, '\\|')} | ${status.get(k.id) || k.verdict} |`);
  }
  const t = totalsOf(run);
  const lines = [`### DeadFresh: ${run.name || ''}`, '', `${t.fail ?? 0} fail, ${t.warn ?? 0} warn, ${t.pass ?? 0} pass${t.crashed ? `, ${t.crashed} could not be tested` : ''}. ${diff.newFailures.length} new failure(s).`, ''];
  if (run.status === 'baseline-failed') lines.push(`Could not rehearse: ${run.problem || 'the normal journey failed.'}`, '');
  if (rows.length) lines.push('| Verdict | Host | Fault | Journey | What the customer sees | Status |', '|---|---|---|---|---|---|', ...rows, '');
  if (diff.fixed.length) lines.push(`Now fixed (remove from deadfresh.known.json): ${diff.fixed.map((f) => `\`${f.caseId}\``).join(', ')}`, '');
  return lines.join('\n') + '\n';
}

// ---------- selection validation ----------

/** Hosts, steps and case ids known from earlier runs and the config. */
export function knownValues(config) {
  const journeys = (config.journeys || []).map((j) => j.name);
  const hosts = new Set(); const steps = new Set(); const cases = new Set();
  let sawRun = false;
  for (const id of listRuns(config.outDir).slice(0, 10)) {
    const run = readJsonFile(path.join(runsDir(config.outDir), id, 'report.json'));
    if (!run) continue;
    for (const h of run.hosts || []) hosts.add(h.host);
    for (const b of Object.values(run.baseline || {})) for (const s of b?.steps || []) steps.add(s.name);
    for (const k of run.cases || []) cases.add(k.id);
    if ((run.hosts || []).length) sawRun = true;
  }
  // Hosts named in the config are valid too, once a discovery tells us the rest.
  if (sawRun) for (const h of [...Object.keys(config.hosts?.roles || {}), ...Object.keys(config.upstreams || {})]) if (!h.includes('*')) hosts.add(h);
  return { journeys, faults: FAULT_IDS, hosts: [...hosts], steps: [...steps], cases: [...cases], sawRun };
}

function listText(valid) { return `${valid.slice(0, 30).join(', ')}${valid.length > 30 ? ', ...' : ''}`; }

function checkValues(flag, values, valid, what) {
  if (!values || !valid.length) return;
  for (const v of values) {
    if (v.includes('*') && flag === 'host') continue;
    if (!valid.includes(v)) {
      const near = closest(v, valid);
      throw new UsageError(`Unknown ${what} "${v}" for --${flag}.${near ? ` Did you mean "${near}"?` : ''}\n  Valid: ${listText(valid)}`);
    }
  }
}

const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Validate --host/--fault/--journey/--case/--cut-at against what exists and build runner options.
 * @returns {{only: {hosts?:string[], faults?:string[], journeys?:string[], cases?:string[]}, cutAt?: string, notes: string[]}}
 */
export function validateSelection(flags, config) {
  const kv = knownValues(config);
  const notes = [];
  checkValues('fault', flags.fault, kv.faults, 'fault');
  checkValues('journey', flags.journey, kv.journeys, 'journey');
  if (flags.host?.length && !kv.sawRun) notes.push('No discovery yet, so --host is not checked. Run deadfresh discover to list hosts.');
  else checkValues('host', flags.host, kv.hosts, 'host');
  if (flags['cut-at'] && flags['cut-at'] !== 'start') {
    if (kv.steps.length) checkValues('cut-at', [flags['cut-at']], ['start', ...kv.steps], 'step');
    else notes.push('No baseline yet, so --cut-at is not checked against step names.');
  }
  for (const id of flags.case || []) {
    if (kv.cases.includes(id)) continue;
    const near = kv.cases.length ? closest(id, kv.cases) : null;
    const valid = kv.cases.length ? `\n  Valid: ${listText(kv.cases)}` : '';
    const parts = id.split('--');
    if (parts.length !== 3) {
      throw new UsageError(`Case id "${id}" should look like <journey>--<host>--<fault>, for example ${slug(kv.journeys[0] || 'checkout')}--api.stripe.com--ghost.${near ? ` Did you mean "${near}"?` : ''}${valid}`);
    }
    const [j, h, f] = parts;
    if (!FAULT_IDS.includes(f)) throw new UsageError(`Case "${id}" names an unknown fault "${f}".${near ? ` Did you mean "${near}"?` : ''} Valid faults: ${FAULT_IDS.join(', ')}${valid}`);
    if (kv.journeys.length && !kv.journeys.some((name) => squash(name) === squash(j))) throw new UsageError(`Case "${id}" names an unknown journey "${j}". Journeys: ${kv.journeys.map(slug).join(', ')}${valid}`);
    if (kv.sawRun && !kv.hosts.includes(h)) throw new UsageError(`Case "${id}" names an unknown host "${h}".${near ? ` Did you mean "${near}"?` : ''} Hosts: ${listText(kv.hosts)}${valid}`);
  }
  const only = {};
  if (flags.host) only.hosts = flags.host;
  if (flags.fault) only.faults = flags.fault;
  if (flags.journey) only.journeys = flags.journey;
  if (flags.case) only.cases = flags.case;
  return { only, cutAt: flags['cut-at'], notes };
}

// ---------- preflight ----------

/** Missing tools with exact install instructions. [] when all good. */
export async function preflight({ ffmpeg = true, browser = true, env = process.env } = {}) {
  const problems = [];
  if (env.DEADFRESH_SKIP_PREFLIGHT === '1') return problems;
  if (ffmpeg) {
    const { ffmpegPath, ffprobePath } = ffmpegPaths(env);
    const works = (bin) => { const r = spawnSync(bin, ['-version'], { stdio: 'ignore' }); return !r.error && r.status === 0; };
    const how = process.platform === 'darwin' ? 'brew install ffmpeg' : process.platform === 'win32' ? 'winget install Gyan.FFmpeg' : 'sudo apt-get install -y ffmpeg   (Fedora: sudo dnf install ffmpeg)';
    if (!works(ffmpegPath)) {
      problems.push(`ffmpeg is not installed or not on PATH${env.FFMPEG_PATH ? ` (FFMPEG_PATH is ${env.FFMPEG_PATH})` : ''}. It turns recordings into clips. Install it: ${how}`);
    } else if (!works(ffprobePath)) {
      problems.push(`ffprobe was not found at ${ffprobePath}. It comes with ffmpeg and measures the recordings. Install the full ffmpeg package (${how}), or set FFPROBE_PATH to where ffprobe is.`);
    }
  }
  if (browser) {
    try {
      const { chromium } = await import('playwright');
      // Launching is the only check that also accepts a headless-shell-only install.
      const missing = await chromium.launch({ headless: true }).then((b) => b.close().then(() => false), (e) => /Executable doesn't exist/i.test(String(e?.message)));
      if (missing) problems.push(`The Playwright Chromium browser is missing. Install it: npx playwright install chromium${process.platform === 'linux' ? '   (on a fresh Linux box: npx playwright install --with-deps chromium)' : ''}`);
    } catch {
      problems.push('The playwright package is missing. Install it in the deadfresh folder: npm install');
    }
  }
  return problems;
}

// ---------- lazy modules ----------

async function lazy(spec, what) {
  try { return await import(spec); } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && String(err.message).includes(path.basename(spec))) throw new Error(`${what} is not available yet (${spec} is missing).`);
    throw err;
  }
}
/** The runner module. DEADFRESH_RUNNER (absolute path) swaps in another one, used by tests. */
export function loadRunner(env = process.env) {
  const alt = env.DEADFRESH_RUNNER;
  return lazy(alt ? (path.isAbsolute(alt) ? pathToFileURL(alt).href : alt) : './runner/index.mjs', 'The runner');
}
export function loadPanel() { return lazy('./panel/server.mjs', 'The panel'); }
export function loadReport() { return lazy('./report/index.mjs', 'The HTML report'); }

// ---------- commands ----------

function defaultIo() {
  return {
    out: (s) => process.stdout.write(s + '\n'),
    err: (s) => process.stderr.write(s + '\n'),
    env: process.env,
    isTTY: Boolean(process.stdout.isTTY),
    cwd: process.cwd(),
  };
}

export function useColor(io, flags) {
  if (flags['no-color'] || flags.json) return false;
  if (io.env.NO_COLOR !== undefined && io.env.NO_COLOR !== '') return false;
  return Boolean(io.isTTY) && io.env.TERM !== 'dumb';
}

/**
 * Entry point. Returns the exit code.
 * @param {string[]} argv
 */
export async function main(argv, io = defaultIo()) {
  let parsed;
  try { parsed = parseFlags(argv); } catch (err) { io.err(err.message); return 2; }
  const { command, args, flags } = parsed;
  if (flags.help || command === 'help') { io.out(HELP); return 0; }
  if (command === 'version') {
    try { io.out(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); } catch { io.out('unknown'); }
    return 0;
  }
  try {
    switch (command) {
      case 'init': return await cmdInit(io);
      case 'mcp': { const { startMcpServer } = await import('./mcp.mjs'); const server = await startMcpServer(); await server.closed; return 0; }
      case 'panel': return await cmdPanel(flags, io);
      case 'show': return await cmdShow(args[0], flags, io);
      case 'accept': return await cmdAccept(args[0], flags, io);
      case 'discover': case 'run': case 'ci': return await cmdRun(command, flags, io);
      default: io.err(HELP); return 2;
    }
  } catch (err) {
    if (err instanceof ConfigError || err instanceof UsageError) io.err(err.message);
    else io.err(`deadfresh could not run: ${err?.stack && io.env.DEADFRESH_DEBUG ? err.stack : err?.message || err}`);
    return 2;
  }
}

async function cmdInit(io) {
  const { init } = await import('./init.mjs');
  const res = await init(io.cwd);
  const i = res.info;
  io.out(`Project: ${i.name}${i.stack.length ? ` (${i.stack.join(', ')})` : ''}`);
  io.out(`Start: ${i.start || 'unknown'}${i.fixedPort ? `   fixed port ${i.fixedPort}` : ''}`);
  if (i.hosts.length) io.out(`Outside hosts spotted: ${i.hosts.map((h) => `${h.host} (${h.role})`).join(', ')}`);
  if (i.envKeys.length) io.out(`Env keys (names only): ${i.envKeys.join(', ')}`);
  for (const n of i.notes) io.out(`Note: ${n}`);
  io.out(res.written ? `Wrote ${res.written}. Edit the journey, then run: deadfresh discover` : `${res.configPath} already exists, left as is.`);
  if (res.gitignore) io.out('Added .deadfresh/ to .gitignore');
  if (res.written) { io.out(''); io.out(res.guide.replace(/deadfresh_discover/g, 'deadfresh discover').replace(/deadfresh_rehearse/g, 'deadfresh run')); }
  io.out('');
  io.out('Use it from your coding agent:');
  io.out(res.mcp);
  return 0;
}

async function cmdPanel(flags, io) {
  const config = await loadConfig(flags.config, { cwd: io.cwd });
  const { startPanel } = await loadPanel();
  const panel = await startPanel({ outDir: config.outDir, configPath: config.configPath, port: flags.port ?? 4747 });
  io.out(`Panel: ${panel.url}   (Ctrl-C to stop)`);
  await new Promise((resolve) => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  await panel.close();
  return 0;
}

async function configOrNull(flags, io) {
  try { return await loadConfig(flags.config, { cwd: io.cwd }); } catch (err) { if (flags.config) throw err; return null; }
}

async function cmdShow(caseId, flags, io) {
  const config = await configOrNull(flags, io);
  const outDir = config?.outDir || path.join(io.cwd, '.deadfresh');
  const found = findCase(outDir, caseId, flags.run);
  if (!found) { io.err(notFoundCase(outDir, caseId, flags.run)); return 2; }
  if (flags.json) { io.out(JSON.stringify(found.case, null, 2)); return 0; }
  io.out(showText(found, await faultLabels()));
  return 0;
}

export function notFoundCase(outDir, caseId, runId) {
  const run = readRun(outDir, runId);
  if (!run) return runId ? `Run ${runId} not found in ${runsDir(outDir)}.` : `No runs yet in ${runsDir(outDir)}. Run deadfresh run first.`;
  const ids = (run.cases || []).map((k) => k.id);
  const near = closest(caseId, ids);
  return `Case "${caseId}" is not in run ${run.id}.${near ? ` Did you mean "${near}"?` : ''}${ids.length ? `\n  Cases: ${ids.slice(0, 20).join(', ')}${ids.length > 20 ? ', ...' : ''}` : ''}`;
}

async function cmdAccept(caseId, flags, io) {
  const { loadKnown, saveKnown, acceptCase } = await import('./known.mjs');
  const config = await configOrNull(flags, io);
  const outDir = config?.outDir || path.join(io.cwd, '.deadfresh');
  const rootDir = config?.rootDir || io.cwd;
  const found = findCase(outDir, caseId, flags.run);
  if (!found) { io.err(notFoundCase(outDir, caseId, flags.run)); return 2; }
  const known = loadKnown(rootDir);
  const checks = acceptCase(known, found.case);
  if (!checks.length) { io.out(`${caseId} is not failing in run ${found.run.id}. Nothing to accept.`); return 0; }
  const p = saveKnown(rootDir, known);
  io.out(`Accepted ${checks.join(', ')} for ${caseId} in ${p}. Commit this file. deadfresh ci will not fail on it, and will tell you once it is fixed.`);
  return 0;
}

/** Leave a run that stopped early in a final state, so readers do not wait on it forever. */
function markEnded(reportJson, status, problem) {
  const cur = readJsonFile(reportJson);
  if (!cur || isTerminal(cur.status)) return;
  for (const k of cur.cases || []) if (k.status === 'running') k.status = 'pending';
  writeJsonAtomic(reportJson, { ...cur, status, problem: cur.problem || problem, finishedAt: new Date().toISOString() });
}

function writeFailureReport(outDir, runId, config, message) {
  const p = path.join(runsDir(outDir), runId, 'report.json');
  if (existsSync(p)) return;
  const now = new Date().toISOString();
  writeJsonAtomic(p, { id: runId, name: config?.name || '', status: 'baseline-failed', problem: message, startedAt: now, finishedAt: now,
    configPath: config?.configPath || null, hosts: [], faults: [], journeys: [], baseline: {}, cases: [], leaks: [], totals: { fail: 0, warn: 0, pass: 0, pending: 0, crashed: 0 } });
}

async function cmdRun(command, flags, io) {
  // --json: stdout carries the final Run only. Stray console output (user config, libraries) goes to stderr.
  if (flags.json) for (const k of ['log', 'info', 'debug']) console[k] = (...a) => console.error(...a);
  const color = useColor(io, flags);
  const say = flags.json ? () => {} : io.out;
  let config; let runId = flags['run-id'];
  try {
    config = await loadConfig(flags.config, { cwd: io.cwd });
  } catch (err) {
    if (runId && err instanceof ConfigError) {
      const dir = flags.config ? path.dirname(path.resolve(io.cwd, flags.config)) : io.cwd;
      writeFailureReport(path.join(dir, '.deadfresh'), runId, null, err.message);
    }
    throw err;
  }
  runId ||= newRunId(config.outDir);
  const runDir = path.join(runsDir(config.outDir), runId);
  const fail = (message) => { if (flags['run-id']) writeFailureReport(config.outDir, runId, config, message); io.err(message); return 2; };

  for (const w of config.warnings || []) io.err(`Warning: ${w}`);
  let sel;
  try { sel = validateSelection(flags, config); } catch (err) { if (err instanceof UsageError) return fail(err.message); throw err; }
  for (const n of sel.notes) io.err(`Note: ${n}`);
  if (sel.cutAt) config.cutAt = sel.cutAt;
  if (flags.workers) {
    if (config.port !== undefined && flags.workers > 1) io.err(`Warning: --workers ${flags.workers} ignored because port is fixed at ${config.port}. Running with workers: 1.`);
    else config.workers = flags.workers;
  }

  const problems = await preflight({ ffmpeg: command !== 'discover', browser: true, env: io.env });
  if (problems.length) return fail(`Missing tools:\n${problems.map((p) => `  - ${p}`).join('\n')}`);

  let runner;
  try { runner = await loadRunner(io.env); } catch (err) { return fail(err.message); }

  let panel = null;
  if (flags.panel) {
    try { const { startPanel } = await loadPanel(); panel = await startPanel({ outDir: config.outDir, configPath: config.configPath, port: flags.port ?? 4747 }); say(`Panel: ${panel.url}`); }
    catch (err) { io.err(`Warning: panel did not start: ${err.message}`); }
  }

  const controller = new AbortController();
  let interrupts = 0;
  const onSignal = () => {
    interrupts++;
    if (interrupts === 1) { io.err('Stopping. Cleaning up app processes... (press Ctrl-C again to quit now)'); controller.abort(); }
    else process.exit(2);
  };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);

  const labels = await faultLabels();
  const printed = new Set();
  let announced = false; let baselineSaid = false;
  const reportJson = path.join(runDir, 'report.json');
  const tick = (run) => {
    if (flags.json || !run) return;
    if (!announced && command !== 'discover' && (run.cases || []).length) {
      announced = true;
      const full = (run.hosts || []).length * (run.faults || []).length * Math.max(1, (run.journeys || []).length);
      say(`Rehearsing ${run.name || config.name}: ${run.cases.length} cases${run.cases.length === full ? ` (${run.hosts.length} hosts x ${run.faults.length} faults${run.journeys?.length > 1 ? ` x ${run.journeys.length} journeys` : ''})` : ''}`);
    }
    if (!baselineSaid && run.status === 'running' && (run.hosts || []).length) {
      baselineSaid = true;
      say(color ? colors(true).dim(`Normal journey OK. Hosts: ${run.hosts.map((h) => h.host).join(', ')}`) : `Normal journey OK. Hosts: ${run.hosts.map((h) => h.host).join(', ')}`);
    }
    for (const k of run.cases || []) {
      if ((k.status === 'done' || k.status === 'crashed') && !printed.has(k.id)) { printed.add(k.id); say(caseLine(k, labels, { color })); }
    }
  };
  const poll = () => { try { tick(readJsonFile(reportJson)); } catch { /* partial */ } };
  const timer = setInterval(poll, 500);
  const onEvent = () => poll();

  let run;
  try {
    if (command === 'discover') {
      say(`Discovering hosts for ${config.name}...`);
      run = await runner.discover({ config, onEvent, signal: controller.signal, runId });
    } else {
      say(`Starting ${config.name}...`);
      run = await runner.rehearse({ config, only: sel.only, onEvent, signal: controller.signal, runId });
    }
  } catch (err) {
    clearInterval(timer);
    process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
    if (panel) await panel.close().catch(() => {});
    if (controller.signal.aborted) { markEnded(reportJson, 'cancelled', 'Stopped before it finished.'); io.err('Cancelled.'); return 2; }
    const message = `The run failed: ${err?.message || err}`;
    markEnded(reportJson, 'baseline-failed', message);
    return fail(message);
  }
  clearInterval(timer);
  process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);

  // Make sure report.json for this runId holds the final run (discover may not write one).
  const onDisk = readJsonFile(reportJson);
  if (!onDisk || !isTerminal(onDisk.status)) {
    const final = { ...run, id: runId };
    if (!isTerminal(final.status)) final.status = controller.signal.aborted ? 'cancelled' : 'done';
    writeJsonAtomic(reportJson, final);
    run = final;
    try { writeFileSync(path.join(config.outDir, 'latest'), runId); } catch { /* ignore */ }
  }
  tick(run);

  let reportPath = null;
  if (command !== 'discover') {
    try { const { writeReportHtml } = await loadReport(); await writeReportHtml(runDir); reportPath = path.join(runDir, 'report.html'); }
    catch (err) { io.err(`Warning: report.html not written: ${err.message}`); }
  }

  let code = 0;
  if (command === 'discover') {
    if (flags.json) io.out(JSON.stringify(run));
    else say(discoverText(run));
    code = run.status === 'baseline-failed' ? 2 : 0;
  } else if (command === 'run') {
    if (flags.json) io.out(JSON.stringify(run));
    else say(summaryText(run, labels, { color, reportPath }));
    code = run.status === 'baseline-failed' ? 2 : (run.cases || []).some((k) => k.verdict === 'fail' || k.status === 'crashed') ? 1 : 0;
  } else {
    code = await finishCi(run, config, labels, { flags, io, color, reportPath });
  }
  if (run.status === 'cancelled' && code === 0) code = 2;

  if (panel) {
    if (io.isTTY && !flags.json) { say(`Panel still open at ${panel.url}. Ctrl-C to stop.`); await new Promise((r) => { process.once('SIGINT', r); process.once('SIGTERM', r); }); }
    await panel.close().catch(() => {});
  }
  return code;
}

export function discoverText(run) {
  if (run.status === 'baseline-failed') return `Could not discover: ${run.problem || 'the normal journey failed.'}`;
  const hosts = run.hosts || [];
  if (!hosts.length) return 'The journeys did not contact any outside host. Check that the app uses HTTP(S)_PROXY, or add steps that reach providers.';
  const w = Math.max(...hosts.map((h) => h.host.length));
  const lines = [`${hosts.length} outside host${hosts.length > 1 ? 's' : ''} touched:`];
  for (const h of hosts) lines.push(`  ${h.host.padEnd(w)}  ${(h.role || 'other').padEnd(9)} ${(h.sources || []).join('+').padEnd(14)} ${h.requests ?? 0} req, ${h.writes ?? 0} writes${h.firstStep ? `, first in "${h.firstStep}"` : ''}`);
  if ((run.leaks || []).length) lines.push(`Warning: ${run.leaks.length} connection(s) bypassed the proxy: ${run.leaks.map((l) => l.remote).slice(0, 5).join(', ')}`);
  lines.push('Next: deadfresh run');
  return lines.join('\n');
}

async function finishCi(run, config, labels, { flags, io, color, reportPath }) {
  const { loadKnown, diffKnown } = await import('./known.mjs');
  const { toJUnit } = await import('./report/junit.mjs');
  const known = loadKnown(config.rootDir);
  const diff = diffKnown(run, known);
  const junitPath = path.join(config.outDir, 'junit.xml');
  mkdirSync(config.outDir, { recursive: true });
  writeFileSync(junitPath, toJUnit(run, known));
  if (io.env.GITHUB_STEP_SUMMARY) { try { appendFileSync(io.env.GITHUB_STEP_SUMMARY, githubSummary(run, diff, labels)); } catch { /* ignore */ } }
  if (flags.json) { io.out(JSON.stringify(run)); }
  else {
    const c = colors(color);
    io.out(summaryText(run, labels, { color, reportPath }));
    io.out('');
    if (diff.newFailures.length) {
      io.out(c.red(`${diff.newFailures.length} new failure${diff.newFailures.length > 1 ? 's' : ''}:`));
      for (const f of diff.newFailures) io.out(`  ${f.caseId}: ${caseHeadline(f.case)} [${f.checks.join(', ')}]`);
      io.out('  Fix them, or accept one on purpose with: deadfresh accept <caseId>');
    } else io.out(c.green('No new failures.'));
    if (diff.accepted.length) io.out(`${diff.accepted.length} accepted failure${diff.accepted.length > 1 ? 's' : ''} still failing (deadfresh.known.json).`);
    if (diff.fixed.length) {
      io.out(c.green(`Now fixed, remove from deadfresh.known.json:`));
      for (const f of diff.fixed) io.out(`  ${f.caseId}: ${f.checks.join(', ')}`);
    }
    io.out(`JUnit: ${junitPath}`);
  }
  if (run.status === 'baseline-failed') return 2;
  return diff.newFailures.length ? 1 : 0;
}
