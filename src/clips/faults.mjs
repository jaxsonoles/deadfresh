/**
 * Plain-language fault labels and verdict helpers for DeadFresh clips.
 * Self-contained so src/clips has no hard coupling to other modules under parallel development.
 */

/**
 * `phrase` completes the sentence "<host> ..." in words a newcomer understands.
 * @type {Record<string, { id: string, label: string, phrase: string }>}
 */
export const CLIP_FAULTS = {
  down: { id: 'down', label: 'Down', phrase: 'refuses every connection' },
  hang: { id: 'hang', label: 'Hangs', phrase: 'takes requests but never answers' },
  error: { id: 'error', label: 'Errors', phrase: 'answers every request with an error' },
  garbage: { id: 'garbage', label: 'Nonsense', phrase: 'sends a web page instead of data' },
  ghost: { id: 'ghost', label: 'Lost reply', phrase: 'does the work, but its reply is lost' },
  slow: { id: 'slow', label: 'Slow', phrase: 'answers only after several seconds' },
  limit: { id: 'limit', label: 'Rate limited', phrase: 'turns requests away as too many' },
};

/**
 * Strip control characters and collapse whitespace for safe single-line display.
 * @param {unknown} value
 * @param {number} [maxLen=300]
 * @returns {string}
 */
export function sanitizeLine(value, maxLen = 300) {
  if (value == null) return '';
  const str = String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1F\x7F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (str.length <= maxLen) return str;
  return str.slice(0, Math.max(0, maxLen - 3)).trimEnd() + '...';
}

/**
 * Describe the broken host and fault in plain words, as a sentence a newcomer can read.
 * Example: { prefix: 'Simulated outage:', host: 'api.paylane.test', faultPhrase: 'refuses every connection',
 *            full: 'Simulated outage: api.paylane.test refuses every connection' }
 * @param {object} caseObj
 * @returns {{ prefix: string, host: string, faultPhrase: string, full: string }}
 */
export function formatHostFault(caseObj) {
  const host = sanitizeLine(caseObj?.host, 180);
  const faultId = sanitizeLine(caseObj?.fault, 60);
  const journey = sanitizeLine(caseObj?.journey, 120);
  const faultInfo = faultId && Object.hasOwn(CLIP_FAULTS, faultId) ? CLIP_FAULTS[faultId] : null;
  const faultPhrase = faultInfo ? faultInfo.phrase : faultId ? `fails (${faultId})` : '';

  if (host) {
    const prefix = 'Simulated outage:';
    const phrase = faultPhrase || 'is cut off';
    return { prefix, host, faultPhrase: phrase, full: `${prefix} ${host} ${phrase}` };
  }
  const prefix = 'Normal run, nothing broken:';
  const what = journey || 'rehearsal';
  return { prefix, host: '', faultPhrase: what, full: `${prefix} ${what}` };
}

/**
 * Normalize verdict metadata for badge styling.
 * @param {object} caseObj
 * @returns {{ key: 'fail'|'warn'|'pass'|'info', word: string }}
 */
export function normalizeVerdict(caseObj) {
  const verdict = caseObj?.verdict;
  if (verdict === 'fail' || (!verdict && caseObj?.status === 'crashed')) {
    return { key: 'fail', word: 'FAIL' };
  }
  if (verdict === 'warn') {
    return { key: 'warn', word: 'WARN' };
  }
  if (verdict === 'pass') {
    return { key: 'pass', word: 'PASS' };
  }
  return { key: 'info', word: 'DONE' };
}

/**
 * Resolve the headline shown on the verdict hold and strip header.
 * @param {object} caseObj
 * @returns {string}
 */
export function resolveHeadline(caseObj) {
  const explicit = sanitizeLine(caseObj?.headline, 240);
  if (explicit) return explicit;

  const findings = Array.isArray(caseObj?.findings) ? caseObj.findings : [];
  const topFinding =
    findings.find((f) => f && f.severity === 'fail' && f.title) ||
    findings.find((f) => f && f.title);
  if (topFinding) return sanitizeLine(topFinding.title, 240);

  if (caseObj?.status === 'crashed') return 'App crashed during the journey';

  const { key } = normalizeVerdict(caseObj);
  if (key === 'fail') return 'Journey failed';
  if (key === 'warn') return 'Journey completed with warnings';
  if (key === 'pass') {
    if (caseObj?.reached === false) return 'Broken host was not contacted';
    return caseObj?.completed === false ? 'Failed politely' : 'Journey completed cleanly';
  }
  return sanitizeLine(caseObj?.journey, 200) || 'Rehearsal complete';
}

/**
 * Sanitize case id for safe file naming within outDir.
 * @param {unknown} rawId
 * @returns {string}
 */
export function sanitizeCaseId(rawId) {
  const raw = String(rawId || 'case').trim();
  const safe = raw
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '');
  return safe || 'case';
}
