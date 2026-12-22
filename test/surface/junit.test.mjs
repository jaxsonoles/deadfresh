import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toJUnit, xmlEscape } from '../../src/report/junit.mjs';

test('xmlEscape covers markup, quotes and characters XML forbids', () => {
  assert.equal(xmlEscape(`<a href="x">Tom & 'Jerry'</a>`), '&lt;a href=&quot;x&quot;&gt;Tom &amp; &apos;Jerry&apos;&lt;/a&gt;');
  assert.equal(xmlEscape('bell\u0007 nul\u0000 tab\t nl\n'), 'bell nul tab\t nl\n');
  assert.equal(xmlEscape('lone \uD800 surrogate, pair 😀'), 'lone  surrogate, pair 😀');
  assert.equal(xmlEscape(undefined), '');
  assert.equal(xmlEscape(']]>'), ']]&gt;');
});

const run = {
  name: 'Shop <test> & "co"',
  status: 'done',
  cases: [
    { id: 'checkout--api.pay.test--ghost', journey: 'Checkout', host: 'api.pay.test', fault: 'ghost', status: 'done', verdict: 'fail', durationMs: 4200,
      headline: 'Customer is charged twice & sees "<b>Error</b>"', clip: 'clips/x.mp4',
      findings: [{ check: 'duplicate-write', severity: 'fail', title: 'Two charges', detail: 'POST /charges x2 \u0001 ]]>' }] },
    { id: 'checkout--api.pay.test--down', journey: 'Checkout', host: 'api.pay.test', fault: 'down', status: 'done', verdict: 'fail', durationMs: 1000,
      headline: 'Spinner forever', findings: [{ check: 'stuck-spinner', severity: 'fail', title: 'Spinner' }] },
    { id: 'checkout--api.pay.test--error', journey: 'Checkout', host: 'api.pay.test', fault: 'error', status: 'done', verdict: 'pass', durationMs: 900, findings: [] },
    { id: 'checkout--maps.test--hang', journey: 'Checkout', host: 'maps.test', fault: 'hang', status: 'done', verdict: 'warn', durationMs: 900,
      headline: 'Raw error text', findings: [{ check: 'raw-error', severity: 'warn', title: 'undefined shown' }] },
    { id: 'checkout--maps.test--down', journey: 'Checkout', host: 'maps.test', fault: 'down', status: 'pending', verdict: null },
  ],
};

test('junit marks new failures, skips accepted and unfinished, and stays well formed', () => {
  const xml = toJUnit(run, { version: 1, accepted: { 'checkout--api.pay.test--down': ['stuck-spinner'] } });
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<testsuites name="deadfresh: Shop &lt;test&gt; &amp; &quot;co&quot;" tests="5" failures="1" errors="0" skipped="2"/);
  assert.match(xml, /<testsuite name="Checkout \/ api.pay.test" tests="3" failures="1" errors="0" skipped="1" time="6.100">/);
  assert.match(xml, /<failure type="duplicate-write" message="Customer is charged twice &amp; sees &quot;&lt;b&gt;Error&lt;\/b&gt;&quot;">/);
  assert.match(xml, /re-check: deadfresh run --case checkout--api.pay.test--ghost/);
  assert.match(xml, /accepted in deadfresh.known.json: stuck-spinner/);
  assert.match(xml, /<skipped message="not finished \(pending\)"\/>/);
  assert.match(xml, /<system-out>\[warn\] raw-error: undefined shown<\/system-out>/);
  // nothing unescaped slipped through: every & starts an entity, no control characters remain.
  assert.doesNotMatch(xml, /&(?!amp;|lt;|gt;|quot;|apos;)/);
  assert.doesNotMatch(xml, /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  assert.doesNotMatch(xml, /]]>/);
  // balanced tags
  for (const tag of ['testsuites', 'testsuite', 'testcase']) {
    assert.equal((xml.match(new RegExp(`<${tag}[ >]`, 'g')) || []).length, (xml.match(new RegExp(`</${tag}>`, 'g')) || []).length, tag);
  }
});

test('a failed baseline is an error, never green', () => {
  const xml = toJUnit({ name: 'S', status: 'baseline-failed', problem: 'Step "Pay" failed: <button> not found', cases: [] });
  assert.match(xml, /tests="1" failures="0" errors="1"/);
  assert.match(xml, /<error message="Step &quot;Pay&quot; failed: &lt;button&gt; not found"\/>/);
});

test('the junit re-check line keeps the step the host broke at', () => {
  const cut = { ...run, cases: [{ ...run.cases[0], cutAt: 'Pay now' }] };
  assert.match(toJUnit(cut), /re-check: deadfresh run --case checkout--api.pay.test--ghost --cut-at &apos;Pay now&apos;</);
});
