// JUnit XML for CI. toJUnit(run, known) -> xml
import { diffKnown } from '../known.mjs';
import { shellWord } from '../runner/checks.mjs';

const LABELS = { down: 'Down', hang: 'Hangs', error: 'Errors', garbage: 'Nonsense', ghost: 'Lost reply', slow: 'Slow', limit: 'Rate limited' };

/** Escape text for XML attributes and text, dropping characters XML 1.0 forbids. */
export function xmlEscape(s) {
  return String(s ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function secs(ms) { return ((Number(ms) || 0) / 1000).toFixed(3); }

function findingsText(c) {
  const lines = (c.findings || []).map((f) => `[${f.severity}] ${f.check}: ${f.title}${f.detail ? ` - ${f.detail}` : ''}`);
  if (c.clip) lines.push(`clip: ${c.clip}`);
  return lines.join('\n');
}

/**
 * @param {any} run Run object
 * @param {any} [known] deadfresh.known.json content
 * @returns {string}
 */
export function toJUnit(run, known) {
  const { newFailures, accepted } = diffKnown(run, known);
  const isNew = new Map(newFailures.map((f) => [f.caseId, f]));
  const isAccepted = new Map(accepted.map((f) => [f.caseId, f]));
  const groups = new Map();
  for (const c of run?.cases || []) {
    const key = `${c.journey} / ${c.host}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const suites = [];
  let total = 0; let failures = 0; let skipped = 0; let errors = 0; let time = 0;
  for (const [key, cases] of groups) {
    let sf = 0; let ss = 0; let st = 0; let se = 0;
    const tcs = cases.map((c) => {
      st += Number(c.durationMs) || 0;
      const name = `${LABELS[c.fault] || c.fault} (${c.fault}): ${c.headline || (c.verdict === 'pass' ? 'Failed politely' : c.verdict || c.status)}`;
      const open = `    <testcase classname="${xmlEscape(`deadfresh.${c.journey}.${c.host}`)}" name="${xmlEscape(name)}" time="${secs(c.durationMs)}">`;
      let body = '';
      if (c.status !== 'done' && c.status !== 'crashed') {
        ss++; body = `\n      <skipped message="${xmlEscape(`not finished (${c.status})`)}"/>`;
      } else if (isNew.has(c.id)) {
        sf++;
        const f = isNew.get(c.id);
        body = `\n      <failure type="${xmlEscape(f.checks.join(','))}" message="${xmlEscape(c.headline || 'failed')}">${xmlEscape(`${findingsText(c)}\nre-check: deadfresh run --case ${shellWord(c.id)}${c.cutAt && c.cutAt !== 'start' ? ` --cut-at ${shellWord(c.cutAt)}` : ''}`)}</failure>`;
      } else if (isAccepted.has(c.id)) {
        ss++;
        body = `\n      <skipped message="${xmlEscape(`accepted in deadfresh.known.json: ${isAccepted.get(c.id).checks.join(', ')}`)}"/>`;
      } else if (c.verdict === 'warn') {
        body = `\n      <system-out>${xmlEscape(findingsText(c))}</system-out>`;
      }
      return `${open}${body}${body ? '\n    ' : ''}</testcase>`;
    });
    total += cases.length; failures += sf; skipped += ss; errors += se; time += st;
    suites.push(`  <testsuite name="${xmlEscape(key)}" tests="${cases.length}" failures="${sf}" errors="${se}" skipped="${ss}" time="${secs(st)}">\n${tcs.join('\n')}\n  </testsuite>`);
  }
  if (run?.status === 'baseline-failed') {
    errors++; total++;
    suites.push(`  <testsuite name="baseline" tests="1" failures="0" errors="1" skipped="0" time="0.000">\n    <testcase classname="deadfresh.baseline" name="normal journey" time="0.000">\n      <error message="${xmlEscape(run.problem || 'baseline failed')}"/>\n    </testcase>\n  </testsuite>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${xmlEscape(`deadfresh: ${run?.name || ''}`)}" tests="${total}" failures="${failures}" errors="${errors}" skipped="${skipped}" time="${secs(time)}">\n${suites.join('\n')}\n</testsuites>\n`;
}
