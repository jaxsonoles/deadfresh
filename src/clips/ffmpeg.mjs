import fs from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from './probe.mjs';

export const BAR_HEIGHT = 96;
export const OUTPUT_FPS = 25;

/**
 * Format milliseconds as seconds with 3 decimals for ffmpeg filters.
 * @param {number} ms
 * @returns {string}
 */
function sec(ms) {
  return Math.max(0, ms / 1000).toFixed(3);
}

/**
 * Compute even video dimensions (H.264 yuv420p requires even width and height).
 * @param {number} width
 * @param {number} height
 * @returns {{ vidW: number, vidH: number, needsPad: boolean }}
 */
export function ensureEvenDimensions(width, height) {
  const safeW = Math.max(64, Math.round(Number(width) || 1280));
  const safeH = Math.max(64, Math.round(Number(height) || 720));
  const vidW = safeW + (safeW % 2);
  const vidH = safeH + (safeH % 2);
  return { vidW, vidH, needsPad: vidW !== safeW || vidH !== safeH };
}

/**
 * Encode the final MP4 in a single ffmpeg pass:
 * splits source into speed segments, appends the end verdict hold via tpad,
 * pads odd dimensions to even, and stacks the timed caption bar stream above the video.
 *
 * @param {object} params
 * @param {string | null} params.videoPath
 * @param {string | null} params.placeholderPath
 * @param {{ width: number, height: number, valid: boolean }} params.probe
 * @param {{ segments: Array<any>, holdMs: number, totalPlaybackMs: number }} params.timeline
 * @param {string} params.concatPath
 * @param {string} params.outPath
 * @param {string} [params.ffmpegPath]
 */
export async function encodeClip({
  videoPath,
  placeholderPath,
  probe,
  timeline,
  concatPath,
  outPath,
  ffmpegPath = 'ffmpeg',
}) {
  const { vidW, vidH, needsPad } = ensureEvenDimensions(probe.width, probe.height);
  const useVideo = Boolean(videoPath && probe.valid && timeline.segments.length > 0);
  const holdSec = sec(Math.max(200, timeline.holdMs || 1800));

  /** @type {string[]} */
  const args = ['-v', 'error', '-hide_banner'];
  let filterComplex = '';

  if (useVideo) {
    args.push(
      '-fflags',
      '+discardcorrupt',
      '-err_detect',
      'ignore_err',
      '-i',
      videoPath,
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatPath
    );

    const padFilter = needsPad ? `,pad=${vidW}:${vidH}:0:0:color=#18181B` : '';
    const segs = timeline.segments;

    if (segs.length === 1) {
      const s = segs[0];
      const ptsExpr = s.speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${s.speed}`;
      filterComplex = [
        `[0:v]fps=${OUTPUT_FPS}${padFilter},trim=start=${sec(s.srcStartMs)}:end=${sec(s.srcEndMs)},setpts=${ptsExpr},fps=${OUTPUT_FPS},tpad=stop_mode=clone:stop_duration=${holdSec},format=yuv420p[vid]`,
        `[1:v]fps=${OUTPUT_FPS},format=yuv420p[bar]`,
        `[bar][vid]vstack=inputs=2:shortest=1[out]`,
      ].join(';');
    } else {
      const splitLabels = segs.map((_, i) => `[s${i}]`).join('');
      const parts = [`[0:v]fps=${OUTPUT_FPS}${padFilter},split=${segs.length}${splitLabels}`];
      const concatInputs = [];

      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const ptsExpr = s.speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${s.speed}`;
        parts.push(
          `[s${i}]trim=start=${sec(s.srcStartMs)}:end=${sec(s.srcEndMs)},setpts=${ptsExpr}[v${i}]`
        );
        concatInputs.push(`[v${i}]`);
      }

      parts.push(
        `${concatInputs.join('')}concat=n=${segs.length}:v=1:a=0,fps=${OUTPUT_FPS},tpad=stop_mode=clone:stop_duration=${holdSec},format=yuv420p[vid]`
      );
      parts.push(`[1:v]fps=${OUTPUT_FPS},format=yuv420p[bar]`);
      parts.push(`[bar][vid]vstack=inputs=2:shortest=1[out]`);
      filterComplex = parts.join(';');
    }
  } else {
    if (!placeholderPath) {
      throw new Error('Cannot encode clip without a valid source video or placeholder image');
    }
    args.push(
      '-loop',
      '1',
      '-framerate',
      String(OUTPUT_FPS),
      '-t',
      holdSec,
      '-i',
      placeholderPath,
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatPath
    );

    filterComplex = [
      `[0:v]fps=${OUTPUT_FPS},format=yuv420p[vid]`,
      `[1:v]fps=${OUTPUT_FPS},format=yuv420p[bar]`,
      `[bar][vid]vstack=inputs=2:shortest=1[out]`,
    ].join(';');
  }

  args.push(
    '-filter_complex',
    filterComplex,
    '-map',
    '[out]',
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-threads',
    '2',
    '-filter_threads',
    '2',
    '-filter_complex_threads',
    '2',
    '-y',
    outPath
  );

  const res = await runProcess(ffmpegPath, args, { timeoutMs: 60000 });
  if (res.code !== 0) {
    throw new Error(`ffmpeg encode failed (exit ${res.code}): ${res.stderr.trim()}`);
  }
}

