// Fault catalogue. Plain-language labels used by every UI.

/** @typedef {'down'|'hang'|'error'|'garbage'|'ghost'|'slow'|'limit'} FaultId */

export const FAULTS = Object.freeze({
  down: Object.freeze({
    id: 'down',
    label: 'Down',
    blurb: 'The service refuses every connection, as if it were switched off.',
  }),
  hang: Object.freeze({
    id: 'hang',
    label: 'Hangs',
    blurb: 'The service accepts the request and then never answers.',
  }),
  error: Object.freeze({
    id: 'error',
    label: 'Errors',
    blurb: 'The service answers right away with a 503 "service unavailable" error.',
  }),
  garbage: Object.freeze({
    id: 'garbage',
    label: 'Nonsense',
    blurb: 'The service says "200 OK" but sends back a web page instead of data.',
  }),
  ghost: Object.freeze({
    id: 'ghost',
    label: 'Lost reply',
    blurb: 'The request goes through and succeeds, but the answer never makes it back.',
  }),
  slow: Object.freeze({
    id: 'slow',
    label: 'Slow',
    blurb: 'The service answers correctly, but only after several seconds.',
  }),
  limit: Object.freeze({
    id: 'limit',
    label: 'Rate limited',
    blurb: 'The service says "too many requests, try again in 30 seconds".',
  }),
});

/** Faults in the order UIs should list them. */
export const FAULT_IDS = Object.freeze(['down', 'hang', 'error', 'garbage', 'ghost', 'slow', 'limit']);

/** Default faults for a run when the config does not say. */
export const DEFAULT_FAULTS = Object.freeze(['down', 'hang', 'error', 'garbage', 'ghost']);

/** Faults that never contact the upstream (applied before the write guard). */
export const LOCAL_FAULTS = Object.freeze(new Set(['down', 'hang', 'error', 'garbage', 'limit']));

export const DEFAULT_SLOW_MS = 6000;

/** @param {string} id */
export function isFault(id) {
  return Object.prototype.hasOwnProperty.call(FAULTS, id);
}

export const ERROR_BODY = '{"error":"service_unavailable"}';
export const LIMIT_BODY = '{"error":"rate_limited"}';
export const BLOCKED_BODY = '{"error":"deadfresh_write_blocked"}';
export const GARBAGE_BODY = `<!DOCTYPE html>
<html><head><title>Down for maintenance</title></head>
<body><h1>We'll be back soon!</h1>
<p>Sorry for the inconvenience. We're performing some maintenance at the moment.</p>
</body></html>
`;
