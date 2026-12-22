// Config loading and validation. See docs/ARCHITECTURE.md "Config".
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export const CONFIG_FILE = 'deadfresh.config.mjs';
export const FAULT_IDS = ['down', 'hang', 'error', 'garbage', 'ghost', 'slow', 'limit'];
export const DEFAULT_FAULTS = ['down', 'hang', 'error', 'garbage', 'ghost'];
export const ROLES = ['payments', 'email', 'maps', 'analytics', 'auth', 'orders', 'cdn', 'ai', 'other'];

/** One-line examples shown under a config error, keyed by top-level field. */
export const FIELD_EXAMPLES = {
  name: "name: 'My shop',",
  start: "start: 'npm start',",
  url: "url: 'http://127.0.0.1:{port}',",
  port: 'port: 3000,',
  ready: "ready: '/healthz',",
  readyTimeout: 'readyTimeout: 30000,',
  cwd: "cwd: '.',",
  env: "env: { NODE_ENV: 'test' },",
  setup: "setup: 'npm run db:reset',",
  standIns: "standIns: { start: 'node fakes.mjs', ready: 'http://127.0.0.1:4010/healthz' },",
  upstreams: "upstreams: { 'api.stripe.com': 'http://127.0.0.1:12111' },",
  allowWrites: "allowWrites: ['api.stripe.com'],",
  hosts: "hosts: { only: [], ignore: ['*.sentry.io'], roles: { 'api.paylane.test': 'payments' } },",
  faults: "faults: ['down', 'hang', 'error', 'garbage', 'ghost'],",
  cutAt: "cutAt: 'start',",
  patience: 'patience: 8000,',
  workers: 'workers: 1,',
  idempotencyHeaders: "idempotencyHeaders: ['idempotency-key'],",
  viewport: 'viewport: { width: 1280, height: 720 },',
  journeys: "journeys: [{ name: 'Checkout', async run({ page, step }) { await step('Open the shop', () => page.goto('/')); } }],",
  check: 'async check({ page, fail, warn }) {},',
};

export class ConfigError extends Error {
  /** @param {string} message @param {{field?:string, message:string, example?:string}[]} [issues] */
  constructor(message, issues = []) {
    super(message);
    this.name = 'ConfigError';
    this.issues = issues;
    this.field = issues[0]?.field;
  }
}

const fn = (what) => z.custom((v) => typeof v === 'function', { message: `expected ${what}` });
const posInt = z.number().int().positive();
const strList = z.array(z.string());

const schema = z.object({
  name: z.string().min(1).optional(),
  start: z.string().min(1).optional(),
  url: z.string().min(1).default('http://127.0.0.1:{port}'),
  port: z.number().int().min(1).max(65535).optional(),
  ready: z.string().default('/'),
  readyTimeout: posInt.default(30000),
  cwd: z.string().default('.'),
  env: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  setup: z.string().min(1).optional(),
  standIns: z.object({ start: z.string().min(1), ready: z.string().optional(), cwd: z.string().optional() }).optional(),
  upstreams: z.record(z.string(), z.string().url()).default({}),
  allowWrites: strList.default([]),
  hosts: z.object({
    only: strList.default([]),
    ignore: strList.default([]),
    roles: z.record(z.string(), z.enum(ROLES)).default({}),
  }).default({ only: [], ignore: [], roles: {} }),
  faults: z.array(z.enum(FAULT_IDS)).min(1).default(DEFAULT_FAULTS),
  cutAt: z.string().min(1).default('start'),
  patience: posInt.default(8000),
  workers: posInt.default(1),
  idempotencyHeaders: strList.default(['idempotency-key', 'x-idempotency-key']),
  viewport: z.object({ width: posInt, height: posInt }).default({ width: 1280, height: 720 }),
  journeys: z.array(z.object({ name: z.string().min(1), run: fn('an async function run({ page, step, keep })') }).passthrough()).min(1),
  check: fn('an async function check({ page, fail, warn })').optional(),
}).passthrough();

const KNOWN_KEYS = Object.keys(FIELD_EXAMPLES).concat(['configPath', 'rootDir', 'outDir', 'slowMs']);

