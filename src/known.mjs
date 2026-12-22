// Accepted failures: deadfresh.known.json (committed). See docs/ARCHITECTURE.md "Report".
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';

export const KNOWN_FILE = 'deadfresh.known.json';

export function emptyKnown() { return { version: 1, accepted: {} }; }

/** @param {string} rootDir */
export function loadKnown(rootDir) {
  const p = path.join(rootDir, KNOWN_FILE);
  if (!existsSync(p)) return emptyKnown();
  let data;
  try { data = JSON.parse(readFileSync(p, 'utf8')); } catch (err) {
    throw new Error(`${p} is not valid JSON (${err.message}). Expected: { "version": 1, "accepted": { "<caseId>": ["duplicate-write"] } }`);
  }
  if (!data || typeof data.accepted !== 'object' || Array.isArray(data.accepted)) {
    throw new Error(`${p} needs an "accepted" object. Expected: { "version": 1, "accepted": { "<caseId>": ["duplicate-write"] } }`);
  }
  return { version: 1, accepted: data.accepted };
}

export function saveKnown(rootDir, known) {
  const p = path.join(rootDir, KNOWN_FILE);
  const sorted = Object.fromEntries(Object.keys(known.accepted).sort().map((k) => [k, [...new Set(known.accepted[k])].sort()]));
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ version: 1, accepted: sorted }, null, 2) + '\n');
  renameSync(tmp, p);
  return p;
}

/** Check ids that make this case fail. A crashed case with no findings counts as 'app-crashed'. */
export function failingChecks(c) {
  const checks = [...new Set((c.findings || []).filter((f) => f.severity === 'fail').map((f) => f.check))];
  if (!checks.length && (c.verdict === 'fail' || c.status === 'crashed')) checks.push(c.status === 'crashed' ? 'app-crashed' : 'unknown');
  return checks;
}

function finished(c) { return c.status === 'done' || c.status === 'crashed'; }

/**
 * Compare a run with accepted failures.
 * newFailures: failing cases with at least one check not accepted.
 * accepted: failing cases whose every failing check is accepted.
 * fixed: accepted entries whose case ran in this run and no longer fails that check.
 * @returns {{newFailures: {caseId, checks, case}[], accepted: {caseId, checks, case}[], fixed: {caseId, checks}[]}}
 */
export function diffKnown(run, known = emptyKnown()) {
  const acc = known?.accepted || {};
  const newFailures = []; const accepted = []; const fixed = [];
  const ranIds = new Set();
  for (const c of run?.cases || []) {
    if (!finished(c)) continue;
    ranIds.add(c.id);
    const checks = failingChecks(c);
    const ok = new Set(acc[c.id] || []);
    if (checks.length) {
      const unaccepted = checks.filter((k) => !ok.has(k));
      if (unaccepted.length) newFailures.push({ caseId: c.id, checks: unaccepted, case: c });
      else accepted.push({ caseId: c.id, checks, case: c });
    }
    const gone = [...ok].filter((k) => !checks.includes(k));
    if (gone.length) fixed.push({ caseId: c.id, checks: gone });
  }
  return { newFailures, accepted, fixed };
}

/** Add a case's current failing checks to known. Returns the checks added. */
export function acceptCase(known, c) {
  const checks = failingChecks(c);
  if (!checks.length) return [];
  known.accepted[c.id] = [...new Set([...(known.accepted[c.id] || []), ...checks])];
  return checks;
}
