import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseFlags, validateSelection, useColor, caseLine, UsageError, newRunId, githubSummary } from '../../src/cli.mjs';
import { FALLBACK_LABELS } from '../../src/cli.mjs';

test('lists accept commas and repeats', () => {
  const p = parseFlags(['run', '--host', 'a.com,b.com', '--host=c.com', '--fault', 'ghost', '--workers', '3', '--json']);
  assert.equal(p.command, 'run');
  assert.deepEqual(p.flags.host, ['a.com', 'b.com', 'c.com']);
  assert.deepEqual(p.flags.fault, ['ghost']);
  assert.equal(p.flags.workers, 3);
  assert.equal(p.flags.json, true);
});

test('the arguments the panel spawns parse', () => {
  const p = parseFlags(['run', '--run-id', '20261216-104419', '--config', '/x/deadfresh.config.mjs', '--host', 'api.paylane.test', '--fault', 'down', '--case', 'checkout--api.paylane.test--down', '--journey', 'Checkout']);
  assert.equal(p.flags.config, '/x/deadfresh.config.mjs');
  assert.deepEqual(p.flags.case, ['checkout--api.paylane.test--down']);
  assert.deepEqual(p.flags.journey, ['Checkout']);
  assert.equal(p.flags['run-id'], '20261216-104419');
});

test('the arguments the MCP server spawns parse', () => {
  const p = parseFlags(['run', '--run-id', '20261216-101500', '--config', '/x/c.mjs', '--cut-at', 'Pay now', '--workers', '2']);
  assert.equal(p.flags['run-id'], '20261216-101500');
  assert.equal(p.flags['cut-at'], 'Pay now');
});

test('usage errors suggest the fix', () => {
  assert.throws(() => parseFlags(['rnu']), /Unknown command "rnu". Did you mean "run"/);
  assert.throws(() => parseFlags(['run', '--hots', 'a']), /Unknown flag --hots. Did you mean --host/);
  assert.throws(() => parseFlags(['run', '--workers', 'two']), /--workers must be a whole number above 0 \(got "two"\)/);
  assert.throws(() => parseFlags(['run', '--workers', '0']), UsageError);
  assert.throws(() => parseFlags(['run', '--host']), /--host needs a value. Example: --host api.stripe.com/);
  assert.throws(() => parseFlags(['run', '--json=yes']), /takes no value/);
  assert.throws(() => parseFlags(['show']), /needs a case id/);
  assert.throws(() => parseFlags(['-x']), /Unknown flag -x/);
});

test('show, help and version', () => {
  assert.deepEqual(parseFlags(['show', 'a--b--ghost', '--run', '20260101-000000']).args, ['a--b--ghost']);
  assert.equal(parseFlags([]).command, 'help');
  assert.equal(parseFlags(['--version']).command, 'version');
  assert.equal(parseFlags(['run', '-h']).flags.help, true);
  assert.equal(parseFlags(['run', '--no-color']).flags['no-color'], true);
});

test('colour: off for NO_COLOR, non-TTY, --json and --no-color', () => {
  const tty = { isTTY: true, env: {} };
  assert.equal(useColor(tty, {}), true);
  assert.equal(useColor({ isTTY: true, env: { NO_COLOR: '1' } }, {}), false);
  assert.equal(useColor({ isTTY: true, env: { NO_COLOR: '' } }, {}), true);
  assert.equal(useColor({ isTTY: false, env: {} }, {}), false);
  assert.equal(useColor(tty, { json: true }), false);
  assert.equal(useColor(tty, { 'no-color': true }), false);
  assert.equal(useColor({ isTTY: true, env: { TERM: 'dumb' } }, {}), false);
});

