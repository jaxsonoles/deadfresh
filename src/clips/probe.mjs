import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 720;

/**
 * Where ffmpeg and ffprobe are: FFMPEG_PATH and FFPROBE_PATH when set; otherwise ffprobe is looked for
 * next to FFMPEG_PATH, and both fall back to the names on PATH.
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ ffmpegPath: string, ffprobePath: string }}
 */
export function ffmpegPaths(env = process.env) {
  const ffmpegPath = env.FFMPEG_PATH || 'ffmpeg';
  if (env.FFPROBE_PATH) return { ffmpegPath, ffprobePath: env.FFPROBE_PATH };
  if (!env.FFMPEG_PATH || !/[\\/]/.test(env.FFMPEG_PATH)) return { ffmpegPath, ffprobePath: 'ffprobe' };
  const base = path.basename(ffmpegPath);
  const probe = /ffmpeg/i.test(base) ? base.replace(/ffmpeg/i, 'ffprobe') : `ffprobe${path.extname(base)}`;
  return { ffmpegPath, ffprobePath: path.join(path.dirname(ffmpegPath), probe) };
}

/**
 * Create a clear error when ffmpeg or ffprobe is missing.
 * @param {string} bin
 * @returns {Error & { code: string }}
 */
export function makeMissingFfmpegError(bin) {
  const err = /** @type {Error & { code: string }} */ (
    new Error(
      `${bin} was not found. Install ffmpeg (including ffprobe) and ensure it is on PATH.`
    )
  );
  err.code = 'FFMPEG_NOT_FOUND';
  return err;
}

/**
 * Spawn a binary with an args array (never via shell) and capture stdout/stderr.
 * @param {string} bin
 * @param {string[]} args
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runProcess(bin, args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        reject(makeMissingFfmpegError(bin));
        return;
      }
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              settled = true;
              child.kill('SIGKILL');
              reject(new Error(`${bin} timed out after ${timeoutMs}ms`));
            }
          }, timeoutMs)
        : null;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (err && err.code === 'ENOENT') {
        reject(makeMissingFfmpegError(bin));
        return;
      }
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Verify ffmpeg and ffprobe executables are reachable.
 * @param {{ ffmpegPath?: string, ffprobePath?: string }} [opts]
 */
export async function assertFfmpegAvailable({
  ffmpegPath = 'ffmpeg',
  ffprobePath = 'ffprobe',
} = {}) {
  const res = await runProcess(ffmpegPath, ['-version'], { timeoutMs: 10000 });
  if (res.code !== 0) {
    throw new Error(`${ffmpegPath} failed to run: ${res.stderr.trim() || `exit ${res.code}`}`);
  }
  const pRes = await runProcess(ffprobePath, ['-version'], { timeoutMs: 10000 });
  if (pRes.code !== 0) {
    throw new Error(`${ffprobePath} failed to run: ${pRes.stderr.trim() || `exit ${pRes.code}`}`);
  }
}

/**
 * Parse Matroska/WebM tag duration like "00:00:03.720000000" into seconds.
 * @param {string | undefined} raw
 * @returns {number | null}
 */
