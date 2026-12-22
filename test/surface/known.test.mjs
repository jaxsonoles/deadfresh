import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { diffKnown, acceptCase, loadKnown, saveKnown, failingChecks, emptyKnown } from '../../src/known.mjs';

const fail = (id, ...checks) => ({ id, status: 'done', verdict: 'fail', findings: checks.map((check) => ({ check, severity: 'fail', title: check })) });
const warn = (id) => ({ id, status: 'done', verdict: 'warn', findings: [{ check: 'raw-error', severity: 'warn', title: 'x' }] });
const pass = (id) => ({ id, status: 'done', verdict: 'pass', findings: [] });

test('new, accepted and fixed are told apart', () => {
  const run = { cases: [
    fail('a', 'duplicate-write'),
    fail('b', 'duplicate-write', 'lost-state'),
    fail('c', 'stuck-spinner'),
    pass('d'),
    warn('e'),
    { id: 'f', status: 'pending', verdict: null },
  ] };
  const known = { version: 1, accepted: { a: ['duplicate-write'], b: ['duplicate-write'], d: ['orphan-write'], f: ['stuck-spinner'], gone: ['blank-page'] } };
  const diff = diffKnown(run, known);
  assert.deepEqual(diff.newFailures.map((f) => [f.caseId, f.checks]), [['b', ['lost-state']], ['c', ['stuck-spinner']]]);
  assert.deepEqual(diff.accepted.map((f) => f.caseId), ['a']);
  // d ran and passes now; f and gone did not run, so they are not claimed as fixed.
  assert.deepEqual(diff.fixed, [{ caseId: 'd', checks: ['orphan-write'] }]);
});

test('a partly fixed accepted case reports the fixed check', () => {
  const diff = diffKnown({ cases: [fail('a', 'lost-state')] }, { accepted: { a: ['duplicate-write', 'lost-state'] } });
  assert.deepEqual(diff.newFailures, []);
  assert.deepEqual(diff.accepted.map((f) => f.caseId), ['a']);
  assert.deepEqual(diff.fixed, [{ caseId: 'a', checks: ['duplicate-write'] }]);
});

test('a crashed case with no findings counts as app-crashed', () => {
  assert.deepEqual(failingChecks({ id: 'x', status: 'crashed', verdict: null, findings: [] }), ['app-crashed']);
  assert.equal(diffKnown({ cases: [{ id: 'x', status: 'crashed', findings: [] }] }).newFailures.length, 1);
  assert.deepEqual(diffKnown({ cases: [{ id: 'x', status: 'crashed', findings: [] }] }, { accepted: { x: ['app-crashed'] } }).newFailures, []);
});

test('warnings never fail ci', () => {
  assert.deepEqual(diffKnown({ cases: [warn('e')] }, emptyKnown()), { newFailures: [], accepted: [], fixed: [] });
});

test('accept, save and load round trip, sorted and deduplicated', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dt-known-'));
  try {
    const known = loadKnown(dir);
    assert.deepEqual(known, emptyKnown());
    assert.deepEqual(acceptCase(known, fail('z', 'lost-state', 'duplicate-write')), ['lost-state', 'duplicate-write']);
    assert.deepEqual(acceptCase(known, pass('p')), []);
    acceptCase(known, fail('a', 'lost-state'));
    acceptCase(known, fail('a', 'lost-state'));
    saveKnown(dir, known);
    const text = readFileSync(path.join(dir, 'deadfresh.known.json'), 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(text).accepted), ['a', 'z']);
    assert.deepEqual(JSON.parse(text).accepted.z, ['duplicate-write', 'lost-state']);
    assert.deepEqual(loadKnown(dir).accepted.a, ['lost-state']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a broken known file explains the expected shape', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dt-known-'));
  try {
    writeFileSync(path.join(dir, 'deadfresh.known.json'), '{ nope');
    assert.throws(() => loadKnown(dir), /not valid JSON.*"accepted"/);
    writeFileSync(path.join(dir, 'deadfresh.known.json'), '{"version":1}');
    assert.throws(() => loadKnown(dir), /needs an "accepted" object/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
