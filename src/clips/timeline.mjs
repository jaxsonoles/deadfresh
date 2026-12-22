import { resolveHeadline, sanitizeLine } from './faults.mjs';

export const HOLD_MS = 1800;
export const MAX_TOTAL_MS = 20000;
export const IDLE_THRESHOLD_MS = 2000;
export const BASE_FAST_SPEED = 4;
export const PRE_EVENT_MS = 600;
export const POST_EVENT_MS = 1200;
export const EDGE_NORMAL_MS = 700;
export const CLOCK_STEP_NORMAL_MS = 500;
export const CLOCK_STEP_FAST_MS = 250;
const MIN_SLICE_MS = 40;
const SAFETY_MARGIN_MS = 200;

/**
 * Format elapsed real milliseconds as MM:SS.d (e.g. "00:04.5").
 * @param {number} ms
 * @param {number} [quantizeMs=500]
 * @returns {string}
 */
export function formatClock(ms, quantizeMs = 500) {
  const clamped = Math.max(0, Number.isFinite(ms) ? ms : 0);
  const rounded = quantizeMs > 0 ? Math.round(clamped / quantizeMs) * quantizeMs : clamped;
  const totalTenths = Math.round(rounded / 100);
  const minutes = Math.floor(totalTenths / 600);
  const secs = Math.floor((totalTenths % 600) / 10);
  const tenths = totalTenths % 10;
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

/**
 * Format a speed factor for display on the badge (e.g. "4x", "2.5x").
 * @param {number} speed
 * @returns {string}
 */
export function formatSpeed(speed) {
  if (!Number.isFinite(speed) || speed <= 1) return '';
  const rounded = Math.round(speed * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}x` : `${rounded.toFixed(1)}x`;
}

/**
 * Normalize and stably sort events by timestamp.
 * @param {Array<{t?: number, type?: string, text?: string}> | undefined} rawEvents
 * @returns {Array<{t: number, type: string, text: string}>}
 */
export function normalizeEvents(rawEvents) {
  if (!Array.isArray(rawEvents)) return [];
  const out = [];
  for (let i = 0; i < rawEvents.length; i++) {
    const ev = rawEvents[i];
    if (!ev || typeof ev !== 'object') continue;
    const t = Number(ev.t);
    if (!Number.isFinite(t)) continue;
    const text = sanitizeLine(ev.text, 240);
    const type = sanitizeLine(ev.type, 40) || 'step';
    out.push({ t, type, text, _idx: i });
  }
  out.sort((a, b) => (a.t !== b.t ? a.t - b.t : a._idx - b._idx));
  return out.map(({ t, type, text }) => ({ t, type, text }));
}

/**
 * Build alternating normal (1x) and fast-forward (>1x) segments covering [0, durationMs].
 * Gaps <= idleThresholdMs are kept at 1x.
 * @param {number} durationMs
 * @param {number[]} anchorTimes
 * @param {{ preMs: number, postMs: number, edgeMs: number, idleThresholdMs: number, baseSpeed: number }} opts
 */
function buildRawSegments(durationMs, anchorTimes, opts) {
  const { preMs, postMs, edgeMs, idleThresholdMs, baseSpeed } = opts;
  /** @type {Array<[number, number]>} */
  const windows = [];

  if (edgeMs > 0) {
    windows.push([0, Math.min(durationMs, edgeMs)]);
    windows.push([Math.max(0, durationMs - edgeMs), durationMs]);
  }
  for (const t of anchorTimes) {
    const s = Math.max(0, t - preMs);
    const e = Math.min(durationMs, t + postMs);
    if (e > s) windows.push([s, e]);
  }

  if (windows.length === 0) {
    return [{ srcStartMs: 0, srcEndMs: durationMs, speed: 1, isFast: false }];
  }

  windows.sort((a, b) => a[0] - b[0]);

  /** @type {Array<[number, number]>} */
  const merged = [windows[0].slice()];
  for (let i = 1; i < windows.length; i++) {
    const [s, e] = windows[i];
    const last = merged[merged.length - 1];
    // Merge overlapping windows OR gaps <= idleThresholdMs so short waits stay at 1x
    if (s - last[1] <= idleThresholdMs) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }

  /** @type {Array<{ srcStartMs: number, srcEndMs: number, speed: number, isFast: boolean }>} */
  const segs = [];
  let cursor = 0;

  for (const [s, e] of merged) {
    if (s - cursor > idleThresholdMs) {
      segs.push({ srcStartMs: cursor, srcEndMs: s, speed: baseSpeed, isFast: true });
    } else if (s > cursor) {
      segs.push({ srcStartMs: cursor, srcEndMs: s, speed: 1, isFast: false });
    }
    if (e > s) {
      segs.push({ srcStartMs: s, srcEndMs: e, speed: 1, isFast: false });
    }
    cursor = e;
  }

  if (durationMs - cursor > idleThresholdMs) {
    segs.push({ srcStartMs: cursor, srcEndMs: durationMs, speed: baseSpeed, isFast: true });
  } else if (durationMs > cursor) {
    segs.push({ srcStartMs: cursor, srcEndMs: durationMs, speed: 1, isFast: false });
  }

  return mergeAdjacentSegments(segs);
}

/**
 * Merge adjacent segments with identical speed and drop degenerate slivers.
 * @param {Array<{ srcStartMs: number, srcEndMs: number, speed: number, isFast: boolean }>} segs
 */
function mergeAdjacentSegments(segs) {
  const merged = [];
  for (const seg of segs) {
    if (seg.srcEndMs - seg.srcStartMs < 1) continue;
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(prev.speed - seg.speed) < 1e-6) {
      prev.srcEndMs = seg.srcEndMs;
      prev.isFast = prev.speed > 1;
    } else {
      merged.push({ ...seg, isFast: seg.speed > 1 });
    }
  }
  return merged;
}

/**
 * Total output duration in ms for a list of segments.
 * @param {Array<{ srcStartMs: number, srcEndMs: number, speed: number }>} segs
 */
function totalOutDuration(segs) {
  let sum = 0;
  for (const s of segs) {
    sum += (s.srcEndMs - s.srcStartMs) / s.speed;
  }
  return sum;
}

/**
 * Raise fast-segment speeds so total output fits within maxPlaybackMs if possible.
 * @param {Array<{ srcStartMs: number, srcEndMs: number, speed: number, isFast: boolean }>} segs
 * @param {number} maxPlaybackMs
 * @param {number} baseSpeed
 */
function compressFastSegments(segs, maxPlaybackMs, baseSpeed) {
  let normalMs = 0;
  let fastSrcMs = 0;
  for (const s of segs) {
    const dur = s.srcEndMs - s.srcStartMs;
    if (s.isFast) fastSrcMs += dur;
    else normalMs += dur;
  }
  if (fastSrcMs <= 0) return segs;
  const budgetForFast = maxPlaybackMs - normalMs;
  if (budgetForFast <= 200) return segs;

  const neededSpeed = Math.max(baseSpeed, Math.ceil(fastSrcMs / budgetForFast));
  return segs.map((s) => (s.isFast ? { ...s, speed: neededSpeed } : { ...s }));
}

/**
 * Find the active event at source time srcMs.
 * @param {Array<{t: number, type: string, text: string}>} events
 * @param {number} srcMs
 */
export function activeEventAt(events, srcMs) {
  let current = null;
  for (const ev of events) {
    if (ev.t <= srcMs + 25) {
      if (ev.text) current = ev;
    } else {
      break;
    }
  }
  return current;
}

/**
 * Build the complete clip timeline (video speed segments + timed caption bar slices).
 * Pure function suitable for direct unit testing.
 *
 * @param {object} params
 * @param {number} params.durationMs - Source video duration in ms
 * @param {Array<{t: number, type: string, text: string}>} [params.events]
 * @param {string} [params.fallbackCaption]
 * @param {number} [params.holdMs]
 * @param {number} [params.maxTotalMs]
 * @param {number} [params.idleThresholdMs]
 * @param {number} [params.baseFastSpeed]
 */
export function buildTimeline({
  durationMs,
  events: rawEvents = [],
  fallbackCaption = 'Recording',
  holdMs = HOLD_MS,
  maxTotalMs = MAX_TOTAL_MS,
  idleThresholdMs = IDLE_THRESHOLD_MS,
  baseFastSpeed = BASE_FAST_SPEED,
}) {
  const safeDurationMs = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  const safeHoldMs = Math.max(0, Number.isFinite(holdMs) ? holdMs : HOLD_MS);
  const maxPlaybackMs = Math.max(400, maxTotalMs - safeHoldMs - SAFETY_MARGIN_MS);
  const events = normalizeEvents(rawEvents);
  const captionFallback = sanitizeLine(fallbackCaption, 200) || 'Recording';

  // Zero-duration video: render only the verdict hold
  if (safeDurationMs < MIN_SLICE_MS) {
    const verdictSlice = {
      outStartMs: 0,
      outEndMs: safeHoldMs,
      durationMs: safeHoldMs,
      srcMs: 0,
      clockText: formatClock(0, 100),
      caption: captionFallback,
      eventType: 'end',
      speed: 1,
      isVerdict: true,
    };
    return {
      segments: [],
      barSlices: [verdictSlice],
      totalPlaybackMs: 0,
      holdMs: safeHoldMs,
      totalDurationMs: safeHoldMs,
      srcDurationMs: safeDurationMs,
    };
  }

  // Only events within the actual video duration anchor normal-speed playback windows
  const inRangeEvents = events.filter((e) => e.t >= 0 && e.t <= safeDurationMs);
  const playbackEvents = events
    .filter((e) => e.t <= safeDurationMs)
    .map((e) => (e.t < 0 ? { ...e, t: 0 } : e));

  const anchorTimes = inRangeEvents.map((e) => e.t);

  let segs = buildRawSegments(safeDurationMs, anchorTimes, {
    preMs: PRE_EVENT_MS,
    postMs: POST_EVENT_MS,
    edgeMs: EDGE_NORMAL_MS,
    idleThresholdMs,
    baseSpeed: baseFastSpeed,
  });

  if (totalOutDuration(segs) > maxPlaybackMs) {
    segs = compressFastSegments(segs, maxPlaybackMs, baseFastSpeed);
  }

  if (totalOutDuration(segs) > maxPlaybackMs) {
    // Tighten windows around events to expose more idle gaps
    segs = buildRawSegments(safeDurationMs, anchorTimes, {
      preMs: 250,
      postMs: 500,
      edgeMs: 350,
      idleThresholdMs,
      baseSpeed: baseFastSpeed,
    });
    segs = compressFastSegments(segs, maxPlaybackMs, baseFastSpeed);
  }

  if (totalOutDuration(segs) > maxPlaybackMs) {
    // Still over budget (e.g. dense continuous events): raise speed cleanly across segments
    const curOut = totalOutDuration(segs);
    const factor = curOut / maxPlaybackMs;
    segs = segs.map((s) => {
      const scaled = s.speed * factor;
      const cleanSpeed = Math.max(1.5, Math.ceil(scaled * 2) / 2);
      return { ...s, speed: cleanSpeed, isFast: cleanSpeed > 1 };
    });
    segs = mergeAdjacentSegments(segs);
  }

  // Compute exact output start/end timestamps
  let outCursor = 0;
  const timedSegments = segs.map((s) => {
    const outDur = (s.srcEndMs - s.srcStartMs) / s.speed;
    const seg = {
      srcStartMs: s.srcStartMs,
      srcEndMs: s.srcEndMs,
      outStartMs: outCursor,
      outEndMs: outCursor + outDur,
      outDurationMs: outDur,
      speed: s.speed,
      isFast: s.speed > 1,
    };
    outCursor += outDur;
    return seg;
  });

  const totalPlaybackMs = outCursor;

  // Generate bar slices synchronized to output timestamps while displaying real source time
  /** @type {Array<{ outStartMs: number, outEndMs: number, durationMs: number, srcMs: number, clockText: string, caption: string, eventType: string, speed: number, isVerdict: boolean }>} */
  const rawSlices = [];

  for (const seg of timedSegments) {
    const stepMs = seg.isFast ? CLOCK_STEP_FAST_MS : CLOCK_STEP_NORMAL_MS;
    /** @type {number[]} */
    const marks = [seg.outStartMs, seg.outEndMs];

    // Regular clock ticks inside this segment
    for (let t = seg.outStartMs + stepMs; t < seg.outEndMs - MIN_SLICE_MS; t += stepMs) {
      marks.push(t);
    }

    // Event transitions inside this segment
    for (const ev of playbackEvents) {
      if (ev.t > seg.srcStartMs && ev.t < seg.srcEndMs) {
        const outT = seg.outStartMs + (ev.t - seg.srcStartMs) / seg.speed;
        if (outT > seg.outStartMs + MIN_SLICE_MS && outT < seg.outEndMs - MIN_SLICE_MS) {
          marks.push(outT);
        }
      }
    }

    marks.sort((a, b) => a - b);

    // Collapse marks that are closer than 1 frame (40ms)
    const cleanMarks = [marks[0]];
    for (let i = 1; i < marks.length; i++) {
      const m = marks[i];
      if (m === seg.outEndMs) {
        if (m - cleanMarks[cleanMarks.length - 1] < MIN_SLICE_MS && cleanMarks.length > 1) {
          cleanMarks[cleanMarks.length - 1] = m;
        } else {
          cleanMarks.push(m);
        }
      } else if (m - cleanMarks[cleanMarks.length - 1] >= MIN_SLICE_MS) {
        cleanMarks.push(m);
      }
    }

    for (let i = 0; i < cleanMarks.length - 1; i++) {
      const a = cleanMarks[i];
      const b = cleanMarks[i + 1];
      if (b - a < 1) continue;
      const srcMs = Math.min(
        safeDurationMs,
        seg.srcStartMs + (a - seg.outStartMs) * seg.speed
      );
      const ev = activeEventAt(playbackEvents, srcMs);
      rawSlices.push({
        outStartMs: a,
        outEndMs: b,
        durationMs: b - a,
        srcMs,
        clockText: formatClock(srcMs, 500),
        caption: ev ? ev.text : captionFallback,
        eventType: ev ? ev.type : 'step',
        speed: seg.speed,
        isVerdict: false,
      });
    }
  }

  // Merge adjacent slices with identical visual state
  const barSlices = [];
  for (const slice of rawSlices) {
    const prev = barSlices[barSlices.length - 1];
    if (
      prev &&
      !prev.isVerdict &&
      prev.clockText === slice.clockText &&
      prev.caption === slice.caption &&
      prev.eventType === slice.eventType &&
      Math.abs(prev.speed - slice.speed) < 1e-6
    ) {
      prev.outEndMs = slice.outEndMs;
      prev.durationMs = prev.outEndMs - prev.outStartMs;
    } else {
      barSlices.push(slice);
    }
  }

  // Append final verdict hold slice
  if (safeHoldMs > 0) {
    barSlices.push({
      outStartMs: totalPlaybackMs,
      outEndMs: totalPlaybackMs + safeHoldMs,
      durationMs: safeHoldMs,
      srcMs: safeDurationMs,
      clockText: formatClock(safeDurationMs, 100),
      caption: captionFallback,
      eventType: 'end',
      speed: 1,
      isVerdict: true,
    });
  }

  return {
    segments: timedSegments,
    barSlices,
    totalPlaybackMs,
    holdMs: safeHoldMs,
    totalDurationMs: totalPlaybackMs + safeHoldMs,
    srcDurationMs: safeDurationMs,
  };
}

/**
 * Pick 4 to 6 keyframe moments that matter most for the contact strip:
 * before the cut, cut, retry, worst moment (finding / step-failed), reload, end.
 * Pure function suitable for direct unit testing.
 *
 * @param {{ durationMs: number, caseObj: object }} params
 * @returns {Array<{ tMs: number, clockText: string, caption: string, tag: string, kind: string }>}
 */
export function pickKeyframes({ durationMs, caseObj }) {
  const safeDur = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  const headline = resolveHeadline(caseObj);
  const fallbackCaption = sanitizeLine(caseObj?.journey, 160) || 'Rehearsal';

  if (safeDur < MIN_SLICE_MS) {
    return [
      {
        tMs: 0,
        clockText: formatClock(0, 100),
        caption: headline,
        tag: 'End',
        kind: 'end',
      },
    ];
  }

  const allEvents = normalizeEvents(caseObj?.events);
  const events = allEvents.filter((e) => e.t >= 0 && e.t <= safeDur);
  const findings = Array.isArray(caseObj?.findings)
    ? caseObj.findings
        .filter((f) => f && Number.isFinite(Number(f.t)))
        .map((f) => ({
          t: Math.min(safeDur, Math.max(0, Number(f.t))),
          severity: f.severity === 'fail' ? 'fail' : 'warn',
          title: sanitizeLine(f.title, 180),
        }))
    : [];

  /** @type {Array<{ tMs: number, priority: number, caption: string, tag: string, kind: string }>} */
  const candidates = [];

  const clampT = (t) => Math.max(0, Math.min(Math.max(0, safeDur - 40), t));

  const cutEv = events.find((e) => e.type === 'cut');
  const retryEv = events.find((e) => e.type === 'retry');
  const reloadEv = events.find((e) => e.type === 'reload');
  const stepFailedEv = events.find((e) => e.type === 'step-failed');
  const findingEv = events.find((e) => e.type === 'finding');
  const worstFinding =
    findings.find((f) => f.severity === 'fail') || findings[0] || null;

  // 1. Before the cut (or near start)
  if (cutEv && cutEv.t > 350) {
    const beforeT = clampT(Math.max(100, cutEv.t - 500));
    const priorEv = activeEventAt(events, beforeT);
    candidates.push({
      tMs: beforeT,
      priority: 95,
      caption: priorEv ? priorEv.text : `Before cut: ${fallbackCaption}`,
      tag: 'Before the cut',
      kind: 'before-cut',
    });
  } else {
    const startT = clampT(Math.min(300, safeDur * 0.08));
    const startEv = activeEventAt(events, startT);
    candidates.push({
      tMs: startT,
      priority: 90,
      caption: startEv ? startEv.text : fallbackCaption,
      tag: 'Start',
      kind: 'start',
    });
  }

  // 2. Cut moment
  if (cutEv) {
    candidates.push({
      tMs: clampT(cutEv.t + 120),
      priority: 100,
      caption: cutEv.text || 'Host cut',
      tag: 'Cut',
      kind: 'cut',
    });
  }

  // 3. Retry moment
  if (retryEv) {
    candidates.push({
      tMs: clampT(retryEv.t + 150),
      priority: 92,
      caption: retryEv.text || 'User retries',
      tag: 'Retry',
      kind: 'retry',
    });
  }

  // 4. Worst moment (finding or step-failed)
  if (worstFinding) {
    candidates.push({
      tMs: clampT(worstFinding.t),
      priority: 96,
      caption: worstFinding.title || 'Failure detected',
      tag: worstFinding.severity === 'fail' ? 'Fail' : 'Warn',
      kind: 'finding',
    });
  } else if (findingEv) {
    candidates.push({
      tMs: clampT(findingEv.t),
      priority: 94,
      caption: findingEv.text || 'Finding',
      tag: 'Finding',
      kind: 'finding',
    });
  }

  if (stepFailedEv) {
    candidates.push({
      tMs: clampT(stepFailedEv.t),
      priority: 88,
      caption: stepFailedEv.text || 'Step failed',
      tag: 'Step failed',
      kind: 'step-failed',
    });
  }

  // 5. Reload moment
  if (reloadEv) {
    candidates.push({
      tMs: clampT(reloadEv.t + 250),
      priority: 82,
      caption: reloadEv.text || 'Page reloaded',
      tag: 'Reload',
      kind: 'reload',
    });
  }

  // 6. End moment
  candidates.push({
    tMs: clampT(Math.max(0, safeDur - 80)),
    priority: 99,
    caption: headline,
    tag: 'End',
    kind: 'end',
  });

  // Deduplicate candidates that are very close in time, keeping higher priority
  const minSpacing = Math.min(350, Math.max(80, safeDur / 10));
  candidates.sort((a, b) => b.priority - a.priority);

  /** @type {typeof candidates} */
  const chosen = [];
  for (const c of candidates) {
    if (chosen.length >= 6) break;
    const tooClose = chosen.some((ex) => Math.abs(ex.tMs - c.tMs) < minSpacing);
    if (!tooClose) {
      chosen.push(c);
    }
  }

  // If fewer than 4 frames, fill with other distinct events first, then evenly spaced moments
  if (chosen.length < 4) {
    for (const ev of events) {
      if (chosen.length >= 4) break;
      const t = clampT(ev.t);
      if (!chosen.some((ex) => Math.abs(ex.tMs - t) < minSpacing)) {
        chosen.push({
          tMs: t,
          priority: 50,
          caption: ev.text || fallbackCaption,
          tag: ev.type.charAt(0).toUpperCase() + ev.type.slice(1).replace(/-/g, ' '),
          kind: ev.type,
        });
      }
    }
  }

  if (chosen.length < 4) {
    const targetCount = 4;
    const slots = [0.1, 0.37, 0.65, 0.92];
    for (const frac of slots) {
      if (chosen.length >= targetCount) break;
      const t = clampT(Math.round(safeDur * frac));
      const relaxedSpacing = Math.min(minSpacing, safeDur / 6);
      if (!chosen.some((ex) => Math.abs(ex.tMs - t) < relaxedSpacing)) {
        const ev = activeEventAt(events, t);
        chosen.push({
          tMs: t,
          priority: 20,
          caption: ev ? ev.text : fallbackCaption,
          tag: '',
          kind: 'sample',
        });
      }
    }
  }

  // Absolute fallback for super-short videos (< 300ms) where spacing rejected points
  while (chosen.length < 4) {
    const idx = chosen.length;
    const t = clampT(Math.round((safeDur * idx) / 3));
    const ev = activeEventAt(events, t);
    chosen.push({
      tMs: t,
      priority: 10,
      caption: ev ? ev.text : fallbackCaption,
      tag: '',
      kind: 'sample',
    });
  }

  // The header already carries the headline; avoid two frames with the same words.
  const endFrame = chosen.find((c) => c.kind === 'end');
  if (endFrame && chosen.some((c) => c !== endFrame && sanitizeLine(c.caption, 140) === sanitizeLine(endFrame.caption, 140))) {
    endFrame.caption = 'Last thing the customer saw';
  }

  // Sort chronologically and format output
  chosen.sort((a, b) => a.tMs - b.tMs);

  return chosen.slice(0, 6).map((c) => ({
    tMs: c.tMs,
    clockText: formatClock(c.tMs, 100),
    caption: sanitizeLine(c.caption, 140) || fallbackCaption,
    tag: c.tag,
    kind: c.kind,
  }));
}