function parseTagDuration(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const match = raw.trim().match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = Number(match[3]);
  const total = h * 3600 + m * 60 + s;
  return Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * Parse a numeric duration in seconds.
 * @param {unknown} value
 * @returns {number | null}
 */
function parseSeconds(value) {
  if (value == null || value === 'N/A') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Probe a source video (WebM or other container) safely, handling VFR, missing
 * duration metadata, truncated files, and zero-length files.
 *
 * @param {string} videoPath
 * @param {{ ffprobePath?: string, defaultWidth?: number, defaultHeight?: number }} [opts]
 * @returns {Promise<{
 *   valid: boolean,
 *   reason?: string,
 *   width: number,
 *   height: number,
 *   durationMs: number,
 *   packetCount: number,
 *   truncated: boolean,
 *   codec?: string
 * }>}
 */
export async function probeVideo(
  videoPath,
  {
    ffprobePath = 'ffprobe',
    defaultWidth = DEFAULT_WIDTH,
    defaultHeight = DEFAULT_HEIGHT,
  } = {}
) {
  let stat;
  try {
    stat = await fs.stat(videoPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        valid: false,
        reason: 'missing',
        width: defaultWidth,
        height: defaultHeight,
        durationMs: 0,
        packetCount: 0,
        truncated: false,
      };
    }
    throw err;
  }

  if (stat.size === 0) {
    return {
      valid: false,
      reason: 'empty',
      width: defaultWidth,
      height: defaultHeight,
      durationMs: 0,
      packetCount: 0,
      truncated: false,
    };
  }

  const metaRes = await runProcess(ffprobePath, [
    '-v',
    'error',
    '-show_format',
    '-show_streams',
    '-of',
    'json',
    videoPath,
  ]);

  if (metaRes.code !== 0 || !metaRes.stdout.trim()) {
    return {
      valid: false,
      reason: 'unreadable',
      width: defaultWidth,
      height: defaultHeight,
      durationMs: 0,
      packetCount: 0,
      truncated: true,
    };
  }

  let meta;
  try {
    meta = JSON.parse(metaRes.stdout);
  } catch {
    return {
      valid: false,
      reason: 'unreadable',
      width: defaultWidth,
      height: defaultHeight,
      durationMs: 0,
      packetCount: 0,
      truncated: true,
    };
  }

  const streams = Array.isArray(meta.streams) ? meta.streams : [];
  const vStream = streams.find((s) => s && s.codec_type === 'video');
  if (!vStream) {
    return {
      valid: false,
      reason: 'no-video-stream',
      width: defaultWidth,
      height: defaultHeight,
      durationMs: 0,
      packetCount: 0,
      truncated: false,
    };
  }

  const width = Number(vStream.width) > 0 ? Number(vStream.width) : defaultWidth;
  const height = Number(vStream.height) > 0 ? Number(vStream.height) : defaultHeight;

  const headerDurationSec =
    parseSeconds(meta.format?.duration) ??
    parseSeconds(vStream.duration) ??
    parseTagDuration(vStream.tags?.DURATION) ??
    0;

  // Scan actual packet timestamps so truncated files (whose header still reports full duration)
  // and VFR files with missing headers report true decodable duration.
  const pktRes = await runProcess(ffprobePath, [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'packet=pts_time,duration_time',
    '-of',
    'csv=p=0',
    videoPath,
  ]);

  const lines = pktRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let packetCount = 0;
  let maxEndSec = 0;

  for (const line of lines) {
    const parts = line.split(',');
    const pts = Number(parts[0]);
    const dur = Number(parts[1]);
    packetCount++;
    if (Number.isFinite(pts) && pts >= 0) {
      const frameDur = Number.isFinite(dur) && dur > 0 ? dur : 0.04;
      const end = pts + frameDur;
      if (end > maxEndSec) maxEndSec = end;
    }
  }

  const truncated =
    /prematurely|truncated|invalid|corrupt/i.test(pktRes.stderr) ||
    /prematurely|truncated|invalid|corrupt/i.test(metaRes.stderr) ||
    (headerDurationSec > 0 && maxEndSec > 0 && maxEndSec + 0.5 < headerDurationSec);

  if (packetCount === 0) {
    return {
      valid: false,
      reason: 'no-packets',
      width,
      height,
      durationMs: 0,
      packetCount: 0,
      truncated: true,
    };
  }

  let durationSec = maxEndSec;
  if (durationSec <= 0) {
    durationSec = headerDurationSec > 0 ? headerDurationSec : packetCount * 0.04;
  }

  return {
    valid: true,
    width,
    height,
    durationMs: Math.max(40, Math.round(durationSec * 1000)),
    packetCount,
    truncated,
    codec: vStream.codec_name || 'unknown',
  };
}