test('case line without colour uses words and no escape codes', () => {
  const line = caseLine({ verdict: 'fail', host: 'api.paylane.test', fault: 'ghost', headline: 'Customer is charged twice' }, FALLBACK_LABELS, { color: false });
  assert.equal(line, 'FAIL api.paylane.test  Lost reply  Customer is charged twice');
  const colored = caseLine({ verdict: 'pass', host: 'h', fault: 'down', reached: true }, FALLBACK_LABELS, { color: true });
  assert.match(colored, /\x1b\[/);
  assert.match(colored, /Failed politely/);
});

function project() {
  const dir = mkdtempSync(path.join(tmpdir(), 'dt-flags-'));
  const outDir = path.join(dir, '.deadfresh');
  const config = { outDir, journeys: [{ name: 'Checkout' }, { name: 'Sign up' }], hosts: { roles: { 'api.paylane.test': 'payments' } }, upstreams: {} };
  return { dir, outDir, config };
}

function writeRun(outDir, run) {
  mkdirSync(path.join(outDir, 'runs', run.id), { recursive: true });
  writeFileSync(path.join(outDir, 'runs', run.id, 'report.json'), JSON.stringify(run));
}

test('selection before any run: faults and journeys checked, hosts and steps noted', () => {
  const { dir, config } = project();
  try {
    assert.throws(() => validateSelection({ fault: ['gost'] }, config), (e) => /Did you mean "ghost"/.test(e.message) && /Valid: down, hang, error, garbage, ghost, slow, limit/.test(e.message));
    assert.throws(() => validateSelection({ journey: ['Checkuot'] }, config), /Did you mean "Checkout"[\s\S]*Valid: Checkout, Sign up/);
    const sel = validateSelection({ host: ['api.new.com'], 'cut-at': 'Pay', fault: ['ghost'] }, config);
    assert.deepEqual(sel.only, { hosts: ['api.new.com'], faults: ['ghost'] });
    assert.equal(sel.cutAt, 'Pay');
    assert.equal(sel.notes.length, 2);
    assert.throws(() => validateSelection({ case: ['checkout-api.x.com-ghost'] }, config), /should look like <journey>--<host>--<fault>/);
    assert.throws(() => validateSelection({ case: ['checkout--api.x.com--boom'] }, config), /unknown fault "boom"/);
    assert.throws(() => validateSelection({ case: ['basket--api.x.com--ghost'] }, config), /unknown journey "basket". Journeys: checkout, sign-up/);
    assert.deepEqual(validateSelection({ case: ['sign-up--api.x.com--ghost'] }, config).only.cases, ['sign-up--api.x.com--ghost']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('selection after a run: hosts, steps and case ids list the valid ones', () => {
  const { dir, outDir, config } = project();
  try {
    writeRun(outDir, {
      id: '20261216-100000', hosts: [{ host: 'api.paylane.test' }, { host: 'maps.example.net' }],
      baseline: { Checkout: { steps: [{ name: 'Open the shop' }, { name: 'Pay' }] } },
      cases: [{ id: 'checkout--api.paylane.test--ghost' }, { id: 'checkout--maps.example.net--down' }],
    });
    assert.throws(() => validateSelection({ host: ['api.paylane.tst'] }, config), /Did you mean "api.paylane.test"[\s\S]*Valid: api.paylane.test, maps.example.net/);
    assert.throws(() => validateSelection({ 'cut-at': 'Pya' }, config), /Unknown step "Pya" for --cut-at. Did you mean "Pay"[\s\S]*Valid: start, Open the shop, Pay/);
    assert.throws(() => validateSelection({ case: ['checkout--api.other.com--ghost'] }, config), /unknown host "api.other.com"[\s\S]*Valid: checkout--api.paylane.test--ghost/);
    const sel = validateSelection({ host: ['api.paylane.test', '*.example.net'], 'cut-at': 'Pay', case: ['checkout--maps.example.net--down', 'checkout--maps.example.net--hang'] }, config);
    assert.deepEqual(sel.notes, []);
    assert.deepEqual(sel.only.cases, ['checkout--maps.example.net--down', 'checkout--maps.example.net--hang']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('run ids are timestamps and never collide', () => {
  const { dir, outDir } = project();
  try {
    const d = new Date(2026, 11, 16, 9, 5, 7);
    assert.equal(newRunId(outDir, d), '20261216-090507');
    mkdirSync(path.join(outDir, 'runs', '20261216-090507'), { recursive: true });
    assert.equal(newRunId(outDir, d), '20261216-090507-2');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('GitHub job summary is a table without pipes breaking it', () => {
  const run = { name: 'Shop', cases: [
    { id: 'a', verdict: 'fail', host: 'h', fault: 'ghost', journey: 'J', headline: 'Charged | twice' },
    { id: 'b', verdict: 'pass', host: 'h', fault: 'down', journey: 'J' },
    { id: 'c', verdict: 'warn', host: 'h', fault: 'slow', journey: 'J', headline: 'Slow' },
  ] };
  const md = githubSummary(run, { newFailures: [{ caseId: 'a' }], accepted: [], fixed: [{ caseId: 'z' }] }, FALLBACK_LABELS);
  assert.match(md, /\| Verdict \| Host \| Fault \| Journey \| What the customer sees \| Status \|/);
  assert.match(md, /\| FAIL \| h \| Lost reply \| J \| Charged \\\| twice \| new failure \|/);
  assert.match(md, /\| WARN \| h \| Slow \|/);
  assert.doesNotMatch(md, /\| b \|/);
  assert.match(md, /1 fail, 1 warn, 1 pass/);
  assert.match(md, /Now fixed .*`z`/);
});
