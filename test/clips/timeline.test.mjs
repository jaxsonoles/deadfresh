import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildTimeline,
  ensureEvenDimensions,
  formatClock,
  formatHostFault,
  formatSpeed,
  HOLD_MS,
  MAX_TOTAL_MS,
  normalizeVerdict,
  pickKeyframes,
  sanitizeCaseId,
} from '../../src/clips/index.mjs';

describe('clips pure helpers', () => {
  it('formats host and fault in plain words without em dashes or emoji', () => {
    const ghost = formatHostFault({ host: 'api.paylane.test', fault: 'ghost' });
    assert.equal(ghost.full, 'Simulated outage: api.paylane.test does the work, but its reply is lost');
    assert.equal(ghost.full.includes('\u2014'), false);

    const hang = formatHostFault({ host: 'api.paylane.test', fault: 'hang' });
    assert.equal(hang.full, 'Simulated outage: api.paylane.test takes requests but never answers');
    assert.equal(formatHostFault({ host: 'x.test', fault: 'constructor' }).faultPhrase, 'fails (constructor)');

    const base = formatHostFault({ journey: 'Checkout' });
    assert.equal(base.full, 'Normal run, nothing broken: Checkout');
    for (const id of ['down', 'hang', 'error', 'garbage', 'ghost', 'slow', 'limit']) {
      const { full } = formatHostFault({ host: 'h.test', fault: id });
      assert.equal(/[\u2014\u2013]/.test(full), false);
    }
  });

  it('formats elapsed clock and speed cleanly', () => {
    assert.equal(formatClock(0, 500), '00:00.0');
    assert.equal(formatClock(4500, 500), '00:04.5');
    assert.equal(formatClock(65400, 100), '01:05.4');
    assert.equal(formatSpeed(1), '');
    assert.equal(formatSpeed(4), '4x');
    assert.equal(formatSpeed(2.5), '2.5x');
  });

  it('normalizes verdicts and sanitizes case ids', () => {
    assert.deepEqual(normalizeVerdict({ verdict: 'fail' }), { key: 'fail', word: 'FAIL' });
    assert.deepEqual(normalizeVerdict({ verdict: 'warn' }), { key: 'warn', word: 'WARN' });
    assert.deepEqual(normalizeVerdict({ verdict: 'pass' }), { key: 'pass', word: 'PASS' });
    assert.deepEqual(normalizeVerdict({ verdict: null, status: 'crashed' }), {
      key: 'fail',
      word: 'FAIL',
    });

    assert.equal(
      sanitizeCaseId('checkout--api.paylane.test--ghost'),
      'checkout--api.paylane.test--ghost'
    );
    assert.equal(sanitizeCaseId('../../etc/passwd'), 'etc_passwd');
  });

  it('ensures even dimensions for odd viewports', () => {
    assert.deepEqual(ensureEvenDimensions(1280, 720), {
      vidW: 1280,
      vidH: 720,
      needsPad: false,
    });
    assert.deepEqual(ensureEvenDimensions(801, 451), {
      vidW: 802,
      vidH: 452,
      needsPad: true,
    });
    assert.deepEqual(ensureEvenDimensions(1279, 720), {
      vidW: 1280,
      vidH: 720,
      needsPad: true,
    });
  });
});