/**
 * Extract the final frame of the rendered MP4 (which shows the verdict hold) as poster PNG.
 * @param {{ mp4Path: string, outPath: string, ffmpegPath?: string }} params
 */
export async function extractPoster({ mp4Path, outPath, ffmpegPath = 'ffmpeg' }) {
  const res = await runProcess(
    ffmpegPath,
    [
      '-v',
      'error',
      '-hide_banner',
      '-sseof',
      '-0.15',
      '-i',
      mp4Path,
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-y',
      outPath,
    ],
    { timeoutMs: 20000 }
  );

  let ok = res.code === 0;
  if (ok) {
    try {
      const st = await fs.stat(outPath);
      ok = st.size > 0;
    } catch {
      ok = false;
    }
  }

  if (!ok) {
    // Fallback for extremely short clips: grab first frame
    const fb = await runProcess(
      ffmpegPath,
      [
        '-v',
        'error',
        '-hide_banner',
        '-i',
        mp4Path,
        '-frames:v',
        '1',
        '-threads',
        '1',
        '-y',
        outPath,
      ],
      { timeoutMs: 20000 }
    );
    if (fb.code !== 0) {
      throw new Error(`ffmpeg poster extraction failed: ${fb.stderr.trim()}`);
    }
  }
}

/**
 * Extract one keyframe from videoPath at timestamp tMs, scaling to thumbWidth.
 * Returns true if a non-empty PNG was written.
 * @param {string} videoPath
 * @param {number} tMs
 * @param {string} outPath
 * @param {number} thumbWidth
 * @param {string} ffmpegPath
 */
async function extractSingleFrame(videoPath, tMs, outPath, thumbWidth, ffmpegPath) {
  const res = await runProcess(
    ffmpegPath,
    [
      '-v',
      'error',
      '-hide_banner',
      '-fflags',
      '+discardcorrupt',
      '-err_detect',
      'ignore_err',
      '-ss',
      sec(tMs),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-vf',
      `scale=${thumbWidth}:-2`,
      '-threads',
      '1',
      '-y',
      outPath,
    ],
    { timeoutMs: 20000 }
  );
  if (res.code !== 0) return false;
  try {
    const st = await fs.stat(outPath);
    return st.size > 0;
  } catch {
    return false;
  }
}

/**
 * Extract 4-6 keyframes from the source video for the contact strip.
 * Falls back cleanly to earlier timestamp or placeholder when truncated near EOF.
 *
 * @param {object} params
 * @param {string | null} params.videoPath
 * @param {string | null} params.placeholderPath
 * @param {Array<{ tMs: number, clockText: string, caption: string, tag: string, kind: string }>} params.keyframes
 * @param {string} params.tmpDir
 * @param {number} params.thumbWidth
 * @param {string} [params.ffmpegPath]
 * @returns {Promise<Array<{ tMs: number, clockText: string, caption: string, tag: string, kind: string, imagePath: string }>>}
 */
export async function extractKeyframes({
  videoPath,
  placeholderPath,
  keyframes,
  tmpDir,
  thumbWidth,
  ffmpegPath = 'ffmpeg',
}) {
  const results = [];
  let lastValidPath = placeholderPath;

  for (let i = 0; i < keyframes.length; i++) {
    const kf = keyframes[i];
    const outPath = path.join(tmpDir, `kf_${i}.png`);

    if (!videoPath) {
      results.push({ ...kf, imagePath: placeholderPath });
      continue;
    }

    let extracted = await extractSingleFrame(videoPath, kf.tMs, outPath, thumbWidth, ffmpegPath);

    // Retry slightly earlier if seek landed right on a truncated tail
    if (!extracted && kf.tMs > 120) {
      extracted = await extractSingleFrame(
        videoPath,
        Math.max(0, kf.tMs - 250),
        outPath,
        thumbWidth,
        ffmpegPath
      );
    }
    if (!extracted) {
      extracted = await extractSingleFrame(videoPath, 0, outPath, thumbWidth, ffmpegPath);
    }

    if (extracted) {
      lastValidPath = outPath;
      results.push({ ...kf, imagePath: outPath });
    } else if (lastValidPath) {
      results.push({ ...kf, imagePath: lastValidPath });
    } else {
      throw new Error(`Failed to extract keyframe at ${kf.tMs}ms`);
    }
  }

  return results;
}
