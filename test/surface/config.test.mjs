import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateConfig, loadConfig, ConfigError, closest } from '../../src/config.mjs';

const journey = { name: 'Checkout', async run() {} };
const base = { start: 'node server.mjs', journeys: [journey] };

function problem(raw) {
  try { validateConfig(raw); } catch (err) { assert.ok(err instanceof ConfigError); return err; }
  assert.fail('expected a ConfigError');
}

test('defaults are applied', () => {
  const { config, warnings } = validateConfig(base);
  assert.deepEqual(warnings, []);
  assert.equal(config.url, 'http://127.0.0.1:{port}');
  assert.deepEqual(config.faults, ['down', 'hang', 'error', 'garbage', 'ghost']);
  assert.equal(config.cutAt, 'start');
  assert.equal(config.patience, 8000);
  assert.equal(config.workers, 1);
  assert.deepEqual(config.hosts, { only: [], ignore: [], roles: {} });
  assert.deepEqual(config.viewport, { width: 1280, height: 720 });
});

test('missing journeys names the field with an example', () => {
  const err = problem({ start: 'x' });
  assert.equal(err.field, 'journeys');
  assert.match(err.message, /"journeys" is required/);
  assert.match(err.message, /Example: journeys: \[\{ name:/);
});

test('bad fault lists the valid ones', () => {
  const err = problem({ ...base, faults: ['down', 'boom'] });
  assert.equal(err.field, 'faults[1]');
  assert.match(err.message, /'down', 'hang', 'error', 'garbage', 'ghost', 'slow', 'limit'/);
  assert.match(err.message, /got "boom"/);
});

test('several problems are all reported, one line each with an example', () => {
  const err = problem({ start: 5, workers: 0, upstreams: { 'api.x.com': 'nope' }, hosts: { roles: { 'a.com': 'bank' } }, journeys: [{ name: 'A' }] });
  const fields = err.issues.map((i) => i.field);
  assert.deepEqual(fields.sort(), ['hosts.roles.a.com', 'journeys[0].run', 'start', 'upstreams.api.x.com', 'workers'].sort());
  assert.match(err.message, /"workers" must be above 0 \(got 0\)/);
  assert.match(err.message, /"start" must be a string \(got 5\)/);
  assert.match(err.message, /must be a full URL/);
  assert.match(err.message, /'payments', 'email'/);
  for (const i of err.issues) assert.ok(i.example, `example for ${i.field}`);
});

test('no start and no running url is an error', () => {
  const err = problem({ journeys: [journey] });
  assert.equal(err.field, 'start');
});

test('an already running url needs no start', () => {
  const { config } = validateConfig({ url: 'http://127.0.0.1:3000', journeys: [journey] });
  assert.equal(config.start, undefined);
});

test('duplicate journey names are refused', () => {
  const err = problem({ start: 'x', journeys: [journey, { ...journey }] });
  assert.equal(err.field, 'journeys[1].name');
});

test('workers > 1 with a fixed port warns and drops to 1', () => {
  const { config, warnings } = validateConfig({ ...base, port: 3000, url: 'http://127.0.0.1:3000', workers: 4 });
  assert.equal(config.workers, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /workers is 4 but port is fixed at 3000/);
});

test('unknown fields warn with a suggestion', () => {
  const { warnings } = validateConfig({ ...base, patiance: 4000 });
  assert.match(warnings[0], /Unknown config field "patiance".*Did you mean "patience"/);
});

test('default export that is not an object', () => {
  assert.throws(() => validateConfig(null), /must export a config object/);
});

test('closest finds typos and ignores far words', () => {
  assert.equal(closest('ghots', ['down', 'ghost']), 'ghost');
  assert.equal(closest('zzzzzz', ['down', 'ghost']), null);
});

test('loadConfig finds the file upward and fills paths', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dt-config-'));
  try {
    mkdirSync(path.join(dir, 'app', 'deep'), { recursive: true });
    writeFileSync(path.join(dir, 'deadfresh.config.mjs'), "export default { start: 'node s.mjs', cwd: 'app', journeys: [{ name: 'A', async run() {} }] };\n");
    const config = await loadConfig(undefined, { cwd: path.join(dir, 'app', 'deep') });
    assert.equal(config.configPath, path.join(dir, 'deadfresh.config.mjs'));
    assert.equal(config.rootDir, dir);
    assert.equal(config.cwd, path.join(dir, 'app'));
    assert.equal(config.outDir, path.join(dir, '.deadfresh'));
    assert.equal(config.name, path.basename(dir));
    assert.deepEqual(config.warnings, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('loadConfig explains a missing file and a broken file', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dt-config-'));
  try {
    await assert.rejects(loadConfig(undefined, { cwd: dir }), /deadfresh init/);
    await assert.rejects(loadConfig('nope.mjs', { cwd: dir }), /Config file not found/);
    writeFileSync(path.join(dir, 'deadfresh.config.mjs'), 'export default {;\n');
    await assert.rejects(loadConfig(undefined, { cwd: dir }), /Could not load/);
    writeFileSync(path.join(dir, 'deadfresh.config.mjs'), "export default { start: 'x', journeys: [], faults: 'ghost' };\n");
    await assert.rejects(loadConfig(undefined, { cwd: dir }), (err) => err instanceof ConfigError && /"faults" must be a list/.test(err.message));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the package entry re-exports the public API', async () => {
  const api = await import('../../src/index.mjs');
  for (const name of ['defineConfig', 'loadConfig', 'discover', 'rehearse']) assert.equal(typeof api[name], 'function', name);
  assert.deepEqual(api.defineConfig(base), base);
});