describe('buildTimeline speed-up and segmentation maths', () => {
  it('speeds up idle waits over 2s at 4x while keeping event windows at 1x and clock at real time', () => {
    const tl = buildTimeline({
      durationMs: 12000,
      events: [
        { t: 500, type: 'step', text: 'User presses Pay' },
        { t: 1000, type: 'cut', text: 'api.paylane.test stops answering' },
        { t: 9500, type: 'retry', text: 'User presses Pay again' },
      ],
    });

    const fastSegs = tl.segments.filter((s) => s.isFast);
    assert.equal(fastSegs.length, 1, 'should detect one >2s idle gap');
    assert.equal(fastSegs[0].speed, 4, 'default speedup should be 4x');

    // Verify fast gap falls between post-cut window and pre-retry window
    assert.ok(fastSegs[0].srcStartMs >= 2000 && fastSegs[0].srcEndMs <= 9000);

    // Output duration should be shorter than raw 12s + 1.8s hold
    assert.ok(tl.totalPlaybackMs < 10000);
    assert.equal(tl.holdMs, HOLD_MS);
    assert.ok(tl.totalDurationMs <= MAX_TOTAL_MS);

    // Real clock during fast segment should advance faster than output time
    const fastSlices = tl.barSlices.filter((s) => !s.isVerdict && s.speed > 1);
    assert.ok(fastSlices.length >= 2, 'fast segment should produce multiple real-time clock ticks');
    const firstFast = fastSlices[0];
    const lastFast = fastSlices[fastSlices.length - 1];
    const realDelta = lastFast.srcMs - firstFast.srcMs;
    const outDelta = lastFast.outStartMs - firstFast.outStartMs;
    assert.ok(
      realDelta > outDelta * 2,
      `real clock delta (${realDelta}ms) should outpace output delta (${outDelta}ms)`
    );

    // Final slice must be the ~1.8s verdict hold
    const lastSlice = tl.barSlices[tl.barSlices.length - 1];
    assert.equal(lastSlice.isVerdict, true);
    assert.equal(lastSlice.durationMs, HOLD_MS);
    assert.equal(lastSlice.clockText, '00:12.0');
  });

  it('does not speed up short gaps of 2s or less', () => {
    const tl = buildTimeline({
      durationMs: 5000,
      events: [
        { t: 500, type: 'step', text: 'Open shop' },
        { t: 2800, type: 'step', text: 'Pay' },
      ],
    });

    assert.equal(
      tl.segments.every((s) => s.speed === 1),
      true,
      'short gaps should remain 1x'
    );
    assert.equal(Math.round(tl.totalPlaybackMs), 5000);
  });

  it('raises speed factor above 4x to keep total <= 20s on long idle recordings', () => {
    const tl = buildTimeline({
      durationMs: 90000,
      events: [
        { t: 500, type: 'step', text: 'Start checkout' },
        { t: 1000, type: 'cut', text: 'api.paylane.test stops answering' },
        { t: 88000, type: 'finding', text: 'Spinner still stuck' },
      ],
    });

    assert.ok(tl.totalDurationMs <= MAX_TOTAL_MS, `got ${tl.totalDurationMs}ms`);
    const maxSpeed = Math.max(...tl.segments.map((s) => s.speed));
    assert.ok(maxSpeed > 4, `expected speed > 4x, got ${maxSpeed}x`);
  });

  it('keeps total <= 20s even with dense continuous events and no long idle gaps', () => {
    const events = [];
    for (let t = 500; t <= 45000; t += 1000) {
      events.push({ t, type: 'step', text: `Step at ${t}ms` });
    }
    const tl = buildTimeline({ durationMs: 46000, events });
    assert.ok(tl.totalDurationMs <= MAX_TOTAL_MS, `got ${tl.totalDurationMs}ms`);
    assert.ok(tl.segments.some((s) => s.speed > 1));
  });

  it('handles zero-duration videos, no events, and events past video end', () => {
    const zero = buildTimeline({ durationMs: 0, events: [] });
    assert.equal(zero.segments.length, 0);
    assert.equal(zero.barSlices.length, 1);
    assert.equal(zero.barSlices[0].isVerdict, true);
    assert.equal(zero.totalDurationMs, HOLD_MS);

    const noEv = buildTimeline({ durationMs: 8000, events: [], fallbackCaption: 'Checkout' });
    assert.ok(noEv.segments.some((s) => s.isFast), 'middle idle stretch should speed up');
    assert.equal(noEv.barSlices[0].caption, 'Checkout');

    const pastEv = buildTimeline({
      durationMs: 3000,
      events: [
        { t: -200, type: 'step', text: 'Before zero' },
        { t: 1000, type: 'cut', text: 'Cut' },
        { t: 50000, type: 'finding', text: 'Far past end' },
      ],
    });
    assert.equal(pastEv.segments[pastEv.segments.length - 1].srcEndMs, 3000);
    assert.equal(
      pastEv.barSlices.filter((s) => !s.isVerdict).some((s) => s.caption === 'Far past end'),
      false,
      'events past end should not leak into playback captions'
    );
  });
});

describe('pickKeyframes', () => {
  it('picks 4-6 meaningful moments including before-cut, cut, retry, finding, end', () => {
    const frames = pickKeyframes({
      durationMs: 12000,
      caseObj: {
        journey: 'Checkout',
        headline: 'Customer is charged twice',
        verdict: 'fail',
        events: [
          { t: 400, type: 'step', text: 'Open the shop' },
          { t: 2200, type: 'cut', text: 'api.paylane.test stops answering' },
          { t: 6200, type: 'retry', text: 'User presses Pay again' },
          { t: 9200, type: 'reload', text: 'Page reloaded' },
          { t: 10500, type: 'finding', text: 'Duplicate charge detected' },
        ],
        findings: [
          { check: 'duplicate-write', severity: 'fail', title: 'Customer is charged twice', t: 10500 },
        ],
      },
    });

    assert.ok(frames.length >= 4 && frames.length <= 6, `got ${frames.length} frames`);
    // Chronological order
    for (let i = 1; i < frames.length; i++) {
      assert.ok(frames[i].tMs >= frames[i - 1].tMs);
    }
    const kinds = new Set(frames.map((f) => f.kind));
    assert.ok(kinds.has('before-cut'));
    assert.ok(kinds.has('cut'));
    assert.ok(kinds.has('retry'));
    assert.ok(kinds.has('finding'));
    assert.ok(kinds.has('end'));
  });

  it('fills up to 4 frames when there are no events', () => {
    const frames = pickKeyframes({
      durationMs: 6000,
      caseObj: { journey: 'Browse', verdict: 'pass', events: [] },
    });
    assert.equal(frames.length, 4);
  });

  it('returns 1 fallback frame when duration is 0', () => {
    const frames = pickKeyframes({
      durationMs: 0,
      caseObj: { journey: 'Checkout', verdict: 'fail', headline: 'App crashed' },
    });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].caption, 'App crashed');
  });
});
