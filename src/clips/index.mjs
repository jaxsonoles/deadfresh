import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CLIP_FAULTS,
  formatHostFault,
  normalizeVerdict,
  resolveHeadline,
  sanitizeCaseId,
  sanitizeLine,
} from './faults.mjs';
import {
  BAR_HEIGHT,
  encodeClip,
  ensureEvenDimensions,
  extractKeyframes,
  extractPoster,
} from './ffmpeg.mjs';
import { assertFfmpegAvailable, ffmpegPaths, probeVideo } from './probe.mjs';
import {
  renderBarImages,
  renderPlaceholderFrame,
  renderStrip,
} from './render.mjs';
import {
  buildTimeline,
  formatClock,
  formatSpeed,
  HOLD_MS,
  MAX_TOTAL_MS,
  pickKeyframes,
} from './timeline.mjs';

export {
  BAR_HEIGHT,
  buildTimeline,
  CLIP_FAULTS,
  ensureEvenDimensions,
  ffmpegPaths,
  formatClock,
  formatHostFault,
  formatSpeed,
  HOLD_MS,
  MAX_TOTAL_MS,
  normalizeVerdict,
  pickKeyframes,
  resolveHeadline,
  sanitizeCaseId,
};

/**
 * Path of the time map that sits beside a clip: `clips/<id>.mp4` -> `clips/<id>.map.json`.
 * @param {string} clipPath
 */
export function clipMapPath(clipPath) {
  return String(clipPath).replace(/\.mp4$/i, '') + '.map.json';
}

/**
 * Compact description of how clip time relates to recording time.
 * `segments[i]`: recording ms [srcStartMs, srcEndMs] plays from clip ms outStartMs at `speed`.
 * After the last segment the clip holds the verdict for `holdMs`.
 * @param {{ segments: Array<{ srcStartMs: number, srcEndMs: number, outStartMs: number, speed: number }>, holdMs: number, srcDurationMs: number }} timeline
 */
function clipTimeMap(timeline) {
  const r = (n) => Math.round(n * 10) / 10;
  return {
    version: 1,
    srcDurationMs: r(timeline.srcDurationMs || 0),
    holdMs: r(timeline.holdMs || 0),
    segments: (timeline.segments || []).map((s) => ({
      srcStartMs: r(s.srcStartMs),
      srcEndMs: r(s.srcEndMs),
      outStartMs: r(s.outStartMs),
      speed: s.speed,
    })),
  };
}

/**
 * Atomically move a rendered artifact into its destination path (falling back to copy+unlink across filesystems).
 * @param {string} srcPath
 * @param {string} destPath
 */
async function moveFile(srcPath, destPath) {
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  try {
    await fs.rename(srcPath, destPath);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      const tmpDest = `${destPath}.${process.pid}.${Date.now()}.tmp`;
      await fs.copyFile(srcPath, tmpDest);
      await fs.rename(tmpDest, destPath);
      await fs.unlink(srcPath).catch(() => {});
    } else {
      throw err;
    }
  }
}

/**
 * Turn a raw Playwright WebM recording and a DeadFresh Case into:
 * - an H.264 MP4 (`clips/<id>.mp4`) with caption bar above the page, speed-ups on >2s idle waits, and ~1.8s verdict hold
 * - a poster PNG (`posters/<id>.png`) of the final verdict frame
 * - a contact strip PNG (`strips/<id>.png`) of 4-6 key moments (<= 1600px wide)
 *
 * Returns paths relative to `outDir` matching docs/ARCHITECTURE.md.
 *
 * @param {object} params
 * @param {string} params.video - Path to the raw Playwright WebM file
 * @param {object} params.case - DeadFresh Case object
 * @param {string} params.outDir - Run output directory
 * @param {import('playwright').Browser} [params.browser] - Playwright browser instance used to render caption bars and strip
 * @param {string} [params.ffmpegPath] - Optional override for ffmpeg executable path
 * @param {string} [params.ffprobePath] - Optional override for ffprobe executable path
 * @returns {Promise<{ clip: string, poster: string, strip: string }>}
 */