/** Levenshtein distance, small and good enough for typo hints. */
export function distance(a, b) {
  a = String(a).toLowerCase(); b = String(b).toLowerCase();
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

/** Closest candidate to `value`, or null if nothing is close. */
export function closest(value, candidates) {
  let best = null; let bestD = Infinity;
  for (const c of candidates) { const dd = distance(value, c); if (dd < bestD) { bestD = dd; best = c; } }
  const limit = Math.max(2, Math.floor(String(value).length / 3));
  return bestD <= limit ? best : null;
}

function typeName(v) {
  if (v === undefined) return 'nothing';
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'a list';
  if (typeof v === 'string') return JSON.stringify(v.length > 40 ? v.slice(0, 40) + '...' : v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return typeof v === 'function' ? 'a function' : 'an object';
}

function getAt(obj, p) { return p.reduce((o, k) => (o == null ? undefined : o[k]), obj); }

function fieldName(p) {
  return p.map((k, i) => (typeof k === 'number' ? `[${k}]` : (i ? '.' : '') + String(k))).join('');
}

function describeIssue(issue, raw) {
  const got = getAt(raw, issue.path);
  switch (issue.code) {
    case 'invalid_type':
      if (got === undefined) return 'is required';
      return `must be ${issue.expected === 'array' ? 'a list' : issue.expected === 'object' ? 'an object' : `a ${issue.expected}`} (got ${typeName(got)})`;
    case 'invalid_value':
    case 'invalid_enum_value':
      return `must be one of ${(issue.values || issue.options || []).map((v) => `'${v}'`).join(', ')} (got ${typeName(got)})`;
    case 'too_small':
      if (issue.origin === 'array') return `needs at least ${issue.minimum} item${issue.minimum === 1 ? '' : 's'}`;
      if (issue.origin === 'string') return 'must not be empty';
      return `must be ${issue.inclusive === false ? 'above' : 'at least'} ${issue.minimum} (got ${typeName(got)})`;
    case 'too_big':
      return `must be ${issue.inclusive === false ? 'below' : 'at most'} ${issue.maximum} (got ${typeName(got)})`;
    case 'invalid_format':
      return `must be a full URL like http://127.0.0.1:4010 (got ${typeName(got)})`;
    case 'custom':
      return `must be ${String(issue.message).replace(/^expected /, '')}`;
    default:
      return issue.message;
  }
}

/**
 * Validate a raw config object and apply defaults. Pure: no file access.
 * @param {any} raw
 * @param {{configPath?: string}} [opts]
 * @returns {{config: any, warnings: string[]}}
 */
export function validateConfig(raw, { configPath } = {}) {
  const file = configPath ? path.basename(configPath) : CONFIG_FILE;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(`${file} must export a config object as its default export.\n  Example: export default { start: 'npm start', journeys: [...] }`,
      [{ field: '(default export)', message: 'must be an object' }]);
  }
  const issues = [];
  const res = schema.safeParse(raw);
  if (!res.success) {
    for (const iss of res.error.issues) {
      const field = fieldName(iss.path) || '(config)';
      issues.push({ field, message: describeIssue(iss, raw), example: FIELD_EXAMPLES[iss.path[0]] });
    }
  }
  const config = res.success ? res.data : null;
  if (config) {
    if (!config.start && config.url.includes('{port}') && config.port === undefined) {
      issues.push({ field: 'start', message: 'is missing. Set start (the command that starts your app) or set url to an app that is already running', example: FIELD_EXAMPLES.start });
    }
    if (config.url.includes('{port}') === false && !/^https?:\/\//.test(config.url)) {
      issues.push({ field: 'url', message: `must start with http:// or https:// (got ${typeName(config.url)})`, example: FIELD_EXAMPLES.url });
    }
    const seen = new Set();
    config.journeys.forEach((j, i) => {
      if (seen.has(j.name)) issues.push({ field: `journeys[${i}].name`, message: `repeats the journey name "${j.name}". Each journey needs its own name`, example: FIELD_EXAMPLES.journeys });
      seen.add(j.name);
    });
  }
  if (issues.length) {
    const lines = issues.map((i) => `  "${i.field}" ${i.message}.${i.example ? `\n      Example: ${i.example}` : ''}`);
    throw new ConfigError(`${file} has ${issues.length === 1 ? 'a problem' : `${issues.length} problems`}:\n${lines.join('\n')}`, issues);
  }

  const warnings = [];
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.includes(key)) {
      const near = closest(key, Object.keys(FIELD_EXAMPLES));
      warnings.push(`Unknown config field "${key}" is ignored.${near ? ` Did you mean "${near}"?` : ''}`);
    }
  }
  if (config.port !== undefined && config.workers > 1) {
    warnings.push(`workers is ${config.workers} but port is fixed at ${config.port}, so cases cannot run side by side. Running with workers: 1. Remove port and use {port} in url and start to run in parallel.`);
    config.workers = 1;
  }
  return { config, warnings };
}

/** Find deadfresh.config.mjs from `dir` upward. */
export function findConfig(dir = process.cwd()) {
  let cur = path.resolve(dir);
  for (;;) {
    const p = path.join(cur, CONFIG_FILE);
    if (existsSync(p)) return p;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/**
 * Load, validate and complete a config.
 * @param {string} [configPath] file or directory; default: search upward from cwd
 * @param {{cwd?: string}} [opts]
 */
export async function loadConfig(configPath, { cwd = process.cwd() } = {}) {
  let file;
  if (configPath) {
    const abs = path.resolve(cwd, configPath);
    if (existsSync(abs) && statSync(abs).isDirectory()) file = findConfig(abs);
    else if (existsSync(abs)) file = abs;
    else throw new ConfigError(`Config file not found: ${abs}\n  Run \`deadfresh init\` to create one, or pass --config <path>.`, [{ field: '--config', message: 'not found' }]);
  } else {
    file = findConfig(cwd);
  }
  if (!file) {
    throw new ConfigError(`No ${CONFIG_FILE} found in ${path.resolve(cwd)} or any folder above it.\n  Run \`deadfresh init\` to create one.`, [{ field: '(file)', message: 'not found' }]);
  }
  let mod;
  try {
    mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`);
  } catch (err) {
    throw new ConfigError(`Could not load ${file}: ${err?.message || err}`, [{ field: '(file)', message: String(err?.message || err) }]);
  }
  let raw = mod.default;
  if (typeof raw === 'function') raw = await raw();
  const { config, warnings } = validateConfig(raw, { configPath: file });
  const rootDir = path.dirname(file);
  if (!config.name) config.name = path.basename(rootDir);
  config.configPath = file;
  config.rootDir = rootDir;
  config.cwd = path.resolve(rootDir, config.cwd);
  config.outDir = path.join(rootDir, '.deadfresh');
  Object.defineProperty(config, 'warnings', { value: warnings, enumerable: false, writable: true });
  return config;
}

/** Identity helper for editor hints. */
export function defineConfig(config) { return config; }