export async function makeClip({
  video,
  case: caseObj,
  outDir,
  browser,
  ffmpegPath = 'ffmpeg',
  ffprobePath = 'ffprobe',
}) {
  if (!outDir || typeof outDir !== 'string') {
    throw new Error('makeClip requires outDir');
  }
  if (!caseObj || typeof caseObj !== 'object') {
    throw new Error('makeClip requires a case object');
  }

  // Fail fast with a clear message if ffmpeg or ffprobe is unavailable
  await assertFfmpegAvailable({ ffmpegPath, ffprobePath });

  const caseId = sanitizeCaseId(caseObj.id || `${caseObj.journey || 'case'}--${caseObj.host || 'base'}--${caseObj.fault || 'ok'}`);
  const relClip = `clips/${caseId}.mp4`;
  const relPoster = `posters/${caseId}.png`;
  const relStrip = `strips/${caseId}.png`;
  const relMap = clipMapPath(relClip);

  const absClip = path.join(outDir, relClip);
  const absPoster = path.join(outDir, relPoster);
  const absStrip = path.join(outDir, relStrip);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'deadfresh-clip-'));
  let ownedBrowser = null;
  let context = null;

  try {
    const probe = video
      ? await probeVideo(video, { ffprobePath })
      : {
          valid: false,
          reason: 'missing',
          width: 1280,
          height: 720,
          durationMs: 0,
          packetCount: 0,
          truncated: false,
        };

    const { vidW, vidH } = ensureEvenDimensions(probe.width, probe.height);

    let activeBrowser = browser;
    if (!activeBrowser) {
      const { chromium } = await import('playwright');
      ownedBrowser = await chromium.launch({ headless: true });
      activeBrowser = ownedBrowser;
    }

    context = await activeBrowser.newContext({
      viewport: { width: vidW, height: BAR_HEIGHT },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    const fallbackCaption = sanitizeLine(caseObj.journey, 160) || 'Recording';
    let timeline = buildTimeline({
      durationMs: probe.valid ? probe.durationMs : 0,
      events: caseObj.events,
      fallbackCaption,
      holdMs: HOLD_MS,
      maxTotalMs: MAX_TOTAL_MS,
    });

    let placeholderPath = null;
    if (!probe.valid) {
      placeholderPath = path.join(tmpDir, 'placeholder.png');
      await renderPlaceholderFrame({
        page,
        width: vidW,
        height: vidH,
        caseObj,
        outPath: placeholderPath,
      });
    }

    let { concatPath } = await renderBarImages({
      page,
      width: vidW,
      height: BAR_HEIGHT,
      caseObj,
      barSlices: timeline.barSlices,
      tmpDir,
    });

    const tmpMp4 = path.join(tmpDir, 'clip.mp4');
    let usedPlaceholder = !probe.valid;

    try {
      await encodeClip({
        videoPath: probe.valid ? video : null,
        placeholderPath,
        probe,
        timeline,
        concatPath,
        outPath: tmpMp4,
        ffmpegPath,
      });
    } catch (err) {
      // Never swallow missing-ffmpeg errors
      if (err && err.code === 'FFMPEG_NOT_FOUND') throw err;
      if (!probe.valid) throw err;

      // Severely corrupted/truncated stream that ffmpeg couldn't decode: degrade cleanly to placeholder
      usedPlaceholder = true;
      placeholderPath = path.join(tmpDir, 'placeholder.png');
      await renderPlaceholderFrame({
        page,
        width: vidW,
        height: vidH,
        caseObj,
        outPath: placeholderPath,
      });

      timeline = buildTimeline({
        durationMs: 0,
        events: caseObj.events,
        fallbackCaption,
        holdMs: HOLD_MS,
        maxTotalMs: MAX_TOTAL_MS,
      });

      ({ concatPath } = await renderBarImages({
        page,
        width: vidW,
        height: BAR_HEIGHT,
        caseObj,
        barSlices: timeline.barSlices,
        tmpDir,
      }));

      await encodeClip({
        videoPath: null,
        placeholderPath,
        probe: { ...probe, valid: false },
        timeline,
        concatPath,
        outPath: tmpMp4,
        ffmpegPath,
      });
    }

    // Poster = final frame of the clip (includes verdict + headline bar)
    const tmpPoster = path.join(tmpDir, 'poster.png');
    await extractPoster({ mp4Path: tmpMp4, outPath: tmpPoster, ffmpegPath });

    // Strip = 4-6 keyframes with time + caption below, <= 1600px wide
    const effectiveDurMs = usedPlaceholder ? 0 : probe.durationMs;
    const keyframes = pickKeyframes({ durationMs: effectiveDurMs, caseObj });
    const thumbWidth = 760;

    const extractedFrames = await extractKeyframes({
      videoPath: usedPlaceholder ? null : video,
      placeholderPath,
      keyframes,
      tmpDir,
      thumbWidth,
      ffmpegPath,
    });

    const tmpStrip = path.join(tmpDir, 'strip.png');
    await renderStrip({
      page,
      caseObj,
      totalClockText: formatClock(effectiveDurMs, 100),
      frames: extractedFrames,
      outPath: tmpStrip,
      maxWidth: 1560,
    });

    // Time map beside the clip, so a player can seek by real (recording) time even where the clip is sped up.
    const tmpMap = path.join(tmpDir, 'clip.map.json');
    await fs.writeFile(tmpMap, JSON.stringify(clipTimeMap(timeline)), 'utf8');

    // Move final artifacts atomically into outDir
    await Promise.all([
      moveFile(tmpMp4, absClip),
      moveFile(tmpPoster, absPoster),
      moveFile(tmpStrip, absStrip),
      moveFile(tmpMap, path.join(outDir, relMap)),
    ]);

    return {
      clip: relClip,
      poster: relPoster,
      strip: relStrip,
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    if (ownedBrowser) {
      await ownedBrowser.close().catch(() => {});
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
